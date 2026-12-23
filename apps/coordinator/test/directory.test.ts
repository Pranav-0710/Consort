// The Directory (ADR 0002, issue #19): users, sessions, used OAuth states and the index hint.
import { formatId } from '@consort/protocol';
import { describe, expect, it } from 'vitest';

import { deriveUserId, newSession, sha256Hex } from '../src/auth/crypto.js';
import {
  DirectoryCore,
  MAX_SESSION_PROJECTS,
  OAUTH_STATE_TTL_MS,
  SESSION_LIFETIME_MS,
  type SignInInput,
} from '../src/directory/core.js';
import { DIRECTORY_MIGRATIONS, DIRECTORY_VERSION } from '../src/directory/schema.js';

import { clock, CONFIG, directory, T0 } from './support/directory.js';
import { PROJECT } from './support/harness.js';
import { memoryStorage, snapshot, type TestStorage } from './support/sqlite.js';

const DAY = 24 * 60 * 60 * 1000;

async function signInInput(
  githubId: number,
  login: string,
  epoch = 1,
): Promise<SignInInput & { token: string }> {
  const session = await newSession();
  return {
    epoch,
    user_id: await deriveUserId(CONFIG.userIdKey, githubId),
    github_id: githubId,
    login,
    session_hash: session.hash,
    session_id: session.session_id,
    token: session.token,
  };
}

describe('users', () => {
  it('a user ID not matching the derived form is refused by the Directory', async () => {
    const { core, storage } = directory();
    const input = await signInInput(1001, 'alice');
    for (const user_id of [
      formatId('user', 'aliceAAAAA01'),
      'usr_ABCDEF0123456789abcdef0123456789',
      'usr_123',
    ]) {
      expect(core.signIn({ ...input, user_id })).toEqual({ ok: false, code: 'invalid_input' });
    }
    expect(snapshot(storage.db)).toMatchObject({ users: 0, sessions: 0 });
  });

  it('a renamed login, and a second account that takes the old login, can both sign in', async () => {
    const { core } = directory();
    const first = await signInInput(1001, 'alice');
    expect(core.signIn(first)).toMatchObject({ ok: true, user: { login: 'alice' } });
    const renamed = await signInInput(1001, 'alice-renamed');
    expect(core.signIn(renamed)).toMatchObject({
      ok: true,
      user: { user_id: first.user_id, login: 'alice-renamed' },
    });
    const taker = await signInInput(2002, 'alice');
    const signed = core.signIn(taker);
    expect(signed).toMatchObject({ ok: true, user: { login: 'alice' } });
    expect(signed.ok && signed.user.user_id).not.toBe(first.user_id);
    // The renamed account's earlier session still belongs to the same user.
    expect(core.authenticate({ epoch: 1, session_hash: first.session_hash })).toMatchObject({
      ok: true,
      session: { user_id: first.user_id },
    });
  });

  it('a user signing in after the Directory is restored gets the same user_id', async () => {
    const before = directory();
    const input = await signInInput(1001, 'alice');
    expect(before.core.signIn(input)).toMatchObject({ ok: true });
    // A restore to before their first sign-in: an empty Directory, the same key.
    const restored = directory();
    const again = await signInInput(1001, 'alice');
    expect(again.user_id).toBe(input.user_id);
    expect(restored.core.signIn(again)).toMatchObject({ ok: true, user: { user_id: input.user_id } });
  });

  it('a derived user ID differs per key and per account, and has the protocol form', async () => {
    const a = await deriveUserId(CONFIG.userIdKey, 1001);
    expect(a).toMatch(/^usr_[0-9a-f]{32}$/);
    expect(await deriveUserId(CONFIG.userIdKey, 1002)).not.toBe(a);
    expect(await deriveUserId(`${CONFIG.userIdKey}x`, 1001)).not.toBe(a);
  });

  it('a GitHub account whose derived ID changed is refused rather than given a second identity', async () => {
    const { core } = directory();
    expect(core.signIn(await signInInput(1001, 'alice'))).toMatchObject({ ok: true });
    const rekeyed = await signInInput(1001, 'alice');
    expect(
      core.signIn({ ...rekeyed, user_id: await deriveUserId('another-key-0123456789abcdef0123456', 1001) }),
    ).toEqual({
      ok: false,
      code: 'invalid_input',
    });
  });

  it('sign-in is refused while an account is being deleted', async () => {
    const { core, storage } = directory();
    const input = await signInInput(1001, 'alice');
    core.signIn(input);
    storage.db.prepare("UPDATE users SET state = 'deleting'").run();
    expect(core.signIn(await signInInput(1001, 'alice'))).toEqual({ ok: false, code: 'account_deleting' });
    expect(core.authenticate({ epoch: 1, session_hash: input.session_hash })).toEqual({
      ok: false,
      code: 'unauthenticated',
    });
  });
});

describe('sessions', () => {
  it('a revoked or expired session returns unauthenticated', async () => {
    const time = clock();
    const { core } = directory({ now: time.now });
    const revoked = await signInInput(1001, 'alice');
    const expiring = await signInInput(2002, 'blair');
    core.signIn(revoked);
    core.signIn(expiring);
    expect(core.logout({ epoch: 1, session_hash: revoked.session_hash })).toEqual({
      ok: true,
      revoked: true,
    });
    expect(core.authenticate({ epoch: 1, session_hash: revoked.session_hash })).toEqual({
      ok: false,
      code: 'unauthenticated',
    });
    expect(core.authenticate({ epoch: 1, session_hash: expiring.session_hash })).toMatchObject({ ok: true });
    time.advance(SESSION_LIFETIME_MS);
    expect(core.authenticate({ epoch: 1, session_hash: expiring.session_hash })).toEqual({
      ok: false,
      code: 'unauthenticated',
    });
  });

  it('a session older than 7 days returns unauthenticated, however recently it was used', async () => {
    const time = clock();
    const { core } = directory({ now: time.now });
    const input = await signInInput(1001, 'alice');
    core.signIn(input);
    for (let day = 0; day < 7; day += 1) {
      expect(core.authenticate({ epoch: 1, session_hash: input.session_hash }), `day ${day}`).toMatchObject({
        ok: true,
      });
      time.advance(DAY - 1);
    }
    time.set(T0 + SESSION_LIFETIME_MS);
    expect(core.authenticate({ epoch: 1, session_hash: input.session_hash })).toEqual({
      ok: false,
      code: 'unauthenticated',
    });
  });

  it('logging out twice, or with an unknown session, succeeds and revokes nothing more', async () => {
    const { core } = directory();
    const input = await signInInput(1001, 'alice');
    core.signIn(input);
    expect(core.logout({ epoch: 1, session_hash: input.session_hash })).toEqual({ ok: true, revoked: true });
    expect(core.logout({ epoch: 1, session_hash: input.session_hash })).toEqual({ ok: true, revoked: false });
    expect(core.logout({ epoch: 1, session_hash: await sha256Hex('unknown') })).toEqual({
      ok: true,
      revoked: false,
    });
  });

  it('sign out everywhere revokes every session of the user, and no one else', async () => {
    const { core } = directory();
    const laptop = await signInInput(1001, 'alice');
    const phone = await signInInput(1001, 'alice');
    const blair = await signInInput(2002, 'blair');
    for (const input of [laptop, phone, blair]) core.signIn(input);
    expect(core.signOutEverywhere({ epoch: 1, session_hash: phone.session_hash })).toEqual({
      ok: true,
      revoked: 2,
    });
    for (const input of [laptop, phone]) {
      expect(core.authenticate({ epoch: 1, session_hash: input.session_hash })).toMatchObject({ ok: false });
    }
    expect(core.authenticate({ epoch: 1, session_hash: blair.session_hash })).toMatchObject({ ok: true });
    expect(core.signOutEverywhere({ epoch: 1, session_hash: phone.session_hash })).toEqual({
      ok: false,
      code: 'unauthenticated',
    });
  });
});

describe('session epoch', () => {
  it('a session from an older epoch returns unauthenticated', async () => {
    const { core } = directory();
    const input = await signInInput(1001, 'alice');
    core.signIn(input);
    expect(core.authenticate({ epoch: 2, session_hash: input.session_hash })).toEqual({
      ok: false,
      code: 'unauthenticated',
    });
    const fresh = await signInInput(1001, 'alice', 2);
    expect(core.signIn(fresh)).toMatchObject({ ok: true });
    expect(core.authenticate({ epoch: 2, session_hash: fresh.session_hash })).toMatchObject({
      ok: true,
      session: { epoch: 2 },
    });
  });

  it("a Worker whose epoch is lower than the Directory's highest seen is refused", async () => {
    const { core, storage } = directory();
    const input = await signInInput(1001, 'alice', 3);
    core.signIn(input);
    const before = snapshot(storage.db);
    expect(core.authenticate({ epoch: 2, session_hash: input.session_hash })).toEqual({
      ok: false,
      code: 'epoch_behind',
    });
    expect(core.signIn(await signInInput(2002, 'blair', 2))).toEqual({ ok: false, code: 'epoch_behind' });
    expect(core.consumeOAuthState({ epoch: 2, state_hash: await sha256Hex('s') })).toEqual({
      ok: false,
      code: 'epoch_behind',
    });
    expect(snapshot(storage.db)).toEqual(before);
  });

  it('an epoch that is not a positive integer is refused', async () => {
    const { core } = directory();
    for (const epoch of [0, -1, 1.5, Number.NaN]) {
      expect(core.consumeOAuthState({ epoch, state_hash: await sha256Hex('s') })).toEqual({
        ok: false,
        code: 'invalid_input',
      });
    }
  });
});

describe('OAuth state', () => {
  it('two callbacks racing with one state: exactly one consumes it', async () => {
    const { core } = directory();
    const state_hash = await sha256Hex('state');
    expect(core.consumeOAuthState({ epoch: 1, state_hash })).toEqual({ ok: true });
    expect(core.consumeOAuthState({ epoch: 1, state_hash })).toEqual({ ok: false, code: 'state_reused' });
  });

  it('used states are swept once their cookie has expired, and the alarm follows them', async () => {
    const time = clock();
    const { core, storage, alarms } = directory({ now: time.now });
    core.consumeOAuthState({ epoch: 1, state_hash: await sha256Hex('a') });
    expect(alarms.at(-1)).toBe(T0 + OAUTH_STATE_TTL_MS);
    time.advance(OAUTH_STATE_TTL_MS);
    core.sweep();
    expect(snapshot(storage.db)['consumed_oauth_states']).toBe(0);
    expect(alarms.at(-1)).toBeNull();
  });
});

describe('the alarm', () => {
  const HOUR = 60 * 60 * 1000;
  const LATER = T0 + 9 * HOUR;

  /** Stores one piece of pending work of each kind, which the alarm must run for at `at`. */
  const PENDING: Record<string, (storage: TestStorage, at: number) => void> = {
    'a used OAuth state expiring': ({ sql }, at) => {
      sql.exec('INSERT INTO consumed_oauth_states (state_hash, expires_at) VALUES (?, ?)', 'state', at);
    },
    'a session with sockets expiring': ({ sql }, at) => {
      sql.exec(
        `INSERT INTO users (user_id, github_id, login, state, created_at, updated_at)
         VALUES ('usr_a', 1001, 'alice', 'active', ?, ?)`,
        T0,
        T0,
      );
      sql.exec(
        `INSERT INTO sessions (session_hash, session_id, user_id, epoch, created_at, expires_at)
         VALUES ('hash', 'ses_a', 'usr_a', 1, ?, ?)`,
        T0,
        at,
      );
      sql.exec(
        `INSERT INTO session_projects (session_id, project_id, created_at) VALUES ('ses_a', 'prj_a', ?)`,
        T0,
      );
    },
    'a socket closure to deliver': ({ sql }, at) => {
      sql.exec(
        `INSERT INTO socket_closes (session_id, project_id, expires_at, next_attempt_at, created_at)
         VALUES ('ses_b', 'prj_b', ?, ?, ?)`,
        LATER,
        at,
        T0,
      );
    },
    'an epoch closure to deliver': ({ sql }, at) => {
      sql.exec(
        `INSERT INTO project_epoch_closes (project_id, epoch, expires_at, next_attempt_at, created_at)
         VALUES ('prj_c', 2, ?, ?, ?)`,
        LATER,
        at,
        T0,
      );
    },
    'an epoch raise to walk': ({ sql }, at) => {
      sql.exec('INSERT INTO epoch_closes (epoch, raised_at) VALUES (2, ?)', at);
    },
    'a project creation to finish': ({ sql }, at) => {
      sql.exec(
        `INSERT INTO projects
           (project_id, state, request_key, request_id, content_hash, created_at, updated_at, next_finish_at)
         VALUES ('prj_d', 'creating', 'key', 'req_a', 'hash', ?, ?, ?)`,
        T0,
        T0,
        at,
      );
    },
  };
  const kinds = Object.keys(PENDING);

  /** When a Directory starting on `storage` sets its alarm. */
  const alarmOnStart = (storage: TestStorage) => {
    const { core, alarms } = directory({ storage });
    expect(core.state.status).toBe('ready');
    return alarms.at(-1);
  };

  it.each(kinds)('is set by %s alone', (kind) => {
    const { storage } = directory();
    PENDING[kind]!(storage, T0 + HOUR);
    expect(alarmOnStart(storage)).toBe(T0 + HOUR);
  });

  it.each(kinds)('is set for %s when that is the earliest of all six', (kind) => {
    const { storage } = directory();
    for (const [i, other] of kinds.entries()) {
      PENDING[other]!(storage, other === kind ? T0 + HOUR : T0 + (i + 2) * HOUR);
    }
    expect(alarmOnStart(storage)).toBe(T0 + HOUR);
  });

  it.each(['socket_closes', 'project_epoch_closes'])(
    'is set for when a closure in %s stops mattering, if that is before its next attempt',
    (table) => {
      const { storage } = directory();
      const kind = table === 'socket_closes' ? 'a socket closure to deliver' : 'an epoch closure to deliver';
      PENDING[kind]!(storage, LATER + HOUR);
      expect(alarmOnStart(storage)).toBe(LATER);
    },
  );

  it('is cleared when nothing is pending', () => {
    const { storage } = directory();
    expect(alarmOnStart(storage)).toBeNull();
  });
});

describe('sockets and the index', () => {
  it('a socket check records the session against the project, once', async () => {
    const { core, storage } = directory();
    const input = await signInInput(1001, 'alice');
    core.signIn(input);
    for (let i = 0; i < 2; i += 1) {
      expect(
        core.authenticate({ epoch: 1, session_hash: input.session_hash, project_id: PROJECT }),
      ).toMatchObject({ ok: true });
    }
    expect(storage.db.prepare('SELECT session_id, project_id FROM session_projects').all()).toEqual([
      { session_id: input.session_id, project_id: PROJECT },
    ]);
  });

  it('a session refused at the check records nothing', async () => {
    const { core, storage } = directory();
    const input = await signInInput(1001, 'alice');
    core.signIn(input);
    core.logout({ epoch: 1, session_hash: input.session_hash });
    expect(
      core.authenticate({ epoch: 1, session_hash: input.session_hash, project_id: PROJECT }),
    ).toMatchObject({ ok: false });
    expect(snapshot(storage.db)['session_projects']).toBe(0);
  });

  it(`a session past ${MAX_SESSION_PROJECTS} projects is refused with limit_exceeded`, async () => {
    const { core } = directory();
    const input = await signInInput(1001, 'alice');
    core.signIn(input);
    for (let i = 0; i < MAX_SESSION_PROJECTS; i += 1) {
      const project_id = formatId('project', `project${String(i).padStart(5, '0')}`);
      expect(core.authenticate({ epoch: 1, session_hash: input.session_hash, project_id })).toMatchObject({
        ok: true,
      });
    }
    const over = formatId('project', 'projectOVER01');
    expect(core.authenticate({ epoch: 1, session_hash: input.session_hash, project_id: over })).toEqual({
      ok: false,
      code: 'limit_exceeded',
    });
    // A project it already has still works.
    expect(
      core.authenticate({
        epoch: 1,
        session_hash: input.session_hash,
        project_id: formatId('project', 'project00000'),
      }),
    ).toMatchObject({ ok: true });
  });

  it("the Directory's index read contains no project name or role", async () => {
    const { core, storage } = directory();
    const input = await signInInput(1001, 'alice');
    core.signIn(input);
    storage.db
      .prepare('INSERT INTO project_index (user_id, project_id, membership_version) VALUES (?, ?, 3)')
      .run(input.user_id, PROJECT);
    const result = core.me({ epoch: 1, session_hash: input.session_hash });
    expect(result).toMatchObject({
      ok: true,
      user: { user_id: input.user_id, login: 'alice' },
      projects: [{ project_id: PROJECT }],
    });
    expect(result.ok && Object.keys(result.projects[0]!)).toEqual(['project_id']);
  });

  it('a socket record of a revoked session is swept', async () => {
    const { core, storage } = directory();
    const input = await signInInput(1001, 'alice');
    core.signIn(input);
    core.authenticate({ epoch: 1, session_hash: input.session_hash, project_id: PROJECT });
    core.logout({ epoch: 1, session_hash: input.session_hash });
    core.sweep();
    expect(snapshot(storage.db)['session_projects']).toBe(0);
  });
});

describe('Directory migrations', () => {
  it('a Directory whose schema is newer but still readable keeps serving', async () => {
    const storage = memoryStorage();
    expect(new DirectoryCore(storage).start().status).toBe('ready');
    // Simulate a later build's additive migration.
    storage.transactionSync(() => {
      storage.sql.exec('ALTER TABLE users ADD COLUMN avatar TEXT');
      storage.sql.exec(
        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, 'later', '2026-12-18T00:00:00Z')",
        DIRECTORY_VERSION + 1,
      );
    });
    const older = new DirectoryCore(storage, { now: () => T0 });
    expect(older.start()).toMatchObject({ status: 'ready', version: DIRECTORY_VERSION + 1 });
    expect(older.signIn(await signInInput(1001, 'alice'))).toMatchObject({ ok: true });
  });

  it('a Directory whose newer schema raised min_reader_version is refused', async () => {
    const storage = memoryStorage();
    expect(new DirectoryCore(storage).start().status).toBe('ready');
    storage.transactionSync(() => {
      storage.sql.exec('UPDATE meta SET min_reader_version = ?', DIRECTORY_VERSION + 1);
      storage.sql.exec(
        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, 'breaking', '2026-12-18T00:00:00Z')",
        DIRECTORY_VERSION + 1,
      );
    });
    const older = new DirectoryCore(storage, { now: () => T0 });
    expect(older.start()).toMatchObject({ status: 'failed' });
    expect(older.signIn(await signInInput(1001, 'alice'))).toEqual({ ok: false, code: 'unavailable' });
  });

  it('every Directory migration is additive: it never drops, renames or rewrites', () => {
    for (const migration of DIRECTORY_MIGRATIONS) {
      for (const statement of migration.statements) {
        expect(statement, migration.name).not.toMatch(/\b(DROP|RENAME)\b/i);
      }
    }
  });
});
