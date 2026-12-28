// The daemon's local store (issue #14; rules H04, H05, H10; stress C04, C05, H02).
//
// One SQLite file in the private data folder, opened through Node's built-in `node:sqlite`.
// Durability comes first: WAL with synchronous=FULL, so a committed write survives a crash or
// power loss, and every multi-row change runs in one transaction.
//
// The store is also the daemon's single-instance lock. It is opened in exclusive locking mode
// and locked at once, so a second daemon for the same folder fails to open it before it touches
// anything else, and the operating system releases the lock if the process dies.
//
// What it holds:
//   - credentials: a path to each project's credential file, never the credential itself
//   - connection: the coordinator link's state per project
//   - cursors: per subscription, the last position stored and the cursor to acknowledge
//   - inbox: items received from the coordinator, stored once per item ID, each marked once its
//     `adapter_received` report is queued, so a report that does not fit yet is never lost
//   - outbox: commands and reports waiting to be sent, each with a fixed request ID and a hash of
//     its payload
//   - runs: the Claude Code runs this daemon serves
//   - hook_metrics: how long hook calls took, for the overhead budget
import { canonicalPayloadHash, type CommandWindow, type InboxItem } from '@consort/protocol';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { securePrivateDir, securePrivateFile } from './paths.js';

const MIGRATIONS: readonly (readonly string[])[] = [
  [
    `CREATE TABLE credentials (
      project_id TEXT PRIMARY KEY,
      credential_path TEXT NOT NULL
    )`,
    `CREATE TABLE connection (
      project_id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      connection_generation INTEGER,
      last_error TEXT,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE cursors (
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      recovery_epoch TEXT NOT NULL,
      last_seq INTEGER NOT NULL CHECK (last_seq >= 0),
      cursor TEXT,
      from_snapshot INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, run_id)
    )`,
    `CREATE TABLE inbox (
      item_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      item TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'received' CHECK (state IN ('received', 'supplied')),
      receipt_queued INTEGER NOT NULL DEFAULT 0,
      received_at TEXT NOT NULL
    )`,
    'CREATE INDEX inbox_by_run ON inbox (project_id, run_id, seq)',
    'CREATE INDEX inbox_receipts_waiting ON inbox (receipt_queued, received_at)',
    `CREATE TABLE outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('command', 'report')),
      payload TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE runs (
      run_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      context_generation INTEGER NOT NULL DEFAULT 0,
      checkout_id TEXT,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE hook_metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hook TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    )`,
  ],
  // The run's context generation when each item was received, so a receipt report queued later
  // still names the generation the item arrived under.
  ['ALTER TABLE inbox ADD COLUMN context_generation INTEGER NOT NULL DEFAULT 0'],
  // The coordinator link (#28). An entry's window is saved before it is first sent, so after a
  // crash the daemon still knows that it may have arrived, and until when it may be sent again.
  [
    "ALTER TABLE outbox ADD COLUMN state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'stale_context', 'needs_reconciliation'))",
    'ALTER TABLE outbox ADD COLUMN command_window TEXT',
    'ALTER TABLE runs ADD COLUMN context_refresh_needed INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE runs ADD COLUMN ended INTEGER NOT NULL DEFAULT 0',
  ],
];

export interface StoreLimits {
  /**
   * Items held in one run's inbox before new ones for that run are refused (and so not
   * acknowledged). Per run, so one abandoned run cannot block the others.
   */
  readonly maxInbox: number;
  /** Outbox entries in total. */
  readonly maxOutbox: number;
  /** Outbox room only commands may use, so optional reports can never crowd them out. */
  readonly reservedForCommands: number;
  /** Hook metric rows kept; older ones are dropped. */
  readonly maxHookMetrics: number;
}

/** Provisional until the soak tests in #69. */
export const DEFAULT_STORE_LIMITS: StoreLimits = {
  maxInbox: 5_000,
  maxOutbox: 1_000,
  reservedForCommands: 200,
  maxHookMetrics: 1_000,
};

/** Another daemon already holds this folder's store. */
export class StoreLockedError extends Error {
  readonly code = 'already_running';
  constructor() {
    super('the store is held by another daemon');
    this.name = 'StoreLockedError';
  }
}

/** The store was written by a newer build of the adapter. */
export class StoreTooNewError extends Error {
  readonly code = 'store_too_new';
  constructor(readonly version: number) {
    super(`store is at schema ${version}, this build knows ${MIGRATIONS.length}`);
    this.name = 'StoreTooNewError';
  }
}

export interface CursorState {
  readonly recovery_epoch: string;
  readonly last_seq: number;
  readonly cursor: string | null;
  readonly from_snapshot: boolean;
}

export interface StoredFrame {
  readonly project_id: string;
  readonly run_id: string;
  readonly recovery_epoch: string;
  readonly seq: number;
  readonly cursor: string;
  readonly item: { readonly item_id: string; readonly type: string };
}

export type PersistResult =
  { readonly ok: true; readonly stored: boolean } | { readonly ok: false; readonly reason: 'inbox_full' };

export interface OutboxEntry {
  readonly request_id: string;
  readonly project_id: string;
  readonly kind: 'command' | 'report';
  readonly payload: unknown;
  readonly attempts: number;
  readonly created_at: string;
  /** The window it was first sent under, or null if it was never sent. */
  readonly command_window: CommandWindow | null;
}

/** Why an entry is kept but never sent again: for #59, or for a person to inspect. */
export type HeldState = 'stale_context' | 'needs_reconciliation';

export interface LocalRun {
  readonly run_id: string;
  readonly checkout_id: string | null;
  /** The connection was reopened, so the next hook must start a new context generation (#29). */
  readonly context_refresh_needed: boolean;
}

export interface NewOutboxEntry {
  readonly request_id: string;
  readonly project_id: string;
  readonly kind: 'command' | 'report';
  readonly payload: unknown;
}

export type EnqueueResult =
  | { readonly ok: true; readonly queued: boolean }
  | { readonly ok: false; readonly reason: 'outbox_full' | 'request_id_conflict' };

export interface ConnectionState {
  readonly project_id: string;
  readonly state: string;
  readonly connection_generation: number | null;
  readonly last_error: string | null;
  readonly updated_at: string;
}

/** An item whose `adapter_received` report is not queued yet. */
export interface WaitingReceipt {
  readonly item_id: string;
  readonly project_id: string;
  readonly run_id: string;
  /** The run's context generation when the item was received. */
  readonly context_generation: number;
  readonly received_at: string;
}

/** A connection error is stored as a short code, so no URL or token can reach `consort status`. */
const ERROR_CODE = /^[a-z][a-z0-9_]{0,39}$/;

export class LocalStore {
  readonly #db: DatabaseSync;
  readonly #limits: StoreLimits;
  #open = true;
  #inTransaction = false;

  private constructor(db: DatabaseSync, limits: StoreLimits) {
    this.#db = db;
    this.#limits = limits;
  }

  /**
   * Opens (or creates) the store in `dir`, which is made private to the current user first, and
   * takes the single-instance lock. Throws StoreLockedError if another daemon holds it.
   */
  static open(dir: string, limits: Partial<StoreLimits> = {}): LocalStore {
    securePrivateDir(dir);
    const file = join(dir, 'store.db');
    const db = new DatabaseSync(file);
    try {
      // Exclusive locking mode, set before WAL, keeps the lock for the life of this connection.
      db.exec('PRAGMA busy_timeout = 0');
      db.exec('PRAGMA locking_mode = EXCLUSIVE');
      try {
        db.exec('PRAGMA journal_mode = WAL');
        db.exec('BEGIN EXCLUSIVE');
        db.exec('COMMIT');
      } catch (error) {
        if (isBusy(error)) throw new StoreLockedError();
        throw error;
      }
      db.exec('PRAGMA synchronous = FULL');
      db.exec('PRAGMA busy_timeout = 2000');
      migrate(db);
      for (const name of ['store.db', 'store.db-wal', 'store.db-shm']) {
        if (existsSync(join(dir, name))) securePrivateFile(join(dir, name));
      }
    } catch (error) {
      db.close();
      throw error;
    }
    return new LocalStore(db, { ...DEFAULT_STORE_LIMITS, ...limits });
  }

  /** Closes the store and releases the lock. Safe to call twice. */
  close(): void {
    if (!this.#open) return;
    this.#open = false;
    this.#db.close();
  }

  /** True while a transaction is open: tests use it to prove a write committed before an ack. */
  get inTransaction(): boolean {
    return this.#inTransaction;
  }

  cursor(projectId: string, runId: string): CursorState | undefined {
    const row = this.#db
      .prepare(
        'SELECT recovery_epoch, last_seq, cursor, from_snapshot FROM cursors WHERE project_id = ? AND run_id = ?',
      )
      .get(projectId, runId) as
      { recovery_epoch: string; last_seq: number; cursor: string | null; from_snapshot: number } | undefined;
    return row === undefined ? undefined : { ...row, from_snapshot: row.from_snapshot === 1 };
  }

  hasItem(itemId: string): boolean {
    return this.#db.prepare('SELECT 1 FROM inbox WHERE item_id = ?').get(itemId) !== undefined;
  }

  /**
   * Stores an inbox item and advances the subscription's cursor to it, in one transaction, so
   * the cursor never names a position whose item is not on disk (stress C05). An item already
   * stored under the same ID is not stored again (stress C04).
   *
   * The item is stored with the run's current context generation. Its `adapter_received` report
   * is built by `receipt` from that generation and queued in the same transaction when it fits;
   * otherwise it waits on the item for `queueReceipt`. `receipt` runs after the item is written
   * and before the cursor moves.
   */
  persistFrame(
    frame: StoredFrame,
    item: unknown,
    now: string,
    receipt: (contextGeneration: number) => NewOutboxEntry,
  ): PersistResult {
    return this.#transaction(() => {
      const known = this.hasItem(frame.item.item_id);
      if (!known) {
        const held = (
          this.#db
            .prepare(
              "SELECT count(*) AS n FROM inbox WHERE state = 'received' AND project_id = ? AND run_id = ?",
            )
            .get(frame.project_id, frame.run_id) as { n: number }
        ).n;
        if (held >= this.#limits.maxInbox) return { ok: false, reason: 'inbox_full' } as const;
        const generation = this.contextGeneration(frame.run_id);
        this.#db
          .prepare(
            `INSERT INTO inbox (item_id, project_id, run_id, seq, type, item, context_generation, received_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            frame.item.item_id,
            frame.project_id,
            frame.run_id,
            frame.seq,
            frame.item.type,
            JSON.stringify(item),
            generation,
            now,
          );
        if (this.#insertOutbox(receipt(generation), now)) this.#markReceiptQueued(frame.item.item_id);
      }
      this.#db
        .prepare(
          `INSERT INTO cursors (project_id, run_id, recovery_epoch, last_seq, cursor, from_snapshot, updated_at)
           VALUES (?, ?, ?, ?, ?, 0, ?)
           ON CONFLICT (project_id, run_id) DO UPDATE
             SET recovery_epoch = excluded.recovery_epoch, last_seq = excluded.last_seq,
                 cursor = excluded.cursor, from_snapshot = 0, updated_at = excluded.updated_at
             WHERE excluded.last_seq > cursors.last_seq OR excluded.recovery_epoch <> cursors.recovery_epoch`,
        )
        .run(frame.project_id, frame.run_id, frame.recovery_epoch, frame.seq, frame.cursor, now);
      return { ok: true, stored: !known } as const;
    });
  }

  /**
   * Restarts a run's subscription from a snapshot. The items it carries were never delivered and
   * will not be sent again, so they are stored with its cursor in one transaction. Items already
   * held stay: the coordinator settled them, so this is their only copy.
   */
  persistSnapshot(
    run: { readonly project_id: string; readonly run_id: string },
    snapshot: {
      readonly recovery_epoch: string;
      readonly cursor: string;
      readonly inbox: readonly InboxItem[];
    },
    now: string,
  ): void {
    this.#transaction(() => {
      for (const item of snapshot.inbox) {
        // Their report waits for `queueReceipt`. A snapshot names no inbox position, so they sort
        // after what is held. The coordinator bounds them, so `maxInbox` does not apply.
        this.#db
          .prepare(
            `INSERT INTO inbox (item_id, project_id, run_id, seq, type, item, context_generation, received_at)
             SELECT ?, ?, ?, coalesce(max(seq), 0), ?, ?, ?, ? FROM inbox WHERE project_id = ? AND run_id = ?
             ON CONFLICT (item_id) DO NOTHING`,
          )
          .run(
            item.item_id,
            run.project_id,
            run.run_id,
            item.type,
            JSON.stringify(item),
            this.contextGeneration(run.run_id),
            now,
            run.project_id,
            run.run_id,
          );
      }
      this.#db
        .prepare(
          `INSERT OR REPLACE INTO cursors
             (project_id, run_id, recovery_epoch, last_seq, cursor, from_snapshot, updated_at)
           VALUES (?, ?, ?, 0, ?, 1, ?)`,
        )
        .run(run.project_id, run.run_id, snapshot.recovery_epoch, snapshot.cursor, now);
    });
  }

  /** Items whose receipt report is still waiting for outbox room, oldest first. */
  waitingReceipts(limit: number): WaitingReceipt[] {
    return this.#db
      .prepare(
        `SELECT item_id, project_id, run_id, context_generation, received_at FROM inbox
         WHERE receipt_queued = 0 ORDER BY received_at, item_id LIMIT ?`,
      )
      .all(limit) as unknown as WaitingReceipt[];
  }

  /** Queues a waiting receipt report. False when the outbox has no report room left. */
  queueReceipt(itemId: string, entry: NewOutboxEntry, now: string): boolean {
    return this.#transaction(() => {
      if (!this.#insertOutbox(entry, now)) return false;
      this.#markReceiptQueued(itemId);
      return true;
    });
  }

  inboxItems(projectId: string, runId: string): { readonly item_id: string; readonly seq: number }[] {
    return this.#db
      .prepare('SELECT item_id, seq FROM inbox WHERE project_id = ? AND run_id = ? ORDER BY seq, rowid')
      .all(projectId, runId) as { item_id: string; seq: number }[];
  }

  /**
   * Queues an outbox entry under its own request ID, which never changes afterwards (rule H04).
   * Reports may use the outbox only up to `maxOutbox - reservedForCommands`; commands may use all
   * of it. A full outbox refuses the new entry and drops nothing already queued. The same request
   * ID with the same payload is kept once; with a different payload it is refused.
   */
  enqueue(entry: NewOutboxEntry, now: string): EnqueueResult {
    return this.#transaction(() => {
      const existing = this.#db
        .prepare('SELECT payload_hash FROM outbox WHERE request_id = ?')
        .get(entry.request_id) as { payload_hash: string } | undefined;
      if (existing !== undefined) {
        return existing.payload_hash === canonicalPayloadHash(entry.payload)
          ? ({ ok: true, queued: false } as const)
          : ({ ok: false, reason: 'request_id_conflict' } as const);
      }
      return this.#insertOutbox(entry, now)
        ? ({ ok: true, queued: true } as const)
        : ({ ok: false, reason: 'outbox_full' } as const);
    });
  }

  /** Entries still to be sent, oldest first. Held ones are left out. */
  outbox(): OutboxEntry[] {
    return (
      this.#db
        .prepare(
          `SELECT request_id, project_id, kind, payload, attempts, created_at, command_window
           FROM outbox WHERE state = 'queued' ORDER BY id`,
        )
        .all() as {
        request_id: string;
        project_id: string;
        kind: 'command' | 'report';
        payload: string;
        attempts: number;
        created_at: string;
        command_window: string | null;
      }[]
    ).map((row) => ({
      ...row,
      payload: JSON.parse(row.payload) as unknown,
      command_window: row.command_window === null ? null : (JSON.parse(row.command_window) as CommandWindow),
    }));
  }

  /** Call before each send. The window is the first one: a resend may use no other (rule H04). */
  markSending(requestId: string, window: CommandWindow): void {
    this.#db
      .prepare('UPDATE outbox SET command_window = ?, attempts = attempts + 1 WHERE request_id = ?')
      .run(JSON.stringify(window), requestId);
  }

  /** The coordinator refused it without recording anything, so it counts as never sent. */
  markUnsent(requestId: string): void {
    this.#db.prepare('UPDATE outbox SET command_window = NULL WHERE request_id = ?').run(requestId);
  }

  removeOutbox(requestId: string): void {
    this.#db.prepare('DELETE FROM outbox WHERE request_id = ?').run(requestId);
  }

  // shortcut: held entries keep their outbox room, release it when #59 ingests them.
  holdOutbox(requestId: string, state: HeldState): void {
    this.#db.prepare('UPDATE outbox SET state = ? WHERE request_id = ?').run(state, requestId);
  }

  /** Records the link's state. `error` must be a short code; anything else is stored as `error`. */
  setConnection(
    projectId: string,
    state: string,
    now: string,
    details: { generation?: number; error?: string } = {},
  ): void {
    const error =
      details.error === undefined ? null : ERROR_CODE.test(details.error) ? details.error : 'error';
    this.#db
      .prepare(
        `INSERT INTO connection (project_id, state, connection_generation, last_error, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (project_id) DO UPDATE
           SET state = excluded.state, connection_generation = excluded.connection_generation,
               last_error = excluded.last_error, updated_at = excluded.updated_at`,
      )
      .run(projectId, state, details.generation ?? null, error, now);
  }

  connections(): ConnectionState[] {
    return this.#db
      .prepare(
        'SELECT project_id, state, connection_generation, last_error, updated_at FROM connection ORDER BY project_id',
      )
      .all() as unknown as ConnectionState[];
  }

  /** Records where a project's credential file is. The credential itself is never stored here. */
  setCredentialRef(projectId: string, credentialPath: string): void {
    this.#db
      .prepare(
        `INSERT INTO credentials (project_id, credential_path) VALUES (?, ?)
         ON CONFLICT (project_id) DO UPDATE SET credential_path = excluded.credential_path`,
      )
      .run(projectId, credentialPath);
  }

  credentialRef(projectId: string): string | undefined {
    const row = this.#db
      .prepare('SELECT credential_path FROM credentials WHERE project_id = ?')
      .get(projectId) as { credential_path: string } | undefined;
    return row?.credential_path;
  }

  upsertRun(
    run: { run_id: string; project_id: string; context_generation: number; checkout_id?: string },
    now: string,
  ): void {
    this.#db
      .prepare(
        `INSERT INTO runs (run_id, project_id, context_generation, checkout_id, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (run_id) DO UPDATE SET project_id = excluded.project_id,
           context_generation = excluded.context_generation, checkout_id = excluded.checkout_id,
           context_refresh_needed = 0,
           updated_at = excluded.updated_at`,
      )
      .run(run.run_id, run.project_id, run.context_generation, run.checkout_id ?? null, now);
  }

  /** A project's runs that have not ended. */
  runs(projectId: string): LocalRun[] {
    return (
      this.#db
        .prepare(
          'SELECT run_id, checkout_id, context_refresh_needed FROM runs WHERE project_id = ? AND ended = 0 ORDER BY run_id',
        )
        .all(projectId) as { run_id: string; checkout_id: string | null; context_refresh_needed: number }[]
    ).map((row) => ({ ...row, context_refresh_needed: row.context_refresh_needed === 1 }));
  }

  setCheckout(runId: string, checkoutId: string): void {
    this.#db.prepare('UPDATE runs SET checkout_id = ? WHERE run_id = ?').run(checkoutId, runId);
  }

  /** The coordinator ended this run: stop following it. Its items stay. */
  endRun(runId: string): void {
    this.#db.prepare('UPDATE runs SET ended = 1 WHERE run_id = ?').run(runId);
  }

  markContextRefresh(projectId: string): void {
    this.#db.prepare('UPDATE runs SET context_refresh_needed = 1 WHERE project_id = ?').run(projectId);
  }

  /** Ends the project's runs and discards their cursors: a new credential can use neither. */
  forgetConnection(projectId: string): void {
    this.#transaction(() => {
      this.#db.prepare('DELETE FROM cursors WHERE project_id = ?').run(projectId);
      this.#db.prepare('UPDATE runs SET ended = 1 WHERE project_id = ?').run(projectId);
    });
  }

  contextGeneration(runId: string): number {
    const row = this.#db.prepare('SELECT context_generation FROM runs WHERE run_id = ?').get(runId) as
      { context_generation: number } | undefined;
    return row?.context_generation ?? 0;
  }

  /** Records one hook call. Only the newest `maxHookMetrics` are kept. */
  recordHookMetric(hook: string, durationMs: number, outcome: string, now: string): void {
    this.#transaction(() => {
      this.#db
        .prepare('INSERT INTO hook_metrics (hook, duration_ms, outcome, recorded_at) VALUES (?, ?, ?, ?)')
        .run(hook, Math.max(0, Math.round(durationMs)), outcome, now);
      this.#db
        .prepare('DELETE FROM hook_metrics WHERE id <= (SELECT max(id) FROM hook_metrics) - ?')
        .run(this.#limits.maxHookMetrics);
    });
  }

  /** Queue depths for status. Counts only: no item or command contents. */
  depths(): {
    readonly inbox: number;
    readonly outbox_commands: number;
    readonly outbox_reports: number;
    readonly receipts_waiting: number;
    readonly outbox_held: number;
  } {
    return {
      inbox: this.#count("SELECT count(*) AS n FROM inbox WHERE state = 'received'"),
      outbox_commands: this.#count(
        "SELECT count(*) AS n FROM outbox WHERE kind = 'command' AND state = 'queued'",
      ),
      outbox_reports: this.#count(
        "SELECT count(*) AS n FROM outbox WHERE kind = 'report' AND state = 'queued'",
      ),
      receipts_waiting: this.#count('SELECT count(*) AS n FROM inbox WHERE receipt_queued = 0'),
      outbox_held: this.#count("SELECT count(*) AS n FROM outbox WHERE state <> 'queued'"),
    };
  }

  cursors(): (CursorState & { readonly project_id: string; readonly run_id: string })[] {
    return (
      this.#db
        .prepare(
          'SELECT project_id, run_id, recovery_epoch, last_seq, cursor, from_snapshot FROM cursors ORDER BY project_id, run_id',
        )
        .all() as {
        project_id: string;
        run_id: string;
        recovery_epoch: string;
        last_seq: number;
        cursor: string | null;
        from_snapshot: number;
      }[]
    ).map((row) => ({ ...row, from_snapshot: row.from_snapshot === 1 }));
  }

  /**
   * Test seam: makes every later write fail, as a full or read-only disk would (stress H02).
   * Production code never calls it.
   */
  simulateWriteFailure(): void {
    this.#db.exec('PRAGMA query_only = ON');
  }

  /** Inserts unless the outbox is full for this kind. False when refused. */
  #insertOutbox(entry: NewOutboxEntry, now: string): boolean {
    const total = this.#count('SELECT count(*) AS n FROM outbox');
    const room =
      entry.kind === 'command'
        ? this.#limits.maxOutbox
        : this.#limits.maxOutbox - this.#limits.reservedForCommands;
    if (total >= room) return false;
    this.#db
      .prepare(
        'INSERT INTO outbox (request_id, project_id, kind, payload, payload_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        entry.request_id,
        entry.project_id,
        entry.kind,
        JSON.stringify(entry.payload),
        canonicalPayloadHash(entry.payload),
        now,
      );
    return true;
  }

  #markReceiptQueued(itemId: string): void {
    this.#db.prepare('UPDATE inbox SET receipt_queued = 1 WHERE item_id = ?').run(itemId);
  }

  #count(query: string): number {
    return (this.#db.prepare(query).get() as { n: number }).n;
  }

  /**
   * Runs `fn` in one transaction. Tracks the transaction itself rather than relying on
   * `isTransaction`, which needs Node 22.16; the repo supports 22.13.
   */
  #transaction<T>(fn: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    this.#inTransaction = true;
    try {
      const result = fn();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.#db.exec('ROLLBACK');
      } catch {
        // SQLite already rolled back (for example after a full disk); nothing is left open.
      }
      throw error;
    } finally {
      this.#inTransaction = false;
    }
  }
}

function isBusy(error: unknown): boolean {
  const e = error as { errcode?: unknown; message?: unknown } | null;
  return e?.errcode === 5 || e?.errcode === 6 || /locked|busy/i.test(String(e?.message ?? ''));
}

/** Applies pending migrations, tracked in `user_version`. Refuses a store from a newer build. */
function migrate(db: DatabaseSync): void {
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  if (version > MIGRATIONS.length) throw new StoreTooNewError(version);
  for (let next = version; next < MIGRATIONS.length; next++) {
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const statement of MIGRATIONS[next]!) db.exec(statement);
      db.exec(`PRAGMA user_version = ${next + 1}`);
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Already rolled back.
      }
      throw error;
    }
  }
}
