// The Directory: GitHub users, web sessions, used OAuth states and the project index hint
// (ADR 0002, issue #19). One instance, named `directory`, holds them for every project.
//
// Like CoordinatorCore, every method is synchronous and runs its checks and writes in one
// transaction, so no other request interleaves with them. Web Crypto is asynchronous, so the
// Worker does all hashing and key derivation and passes only the results: this object never sees
// a cookie, an OAuth state or a GitHub token, only their SHA-256 hashes. It is not an authority on
// membership: the index it returns is a hint for listing, and every project request still goes to
// that project's coordinator, which checks membership itself.
//
// Session epoch: every call from the Worker carries the Worker's `SESSION_EPOCH`. A higher epoch
// than any seen is recorded, which ends every session created under an older one. A lower epoch
// is refused outright, so rolling back to a Worker that captured an older epoch can't revive
// sessions that a raise ended (ADR 0002, "Session epoch").
import { canonicalPayloadHash, CreateProjectRequestSchema, isId } from '@consort/protocol';

import { applyMigrations, type MigrationState } from '../db/migrations.js';
import { first, type StoragePort } from '../db/sql.js';
import { newId } from '../mutations/ids.js';
import { NO_ALARM, type AlarmPort } from '../outbox/ports.js';
import type { WebClosure } from '../ws/sessions.js';

import { DIRECTORY_MIGRATIONS, directoryReadsNewer } from './schema.js';

/** A session lasts at most this long from sign-in, and is never extended. */
export const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
/** How many projects one session may open sockets on (ADR 0002, `session_projects`). */
export const MAX_SESSION_PROJECTS = 200;
/** How long a used OAuth state is remembered: the state cookie's own lifetime. */
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

/** A project still `creating` this long after it was reserved is finished by the alarm. */
export const CREATION_FINISH_AFTER_MS = 60 * 60 * 1000;
/** The wait before the alarm tries again to finish a creation. */
export const CREATION_RETRY_MS = 15 * 60 * 1000;
/** How many index updates one call may carry, and how many projects a list returns. */
export const MAX_INDEX_UPDATES = 50;
export const MAX_LISTED_PROJECTS = 200;

/** The wait after a closure's first failed attempt. It doubles each time, up to the maximum. */
export const CLOSE_RETRY_MS = 5_000;
export const CLOSE_RETRY_MAX_MS = 15 * 60 * 1000;

const USER_ID = /^usr_[0-9a-f]{32}$/;
const SESSION_ID = /^[A-Za-z0-9_-]{22}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
// GitHub logins are letters, digits and hyphens; managed accounts add an underscore suffix.
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export type DirectoryRefusal =
  /** The session is missing, expired, revoked or from an older epoch. */
  | 'unauthenticated'
  /** The Worker's epoch is lower than one already seen: refuse everything until redeployed. */
  | 'epoch_behind'
  /** The Worker passed a value of the wrong form. A bug, never a user error. */
  | 'invalid_input'
  /** The schema could not be brought up to date, or is newer than this build can read. */
  | 'unavailable'
  /** This OAuth state was already used. */
  | 'state_reused'
  /** The account is being deleted (#73), so it cannot sign in. */
  | 'account_deleting'
  /** The session has opened sockets on too many projects. */
  | 'limit_exceeded'
  /** This creation request ID was used before with a different name or remote. */
  | 'request_id_conflict'
  /** The project this creation request reserved is disabled, deleted, quarantined or superseded. */
  | 'project_closed';

export type DirectoryResult<T extends object = object> =
  ({ readonly ok: true } & T) | { readonly ok: false; readonly code: DirectoryRefusal };

export interface DirectoryUser {
  readonly user_id: string;
  readonly login: string;
}

/** An authenticated session, as the Worker needs it. */
export interface SessionInfo {
  readonly user_id: string;
  readonly session_id: string;
  readonly expires_at: number;
  readonly epoch: number;
}

export interface SignInInput {
  readonly epoch: number;
  readonly user_id: string;
  readonly github_id: number;
  readonly login: string;
  readonly session_hash: string;
  readonly session_id: string;
}

export interface SessionInput {
  readonly epoch: number;
  readonly session_hash: string;
}

/** A closure to deliver to one project, already counted as attempted. */
export interface CloseJob {
  readonly project_id: string;
  readonly closure: WebClosure;
  /** Attempts so far, this one included. */
  readonly attempt: number;
  /** When the logout or epoch raise behind it happened. */
  readonly queued_at: number;
}

/** What a project is created with, and what the alarm passes to `init` to finish it. */
export interface ProjectPayload {
  readonly name: string;
  readonly repository_remote: string;
}

export interface ReserveInput {
  readonly epoch: number;
  readonly user_id: string;
  readonly request_id: string;
  readonly payload: ProjectPayload;
}

export type ProjectState = 'creating' | 'active' | 'disabled' | 'deleted' | 'quarantined' | 'superseded';

/** What the project's `init` answered, as the Directory applies it (ADR 0002). */
export type InitAnswer =
  | { readonly kind: 'created' }
  | { readonly kind: 'exists'; readonly created_by: string; readonly request_id: string | null }
  | { readonly kind: 'deleted' };

/** A creation the alarm finishes, already rescheduled in case this attempt fails too. */
export interface CreationJob {
  readonly project_id: string;
  readonly created_by: string;
  readonly request_id: string;
  readonly payload: ProjectPayload;
}

export interface IndexUpdateInput {
  readonly project_id: string;
  readonly updates: readonly {
    readonly user_id: string;
    readonly membership_version: number;
    readonly listed: boolean;
  }[];
}

export interface DirectoryOptions {
  readonly now?: () => number;
  readonly alarm?: AlarmPort;
}

type Refused = { readonly ok: false; readonly code: DirectoryRefusal };

const refuse = (code: DirectoryRefusal): Refused => ({ ok: false, code });

interface SessionRow {
  readonly user_id: string;
  readonly session_id: string;
  readonly epoch: number;
  readonly expires_at: number;
  readonly revoked_at: number | null;
  [key: string]: string | number | null;
}

export class DirectoryCore {
  readonly #storage: StoragePort;
  readonly #now: () => number;
  readonly #alarm: AlarmPort;
  #state: MigrationState = { status: 'empty' };
  /** The alarm time this instance last set, so writes that need an earlier one can tell. */
  #alarmAt: number | undefined;

  constructor(storage: StoragePort, options: DirectoryOptions = {}) {
    this.#storage = storage;
    this.#now = options.now ?? Date.now;
    this.#alarm = options.alarm ?? NO_ALARM;
  }

  /** Brings the schema up to date. Called once, before any request is served. */
  start(): MigrationState {
    this.#state = applyMigrations(
      this.#storage,
      DIRECTORY_MIGRATIONS,
      () => new Date(this.#now()).toISOString(),
      { readsNewer: directoryReadsNewer },
    );
    if (this.#state.status === 'ready') this.#reschedule();
    return this.#state;
  }

  get state(): MigrationState {
    return this.#state;
  }

  /**
   * Marks an OAuth state as used. Of two callbacks racing with one state, exactly one inserts;
   * the other gets `state_reused`. Called before the Worker exchanges the code with GitHub.
   */
  consumeOAuthState(input: { epoch: number; state_hash: string }): DirectoryResult {
    if (!SHA256_HEX.test(input.state_hash)) return refuse('invalid_input');
    return this.#transaction(input.epoch, () => {
      const expiresAt = this.#now() + OAUTH_STATE_TTL_MS;
      const inserted = this.#storage.sql.exec(
        'INSERT INTO consumed_oauth_states (state_hash, expires_at) VALUES (?, ?) ON CONFLICT DO NOTHING',
        input.state_hash,
        expiresAt,
      ).rowsWritten;
      if (inserted === 0) return refuse('state_reused');
      this.#wake(expiresAt);
      return { ok: true };
    });
  }

  /**
   * Records the user, keyed by GitHub's numeric ID, and creates a session for them. The login is
   * refreshed: it is display data, and another account may hold an old one. The session's expiry is
   * set here, from the clock that later checks it, so the Worker's clock need not agree.
   */
  signIn(input: SignInInput): DirectoryResult<{ user: DirectoryUser }> {
    const now = this.#now();
    if (
      !USER_ID.test(input.user_id) ||
      !Number.isSafeInteger(input.github_id) ||
      input.github_id < 1 ||
      !LOGIN.test(input.login) ||
      !SHA256_HEX.test(input.session_hash) ||
      !SESSION_ID.test(input.session_id)
    ) {
      return refuse('invalid_input');
    }
    return this.#transaction(input.epoch, () => {
      const sql = this.#storage.sql;
      const existing = first(
        sql.exec<{ user_id: string; state: string }>(
          'SELECT user_id, state FROM users WHERE github_id = ?',
          input.github_id,
        ),
      );
      // The same GitHub account must always derive the same user ID. A mismatch means
      // USER_ID_KEY changed, which ADR 0002 forbids: refuse rather than fork the identity.
      if (existing !== undefined && existing.user_id !== input.user_id) return refuse('invalid_input');
      if (existing?.state === 'deleting') return refuse('account_deleting');
      if (existing === undefined) {
        sql.exec(
          `INSERT INTO users (user_id, github_id, login, state, created_at, updated_at)
           VALUES (?, ?, ?, 'active', ?, ?)`,
          input.user_id,
          input.github_id,
          input.login,
          now,
          now,
        );
      } else {
        sql.exec(
          'UPDATE users SET login = ?, updated_at = ? WHERE user_id = ?',
          input.login,
          now,
          input.user_id,
        );
      }
      sql.exec(
        `INSERT INTO sessions (session_hash, session_id, user_id, epoch, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        input.session_hash,
        input.session_id,
        input.user_id,
        input.epoch,
        now,
        now + SESSION_LIFETIME_MS,
      );
      return { ok: true, user: { user_id: input.user_id, login: input.login } };
    });
  }

  /**
   * Checks a session. With a project, also records that the session is about to open a socket
   * there, in the same transaction, so a logout either refuses the socket or finds the record.
   */
  authenticate(input: SessionInput & { project_id?: string }): DirectoryResult<{ session: SessionInfo }> {
    if (!SHA256_HEX.test(input.session_hash)) return refuse('invalid_input');
    if (input.project_id !== undefined && !isId('project', input.project_id)) return refuse('invalid_input');
    return this.#transaction(input.epoch, () => {
      const session = this.#liveSession(input.session_hash);
      if (session === undefined) return refuse('unauthenticated');
      if (input.project_id !== undefined) {
        const sql = this.#storage.sql;
        const known = first(
          sql.exec<{ n: number }>(
            'SELECT count(*) AS n FROM session_projects WHERE session_id = ? AND project_id = ?',
            session.session_id,
            input.project_id,
          ),
        );
        if (known?.n !== 1) {
          const count = first(
            sql.exec<{ n: number }>(
              'SELECT count(*) AS n FROM session_projects WHERE session_id = ?',
              session.session_id,
            ),
          );
          if ((count?.n ?? 0) >= MAX_SESSION_PROJECTS) return refuse('limit_exceeded');
          sql.exec(
            'INSERT INTO session_projects (session_id, project_id, created_at) VALUES (?, ?, ?)',
            session.session_id,
            input.project_id,
            this.#now(),
          );
          this.#wake(session.expires_at);
        }
      }
      return { ok: true, session };
    });
  }

  /**
   * Revokes one session. Succeeds whether or not the session was live, so logging out twice, or
   * with an expired cookie, is not an error.
   */
  logout(input: SessionInput): DirectoryResult<{ revoked: boolean }> {
    if (!SHA256_HEX.test(input.session_hash)) return refuse('invalid_input');
    return this.#transaction<{ revoked: boolean }>(input.epoch, () => {
      const session = this.#liveSession(input.session_hash);
      if (session === undefined) return { ok: true, revoked: false };
      this.#storage.sql.exec(
        "UPDATE sessions SET revoked_at = ?, revoked_reason = 'logout' WHERE session_hash = ?",
        this.#now(),
        input.session_hash,
      );
      this.#queueCloses(session.session_id, session.expires_at);
      return { ok: true, revoked: true };
    });
  }

  /** Revokes every live session of the caller's user, the caller's own included. */
  signOutEverywhere(input: SessionInput): DirectoryResult<{ revoked: number }> {
    if (!SHA256_HEX.test(input.session_hash)) return refuse('invalid_input');
    return this.#transaction(input.epoch, () => {
      const session = this.#liveSession(input.session_hash);
      if (session === undefined) return refuse('unauthenticated');
      const now = this.#now();
      const revoked = this.#storage.sql
        .exec<{ session_id: string; expires_at: number }>(
          `UPDATE sessions SET revoked_at = ?, revoked_reason = 'sign_out_everywhere'
           WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
           RETURNING session_id, expires_at`,
          now,
          session.user_id,
          now,
        )
        .toArray();
      for (const row of revoked) this.#queueCloses(row.session_id, row.expires_at);
      return { ok: true, revoked: revoked.length };
    });
  }

  /** The signed-in user and their project index. The index holds no project names or roles. */
  me(input: SessionInput): DirectoryResult<{
    user: DirectoryUser;
    session: SessionInfo;
    projects: readonly { readonly project_id: string }[];
  }> {
    if (!SHA256_HEX.test(input.session_hash)) return refuse('invalid_input');
    return this.#transaction(input.epoch, () => {
      const session = this.#liveSession(input.session_hash);
      if (session === undefined) return refuse('unauthenticated');
      const sql = this.#storage.sql;
      const user = sql
        .exec<{ user_id: string; login: string }>(
          'SELECT user_id, login FROM users WHERE user_id = ?',
          session.user_id,
        )
        .one();
      const projects = sql
        .exec<{ project_id: string }>(
          'SELECT project_id FROM project_index WHERE user_id = ? AND listed = 1 ORDER BY project_id LIMIT ?',
          session.user_id,
          MAX_LISTED_PROJECTS,
        )
        .toArray()
        .map((row) => ({ project_id: row.project_id }));
      return { ok: true, user: { user_id: user.user_id, login: user.login }, session, projects };
    });
  }

  /**
   * Reserves a project ID for a creation request (ADR 0002, "A deleted project ID can never come
   * back"), found again by `[user_id, request_id]`. The creator's index row is written in the
   * same transaction. A retry with the same body gets the same ID; one with a different body is
   * refused, and so is a retry for a project that has since been closed.
   */
  reserveProject(input: ReserveInput): DirectoryResult<{ project_id: string; state: 'creating' | 'active' }> {
    const name = CreateProjectRequestSchema.shape.name.safeParse(input.payload?.name);
    const remote = CreateProjectRequestSchema.shape.repository_remote.safeParse(
      input.payload?.repository_remote,
    );
    if (
      !USER_ID.test(input.user_id) ||
      !isId('request', input.request_id) ||
      !name.success ||
      !remote.success
    ) {
      return refuse('invalid_input');
    }
    const payload: ProjectPayload = { name: name.data, repository_remote: remote.data };
    const requestKey = canonicalPayloadHash([input.user_id, input.request_id]);
    const contentHash = canonicalPayloadHash(payload);
    return this.#transaction(input.epoch, () => {
      const sql = this.#storage.sql;
      const user = first(
        sql.exec<{ state: string }>('SELECT state FROM users WHERE user_id = ?', input.user_id),
      );
      if (user === undefined) return refuse('invalid_input');
      if (user.state === 'deleting') return refuse('account_deleting');
      const reserved = first(
        sql.exec<{ project_id: string; state: ProjectState; content_hash: string }>(
          'SELECT project_id, state, content_hash FROM projects WHERE request_key = ?',
          requestKey,
        ),
      );
      if (reserved !== undefined) {
        if (reserved.content_hash !== contentHash) return refuse('request_id_conflict');
        if (reserved.state !== 'creating' && reserved.state !== 'active') return refuse('project_closed');
        return { ok: true, project_id: reserved.project_id, state: reserved.state };
      }
      const now = this.#now();
      const projectId = newId('project');
      const finishAt = now + CREATION_FINISH_AFTER_MS;
      sql.exec(
        `INSERT INTO projects (project_id, state, request_key, request_id, created_by, content_hash,
           creation_payload, created_at, updated_at, next_finish_at)
         VALUES (?, 'creating', ?, ?, ?, ?, ?, ?, ?, ?)`,
        projectId,
        requestKey,
        input.request_id,
        input.user_id,
        contentHash,
        JSON.stringify(payload),
        now,
        now,
        finishAt,
      );
      // Version 1 is the creator's first member version, which init gives them.
      sql.exec(
        'INSERT INTO project_index (user_id, project_id, membership_version, listed) VALUES (?, ?, 1, 1)',
        input.user_id,
        projectId,
      );
      this.#wake(finishAt);
      return { ok: true, project_id: projectId, state: 'creating' };
    });
  }

  /** Applies what `init` answered for a reserved project, and returns the project's state. */
  finishCreation(input: {
    readonly epoch: number;
    readonly project_id: string;
    readonly answer: InitAnswer;
  }): DirectoryResult<{ state: ProjectState }> {
    if (!isId('project', input.project_id)) return refuse('invalid_input');
    return this.#transaction(input.epoch, () => this.#finish(input.project_id, input.answer));
  }

  /**
   * Takes reserved projects still `creating` an hour on, and moves each one's next try on first,
   * so the alarm finishes them even if this run fails (ADR 0002, "A `creating` row always leaves").
   */
  claimCreations(limit: number): CreationJob[] {
    if (this.#state.status !== 'ready') return [];
    const now = this.#now();
    const jobs = this.#storage.transactionSync(() => {
      const sql = this.#storage.sql;
      const rows = sql
        .exec<{
          project_id: string;
          created_by: string | null;
          request_id: string;
          creation_payload: string | null;
        }>(
          `SELECT project_id, created_by, request_id, creation_payload FROM projects
           WHERE state = 'creating' AND next_finish_at <= ? ORDER BY next_finish_at LIMIT ?`,
          now,
          limit,
        )
        .toArray();
      const claimed: CreationJob[] = [];
      for (const row of rows) {
        sql.exec(
          'UPDATE projects SET next_finish_at = ? WHERE project_id = ?',
          now + CREATION_RETRY_MS,
          row.project_id,
        );
        // Account deletion waits for a `creating` row, so its creator is still recorded.
        if (row.created_by === null || row.creation_payload === null) continue;
        claimed.push({
          project_id: row.project_id,
          created_by: row.created_by,
          request_id: row.request_id,
          payload: JSON.parse(row.creation_payload) as ProjectPayload,
        });
      }
      return claimed;
    });
    this.rearm();
    return jobs;
  }

  /** The alarm's counterpart of `finishCreation`: it carries no Worker epoch. */
  finishClaimed(projectId: string, answer: InitAnswer): DirectoryResult<{ state: ProjectState }> {
    if (this.#state.status !== 'ready') return refuse('unavailable');
    const result = this.#storage.transactionSync(() => this.#finish(projectId, answer));
    this.rearm();
    return result;
  }

  #finish(projectId: string, answer: InitAnswer): DirectoryResult<{ state: ProjectState }> {
    const sql = this.#storage.sql;
    const row = first(
      sql.exec<{ state: ProjectState; request_key: string }>(
        'SELECT state, request_key FROM projects WHERE project_id = ?',
        projectId,
      ),
    );
    if (row === undefined) return refuse('invalid_input');
    const now = this.#now();
    if (answer.kind === 'deleted') {
      sql.exec(
        `UPDATE projects SET state = 'deleted', creation_payload = NULL, next_finish_at = NULL, updated_at = ?
         WHERE project_id = ? AND state != 'deleted'`,
        now,
        projectId,
      );
      return { ok: true, state: 'deleted' };
    }
    // `exists` counts only if the object holds this very reservation's project. The check uses
    // the echo, so it still works once the row's own `created_by` is cleared.
    if (
      answer.kind === 'exists' &&
      (answer.request_id === null ||
        canonicalPayloadHash([answer.created_by, answer.request_id]) !== row.request_key)
    ) {
      return refuse('project_closed');
    }
    // A compare-and-set from `creating` only: a disable or deletion that came first stands.
    sql.exec(
      `UPDATE projects SET state = 'active', creation_payload = NULL, next_finish_at = NULL, updated_at = ?
       WHERE project_id = ? AND state = 'creating'`,
      now,
      projectId,
    );
    const state = sql
      .exec<{ state: ProjectState }>('SELECT state FROM projects WHERE project_id = ?', projectId)
      .one().state;
    return { ok: true, state };
  }

  /**
   * Applies a project's index updates, from its outbox. Each is applied only if its membership
   * version is newer than the row held, so late or repeated deliveries do no harm. Called only
   * by project coordinators, so it carries no Worker epoch.
   */
  applyIndexUpdates(input: IndexUpdateInput): DirectoryResult {
    if (this.#state.status !== 'ready') return refuse('unavailable');
    const updates = input?.updates;
    if (
      !isId('project', input?.project_id) ||
      !Array.isArray(updates) ||
      updates.length > MAX_INDEX_UPDATES ||
      !updates.every(
        (u) =>
          USER_ID.test(u?.user_id) &&
          Number.isSafeInteger(u.membership_version) &&
          u.membership_version >= 1 &&
          typeof u.listed === 'boolean',
      )
    ) {
      return refuse('invalid_input');
    }
    return this.#storage.transactionSync(() => {
      const sql = this.#storage.sql;
      const state = first(
        sql.exec<{ state: ProjectState }>(
          'SELECT state FROM projects WHERE project_id = ?',
          input.project_id,
        ),
      )?.state;
      // A deleted project's index rows are gone for good (ADR 0002).
      if (state === 'deleted') return { ok: true };
      for (const update of updates) {
        sql.exec(
          `INSERT INTO project_index (user_id, project_id, membership_version, listed) VALUES (?, ?, ?, ?)
           ON CONFLICT (user_id, project_id) DO UPDATE SET
             membership_version = excluded.membership_version, listed = excluded.listed
           WHERE excluded.membership_version > project_index.membership_version`,
          update.user_id,
          input.project_id,
          update.membership_version,
          update.listed ? 1 : 0,
        );
      }
      return { ok: true };
    });
  }

  /** The projects to offer a person: a hint, never a grant of access. */
  listProjects(input: {
    readonly epoch: number;
    readonly user_id: string;
  }): DirectoryResult<{ projects: readonly { readonly project_id: string }[] }> {
    if (!USER_ID.test(input.user_id)) return refuse('invalid_input');
    return this.#transaction(input.epoch, () => ({
      ok: true,
      projects: this.#storage.sql
        .exec<{ project_id: string }>(
          'SELECT project_id FROM project_index WHERE user_id = ? AND listed = 1 ORDER BY project_id LIMIT ?',
          input.user_id,
          MAX_LISTED_PROJECTS,
        )
        .toArray()
        .map((row) => ({ project_id: row.project_id })),
    }));
  }

  /** Current GitHub logins, for showing who invited someone. Display data only. */
  logins(input: {
    readonly epoch: number;
    readonly user_ids: readonly string[];
  }): DirectoryResult<{ logins: Readonly<Record<string, string>> }> {
    if (
      !Array.isArray(input.user_ids) ||
      input.user_ids.length > 50 ||
      !input.user_ids.every((id) => USER_ID.test(id))
    ) {
      return refuse('invalid_input');
    }
    return this.#transaction(input.epoch, () => {
      const logins: Record<string, string> = {};
      for (const id of input.user_ids) {
        const row = first(
          this.#storage.sql.exec<{ login: string }>('SELECT login FROM users WHERE user_id = ?', id),
        );
        if (row !== undefined) logins[id] = row.login;
      }
      return { ok: true, logins };
    });
  }

  /**
   * Moves a revoked session's socket records to the closures outbox, due now. Runs in the
   * transaction that revoked it, so a session is never revoked without its closures queued.
   */
  #queueCloses(sessionId: string, expiresAt: number): void {
    const now = this.#now();
    const sql = this.#storage.sql;
    const moved = sql
      .exec<{
        project_id: string;
      }>('DELETE FROM session_projects WHERE session_id = ? RETURNING project_id', sessionId)
      .toArray();
    for (const { project_id } of moved) {
      sql.exec(
        `INSERT INTO socket_closes (session_id, project_id, expires_at, next_attempt_at, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        sessionId,
        project_id,
        expiresAt,
        now,
        now,
      );
    }
    if (moved.length > 0) this.#wake(now);
  }

  /**
   * Takes up to `limit` due closures and counts an attempt on each, so one that fails, or whose
   * run dies part-way, is retried after a growing delay. `closed` removes one that succeeded.
   * Logouts come first, then earlier failures of an epoch raise, then the raise's walk.
   */
  claimCloses(limit: number): CloseJob[] {
    if (this.#state.status !== 'ready') return [];
    const jobs = this.#storage.transactionSync(() => {
      const claimed = this.#claimSessionCloses(limit);
      this.#walkEpoch(limit - claimed.length);
      return [...claimed, ...this.#claimEpochCloses(limit - claimed.length)];
    });
    // Before the calls are made, so if this run dies the next one is already set.
    this.rearm();
    return jobs;
  }

  /** Sets the alarm afresh from what is stored. */
  rearm(): void {
    if (this.#state.status !== 'ready') return;
    this.#alarmAt = undefined;
    this.#reschedule();
  }

  /** The project confirmed this closure. */
  closed(job: CloseJob): void {
    const { closure } = job;
    if ('kind' in closure) {
      // Not if the epoch was raised again meanwhile: that raise's closure is still to come.
      this.#storage.sql.exec(
        'DELETE FROM project_epoch_closes WHERE project_id = ? AND epoch = ?',
        job.project_id,
        closure.below_epoch,
      );
    } else {
      this.#storage.sql.exec(
        'DELETE FROM socket_closes WHERE session_id = ? AND project_id = ?',
        closure.credential,
        job.project_id,
      );
    }
  }

  #claimSessionCloses(limit: number): CloseJob[] {
    const now = this.#now();
    const sql = this.#storage.sql;
    const rows = sql
      .exec<{
        session_id: string;
        project_id: string;
        expires_at: number;
        attempts: number;
        created_at: number;
      }>(
        `SELECT session_id, project_id, expires_at, attempts, created_at FROM socket_closes
         WHERE next_attempt_at <= ? ORDER BY next_attempt_at, session_id, project_id LIMIT ?`,
        now,
        limit,
      )
      .toArray();
    return rows.map((row) => {
      const attempt = row.attempts + 1;
      sql.exec(
        'UPDATE socket_closes SET attempts = ?, next_attempt_at = ? WHERE session_id = ? AND project_id = ?',
        attempt,
        now + retryDelay(attempt),
        row.session_id,
        row.project_id,
      );
      return {
        project_id: row.project_id,
        closure: { credential: row.session_id, until: row.expires_at },
        attempt,
        queued_at: row.created_at,
      };
    });
  }

  /** Queues the next `limit` projects of an epoch raise's walk. The last page ends it. */
  #walkEpoch(limit: number): void {
    if (limit <= 0) return;
    const now = this.#now();
    const sql = this.#storage.sql;
    const walk = first(
      sql.exec<{ epoch: number; next_project_id: string; raised_at: number }>(
        'SELECT epoch, next_project_id, raised_at FROM epoch_closes ORDER BY epoch DESC LIMIT 1',
      ),
    );
    if (walk === undefined) return;
    const page = sql
      .exec<{ project_id: string }>(
        // `session_projects` has every project a live session opened a socket on. `projects` adds
        // those whose records are missing, as they may be after a restore.
        `SELECT project_id FROM projects WHERE project_id > ?
         UNION
         SELECT project_id FROM session_projects WHERE project_id > ?
         ORDER BY project_id LIMIT ?`,
        walk.next_project_id,
        walk.next_project_id,
        limit,
      )
      .toArray();
    for (const { project_id } of page) {
      sql.exec(
        `INSERT OR REPLACE INTO project_epoch_closes
           (project_id, epoch, expires_at, next_attempt_at, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        project_id,
        walk.epoch,
        walk.raised_at + SESSION_LIFETIME_MS,
        now,
        walk.raised_at,
      );
    }
    const last = page.at(-1);
    if (last === undefined || page.length < limit) sql.exec('DELETE FROM epoch_closes');
    else {
      sql.exec('UPDATE epoch_closes SET next_project_id = ? WHERE epoch = ?', last.project_id, walk.epoch);
    }
  }

  #claimEpochCloses(limit: number): CloseJob[] {
    const now = this.#now();
    const sql = this.#storage.sql;
    const rows = sql
      .exec<{ project_id: string; epoch: number; attempts: number; created_at: number }>(
        `SELECT project_id, epoch, attempts, created_at FROM project_epoch_closes
         WHERE next_attempt_at <= ? ORDER BY next_attempt_at, project_id LIMIT ?`,
        now,
        limit,
      )
      .toArray();
    return rows.map((row) => {
      const attempt = row.attempts + 1;
      sql.exec(
        'UPDATE project_epoch_closes SET attempts = ?, next_attempt_at = ? WHERE project_id = ?',
        attempt,
        now + retryDelay(attempt),
        row.project_id,
      );
      return {
        project_id: row.project_id,
        closure: { kind: 'web', below_epoch: row.epoch },
        attempt,
        queued_at: row.created_at,
      };
    });
  }

  /**
   * Part of the alarm (closer.ts): forgets used OAuth states once their cookies have expired,
   * socket records of sessions that can no longer authenticate, and closures whose sessions have
   * expired, since each project closes those sockets itself. Session rows are kept, revoked or expired, for the
   * audit retention #69 and #73 will set.
   */
  sweep(): void {
    if (this.#state.status !== 'ready') return;
    const now = this.#now();
    this.#storage.transactionSync(() => {
      const sql = this.#storage.sql;
      sql.exec('DELETE FROM consumed_oauth_states WHERE expires_at <= ?', now);
      sql.exec(
        `DELETE FROM session_projects WHERE session_id IN (
           SELECT session_id FROM sessions WHERE revoked_at IS NOT NULL OR expires_at <= ?
         )`,
        now,
      );
      sql.exec('DELETE FROM socket_closes WHERE expires_at <= ?', now);
      sql.exec('DELETE FROM project_epoch_closes WHERE expires_at <= ?', now);
    });
    this.rearm();
  }

  /** The runtime failed to store the alarm: forget it, so the next write sets it again. */
  alarmWriteFailed(): void {
    this.#alarmAt = undefined;
  }

  /** A live session: current epoch, not expired, not revoked, and its user not being deleted. */
  #liveSession(sessionHash: string): SessionInfo | undefined {
    const sql = this.#storage.sql;
    const row = first(
      sql.exec<SessionRow>(
        `SELECT s.user_id, s.session_id, s.epoch, s.expires_at, s.revoked_at
         FROM sessions s JOIN users u ON u.user_id = s.user_id
         WHERE s.session_hash = ? AND u.state = 'active'`,
        sessionHash,
      ),
    );
    if (row === undefined || row.revoked_at !== null || row.expires_at <= this.#now()) return undefined;
    const meta = sql.exec<{ e: number }>('SELECT max_session_epoch AS e FROM meta WHERE id = 1').one();
    if (row.epoch !== meta.e) return undefined;
    return { user_id: row.user_id, session_id: row.session_id, expires_at: row.expires_at, epoch: row.epoch };
  }

  /**
   * Runs `fn` in one transaction after checking the schema and the Worker's epoch. A higher epoch
   * is recorded first, in the same transaction, so every session from an older one is refused,
   * and starts the walk that closes their sockets in every project.
   */
  #transaction<T extends object>(epoch: number, fn: () => DirectoryResult<T>): DirectoryResult<T> {
    if (this.#state.status !== 'ready') return refuse('unavailable');
    if (!Number.isSafeInteger(epoch) || epoch < 1) return refuse('invalid_input');
    return this.#storage.transactionSync(() => {
      const sql = this.#storage.sql;
      const meta = sql.exec<{ e: number }>('SELECT max_session_epoch AS e FROM meta WHERE id = 1').one();
      if (epoch < meta.e) return refuse('epoch_behind');
      if (epoch > meta.e) this.#raiseEpoch(epoch, meta.e);
      return fn();
    });
  }

  #raiseEpoch(epoch: number, from: number): void {
    const now = this.#now();
    const sql = this.#storage.sql;
    sql.exec('UPDATE meta SET max_session_epoch = ? WHERE id = 1', epoch);
    // The first epoch this Directory sees ends no session, because none can exist yet.
    if (from === 0) return;
    // This raise covers every earlier one, so its walk replaces theirs.
    sql.exec('DELETE FROM epoch_closes');
    sql.exec('DELETE FROM project_epoch_closes');
    sql.exec('INSERT INTO epoch_closes (epoch, raised_at) VALUES (?, ?)', epoch, now);
    this.#wake(now);
  }

  /** Makes sure the alarm fires no later than `atMs`. */
  #wake(atMs: number): void {
    if (this.#alarmAt !== undefined && this.#alarmAt <= atMs) return;
    this.#alarmAt = atMs;
    this.#alarm.set(atMs);
  }

  /**
   * Sets the alarm for the earliest row the alarm will have work for, or clears it. The closures are
   * nested because Cloudflare lets one compound SELECT join at most 5 (#109).
   */
  #reschedule(): void {
    const sql = this.#storage.sql;
    const next = first(
      sql.exec<{ at: number | null }>(
        `SELECT min(at) AS at FROM (
           SELECT min(expires_at) AS at FROM consumed_oauth_states
           UNION ALL
           SELECT min(s.expires_at) FROM sessions s
             WHERE s.session_id IN (SELECT session_id FROM session_projects)
           UNION ALL
           SELECT min(at) FROM (
             SELECT min(next_attempt_at, expires_at) AS at FROM socket_closes
             UNION ALL
             SELECT min(next_attempt_at, expires_at) FROM project_epoch_closes
           )
           UNION ALL
           SELECT min(raised_at) FROM epoch_closes
           UNION ALL
           SELECT min(next_finish_at) FROM projects WHERE state = 'creating'
         )`,
      ),
    )?.at;
    if (next === null || next === undefined) {
      this.#alarmAt = undefined;
      this.#alarm.clear();
      return;
    }
    this.#wake(next);
  }
}

function retryDelay(attempt: number): number {
  return Math.min(CLOSE_RETRY_MAX_MS, CLOSE_RETRY_MS * 2 ** Math.min(attempt - 1, 20));
}
