// The project coordinator's logic, independent of the Durable Object runtime.
//
// ProjectCoordinator (project-coordinator.ts) wraps this class and passes it `ctx.storage`.
// Lifecycle:
//   - A fresh object has no tables. It stays empty, and every command gets project_not_found
//     with nothing written, until `init` creates the project (rule H11, stress G08). Touching an
//     ID never creates a project.
//   - An existing object applies pending migrations once at startup, inside
//     blockConcurrencyWhile. If a migration fails, or storage is newer than this build, every
//     request gets project_unavailable and nothing is written (stress G06).
// Every public method is synchronous and never throws: refusals and rolled-back failures come
// back as results.
import {
  CreateProjectRequestSchema,
  displayUserCode,
  isId,
  protocolError,
  StartPairingRequestSchema,
  validateCommandJson,
  type Connections,
  type Overview,
  type PairingKind,
  type PairingReview,
  type PollPairingResponse,
  type StartPairingRequest,
  type StartPairingResponse,
  type Role,
  type RoomView,
  type RunContext,
  type RunStatus,
  type CommandCommitted,
  type CommandWindow,
  type ErrorCode,
  type EventRecord,
  type ProtocolError,
  type ReceiptStatus,
} from '@consort/protocol';

import { applyMigrations, MIGRATIONS, type Migration, type MigrationState } from '../db/migrations.js';
import { tableExists, type SqlPort, type StoragePort } from '../db/sql.js';
import {
  loadMeta,
  Rejection,
  runMutation,
  writeEvent,
  type MutationOptions,
  type ProjectMeta,
} from '../mutations/apply.js';
import {
  activeMember,
  admit,
  INDEX_BATCH,
  INDEX_RETRY_MAX_MS,
  INDEX_RETRY_MS,
  queueIndexUpdate,
  raisePolicy,
} from '../membership/store.js';
import { newId } from '../mutations/ids.js';
import { isPrincipal, principalKey, type Principal } from '../mutations/principal.js';
import { pruneExpired, receiptStatus, writeReceipt } from '../mutations/receipts.js';
import { connections } from '../read/connections.js';
import { runContext } from '../read/context.js';
import { overview } from '../read/overview.js';
import { roomView } from '../read/room.js';
import { runStatus } from '../read/runStatus.js';
import type { Authority, MutationRegistry } from '../mutations/registry.js';
import { DEFAULT_RETRY_CONFIG, issueWindow, windowScope, type RetryConfig } from '../mutations/windows.js';
import { DEFAULT_OUTBOX_CONFIG, type OutboxConfig } from '../outbox/config.js';
import { DEFAULT_PAIRING_CONFIG, type PairingConfig } from '../pairing/config.js';
import {
  credentialBy,
  CONFIRMATION_LAPSED,
  deleteExpiredRequests,
  newCredential,
  newPairingCodes,
  stillEntitled,
} from '../pairing/store.js';
import { Outbox } from '../outbox/outbox.js';
import { NO_ALARM, type AlarmPort, type RunTransport } from '../outbox/ports.js';
import type { AckResult, CancelReason, CarriedInbox, OutboxStatus, ResyncResult } from '../outbox/store.js';
import { viewFor, type View } from '../replay/cursor.js';
import {
  DEFAULT_REPLAY_CONFIG,
  replay,
  takeSnapshot,
  type Replay,
  type ReplayConfig,
  type Snapshot,
} from '../replay/replay.js';
import { connectionOf, heardFrom, ownRun } from '../runs/store.js';
import {
  attachmentOf,
  isSocketIdentity,
  NO_SOCKETS,
  type Socket,
  type SocketHost,
  type SubscriptionFilter,
} from '../ws/sockets.js';
import {
  earliestRevokedExpiry,
  isWebClosure,
  pruneRevoked,
  recordClosure,
  type WebClosureResult,
} from '../ws/sessions.js';
import { Subscriptions, type ClosingReason, type OpenResult } from '../ws/subscriptions.js';

import { SharedAlarm } from './alarms.js';

/**
 * `POST /commands`. Its shape lives in the protocol (CommandResponseSchema); the refusal keeps
 * `ProtocolError`, which the schema's `ProtocolErrorSchema` describes.
 */
export type ApplyResult =
  | (Omit<CommandCommitted, 'events'> & { readonly events: readonly CommandCommitted['events'][number][] })
  | { readonly ok: false; readonly error: ProtocolError; readonly replayed?: true };

export type WindowResult =
  | { readonly ok: true; readonly window: CommandWindow }
  | { readonly ok: false; readonly error: ProtocolError };

export type ReceiptResult =
  | { readonly ok: true; readonly receipt: ReceiptStatus }
  | { readonly ok: false; readonly error: ProtocolError };

export type ReadResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ProtocolError };

export interface InitInput {
  readonly project_id: string;
  /** The creating user, who becomes the first admin. */
  readonly created_by: string;
  /** The creating request, recorded as the cause of `project.created`. */
  readonly request_id: string;
  /** Required by the creation route (#20). Optional here only for tests of other features. */
  readonly name?: string;
  readonly repository_remote?: string;
}

export type InitResult =
  | { readonly ok: true; readonly project_id: string; readonly recovery_epoch: string }
  /**
   * The object already holds a project. `created_by` and `request_id` say who created it and
   * with which request, so the Directory can tell its own earlier attempt from anything else
   * (ADR 0002, "What init answers").
   */
  | {
      readonly ok: false;
      readonly reason: 'exists';
      readonly created_by: string;
      readonly request_id: string | null;
    }
  /** `deleted` is answered for a tombstoned project once deletion (#73) exists. */
  | { readonly ok: false; readonly reason: 'deleted' | 'unavailable' };

/** What every member sees of the project, for the project list (#20). */
export interface ProjectSummaryValue {
  readonly project_id: string;
  readonly name: string;
  readonly repository_remote: string;
  readonly role: Role;
}

/** What an invitation link shows before it is accepted: no more than this. */
export interface InvitationPreviewValue {
  readonly project_name: string;
  readonly role: Role;
  readonly invited_by: string;
}

export type AcceptResult =
  | {
      readonly ok: true;
      readonly project_id: string;
      readonly role: Role;
      readonly replayed: boolean;
    }
  | { readonly ok: false; readonly error: ProtocolError };

/** Index updates for the Directory (ADR 0002, "The project index is a hint"). */
export interface IndexUpdate {
  readonly user_id: string;
  readonly membership_version: number;
  readonly listed: boolean;
}

export interface IndexBatch {
  readonly project_id: string;
  readonly updates: readonly IndexUpdate[];
}

/** Shown for a project created before names existed (#20). None was ever deployed. */
const UNNAMED = { name: 'Untitled project', repository_remote: 'unknown/unknown' } as const;

/** A failing index delivery is reported once its oldest update is this old. */
const INDEX_REPORT_AFTER_MS = 60 * 60 * 1000;

export interface CoordinatorOptions {
  readonly registry: MutationRegistry;
  readonly migrations?: readonly Migration[];
  readonly now?: () => Date;
  /** Window duration, receipt grace period and storage limits. Provisional (#69). */
  readonly retry?: Partial<RetryConfig>;
  /**
   * Called only after a commit, with the events it wrote, before web subscribers are brought
   * up to date. The event log already holds them, so a failure here loses nothing (stress C03).
   */
  readonly broadcast?: (events: readonly EventRecord[]) => void;
  /** The object's WebSockets (#13). Defaults to none. */
  readonly sockets?: SocketHost;
  /** Replay batch limits. Provisional (#69). */
  readonly replay?: Partial<ReplayConfig>;
  /** Agent adapter connections. Defaults to the adapter sockets. */
  readonly transport?: RunTransport;
  /** The object's alarm, which drives outbox retries (#12) and session expiry (#19). */
  readonly alarm?: AlarmPort;
  /** Outbox retry timing and limits. Provisional (#69). */
  readonly outbox?: Partial<OutboxConfig>;
  /** Jitter source for retry delays, in [0, 1). Defaults to Math.random. */
  readonly random?: () => number;
  /**
   * Receives a failure that was rolled back and answered with internal_error. Defaults to
   * logging the error's name only, since messages can carry command content.
   */
  readonly reportError?: (error: unknown) => void;
  /** Pairing code lifetime, poll interval and pending bound (#21). Provisional. */
  readonly pairing?: Partial<PairingConfig>;
}

/** Who a paired credential belongs to, for the Worker's bearer authentication (#21). */
export interface CredentialIdentity {
  readonly kind: PairingKind;
  readonly credential_id: string;
  readonly user_id: string;
  /** The adapter's connection, once it has opened one (#24). Always null for a collector. */
  readonly connection_id: string | null;
}

type Standing = { readonly meta: ProjectMeta; readonly authority: Authority };

export class CoordinatorCore {
  readonly #storage: StoragePort;
  readonly #options: CoordinatorOptions;
  readonly #retry: RetryConfig;
  readonly #replay: ReplayConfig;
  readonly #outboxConfig: OutboxConfig;
  readonly #outbox: Outbox;
  readonly #subscriptions: Subscriptions;
  readonly #alarm: SharedAlarm;
  readonly #sessionAlarm: AlarmPort;
  readonly #indexAlarm: AlarmPort;
  /** The session alarm's current time, so opening a socket only ever brings it forward. */
  #sessionAlarmAt: number | undefined;
  #state: MigrationState = { status: 'empty' };

  constructor(storage: StoragePort, options: CoordinatorOptions) {
    this.#storage = storage;
    this.#options = options;
    this.#retry = { ...DEFAULT_RETRY_CONFIG, ...options.retry };
    this.#replay = { ...DEFAULT_REPLAY_CONFIG, ...options.replay };
    this.#subscriptions = new Subscriptions({
      host: options.sockets ?? NO_SOCKETS,
      config: this.#replay,
      now: () => this.#now(),
      report: (error) => this.#report(error),
      withStanding: (principal, body) =>
        this.#withStanding(principal, (sql, _acting, standing) => body(sql, standing)),
      runs: {
        connected: (runId) => this.runConnected(runId),
        acknowledge: (runId, seq) => this.acknowledgeDelivery(runId, seq),
        resyncCompleted: (runId, boundarySeq, carried) => this.resyncCompleted(runId, boundarySeq, carried),
      },
    });
    this.#alarm = new SharedAlarm(options.alarm ?? NO_ALARM);
    this.#sessionAlarm = this.#alarm.slot('sessions');
    this.#indexAlarm = this.#alarm.slot('index');
    this.#outboxConfig = { ...DEFAULT_OUTBOX_CONFIG, ...options.outbox };
    this.#outbox = new Outbox({
      storage,
      authority: options.registry.authority,
      transport: options.transport ?? this.#subscriptions.transport,
      alarm: this.#alarm.slot('outbox'),
      config: this.#outboxConfig,
      now: () => this.#now(),
      random: options.random ?? Math.random,
      published: (events) => this.#broadcast(events),
      report: (error) => this.#report(error),
    });
  }

  /**
   * Runs once per object start, inside blockConcurrencyWhile. Writes nothing to a fresh object.
   * Re-arms the alarm from the outbox and the open sockets, since no timer survives a restart
   * (rule H10).
   */
  start(): MigrationState {
    this.#state = tableExists(this.#storage.sql, 'schema_migrations')
      ? applyMigrations(this.#storage, this.#migrations, () => this.#nowIso())
      : { status: 'empty' };
    if (this.#state.status === 'ready') {
      this.#alarm.batch(() => {
        this.#outbox.rearm();
        this.#rearmSessions();
        this.#rearmIndex();
      });
    }
    return this.#state;
  }

  /**
   * The alarm handler: closes sockets whose session expired, forgets revoked sessions that have
   * expired, sends every due outbox row to its connected run, then re-arms. Never throws.
   */
  deliver(): void {
    this.#alarm.fired();
    if (this.#state.status !== 'ready') return;
    this.#alarm.batch(() => {
      try {
        this.#subscriptions.closeExpired();
        this.#storage.transactionSync(() => pruneRevoked(this.#storage.sql, this.#now().getTime()));
      } catch (error) {
        this.#report(error);
      }
      this.#outbox.onAlarm();
      this.#rearmSessions();
      this.#rearmIndex();
    });
  }

  /**
   * Takes the index updates that are due, and schedules each one's retry before it is sent, so
   * a delivery that dies is tried again. The caller sends them to the Directory and then calls
   * `indexDelivered`. Undefined when there is nothing to send.
   */
  claimIndexUpdates(): IndexBatch | undefined {
    if (this.#state.status !== 'ready') return undefined;
    try {
      const now = this.#now().getTime();
      const batch = this.#storage.transactionSync(() => {
        const sql = this.#storage.sql;
        const meta = loadMeta(sql);
        if (meta === undefined) return undefined;
        const rows = sql
          .exec<{ user_id: string; membership_version: number; listed: number; attempts: number }>(
            `SELECT user_id, membership_version, listed, attempts FROM index_updates
             WHERE next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?`,
            new Date(now).toISOString(),
            INDEX_BATCH,
          )
          .toArray();
        for (const row of rows) {
          const delay = Math.min(INDEX_RETRY_MS * 2 ** row.attempts, INDEX_RETRY_MAX_MS);
          sql.exec(
            'UPDATE index_updates SET attempts = attempts + 1, next_attempt_at = ? WHERE user_id = ?',
            new Date(now + delay).toISOString(),
            row.user_id,
          );
        }
        if (rows.length === 0) return undefined;
        return {
          project_id: meta.project_id,
          updates: rows.map((row) => ({
            user_id: row.user_id,
            membership_version: row.membership_version,
            listed: row.listed === 1,
          })),
        };
      });
      this.#rearmIndex();
      return batch;
    } catch (error) {
      this.#report(error);
      return undefined;
    }
  }

  /**
   * The Directory applied these updates. A newer update queued since for the same user stays.
   * With `failed`, nothing is removed, and a failure lasting an hour is reported.
   */
  indexDelivered(batch: IndexBatch, failed?: unknown): void {
    if (this.#state.status !== 'ready') return;
    try {
      if (failed !== undefined) {
        const oldest = this.#storage.sql
          .exec<{ at: string | null }>('SELECT min(created_at) AS at FROM index_updates')
          .one().at;
        if (oldest !== null && this.#now().getTime() - Date.parse(oldest) >= INDEX_REPORT_AFTER_MS) {
          this.#report(failed);
        }
        return;
      }
      this.#storage.transactionSync(() => {
        for (const update of batch.updates) {
          this.#storage.sql.exec(
            'DELETE FROM index_updates WHERE user_id = ? AND membership_version = ?',
            update.user_id,
            update.membership_version,
          );
        }
      });
      // More may be due at once.
      this.#rearmIndex();
    } catch (error) {
      this.#report(error);
    }
  }

  #rearmIndex(): void {
    if (this.#state.status !== 'ready') return;
    try {
      const next = this.#storage.sql
        .exec<{ at: string | null }>('SELECT min(next_attempt_at) AS at FROM index_updates')
        .one().at;
      if (next === null) this.#indexAlarm.clear();
      else {
        const floor = this.#now().getTime() + this.#outboxConfig.minAlarmDelayMs;
        this.#indexAlarm.set(Math.max(Date.parse(next), floor));
      }
    } catch (error) {
      this.#report(error);
    }
  }

  /** Sets the session alarm for the next socket expiry or revoked session to forget. */
  #rearmSessions(): void {
    try {
      const times = [this.#subscriptions.earliestExpiry(), earliestRevokedExpiry(this.#storage.sql)].filter(
        (at) => at !== undefined,
      );
      this.#sessionAlarmAt = undefined;
      if (times.length === 0) this.#sessionAlarm.clear();
      else this.#wakeSessionsBy(Math.min(...times));
    } catch (error) {
      this.#report(error);
    }
  }

  #wakeSessionsBy(atMs: number): void {
    // Never sooner than the minimum delay, so a socket that will not close can't make it spin.
    const at = Math.max(atMs, this.#now().getTime() + this.#outboxConfig.minAlarmDelayMs);
    if (this.#sessionAlarmAt !== undefined && this.#sessionAlarmAt <= at) return;
    this.#sessionAlarmAt = at;
    this.#sessionAlarm.set(at);
  }

  /** A run's adapter connected (#13): it is sent everything it has not acknowledged. */
  runConnected(runId: string): void {
    if (this.#state.status === 'ready' && isId('run', runId)) this.#outbox.runConnected(runId);
  }

  /**
   * The run durably stored its inbox up to `seq`. #13 calls this only after verifying the
   * cursor and that it came from the run's current connection. Undefined when the object cannot
   * serve, or the write failed.
   */
  acknowledgeDelivery(runId: string, seq: number): AckResult | undefined {
    if (this.#state.status !== 'ready' || !isId('run', runId) || !Number.isSafeInteger(seq) || seq < 1) {
      return undefined;
    }
    return this.#outbox.acknowledge(runId, seq);
  }

  /** Stops delivery to a run. Ending a run does this itself, in its own change (runs/store.ts). */
  cancelDeliveries(runId: string, reason: CancelReason): number | undefined {
    if (this.#state.status !== 'ready' || !isId('run', runId)) return undefined;
    return this.#outbox.cancelRun(runId, reason);
  }

  /**
   * The run, marked for a resync when its outbox filled, took a snapshot of project state as of
   * event `boundarySeq` (#13). If the snapshot covers every item it was not sent, its backlog up
   * to the boundary is settled and items are queued for it again: what the snapshot carried
   * (`carried`) as acknowledged, the rest as superseded.
   */
  resyncCompleted(runId: string, boundarySeq: number, carried?: CarriedInbox): ResyncResult | undefined {
    if (
      this.#state.status !== 'ready' ||
      !isId('run', runId) ||
      !Number.isSafeInteger(boundarySeq) ||
      boundarySeq < 0
    ) {
      return undefined;
    }
    return this.#outbox.resyncCompleted(runId, boundarySeq, carried);
  }

  /** The runtime could not write the alarm; the next re-arm writes it again. */
  alarmWriteFailed(): void {
    this.#alarm.forget();
    this.#outbox.forgetAlarm();
  }

  /** Unsettled items, the age of the oldest and any pending resync, for run status (#25). */
  deliveryStatus(runId: string): OutboxStatus | undefined {
    if (this.#state.status !== 'ready' || !isId('run', runId)) return undefined;
    return this.#outbox.status(runId);
  }

  /** The next batch after a cursor, or why the caller needs a snapshot first (#13). */
  replay(principal: unknown, cursor: unknown): ReadResult<Replay> {
    const at = typeof cursor === 'string' ? cursor : null;
    this.#heard(principal);
    return this.#read(principal, (sql, view) =>
      replay(sql, view, at, this.#replay, (error) => this.#report(error)),
    );
  }

  /** The caller's current view at a recorded event boundary, and the cursor that follows it. */
  snapshot(principal: unknown): ReadResult<Snapshot> {
    this.#heard(principal);
    return this.#read(principal, takeSnapshot);
  }

  /** Authorizes a new WebSocket. The runtime accepts it with the returned tags and attachment. */
  openSocket(identity: unknown): OpenResult {
    if (!isSocketIdentity(identity)) return this.#internalError(new TypeError('malformed socket identity'));
    const opened = this.#subscriptions.open(identity);
    // Fencing an older connection may have taken the run offline.
    if (opened.ok) {
      this.#heard(identity.principal);
      this.#outbox.rearm();
      // The runtime lists the socket only once it is accepted, so its expiry is taken from here.
      const expiresAt = opened.attachment.session?.expires_at;
      if (expiresAt !== undefined) this.#wakeSessionsBy(expiresAt);
    }
    return opened;
  }

  socketMessage(socket: Socket, data: unknown): void {
    this.#subscriptions.message(socket, data);
    // Not if the frame was refused: that closed the socket.
    const attachment = attachmentOf(socket);
    if (attachment !== undefined) this.#heard(attachment.principal);
  }

  socketClosed(socket: Socket): void {
    this.#subscriptions.gone(socket);
    if (this.#state.status === 'ready') this.#outbox.rearm();
  }

  /**
   * Closes every matching subscription with a `closing` frame and a close code, and returns how
   * many. For ending web sessions and operators: a revoked credential's sockets close by
   * themselves after the commit, when their standing is resolved again.
   */
  closeSubscriptions(filter: SubscriptionFilter, reason: ClosingReason, code?: ErrorCode): number {
    const closed = this.#subscriptions.close(filter, reason, code);
    if (this.#state.status === 'ready') this.#outbox.rearm();
    return closed;
  }

  /**
   * Ends web sessions here, for the Directory (#19): records the closure, so an upgrade already
   * on its way is refused, then closes the matching sockets. Repeating it is harmless. An object
   * that holds no project has no sockets, and stays empty (rule H11). Never throws.
   */
  endWebSessions(closure: unknown): WebClosureResult {
    if (this.#state.status === 'failed') return { ok: false };
    if (this.#state.status === 'empty') return { ok: true, closed: 0 };
    try {
      if (!isWebClosure(closure)) throw new TypeError('malformed web closure');
      this.#storage.transactionSync(() => recordClosure(this.#storage.sql, closure, this.#now().getTime()));
      const filter =
        'kind' in closure ? { below_epoch: closure.below_epoch } : { credential: closure.credential };
      const closed = this.#subscriptions.close(filter, 'revoked', 'unauthenticated');
      if (!('kind' in closure)) this.#wakeSessionsBy(closure.until);
      return { ok: true, closed };
    } catch (error) {
      this.#report(error);
      return { ok: false };
    }
  }

  get state(): MigrationState {
    return this.#state;
  }

  /**
   * The only way to create a project. Generates a fresh random recovery epoch and makes the
   * creator its first admin. Throws on malformed input, which only a bug in the caller sends.
   */
  init(input: InitInput): InitResult {
    if (
      !isId('project', input.project_id) ||
      !isId('user', input.created_by) ||
      !isId('request', input.request_id) ||
      (input.name !== undefined && !CreateProjectRequestSchema.shape.name.safeParse(input.name).success) ||
      (input.repository_remote !== undefined &&
        !CreateProjectRequestSchema.shape.repository_remote.safeParse(input.repository_remote).success)
    ) {
      throw new TypeError('init: malformed project, user, request, name or remote');
    }
    if (this.#state.status === 'failed') return { ok: false, reason: 'unavailable' };
    if (this.#state.status === 'empty') {
      this.#state = applyMigrations(this.#storage, this.#migrations, () => this.#nowIso());
      if (this.#state.status === 'failed') return { ok: false, reason: 'unavailable' };
    }
    const now = this.#now();
    const nowIso = now.toISOString();
    const creator = principalKey({ kind: 'human', user_id: input.created_by });
    type Created =
      | { readonly meta: ProjectMeta; readonly events?: readonly EventRecord[] }
      | { readonly exists: { readonly created_by: string; readonly request_id: string | null } };
    const created = this.#storage.transactionSync((): Created => {
      const sql = this.#storage.sql;
      const existing = loadMeta(sql);
      if (existing !== undefined) {
        // A retry of the creating request learns the original result; anything else is told
        // who created the project and with which request.
        const retried = sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM command_receipts WHERE principal_key = ? AND request_id = ? AND command_type = 'project.init'",
            creator,
            input.request_id,
          )
          .one().n;
        if (existing.project_id === input.project_id && retried > 0) return { meta: existing };
        const origin = sql
          .exec<{ created_by: string; creation_request_id: string | null }>(
            'SELECT created_by, creation_request_id FROM meta WHERE id = 1',
          )
          .one();
        return { exists: { created_by: origin.created_by, request_id: origin.creation_request_id } };
      }
      const meta = { project_id: input.project_id, recovery_epoch: newId('recovery_epoch') };
      sql.exec(
        `INSERT INTO meta (id, project_id, recovery_epoch, created_by, created_at, creation_request_id, name,
           repository_remote)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?)`,
        meta.project_id,
        meta.recovery_epoch,
        input.created_by,
        nowIso,
        input.request_id,
        input.name ?? null,
        input.repository_remote ?? null,
      );
      sql.exec(
        "INSERT INTO records (id, type, version, created_at, updated_at) VALUES (?, 'project', 1, ?, ?)",
        meta.project_id,
        nowIso,
        nowIso,
      );
      const origin = {
        actor: { kind: 'human', user_id: input.created_by } as const,
        source: 'human_action' as const,
        request_id: input.request_id,
        now: nowIso,
      };
      const events = [
        writeEvent(
          sql,
          meta,
          { type: 'project.created', record: { type: 'project', id: meta.project_id, version: 1 } },
          origin,
        ),
      ];
      // The creator is the first admin, at member version 1. `project.created` names them, and
      // the Directory wrote their index row, at the same version, with the reservation.
      admit(sql, input.created_by, 'admin', nowIso);
      // No window exists before the project does; the receipt is kept as long as one would be.
      writeReceipt(sql, {
        principalKey: creator,
        requestId: input.request_id,
        commandType: 'project.init',
        contentHash: '',
        outcome: 'committed',
        body: {},
        firstSeq: events[0]!.seq,
        lastSeq: events.at(-1)!.seq,
        windowId: null,
        scope: windowScope({ role: 'admin', membership_policy_version: 1 }),
        now: nowIso,
        retainUntil: new Date(now.getTime() + this.#retry.windowMs + this.#retry.graceMs).toISOString(),
      });
      return { meta, events };
    });
    if ('exists' in created) return { ok: false, reason: 'exists', ...created.exists };
    if (created.events !== undefined) this.#afterCommit(created.events);
    return { ok: true, project_id: created.meta.project_id, recovery_epoch: created.meta.recovery_epoch };
  }

  /** The project's name, remote and the caller's role, after a membership check (#20). People only. */
  summary(principal: unknown): ReadResult<ProjectSummaryValue> {
    return this.#withStanding(principal, (sql, acting, standing) => {
      requirePerson(acting);
      const row = sql
        .exec<{ name: string | null; repository_remote: string | null }>(
          'SELECT name, repository_remote FROM meta WHERE id = 1',
        )
        .one();
      return {
        ok: true as const,
        value: {
          project_id: standing.meta.project_id,
          name: row.name ?? UNNAMED.name,
          repository_remote: row.repository_remote ?? UNNAMED.repository_remote,
          role: standing.authority.role,
        },
      };
    });
  }

  /**
   * Starts pairing a device (#21). Needs no credential: the device has none yet, and the Worker
   * rate-limits the route. Writes the request with its codes hashed and returns the codes once.
   * Writes no event, so an unauthenticated caller cannot add to the project's history, and first
   * deletes the requests that expired undecided, so what such callers leave behind stays bounded.
   *
   * `clientHash` stands for the caller's network (see `clientNetwork`). It is kept only while the
   * request is undecided, to stop one client from holding every slot in the project.
   */
  startPairing(input: unknown, clientHash: unknown): ReadResult<StartPairingResponse> {
    if (typeof clientHash !== 'string' || !SHA256_HEX.test(clientHash)) {
      return this.#internalError(new TypeError('malformed client hash'));
    }
    const parsed = StartPairingRequestSchema.safeParse(input);
    if (!parsed.success) return { ok: false, error: protocolError('invalid_payload', { field: 'body' }) };
    const { kind, ...details } = parsed.data;
    const config = this.#pairingConfig;
    return this.#guarded((sql, now) => {
      const nowIso = now.toISOString();
      deleteExpiredRequests(sql, nowIso);
      const pending = sql
        .exec<{ total: number; mine: number }>(
          `SELECT count(*) AS total, count(CASE WHEN client_hash = ? THEN 1 END) AS mine
           FROM pairings WHERE state = 'pending'`,
          clientHash,
        )
        .one();
      if (pending.total >= config.maxPending || pending.mine >= config.maxPendingPerClient) {
        throw new Rejection(protocolError('limit_exceeded'));
      }
      const codes = newPairingCodes(sql);
      const id = newId('pairing');
      const expiresAt = new Date(now.getTime() + config.codeLifetimeMs).toISOString();
      sql.exec(
        "INSERT INTO records (id, type, version, created_at, updated_at) VALUES (?, 'pairing', 1, ?, ?)",
        id,
        nowIso,
        nowIso,
      );
      sql.exec(
        `INSERT INTO pairings (pairing_id, kind, device_code_hash, user_code_hash, details, client_hash, state,
           created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        id,
        kind,
        codes.deviceHash,
        codes.userHash,
        JSON.stringify(details),
        clientHash,
        nowIso,
        expiresAt,
      );
      return {
        ok: true as const,
        value: {
          pairing_id: id,
          device_code: codes.deviceCode,
          user_code: displayUserCode(codes.userCode),
          expires_at: expiresAt,
          interval_seconds: config.pollIntervalSeconds,
        },
      };
    });
  }

  /**
   * What a pending request reported about itself, for a signed-in member about to confirm or
   * deny it (#21). The Worker passes the user code's hash, never the code.
   */
  reviewPairing(principal: unknown, userCodeHash: unknown): ReadResult<PairingReview> {
    if (typeof userCodeHash !== 'string' || !SHA256_HEX.test(userCodeHash))
      return refuseCode('pairing_invalid');
    return this.#withStanding(principal, (sql, acting) => {
      requirePerson(acting);
      const row = sql
        .exec<{
          pairing_id: string;
          kind: PairingKind;
          details: string;
          created_at: string;
          expires_at: string;
          version: number;
        }>(
          `SELECT p.pairing_id, p.kind, p.details, p.created_at, p.expires_at, r.version
           FROM pairings p JOIN records r ON r.id = p.pairing_id
           WHERE p.user_code_hash = ? AND p.state = 'pending' AND p.expires_at > ?`,
          userCodeHash,
          this.#nowIso(),
        )
        .toArray()[0];
      if (row === undefined) throw new Rejection(protocolError('pairing_invalid'));
      // Written by startPairing from the validated request, without its `kind`.
      const details = JSON.parse(row.details) as Omit<StartPairingRequest, 'kind'>;
      return {
        ok: true as const,
        value: {
          pairing_id: row.pairing_id,
          record_version: row.version,
          kind: row.kind,
          machine_label: details.machine_label,
          os: details.os,
          client: details.client,
          adapter_version: details.adapter_version,
          protocol_version: details.protocol_version,
          reported_by: 'adapter' as const,
          checkout: details.checkout ?? null,
          requested_at: row.created_at,
          expires_at: row.expires_at,
        },
      };
    });
  }

  /**
   * The decision on a request, for the device that holds its code (#21). The first poll after
   * it was confirmed creates the credential, stores its hash and returns it; every later poll
   * says `consumed`. The confirming person's standing is checked again here, so removing them or
   * moving a package in between denies the request instead of issuing it.
   */
  pollPairing(deviceCodeHash: unknown): ReadResult<PollPairingResponse> {
    if (typeof deviceCodeHash !== 'string' || !SHA256_HEX.test(deviceCodeHash)) {
      return refuseCode('pairing_invalid');
    }
    const config = this.#pairingConfig;
    let events: EventRecord[] = [];
    const result = this.#guarded((sql, now, meta) => {
      const nowIso = now.toISOString();
      const row = sql
        .exec<{
          pairing_id: string;
          kind: PairingKind;
          state: string;
          expires_at: string;
          decided_by: string | null;
          decision_request_id: string | null;
          package_ids: string | null;
        }>(
          `SELECT pairing_id, kind, state, expires_at, decided_by, decision_request_id, package_ids
           FROM pairings WHERE device_code_hash = ?`,
          deviceCodeHash,
        )
        .toArray()[0];
      if (row === undefined) throw new Rejection(protocolError('pairing_invalid'));
      if (row.state === 'denied') return { ok: true as const, value: { status: 'denied' as const } };
      if (row.state === 'consumed') return { ok: true as const, value: { status: 'consumed' as const } };
      if (row.expires_at <= nowIso) return { ok: true as const, value: { status: 'expired' as const } };
      if (row.state === 'pending') {
        return {
          ok: true as const,
          value: {
            status: 'pending' as const,
            expires_at: row.expires_at,
            interval_seconds: config.pollIntervalSeconds,
          },
        };
      }
      // Confirmed: issue the credential now, or deny if the confirmation no longer holds.
      const userId = row.decided_by!;
      const packageIds = JSON.parse(row.package_ids ?? '[]') as string[];
      const origin = {
        actor: { kind: 'system' } as const,
        source: 'coordinator' as const,
        request_id: row.decision_request_id!,
        now: nowIso,
      };
      const bump = () =>
        sql
          .exec<{ version: number }>(
            'UPDATE records SET version = version + 1, updated_at = ? WHERE id = ? RETURNING version',
            nowIso,
            row.pairing_id,
          )
          .one().version;
      if (!stillEntitled(sql, userId, packageIds)) {
        sql.exec(
          "UPDATE pairings SET state = 'denied', deny_reason = ? WHERE pairing_id = ?",
          CONFIRMATION_LAPSED,
          row.pairing_id,
        );
        events = [
          writeEvent(
            sql,
            meta,
            {
              type: 'pairing.denied',
              record: { type: 'pairing', id: row.pairing_id, version: bump() },
              payload: { kind: row.kind, reason: CONFIRMATION_LAPSED },
            },
            origin,
          ),
        ];
        return { ok: true as const, value: { status: 'denied' as const } };
      }
      const credential = newCredential(row.kind);
      sql.exec(
        "INSERT INTO records (id, type, version, created_at, updated_at) VALUES (?, 'credential', 1, ?, ?)",
        credential.id,
        nowIso,
        nowIso,
      );
      sql.exec(
        `INSERT INTO credentials (credential_id, kind, credential_hash, user_id, package_ids, pairing_id, state,
           created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`,
        credential.id,
        row.kind,
        credential.hash,
        userId,
        JSON.stringify(packageIds),
        row.pairing_id,
        nowIso,
      );
      sql.exec(
        "UPDATE pairings SET state = 'consumed', credential_id = ? WHERE pairing_id = ?",
        credential.id,
        row.pairing_id,
      );
      events = [
        writeEvent(
          sql,
          meta,
          {
            type: 'credential.issued',
            record: { type: 'credential', id: credential.id, version: 1 },
            payload: { kind: row.kind, user_id: userId, package_ids: packageIds, pairing_id: row.pairing_id },
          },
          origin,
        ),
        writeEvent(
          sql,
          meta,
          { type: 'pairing.consumed', record: { type: 'pairing', id: row.pairing_id, version: bump() } },
          origin,
        ),
      ];
      return {
        ok: true as const,
        value: {
          status: 'issued' as const,
          project_id: meta.project_id,
          kind: row.kind,
          credential_id: credential.id,
          credential: credential.token,
          package_ids: packageIds,
        },
      };
    });
    if (result.ok) this.#afterCommit(events);
    return result;
  }

  /**
   * Who an active paired credential belongs to, for the Worker's bearer authentication (#21).
   * Whether its person may still act for its packages is left to its standing, which every request
   * resolves: one who no longer may can still have it revoke itself (#22). The Worker passes the
   * credential's hash, never the credential.
   */
  authenticateCredential(credentialHash: unknown): ReadResult<CredentialIdentity> {
    if (typeof credentialHash !== 'string' || !SHA256_HEX.test(credentialHash)) {
      return refuseCode('unauthenticated');
    }
    return this.#guarded((sql) => {
      const credential = credentialBy(sql, { hash: credentialHash });
      // Told apart from an unknown one, so its holder knows to pair again (#22).
      if (credential?.state === 'revoked') throw new Rejection(protocolError('credential_revoked'));
      if (credential === undefined) throw new Rejection(protocolError('unauthenticated'));
      return {
        ok: true as const,
        value: {
          kind: credential.kind,
          credential_id: credential.credential_id,
          user_id: credential.user_id,
          connection_id: connectionOf(sql, { credential: credential.credential_id })?.connection_id ?? null,
        },
      };
    });
  }

  /**
   * A feature room built from its stored records (#23). Any current member may read it; an
   * unknown feature, or one in another project, is `unknown_reference`. It shows every package in
   * the room, so a device credential, which covers only its own, is refused.
   */
  room(principal: unknown, featureId: unknown): ReadResult<RoomView> {
    if (!isId('feature', featureId)) {
      return { ok: false, error: protocolError('unknown_reference', { field: 'feature_id' }) };
    }
    return this.#withStanding(principal, (sql, acting, standing) => {
      requirePerson(acting);
      const view = roomView(sql, featureId, standing.authority.membership_policy_version, this.#now());
      if (view === undefined)
        throw new Rejection(protocolError('unknown_reference', { field: 'feature_id' }));
      return { ok: true as const, value: view };
    });
  }

  /** Every feature room in the project, for any current member (#23). People only, as for a room. */
  overview(principal: unknown): ReadResult<Overview> {
    return this.#withStanding(principal, (sql, acting, standing) => {
      requirePerson(acting);
      return { ok: true as const, value: overview(sql, standing.meta.project_id) };
    });
  }

  /**
   * Every credential the project has issued, its adapter's last report and its active runs (#24).
   * People only: it covers more than any one credential does.
   */
  connections(principal: unknown): ReadResult<Connections> {
    return this.#withStanding(principal, (sql, acting, standing) => {
      requirePerson(acting);
      return { ok: true as const, value: connections(sql, standing.meta.project_id, this.#now()) };
    });
  }

  /** A run's separate status facts (#25), ended runs included. People only, as for a room. */
  runStatus(principal: unknown, runId: unknown): ReadResult<RunStatus> {
    return this.#withStanding(principal, (sql, acting) => {
      requirePerson(acting);
      const value = isId('run', runId) ? runStatus(sql, runId, this.#now()) : undefined;
      if (value === undefined) throw new Rejection(protocolError('unknown_reference', { field: 'run_id' }));
      return { ok: true as const, value };
    });
  }

  /**
   * The context of the calling run's current generation (#25). Any other run, known or not, is
   * `identity_mismatch`, as it is for a command.
   */
  runContext(principal: unknown, runId: unknown): ReadResult<RunContext> {
    this.#heard(principal);
    return this.#withStanding(principal, (sql, acting, standing) => {
      if (acting.kind !== 'agent_run') throw new Rejection(protocolError('principal_not_allowed'));
      if (standing.authority.run_id !== runId) {
        throw new Rejection(protocolError('identity_mismatch', { field: 'run_id' }));
      }
      const value = runContext(sql, ownRun(sql, standing.authority));
      if (value === undefined) {
        throw new Rejection(protocolError('stale_context_generation', { field: 'context_generation' }));
      }
      return { ok: true as const, value };
    });
  }

  /**
   * What a pending invitation offers, for the person about to accept it. Needs no membership:
   * holding the token is the permission. Shows only the project's name, the role and who invited.
   */
  previewInvitation(tokenHash: unknown): ReadResult<InvitationPreviewValue> {
    if (typeof tokenHash !== 'string' || !SHA256_HEX.test(tokenHash)) return refuseCode('invitation_invalid');
    if (this.#state.status === 'failed') return refuse('project_unavailable');
    if (this.#state.status === 'empty') return refuse('project_not_found');
    try {
      const sql = this.#storage.sql;
      const row = sql
        .exec<{ role: Role; invited_by: string; name: string | null }>(
          `SELECT i.role, i.invited_by, m.name FROM invitations i, meta m
           WHERE i.token_hash = ? AND i.state = 'pending' AND i.expires_at > ?`,
          tokenHash,
          this.#nowIso(),
        )
        .toArray()[0];
      if (row === undefined) return refuseCode('invitation_invalid');
      return {
        ok: true,
        value: { project_name: row.name ?? UNNAMED.name, role: row.role, invited_by: row.invited_by },
      };
    } catch (error) {
      return this.#internalError(error);
    }
  }

  /**
   * Accepts an invitation for a signed-in person, in one transaction: they become a member with
   * the invitation's role, and the invitation is used up. A retry with the same request ID
   * returns the first answer, while they are still a member. A token from another project, or
   * one that has expired, been revoked or been used, is `invitation_invalid`.
   */
  acceptInvitation(principal: unknown, input: unknown): AcceptResult {
    if (!isPrincipal(principal)) return this.#internalError(new TypeError('malformed principal'));
    const { request_id: requestId, token_hash: tokenHash } = (input ?? {}) as Record<string, unknown>;
    if (!isId('request', requestId)) {
      return { ok: false, error: protocolError('invalid_envelope', { field: 'request_id' }) };
    }
    if (typeof tokenHash !== 'string' || !SHA256_HEX.test(tokenHash)) return refuseCode('invitation_invalid');
    if (principal.kind !== 'human') return refuseCode('principal_not_allowed');
    if (this.#state.status === 'failed') return refuse('project_unavailable');
    if (this.#state.status === 'empty') return refuse('project_not_found');
    const user = principal.user_id;
    const key = principalKey(principal);
    const now = this.#now();
    const nowIso = now.toISOString();
    this.#prune(nowIso);
    let refused: ProtocolError | undefined;
    const fail = (code: ErrorCode): never => {
      refused = protocolError(code);
      throw new Rejection(refused);
    };
    try {
      const outcome = this.#storage.transactionSync(() => {
        const sql = this.#storage.sql;
        const meta = loadMeta(sql) ?? fail('project_not_found');
        const earlier = sql
          .exec<{ command_type: string; result: string }>(
            'SELECT command_type, result FROM command_receipts WHERE principal_key = ? AND request_id = ? AND retain_until > ?',
            key,
            requestId,
            nowIso,
          )
          .toArray()[0];
        if (earlier !== undefined) {
          if (earlier.command_type !== 'invitation.accept') fail('request_id_conflict');
          // A retained outcome is returned only to a current member (rule H04).
          const member = activeMember(sql, user) ?? fail('not_a_member');
          return { meta, role: member.role, events: [] as EventRecord[], replayed: true };
        }
        const invitation = sql
          .exec<{ invitation_id: string; role: Role }>(
            `SELECT invitation_id, role FROM invitations
             WHERE token_hash = ? AND state = 'pending' AND expires_at > ?`,
            tokenHash,
            nowIso,
          )
          .toArray()[0];
        if (invitation === undefined) fail('invitation_invalid');
        if (activeMember(sql, user) !== undefined) fail('already_a_member');
        const version = admit(sql, user, invitation!.role, nowIso);
        const policy = raisePolicy(sql);
        sql.exec(
          "UPDATE invitations SET state = 'accepted', accepted_by = ?, settled_at = ? WHERE invitation_id = ?",
          user,
          nowIso,
          invitation!.invitation_id,
        );
        const invitationVersion = sql
          .exec<{ version: number }>(
            'UPDATE records SET version = version + 1, updated_at = ? WHERE id = ? RETURNING version',
            nowIso,
            invitation!.invitation_id,
          )
          .one().version;
        const origin = {
          actor: { kind: 'human', user_id: user } as const,
          source: 'human_action' as const,
          request_id: requestId,
          now: nowIso,
        };
        const events = [
          writeEvent(
            sql,
            meta,
            {
              type: 'member.joined',
              record: { type: 'member', id: user, version },
              payload: { role: invitation!.role, invitation_id: invitation!.invitation_id },
            },
            origin,
          ),
          writeEvent(
            sql,
            meta,
            {
              type: 'invitation.accepted',
              record: { type: 'invitation', id: invitation!.invitation_id, version: invitationVersion },
            },
            origin,
          ),
        ];
        queueIndexUpdate(sql, { user_id: user, membership_version: version, listed: true }, nowIso);
        writeReceipt(sql, {
          principalKey: key,
          requestId,
          commandType: 'invitation.accept',
          contentHash: tokenHash,
          outcome: 'committed',
          body: { role: invitation!.role },
          firstSeq: events[0]!.seq,
          lastSeq: events.at(-1)!.seq,
          windowId: null,
          scope: windowScope({ role: invitation!.role, membership_policy_version: policy }),
          now: nowIso,
          retainUntil: new Date(now.getTime() + this.#retry.windowMs + this.#retry.graceMs).toISOString(),
        });
        return { meta, role: invitation!.role, events, replayed: false };
      });
      this.#afterCommit(outcome.events);
      return {
        ok: true,
        project_id: outcome.meta.project_id,
        role: outcome.role,
        replayed: outcome.replayed,
      };
    } catch (error) {
      if (refused !== undefined) return { ok: false, error: refused };
      return this.#internalError(error);
    }
  }

  /** Issues a command window bound to the caller, its current scope and the recovery epoch. */
  issueCommandWindow(principal: unknown): WindowResult {
    this.#prune();
    this.#heard(principal);
    return this.#withStanding(
      principal,
      (sql, acting, standing) => ({
        ok: true,
        window: issueWindow(sql, {
          principal: acting,
          authority: standing.authority,
          recoveryEpoch: standing.meta.recovery_epoch,
          now: this.#now(),
          config: this.#retry,
        }),
      }),
      'window',
    );
  }

  /**
   * The caller's own receipt for a request: committed, rejected or unknown. Current membership is
   * checked first, so a removed member learns nothing (rule H06, stress E02).
   */
  readReceipt(principal: unknown, requestId: unknown): ReceiptResult {
    if (!isId('request', requestId)) {
      return { ok: false, error: protocolError('invalid_envelope', { field: 'request_id' }) };
    }
    this.#heard(principal);
    return this.#withStanding(principal, (sql, acting, standing) => ({
      ok: true,
      receipt: receiptStatus(sql, {
        principalKey: principalKey(acting),
        requestId,
        scope: windowScope(standing.authority),
        now: this.#nowIso(),
      }),
    }));
  }

  /**
   * Validates the command again (the Worker already did), then runs the mutation path in one
   * transaction. Responds and broadcasts only after that transaction has committed. A refusal
   * that came after the request-ID check is recorded as a rejected receipt, so a retry of the
   * same request gets the same answer.
   */
  applyCommand(principal: unknown, commandText: unknown): ApplyResult {
    if (!isPrincipal(principal)) return this.#internalError(new TypeError('malformed principal'));
    if (this.#state.status === 'failed') return refuse('project_unavailable');
    if (this.#state.status === 'empty') return refuse('project_not_found');
    if (typeof commandText !== 'string') {
      return { ok: false, error: protocolError('invalid_envelope', { field: 'command' }) };
    }
    const validated = validateCommandJson(commandText, { principal: principal.kind });
    if (!validated.ok) return { ok: false, error: validated.error };

    const acting: Principal = principal;
    const options: MutationOptions = { now: this.#nowIso(), retry: this.#retry, progress: {} };
    this.#prune(options.now);
    this.#heard(principal);
    // The refusal is recorded before it leaves the callback, so recognising it does not depend
    // on transactionSync rethrowing the very same exception object.
    let refused: ProtocolError | undefined;
    let outcome;
    try {
      outcome = this.#storage.transactionSync(() => {
        try {
          return runMutation(this.#storage.sql, this.#options.registry, acting, validated.command, options);
        } catch (error) {
          if (error instanceof Rejection) refused = error.error;
          throw error;
        }
      });
    } catch (error) {
      if (refused === undefined) {
        // A bug, not a refusal. The transaction rolled back, so the outcome is known: nothing
        // changed. outcome_unknown is kept for a failed call to this object, where it is not.
        return this.#internalError(error);
      }
      this.#recordRejection(options, refused);
      return { ok: false, error: refused };
    }

    if (outcome.kind === 'replayed') {
      const retained = outcome.retained;
      return retained.outcome === 'committed'
        ? {
            ok: true,
            request_id: outcome.request_id,
            outcome: 'committed',
            events: retained.events,
            result: retained.result,
            replayed: true,
          }
        : { ok: false, error: retained.error, replayed: true };
    }
    this.#afterCommit(outcome.events);
    return {
      ok: true,
      request_id: outcome.request_id,
      outcome: 'committed',
      events: outcome.events.map((event) => ({ seq: event.seq, type: event.type })),
      result: { ...outcome.result, ...outcome.revealed },
      replayed: false,
    };
  }

  #read<T>(principal: unknown, read: (sql: SqlPort, view: View) => T): ReadResult<T> {
    return this.#withStanding(principal, (sql, acting, standing) => {
      const view = viewFor(acting, standing.authority, standing.meta);
      if (view === undefined) throw new Rejection(protocolError('principal_not_allowed'));
      return { ok: true as const, value: read(sql, view) };
    });
  }

  /** Runs a read or window request after the same project and membership checks as a command. */
  #withStanding<T extends { readonly ok: boolean }>(
    principal: unknown,
    body: (sql: SqlPort, acting: Principal, standing: Standing) => T,
    request?: 'window',
  ): T | { readonly ok: false; readonly error: ProtocolError } {
    if (!isPrincipal(principal)) return this.#internalError(new TypeError('malformed principal'));
    if (this.#state.status === 'failed') return refuse('project_unavailable');
    if (this.#state.status === 'empty') return refuse('project_not_found');
    let refused: ProtocolError | undefined;
    try {
      return this.#storage.transactionSync(() => {
        try {
          const sql = this.#storage.sql;
          const meta = loadMeta(sql);
          if (meta === undefined) throw new Rejection(protocolError('project_not_found'));
          const standing = this.#options.registry.authority.resolve(sql, principal, request);
          if (!standing.ok) throw new Rejection(standing.error);
          // An agent acts only through a run the authority port has verified (#24).
          if (principal.kind === 'agent_run' && standing.authority.run_id === undefined) {
            throw new Rejection(protocolError('identity_mismatch', { field: 'agent.run_id' }));
          }
          return body(sql, principal, { meta, authority: standing.authority });
        } catch (error) {
          if (error instanceof Rejection) refused = error.error;
          throw error;
        }
      });
    } catch (error) {
      if (refused !== undefined) return { ok: false, error: refused };
      return this.#internalError(error);
    }
  }

  /**
   * Removes expired receipts and windows in a transaction of its own, so a refused command's
   * rollback can never restore them. A failure here only delays the cleanup.
   */
  #prune(now = this.#nowIso()): void {
    // Only a schema this build understands is ever written: a failed, newer or empty object is
    // left exactly as it is (stress G06, rule H11).
    if (this.#state.status !== 'ready') return;
    try {
      this.#storage.transactionSync(() => pruneExpired(this.#storage.sql, now));
    } catch (failure) {
      this.#report(failure);
    }
  }

  /**
   * An adapter acting as a run sent something, so its connection was heard from now. Only what the
   * adapter sends calls this. An adapter acting for itself names no generation, so it proves
   * nothing about which one is alive. A failure here only shows the connection as older than it is.
   */
  #heard(principal: unknown): void {
    if (this.#state.status !== 'ready' || !isPrincipal(principal) || principal.kind !== 'agent_run') return;
    const { connection_id: id, connection_generation: generation } = principal;
    try {
      this.#storage.transactionSync(() => heardFrom(this.#storage.sql, id, generation, this.#now()));
    } catch (failure) {
      this.#report(failure);
    }
  }

  /** Records a refusal as a rejected receipt, in its own transaction after the rollback. */
  #recordRejection(options: MutationOptions, error: ProtocolError): void {
    const pending = options.progress.receipt;
    if (pending === undefined) return;
    try {
      this.#storage.transactionSync(() => {
        // An expired receipt under the same key can only remain if pruning failed; it no longer
        // counts, so it must not block this one.
        this.#storage.sql.exec(
          'DELETE FROM command_receipts WHERE principal_key = ? AND request_id = ? AND retain_until <= ?',
          pending.principalKey,
          pending.requestId,
          options.now,
        );
        writeReceipt(this.#storage.sql, {
          ...pending,
          outcome: 'rejected',
          body: error,
          firstSeq: null,
          lastSeq: null,
          now: options.now,
        });
      });
    } catch (failure) {
      // The refusal still stands; without its receipt a retry is checked afresh.
      this.#report(failure);
    }
  }

  get #pairingConfig(): PairingConfig {
    return { ...DEFAULT_PAIRING_CONFIG, ...this.#options.pairing };
  }

  /**
   * Runs `body` in one transaction for a request that has no principal yet (pairing). A
   * Rejection becomes the refusal it carries; anything else rolls back and is internal_error.
   */
  #guarded<T extends { readonly ok: boolean }>(
    body: (sql: SqlPort, now: Date, meta: ProjectMeta) => T,
  ): T | { readonly ok: false; readonly error: ProtocolError } {
    if (this.#state.status === 'failed') return refuse('project_unavailable');
    if (this.#state.status === 'empty') return refuse('project_not_found');
    let refused: ProtocolError | undefined;
    try {
      return this.#storage.transactionSync(() => {
        try {
          const sql = this.#storage.sql;
          const meta = loadMeta(sql);
          if (meta === undefined) throw new Rejection(protocolError('project_not_found'));
          return body(sql, this.#now(), meta);
        } catch (error) {
          if (error instanceof Rejection) refused = error.error;
          throw error;
        }
      });
    } catch (error) {
      if (refused !== undefined) return { ok: false, error: refused };
      return this.#internalError(error);
    }
  }

  get #migrations(): readonly Migration[] {
    return this.#options.migrations ?? MIGRATIONS;
  }

  #now(): Date {
    return this.#options.now?.() ?? new Date();
  }

  #nowIso(): string {
    return this.#now().toISOString();
  }

  #report(error: unknown): void {
    const report =
      this.#options.reportError ??
      ((e: unknown) => console.error('coordinator failure', e instanceof Error ? e.name : 'unknown'));
    report(error);
  }

  #internalError(error: unknown): { readonly ok: false; readonly error: ProtocolError } {
    this.#report(error);
    return { ok: false, error: protocolError('internal_error') };
  }

  /**
   * After a commit: close the sockets of anyone it removed, tell web subscribers, send whatever
   * it queued for runs, and set the alarm for any index update it queued.
   */
  #afterCommit(events: readonly EventRecord[]): void {
    for (const event of events) {
      if (event.type === 'member.removed') {
        // Their next command would be refused anyway; this stops what is already streaming.
        this.#subscriptions.close({ user_id: event.record.id }, 'revoked', 'not_a_member');
      }
    }
    this.#broadcast(events);
    if (this.#state.status !== 'ready') return;
    this.#outbox.deliver();
    this.#rearmIndex();
  }

  #broadcast(events: readonly EventRecord[]): void {
    if (events.length === 0) return;
    try {
      this.#options.broadcast?.(events);
    } catch (error) {
      console.error('broadcast after commit failed', error instanceof Error ? error.name : 'unknown');
    }
    // Reads the event log, which is the durable record, so a lost broadcast loses nothing.
    this.#subscriptions.refresh();
  }
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Refuses any principal but a person, for reads that are not limited to a credential's packages. */
function requirePerson(principal: Principal): void {
  if (principal.kind !== 'human') throw new Rejection(protocolError('principal_not_allowed'));
}

function refuseCode(code: ErrorCode): { readonly ok: false; readonly error: ProtocolError } {
  return { ok: false, error: protocolError(code) };
}

function refuse(code: 'project_unavailable' | 'project_not_found'): {
  readonly ok: false;
  readonly error: ProtocolError;
} {
  return { ok: false, error: protocolError(code) };
}
