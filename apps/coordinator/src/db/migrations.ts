// Ordered schema migrations (issue #10, stress G06).
//
// Each migration runs in its own transaction together with the row that records it in
// `schema_migrations`, so a failure leaves the schema exactly at the previous version. The
// coordinator refuses every request while any migration is pending or failed, and also when
// storage was written by a newer build than this one (a downgrade): it never serves a schema it
// does not understand. Each later issue appends its own numbered migration; released migrations
// are never edited, renamed or reordered.
//
// A failed state lasts for the life of the object instance: a transient failure keeps the project
// unavailable until the object restarts, which then retries the pending migration.
import { first, tableExists, type SqlPort, type StoragePort } from './sql.js';

export interface Migration {
  readonly version: number;
  readonly name: string;
  /** Run one at a time, in order. One statement each: no `;`-joined batches. */
  readonly statements: readonly string[];
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'base',
    statements: [
      // The project itself: one row, written only by init (rule H11).
      `CREATE TABLE meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        project_id TEXT NOT NULL,
        recovery_epoch TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      // Every record in this project with its current version. References are resolved and
      // record versions compared against this table (stress A01, E01). Record-specific tables
      // arrive with the issues that own them.
      `CREATE TABLE records (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        version INTEGER NOT NULL CHECK (version >= 1),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      // The ordered event log. `seq` is the rowid, so it is its own index, and AUTOINCREMENT
      // means a sequence number is never reused after older events are compacted.
      `CREATE TABLE events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        recovery_epoch TEXT NOT NULL,
        type TEXT NOT NULL,
        record_type TEXT NOT NULL,
        record_id TEXT NOT NULL,
        record_version INTEGER NOT NULL,
        actor TEXT NOT NULL,
        source TEXT NOT NULL,
        causal_request_id TEXT NOT NULL,
        server_time TEXT NOT NULL,
        payload TEXT NOT NULL
      )`,
      // Delivery intent, written in the same transaction as its event (rule H05, stress C03).
      `CREATE TABLE outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_seq INTEGER NOT NULL REFERENCES events (seq),
        state TEXT NOT NULL CHECK (state IN ('pending', 'delivered', 'dead')),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      'CREATE INDEX outbox_by_state_next_attempt ON outbox (state, next_attempt_at)',
      // Server-issued retry permits (rule H04). Issued and checked by #11.
      `CREATE TABLE command_windows (
        id TEXT PRIMARY KEY,
        principal_key TEXT NOT NULL,
        scope TEXT NOT NULL,
        recovery_epoch TEXT NOT NULL,
        issued_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`,
      'CREATE INDEX command_windows_by_principal ON command_windows (principal_key, expires_at)',
      // One receipt per committed command, keyed by who sent it (invariant 5).
      `CREATE TABLE command_receipts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        principal_key TEXT NOT NULL,
        request_id TEXT NOT NULL,
        command_type TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('committed', 'rejected')),
        result TEXT NOT NULL,
        first_seq INTEGER,
        last_seq INTEGER,
        -- Null only for project creation, which happens before any window can exist.
        command_window_id TEXT,
        created_at TEXT NOT NULL
      )`,
      'CREATE UNIQUE INDEX command_receipts_by_principal_request ON command_receipts (principal_key, request_id)',
    ],
  },
  {
    version: 2,
    name: 'receipt_retention',
    statements: [
      // Each receipt is kept until its window expires plus a grace period (#11, rule H04), and
      // records the scope its window held, so reading it later is checked against that scope.
      "ALTER TABLE command_receipts ADD COLUMN retain_until TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE command_receipts ADD COLUMN scope TEXT NOT NULL DEFAULT 'scope:member'",
      // Receipts written before this migration get the default retention from their creation
      // time (15-minute window plus a day of grace), in toISOString's format so comparisons hold.
      // A row whose creation time cannot be read keeps '' and counts as expired.
      `UPDATE command_receipts
         SET retain_until = coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+15 minutes', '+1 day'), '')
       WHERE retain_until = ''`,
      'CREATE INDEX command_receipts_by_retention ON command_receipts (retain_until)',
    ],
  },
  {
    version: 3,
    name: 'run_outbox',
    statements: [
      // The base outbox held one untargeted row per event, and nothing ever delivered it. Web
      // clients follow the event log by cursor (#13); the outbox exists for agent runs, whose
      // receipt must be durable (#12). Its old rows named no recipient, so they are dropped:
      // every event they pointed at stays in the log.
      'DROP TABLE outbox',
      // One row per inbox item addressed to a run, written in the same transaction as the change
      // that caused it (rule H05). `seq` is the item's position in that run's inbox. Rows are
      // never deleted by delivery: they end acked, stalled or cancelled.
      `CREATE TABLE outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL CHECK (seq >= 1),
        item_id TEXT NOT NULL UNIQUE,
        scope TEXT NOT NULL,
        item TEXT NOT NULL,
        recovery_epoch TEXT NOT NULL,
        causal_request_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'sent', 'acked', 'stalled', 'cancelled')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        next_attempt_at TEXT NOT NULL,
        last_sent_at TEXT,
        -- When the row first stalled. Kept when a new connection revives it, so a stall is
        -- reported once however often the run reconnects.
        stalled_at TEXT,
        settled_at TEXT,
        cancel_reason TEXT,
        created_at TEXT NOT NULL
      )`,
      'CREATE UNIQUE INDEX outbox_by_run_seq ON outbox (run_id, seq)',
      'CREATE INDEX outbox_by_run_state_due ON outbox (run_id, state, next_attempt_at)',
      // The last inbox position issued to each run, so a position is never reused, even after
      // settled rows are pruned by the retention policy (#73). `resync_since` is set when the
      // run's outbox filled: no items are queued for it until it has taken a snapshot (#13).
      // `last_dropped_seq` is the event behind the newest item not queued, which that snapshot
      // must cover.
      `CREATE TABLE outbox_positions (
        run_id TEXT PRIMARY KEY,
        last_seq INTEGER NOT NULL CHECK (last_seq >= 0),
        resync_since TEXT,
        dropped INTEGER NOT NULL DEFAULT 0 CHECK (dropped >= 0),
        last_dropped_seq INTEGER
      )`,
    ],
  },
  {
    version: 4,
    name: 'replay',
    statements: [
      // One row (#13). `cursor_key` signs this project's cursors and is created on first use.
      // `retention_floor` is the oldest event still kept.
      `CREATE TABLE replay_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        cursor_key TEXT,
        retention_floor INTEGER NOT NULL DEFAULT 1 CHECK (retention_floor >= 1)
      )`,
      'INSERT INTO replay_state (id) VALUES (1)',
      // Each run's latest connection generation. A new connection fences the older ones (H07).
      `CREATE TABLE run_connections (
        run_id TEXT PRIMARY KEY,
        generation INTEGER NOT NULL CHECK (generation >= 1)
      )`,
    ],
  },
  {
    version: 5,
    name: 'web_sessions',
    statements: [
      // Sessions and credentials that ended before they expired (#19, ADR 0002). An upgrade
      // naming one is refused. Times here are integer milliseconds, as the Directory sends them.
      // A row is removed once `until` passes, when the session could no longer authenticate.
      `CREATE TABLE revoked_credentials (
        credential TEXT PRIMARY KEY,
        until INTEGER NOT NULL
      )`,
      'CREATE INDEX revoked_credentials_by_until ON revoked_credentials (until)',
      // One row. An upgrade from a session older than this epoch is refused. Never lowered.
      `CREATE TABLE web_sessions (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        min_web_epoch INTEGER NOT NULL DEFAULT 0 CHECK (min_web_epoch >= 0)
      )`,
      'INSERT INTO web_sessions (id) VALUES (1)',
    ],
  },
  {
    version: 6,
    name: 'membership',
    statements: [
      // Raised by every membership change (#20). Commands that name it are refused once it moves.
      'ALTER TABLE meta ADD COLUMN membership_policy_version INTEGER NOT NULL DEFAULT 1',
      // What creation was asked for, so a retry can be told from another request (ADR 0002).
      'ALTER TABLE meta ADD COLUMN creation_request_id TEXT',
      `UPDATE meta SET creation_request_id = (
        SELECT causal_request_id FROM events WHERE type = 'project.created' ORDER BY seq LIMIT 1
      )`,
      'ALTER TABLE meta ADD COLUMN name TEXT',
      'ALTER TABLE meta ADD COLUMN repository_remote TEXT',
      // Current members. A removed member's row stays, so a later invitation re-admits them with
      // a higher member version. The version itself is the `member` record's, in `records`.
      `CREATE TABLE members (
        user_id TEXT PRIMARY KEY,
        role TEXT NOT NULL CHECK (role IN ('reader', 'contributor', 'admin')),
        state TEXT NOT NULL CHECK (state IN ('active', 'removed')),
        joined_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      // Projects created before this migration were never deployed. Their creator becomes the
      // admin, as init now makes them.
      `INSERT INTO members (user_id, role, state, joined_at, updated_at)
        SELECT created_by, 'admin', 'active', created_at, created_at FROM meta`,
      `INSERT OR IGNORE INTO records (id, type, version, created_at, updated_at)
        SELECT created_by, 'member', 1, created_at, created_at FROM meta`,
      // Invitations. The token is shown once, when created, and only its SHA-256 is kept.
      `CREATE TABLE invitations (
        invitation_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL CHECK (role IN ('reader', 'contributor', 'admin')),
        note TEXT,
        invited_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'accepted', 'revoked')),
        accepted_by TEXT,
        settled_at TEXT
      )`,
      // Changes still to deliver to the Directory's project index, a hint for listing projects
      // (ADR 0002). Written in the same transaction as the change. Only the newest per user is
      // kept: the Directory ignores anything older than what it holds.
      `CREATE TABLE index_updates (
        user_id TEXT PRIMARY KEY,
        membership_version INTEGER NOT NULL CHECK (membership_version >= 1),
        listed INTEGER NOT NULL CHECK (listed IN (0, 1)),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        next_attempt_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    ],
  },
  {
    version: 7,
    name: 'rooms',
    statements: [
      // Feature rooms (#23). `criteria` is a JSON list of {id, text}. A room holds no copy of
      // its packages' scope: the room view reads the packages and their agreements.
      `CREATE TABLE features (
        feature_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        criteria TEXT NOT NULL,
        responsible_owner TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      // Work packages. `owner_version` is raised by every ownership change (rule H03, #45). Each
      // package has exactly one agreement, whose `records` version is its current revision.
      `CREATE TABLE packages (
        package_id TEXT PRIMARY KEY,
        feature_id TEXT NOT NULL REFERENCES features (feature_id),
        title TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        owner_version INTEGER NOT NULL CHECK (owner_version >= 1),
        agreement_id TEXT NOT NULL UNIQUE,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      'CREATE INDEX packages_by_feature ON packages (feature_id, created_at)',
      // Every revision of every agreement. Only ever inserted: no code updates or deletes a row,
      // and the primary key stops an insert from overwriting one. Reverting is a new revision.
      // The list columns are JSON.
      `CREATE TABLE agreement_revisions (
        agreement_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        goal TEXT NOT NULL,
        requirements TEXT NOT NULL,
        exclusions TEXT NOT NULL,
        acceptance_criteria TEXT NOT NULL,
        contract_versions TEXT NOT NULL,
        reason TEXT,
        revised_by TEXT NOT NULL,
        revised_at TEXT NOT NULL,
        PRIMARY KEY (agreement_id, revision)
      )`,
      // Every requirement and criterion key an agreement has ever used, so a dropped key is never
      // issued or accepted again.
      `CREATE TABLE agreement_keys (
        agreement_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('requirement', 'criterion')),
        key TEXT NOT NULL,
        first_revision INTEGER NOT NULL,
        PRIMARY KEY (agreement_id, kind, key)
      )`,
    ],
  },
  {
    version: 8,
    name: 'pairings',
    statements: [
      // Device-code pairing requests (#21). Codes are kept only as SHA-256 hashes. `details` is
      // the JSON the adapter reported: machine label, OS, client, versions and checkout.
      // `package_ids` (JSON) and the decision columns are set when someone confirms or denies.
      // `client_hash` stands for the network the request came from. It bounds how many undecided
      // requests one client holds, and is cleared by the decision.
      `CREATE TABLE pairings (
        pairing_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('adapter', 'evidence_collector')),
        device_code_hash TEXT NOT NULL UNIQUE,
        user_code_hash TEXT NOT NULL UNIQUE,
        details TEXT NOT NULL,
        client_hash TEXT,
        state TEXT NOT NULL CHECK (state IN ('pending', 'confirmed', 'denied', 'consumed')),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        decided_by TEXT,
        decided_at TEXT,
        decision_request_id TEXT,
        deny_reason TEXT,
        package_ids TEXT,
        credential_id TEXT
      )`,
      'CREATE INDEX pairings_by_state ON pairings (state, expires_at)',
      // Platform credentials issued by pairing, stored only as SHA-256 hashes. An adapter's ID is
      // `cred_`, a collector's `col_`. `user_id` is the person who confirmed it; a collector is
      // bound to them and to no run. Revocation (#22) keeps the row.
      `CREATE TABLE credentials (
        credential_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('adapter', 'evidence_collector')),
        credential_hash TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL,
        package_ids TEXT NOT NULL,
        pairing_id TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL CHECK (state IN ('active', 'revoked')),
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        revoked_reason TEXT
      )`,
      'CREATE INDEX credentials_by_user ON credentials (user_id, state)',
    ],
  },
  {
    version: 9,
    name: 'runs',
    statements: [
      // Each adapter credential has one connection (#24). `generation` rises with every
      // `connection.open`, and an older generation can no longer act (rule H07). Everything the
      // adapter reported about itself is stored as reported; `capabilities` is JSON.
      // `last_seen_at` is the last request or frame from the current generation.
      `CREATE TABLE connections (
        connection_id TEXT PRIMARY KEY,
        credential_id TEXT NOT NULL UNIQUE REFERENCES credentials (credential_id),
        generation INTEGER NOT NULL CHECK (generation >= 1),
        client_name TEXT NOT NULL,
        client_version TEXT NOT NULL,
        adapter_version TEXT NOT NULL,
        protocol_major INTEGER NOT NULL,
        protocol_minor INTEGER NOT NULL,
        session_origin TEXT NOT NULL,
        capabilities TEXT NOT NULL,
        opened_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      )`,
      // One execution attempt each, bound for good to a credential, its person and one package.
      // A row is never deleted: a run that ends keeps its history. `checkout_id` is the current
      // checkout. `context_generation` is 0 until the first context.begin (#25).
      // `changed_since_ack` is set when the branch or worktree changes; the next acknowledgement
      // clears it (#25). `client_session` is the client's own session ID, as observed.
      `CREATE TABLE runs (
        run_id TEXT PRIMARY KEY,
        credential_id TEXT NOT NULL REFERENCES credentials (credential_id),
        user_id TEXT NOT NULL,
        package_id TEXT NOT NULL,
        checkout_id TEXT NOT NULL,
        context_generation INTEGER NOT NULL DEFAULT 0 CHECK (context_generation >= 0),
        changed_since_ack INTEGER NOT NULL DEFAULT 0 CHECK (changed_since_ack IN (0, 1)),
        client_session TEXT,
        state TEXT NOT NULL CHECK (state IN ('active', 'detached', 'replaced')),
        registered_at TEXT NOT NULL,
        ended_at TEXT,
        ended_reason TEXT,
        replaced_by TEXT
      )`,
      // A package has at most one active run: registering another replaces it.
      "CREATE UNIQUE INDEX runs_active_by_package ON runs (package_id) WHERE state = 'active'",
      'CREATE INDEX runs_by_credential ON runs (credential_id, state)',
      // Checkouts as the adapter reported them. A new branch or worktree is a new row, so what an
      // earlier acknowledgement was based on stays readable.
      `CREATE TABLE checkouts (
        checkout_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        repository TEXT NOT NULL,
        worktree TEXT NOT NULL,
        branch TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        dirty INTEGER NOT NULL CHECK (dirty IN (0, 1)),
        recorded_at TEXT NOT NULL,
        reported_at TEXT NOT NULL
      )`,
      'CREATE INDEX checkouts_by_run ON checkouts (run_id)',
      // Counted a generation per run each time a socket opened (#13). The connection's own
      // generation replaces it.
      'DROP TABLE run_connections',
    ],
  },
  {
    version: 10,
    name: 'context',
    statements: [
      // Whether the run's current context generation is known to continue the same client session
      // (#25, rule H07). Earlier generations are in the event log.
      `ALTER TABLE runs ADD COLUMN context_continuity TEXT NOT NULL DEFAULT 'unconfirmed'
        CHECK (context_continuity IN ('confirmed', 'unconfirmed'))`,
      // What an adapter reported delivering. `subject` is an inbox item's ID or a context bundle's
      // digest. The key keeps a repeated report from counting twice (stress C04).
      `CREATE TABLE delivery_observations (
        run_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('adapter_received', 'context_supplied')),
        context_generation INTEGER NOT NULL CHECK (context_generation >= 0),
        checkpoint TEXT,
        observed_at TEXT NOT NULL,
        PRIMARY KEY (run_id, subject, kind, context_generation)
      )`,
      // What agents themselves acknowledged, with the checkout they were in. Only ever inserted, by
      // `acknowledgement.record` alone (invariant 6). `contract_versions` is JSON.
      `CREATE TABLE acknowledgements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        context_generation INTEGER NOT NULL CHECK (context_generation >= 1),
        checkout_id TEXT NOT NULL,
        agreement_version INTEGER NOT NULL,
        contract_versions TEXT NOT NULL,
        bundle_digest TEXT NOT NULL,
        concerns TEXT,
        acknowledged_at TEXT NOT NULL
      )`,
      'CREATE INDEX acknowledgements_by_run ON acknowledgements (run_id, id)',
    ],
  },
];

export type MigrationState =
  | { readonly status: 'empty' }
  | { readonly status: 'ready'; readonly version: number; readonly applied: readonly number[] }
  | { readonly status: 'failed'; readonly version: number; readonly reason: string };

/** The highest recorded migration, or 0 when storage has never been migrated. */
export function schemaVersion(sql: SqlPort): number {
  if (!tableExists(sql, 'schema_migrations')) return 0;
  return first(sql.exec<{ v: number | null }>('SELECT max(version) AS v FROM schema_migrations'))?.v ?? 0;
}

/**
 * Applies every pending migration in order. Returns `failed` instead of throwing, with the
 * schema left at the last migration that committed.
 */
export interface MigrationOptions {
  /**
   * Whether this build can still serve a schema newer than it knows. Projects never can. The
   * Directory can when its stored `min_reader_version` is at most this build's version, because
   * its migrations are additive (ADR 0002, "Migrations").
   */
  readonly readsNewer?: (sql: SqlPort, known: number) => boolean;
}

export function applyMigrations(
  storage: StoragePort,
  migrations: readonly Migration[] = MIGRATIONS,
  now: () => string = () => new Date().toISOString(),
  options: MigrationOptions = {},
): MigrationState {
  const problem = checkList(migrations);
  if (problem !== undefined)
    return { status: 'failed', version: schemaVersion(storage.sql), reason: problem };
  const known = migrations.length;
  let version = schemaVersion(storage.sql);
  // A released migration that was renamed or reordered means this build and the stored schema
  // disagree about history: refuse rather than guess.
  if (version > 0) {
    const stored = storage.sql
      .exec<{ version: number; name: string }>(
        'SELECT version, name FROM schema_migrations WHERE version <= ? ORDER BY version',
        known,
      )
      .toArray();
    const mismatch = stored.find((row) => migrations[row.version - 1]?.name !== row.name);
    if (mismatch !== undefined) {
      return {
        status: 'failed',
        version,
        reason: `stored migration ${mismatch.version} does not match this build`,
      };
    }
  }
  if (version > known) {
    if (options.readsNewer?.(storage.sql, known) === true) return { status: 'ready', version, applied: [] };
    return {
      status: 'failed',
      version,
      reason: `storage is at schema ${version}, this build knows ${known}`,
    };
  }
  const applied: number[] = [];
  for (const migration of migrations) {
    if (migration.version <= version) continue;
    try {
      storage.transactionSync(() => {
        storage.sql.exec(
          `CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at TEXT NOT NULL
          )`,
        );
        for (const statement of migration.statements) storage.sql.exec(statement);
        storage.sql.exec(
          'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          migration.version,
          migration.name,
          now(),
        );
      });
    } catch (error) {
      return {
        status: 'failed',
        version,
        reason: `migration ${migration.version} (${migration.name}) failed: ${describe(error)}`,
      };
    }
    version = migration.version;
    applied.push(migration.version);
  }
  return { status: 'ready', version, applied };
}

/** Versions must run 1, 2, 3 … in order, and each statement must be a single statement. */
function checkList(migrations: readonly Migration[]): string | undefined {
  for (const [index, migration] of migrations.entries()) {
    if (migration.version !== index + 1) return `migration list is not numbered 1..n at ${migration.name}`;
    // The Durable Object API would run every statement in a ';'-joined batch; one per entry
    // keeps each one visible and keeps local tests and production behaving the same.
    if (migration.statements.some((statement) => statement.includes(';'))) {
      return `migration ${migration.version} joins statements with ';'`;
    }
  }
  return undefined;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}
