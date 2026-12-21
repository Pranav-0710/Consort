// The Directory's schema (ADR 0002, issue #19).
//
// A numbered, append-only list of its own, run by the same `applyMigrations` as projects. Unlike
// a project's, every Directory migration must be additive: new tables, new nullable columns, or
// columns with defaults. Each records in `meta.min_reader_version` the oldest build that can
// still read and write the result, and an older build than that refuses to serve. An additive
// migration leaves it unchanged, so rolling the Worker back keeps sign-in working. A migration
// that cannot be additive raises it, and its pull request must say that rolling back past it
// disables sign-in until rolled forward.
//
// Times are integer milliseconds since the epoch. `account_deletions` arrives with #73.
import { first, tableExists, type SqlPort } from '../db/sql.js';
import type { Migration } from '../db/migrations.js';

export const DIRECTORY_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'directory_base',
    statements: [
      `CREATE TABLE meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        min_reader_version INTEGER NOT NULL CHECK (min_reader_version >= 1),
        max_session_epoch INTEGER NOT NULL DEFAULT 0 CHECK (max_session_epoch >= 0)
      )`,
      'INSERT INTO meta (id, min_reader_version) VALUES (1, 1)',
      // `user_id` is derived from `github_id` with USER_ID_KEY, never random (see auth/crypto.ts).
      // `login` is display data, refreshed at each sign-in, and deliberately not unique.
      `CREATE TABLE users (
        user_id TEXT PRIMARY KEY,
        github_id INTEGER NOT NULL UNIQUE,
        login TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('active', 'deleting')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      // The cookie is stored only as a SHA-256 hash. `session_id` is random and not secret: it
      // tags the session's sockets in projects (#13). Rows are revoked, never deleted, by logout.
      `CREATE TABLE sessions (
        session_hash TEXT PRIMARY KEY,
        session_id TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL REFERENCES users (user_id),
        epoch INTEGER NOT NULL CHECK (epoch >= 1),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        revoked_reason TEXT CHECK (revoked_reason IN ('logout', 'sign_out_everywhere'))
      )`,
      'CREATE INDEX sessions_by_user ON sessions (user_id)',
      // Every project a session has opened a socket on, written before the socket opens.
      `CREATE TABLE session_projects (
        session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, project_id)
      )`,
      // Socket closures still to deliver, each until its session expires (src/directory/closer.ts).
      `CREATE TABLE socket_closes (
        session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        next_attempt_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, project_id)
      )`,
      'CREATE INDEX socket_closes_by_due ON socket_closes (next_attempt_at)',
      // Progress of closing every web socket after an epoch raise.
      `CREATE TABLE epoch_closes (
        epoch INTEGER PRIMARY KEY,
        next_project_id TEXT NOT NULL DEFAULT ''
      )`,
      // OAuth states already used. Live states are held only in the browser's signed cookie.
      `CREATE TABLE consumed_oauth_states (
        state_hash TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      )`,
      'CREATE INDEX consumed_oauth_states_by_expiry ON consumed_oauth_states (expires_at)',
      // Every project that exists. Written by project creation (#20); rows are never removed.
      `CREATE TABLE projects (
        project_id TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (
          state IN ('creating', 'active', 'disabled', 'deleted', 'quarantined', 'superseded')
        ),
        request_key TEXT NOT NULL UNIQUE,
        request_id TEXT NOT NULL,
        created_by TEXT,
        content_hash TEXT NOT NULL,
        creation_payload TEXT,
        superseded_by TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      // Which projects to offer a person. A hint only: no code reads it to decide access.
      `CREATE TABLE project_index (
        user_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        membership_version INTEGER NOT NULL CHECK (membership_version >= 0),
        PRIMARY KEY (user_id, project_id)
      )`,
    ],
  },
  {
    version: 2,
    name: 'project_epoch_closes',
    statements: [
      // Projects the epoch walk has reached whose web sockets are not confirmed closed. The walk
      // moves past a project once its row is here, so one that keeps failing holds up no other.
      // `expires_at` is when the last session from an older epoch runs out.
      `CREATE TABLE project_epoch_closes (
        project_id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        next_attempt_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      )`,
      'CREATE INDEX project_epoch_closes_by_due ON project_epoch_closes (next_attempt_at)',
      // The walk pages through this table by project.
      'CREATE INDEX session_projects_by_project ON session_projects (project_id)',
      // When the epoch was raised, which bounds how long its closures matter.
      'ALTER TABLE epoch_closes ADD COLUMN raised_at INTEGER NOT NULL DEFAULT 0',
    ],
  },
  {
    version: 3,
    name: 'project_creation',
    statements: [
      // A removed member's row stays, unlisted, so a late update older than the removal can't
      // list the project again (ADR 0002, "The project index is a hint").
      'ALTER TABLE project_index ADD COLUMN listed INTEGER NOT NULL DEFAULT 1',
      // When the alarm next tries to finish a project still `creating` (ADR 0002, "Project states").
      'ALTER TABLE projects ADD COLUMN next_finish_at INTEGER',
      "CREATE INDEX projects_creating ON projects (next_finish_at) WHERE state = 'creating'",
    ],
  },
];

/** The schema version this build knows. */
export const DIRECTORY_VERSION = DIRECTORY_MIGRATIONS.length;

/** A newer schema is served while this build is at least its `min_reader_version`. */
export function directoryReadsNewer(sql: SqlPort, known: number): boolean {
  if (!tableExists(sql, 'meta')) return false;
  const row = first(sql.exec<{ v: number }>('SELECT min_reader_version AS v FROM meta WHERE id = 1'));
  return row !== undefined && row.v <= known;
}
