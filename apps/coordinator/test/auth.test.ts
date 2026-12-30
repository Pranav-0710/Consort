// Sign-in (#19): GitHub OAuth, web sessions, logout, /v1/me and the cookie authenticator.
// GitHub is a fake (support/directory.ts), except where a test needs the real port over a mocked
// `fetch`; github.test.ts covers that port. The Directory runs on Node's SQLite.
import { ERROR_MESSAGES, findSecret, protocolError } from '@consort/protocol';
import { describe, expect, it, vi } from 'vitest';

import { CLIENT_HEADER, sessionAuthenticator } from '../src/auth/authenticator.js';
import { SESSION_COOKIE, STATE_COOKIE, newOAuthState, stateCookie } from '../src/auth/cookies.js';
import { credentialAuthenticator, deviceOrPerson } from '../src/auth/credentials.js';
import { deriveUserId, pkceChallenge, sha256Hex } from '../src/auth/crypto.js';
import { handleAuth } from '../src/auth/routes.js';
import { authConfig, type AuthDeps } from '../src/auth/session.js';
import { OAUTH_STATE_TTL_MS, SESSION_LIFETIME_MS } from '../src/directory/core.js';
import type { Principal } from '../src/mutations/principal.js';
import { handleRequest, type CoordinatorStub, type RouterDeps } from '../src/worker/router.js';

import {
  authDeps,
  clock,
  CONFIG,
  cookieValue,
  directory,
  fakeGitHub,
  GITHUB_TOKEN,
  mockedGitHub,
  setCookies,
  T0,
  WORKER,
} from './support/directory.js';
import { commandText, member, NO_READS, PROJECT, requestId, setup, WEB_ORIGIN } from './support/harness.js';
import { snapshot } from './support/sqlite.js';

const ALICE_GH = { id: 1001, login: 'alice' };
const BLAIR_GH = { id: 2002, login: 'blair' };
const FEATURE = { title: 'Checkout', goal: 'Ship checkout' };

const get = (path: string, headers: Record<string, string> = {}) =>
  new Request(`${WORKER}${path}`, { headers });
const post = (path: string, headers: Record<string, string> = {}) =>
  new Request(`${WORKER}${path}`, { method: 'POST', headers });

/** Headers the web client sends on a request that changes state. */
const fromWeb = (token: string) => ({
  cookie: `${SESSION_COOKIE}=${token}`,
  origin: WEB_ORIGIN,
  [CLIENT_HEADER]: 'web',
});

/** Starts sign-in and returns the state cookie and the state GitHub would echo back. */
async function start(deps: AuthDeps) {
  const response = await handleAuth(get('/auth/github/start'), deps);
  const location = new URL(response.headers.get('location')!);
  const cookie = cookieValue(response, STATE_COOKIE)!;
  return { response, location, cookie, state: location.searchParams.get('state')! };
}

/** The whole flow: start, then the callback GitHub redirects to with `code`. */
async function signIn(deps: AuthDeps, code: string) {
  const { cookie, state } = await start(deps);
  const response = await handleAuth(
    get(`/auth/github/callback?code=${code}&state=${state}`, { cookie: `${STATE_COOKIE}=${cookie}` }),
    deps,
  );
  return { response, token: cookieValue(response, SESSION_COOKIE) };
}

function world(options: { now?: () => number; directoryNow?: () => number } = {}) {
  const now = options.now ?? (() => T0);
  const dir = directory({ now: options.directoryNow ?? now });
  const github = fakeGitHub({ alice: ALICE_GH, blair: BLAIR_GH, alice2: ALICE_GH });
  const deps = authDeps({ directory: dir.stub, github: github.port, now });
  return { dir, github, deps };
}

describe('GitHub OAuth', () => {
  it('start sends the browser to GitHub with a state and an S256 challenge, in a signed cookie', async () => {
    const { deps, dir } = world();
    const { response, location, cookie } = await start(deps);
    expect(response.status).toBe(302);
    expect(location.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get('redirect_uri')).toBe(`${WORKER}/auth/github/callback`);
    expect(cookie).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const header = setCookies(response)[0]!;
    for (const attribute of ['Path=/auth/github', 'Max-Age=600', 'HttpOnly', 'Secure', 'SameSite=Lax']) {
      expect(header).toContain(attribute);
    }
    expect(snapshot(dir.storage.db)).toMatchObject({ consumed_oauth_states: 0, sessions: 0 });
  });

  it('the challenge GitHub receives is the S256 hash of the verifier the callback sends', async () => {
    const { deps, github } = world();
    const { cookie, state, location } = await start(deps);
    await handleAuth(
      get(`/auth/github/callback?code=alice&state=${state}`, { cookie: `${STATE_COOKIE}=${cookie}` }),
      deps,
    );
    expect(await pkceChallenge(github.exchanges[0]!.verifier)).toBe(
      location.searchParams.get('code_challenge'),
    );
  });

  it('a callback with a valid state signs the user in with a __Host- session cookie', async () => {
    const { deps } = world();
    const { response, token } = await signIn(deps, 'alice');
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(`${WEB_ORIGIN}/`);
    const header = setCookies(response).find((c) => c.startsWith(`${SESSION_COOKIE}=`))!;
    for (const attribute of [
      'Path=/',
      `Max-Age=${SESSION_LIFETIME_MS / 1000}`,
      'HttpOnly',
      'Secure',
      'SameSite=Lax',
    ]) {
      expect(header).toContain(attribute);
    }
    expect(header).not.toContain('Domain');
    expect(token).toMatch(/^consort_web_[A-Za-z0-9_-]{43}$/);
    // A pasted cookie is recognised by the secret scanner (#26).
    expect(findSecret(`cookie: ${token!}`)).toBe('platform_credential');
    // The state cookie is cleared.
    expect(setCookies(response).find((c) => c.startsWith(`${STATE_COOKIE}=`))).toContain('Max-Age=0');
  });

  it.each([
    ['ahead of', 5],
    ['ahead of', 30_000],
    ['behind', -30_000],
  ])("sign-in works with the Worker's clock %s the Directory's (%i ms)", async (_, skew) => {
    const { deps } = world({ now: () => T0 + skew, directoryNow: () => T0 });
    const { response, token } = await signIn(deps, 'alice');
    expect(response.status).toBe(302);
    // The expiry is the Directory's, so it is 7 days by the clock that checks it.
    const me = await handleAuth(get('/v1/me', fromWeb(token!)), deps);
    expect(await me.json()).toMatchObject({
      session: { expires_at: new Date(T0 + SESSION_LIFETIME_MS).toISOString() },
    });
  });

  it('a forged, expired, missing or mismatched OAuth state cookie is rejected and creates no session', async () => {
    const time = clock();
    const { deps, dir, github } = world({ now: time.now });
    const { cookie, state } = await start(deps);
    const forged = await stateCookie('another-key-0123456789abcdef01234567', newOAuthState(T0));
    const forgedValue = forged.slice(forged.indexOf('=') + 1, forged.indexOf(';'));
    const [body, signature] = cookie.split('.');
    const tampered = `${body!.slice(0, -2)}AA.${signature!}`;
    const attempts: Array<[string, Request]> = [
      ['missing', get(`/auth/github/callback?code=alice&state=${state}`)],
      [
        'forged',
        get(`/auth/github/callback?code=alice&state=${state}`, { cookie: `${STATE_COOKIE}=${forgedValue}` }),
      ],
      [
        'tampered',
        get(`/auth/github/callback?code=alice&state=${state}`, { cookie: `${STATE_COOKIE}=${tampered}` }),
      ],
      [
        'mismatched',
        get(`/auth/github/callback?code=alice&state=other${state}`, { cookie: `${STATE_COOKIE}=${cookie}` }),
      ],
      ['no state', get('/auth/github/callback?code=alice', { cookie: `${STATE_COOKIE}=${cookie}` })],
      ['no code', get(`/auth/github/callback?state=${state}`, { cookie: `${STATE_COOKIE}=${cookie}` })],
    ];
    for (const [name, request] of attempts) {
      const response = await handleAuth(request, deps);
      expect(response.status, name).toBe(401);
      expect(cookieValue(response, SESSION_COOKIE), name).toBeUndefined();
    }
    time.advance(OAUTH_STATE_TTL_MS);
    const expired = await handleAuth(
      get(`/auth/github/callback?code=alice&state=${state}`, { cookie: `${STATE_COOKIE}=${cookie}` }),
      deps,
    );
    expect(expired.status).toBe(401);
    expect(snapshot(dir.storage.db)).toMatchObject({ sessions: 0, users: 0, consumed_oauth_states: 0 });
    expect(github.exchanges).toEqual([]);
  });

  it('a reused state is rejected and creates no second session', async () => {
    const { deps, dir } = world();
    const { cookie, state } = await start(deps);
    const callback = () =>
      handleAuth(
        get(`/auth/github/callback?code=alice&state=${state}`, { cookie: `${STATE_COOKIE}=${cookie}` }),
        deps,
      );
    expect((await callback()).status).toBe(302);
    expect((await callback()).status).toBe(401);
    expect(snapshot(dir.storage.db)['sessions']).toBe(1);
  });

  it('two callbacks racing with one state create one session', async () => {
    const { deps, dir, github } = world();
    const { cookie, state } = await start(deps);
    const callback = () =>
      handleAuth(
        get(`/auth/github/callback?code=alice&state=${state}`, { cookie: `${STATE_COOKIE}=${cookie}` }),
        deps,
      );
    const statuses = (await Promise.all([callback(), callback()])).map((r) => r.status).sort();
    expect(statuses).toEqual([302, 401]);
    expect(snapshot(dir.storage.db)['sessions']).toBe(1);
    // The loser never reached GitHub.
    expect(github.exchanges).toHaveLength(1);
  });

  it("looping the start route stores nothing and does not block another person's sign-in", async () => {
    const { deps, dir } = world();
    for (let i = 0; i < 500; i += 1) await handleAuth(get('/auth/github/start'), deps);
    expect(snapshot(dir.storage.db)).toMatchObject({ consumed_oauth_states: 0, sessions: 0, users: 0 });
    expect((await signIn(deps, 'blair')).response.status).toBe(302);
  });

  it('a rate-limited client is refused before anything else runs', async () => {
    const keys: string[] = [];
    const { dir, github } = world();
    const deps = authDeps({
      directory: dir.stub,
      github: github.port,
      rateLimit: (key) => {
        keys.push(key);
        return Promise.resolve(false);
      },
    });
    const started = await handleAuth(get('/auth/github/start', { 'cf-connecting-ip': '203.0.113.9' }), deps);
    expect(started.status).toBe(429);
    expect(setCookies(started)).toEqual([]);
    expect((await handleAuth(get('/auth/github/callback?code=alice&state=x'), deps)).status).toBe(429);
    expect(keys).toEqual(['start:203.0.113.9', 'callback:unknown']);
    expect(github.exchanges).toEqual([]);
  });

  it('a code GitHub refuses creates no session', async () => {
    const { deps, dir } = world();
    expect((await signIn(deps, 'unknown-code')).response.status).toBe(401);
    expect(snapshot(dir.storage.db)['sessions']).toBe(0);
  });

  it('no GitHub token is persisted or logged (E08)', async () => {
    // The real GitHub port, so the token passes through the code that must drop it. The failing
    // profile reads put the token in an error and in a body, where careless handling would leak it.
    const scenarios: Array<[string, Parameters<typeof mockedGitHub>[0], number]> = [
      ['signed in', {}, 302],
      ['profile refused', { user: () => new Response(GITHUB_TOKEN, { status: 401 }) }, 401],
      [
        'profile read throws',
        {
          user: () => {
            throw new Error(`failed with ${GITHUB_TOKEN}`);
          },
        },
        401,
      ],
    ];
    const consoleLines: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        consoleLines.push(args.map(String).join(' '));
      });
    }
    try {
      for (const [name, answers, status] of scenarios) {
        const dir = directory();
        const github = mockedGitHub(answers);
        const deps = authDeps({ directory: dir.stub, github: github.port, now: () => T0 });
        const { response } = await signIn(deps, 'code');
        expect(response.status, name).toBe(status);
        // The token really was in play: GitHub received it on the profile read.
        expect(github.requests[1]?.headers.get('authorization'), name).toBe(`Bearer ${GITHUB_TOKEN}`);
        const stored = dir.storage.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
          .all()
          .flatMap((row) => dir.storage.db.prepare(`SELECT * FROM "${row['name'] as string}"`).all())
          .map((row) => JSON.stringify(row))
          .join('\n');
        const logged = [...deps.lines, ...consoleLines].join('\n');
        const answered = JSON.stringify([...response.headers]) + (await response.text());
        for (const [where, text] of Object.entries({ stored, logged, answered })) {
          expect(text, `${name}: ${where}`).not.toContain(GITHUB_TOKEN);
        }
        // Nor the session cookie itself: only its hash is stored.
        expect(stored, name).not.toContain('consort_web_');
        expect(logged, name).not.toContain('consort_web_');
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('a renamed login maps to the same user', async () => {
    const { deps, github } = world();
    const first = await signIn(deps, 'alice');
    github.profiles['alice2'] = { id: ALICE_GH.id, login: 'alice-renamed' };
    const second = await signIn(deps, 'alice2');
    const me = async (token: string) =>
      (await (await handleAuth(get('/v1/me', { cookie: `${SESSION_COOKIE}=${token}` }), deps)).json()) as {
        user: { user_id: string; login: string };
      };
    const [a, b] = [await me(first.token!), await me(second.token!)];
    expect(b.user.user_id).toBe(a.user.user_id);
    expect(b.user).toEqual({
      user_id: await deriveUserId(CONFIG.userIdKey, ALICE_GH.id),
      login: 'alice-renamed',
    });
  });
});

describe('sessions', () => {
  it('GET /v1/me returns the user and the project index hint', async () => {
    const { deps, dir } = world();
    const { token } = await signIn(deps, 'alice');
    const userId = await deriveUserId(CONFIG.userIdKey, ALICE_GH.id);
    dir.storage.db
      .prepare('INSERT INTO project_index (user_id, project_id, membership_version) VALUES (?, ?, 1)')
      .run(userId, PROJECT);
    const response = await handleAuth(get('/v1/me', { cookie: `${SESSION_COOKIE}=${token!}` }), deps);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      user: { user_id: userId, login: 'alice' },
      session: { expires_at: new Date(T0 + SESSION_LIFETIME_MS).toISOString() },
      projects: [{ project_id: PROJECT }],
    });
  });

  it('a revoked or expired session returns unauthenticated', async () => {
    const time = clock();
    const { deps } = world({ now: time.now });
    const revoked = (await signIn(deps, 'alice')).token!;
    const expiring = (await signIn(deps, 'blair')).token!;
    const logout = await handleAuth(post('/auth/logout', fromWeb(revoked)), deps);
    expect(logout.status).toBe(204);
    expect(setCookies(logout)[0]).toMatch(new RegExp(`^${SESSION_COOKIE}=; Path=/; Max-Age=0`));
    const me = (token: string) => handleAuth(get('/v1/me', { cookie: `${SESSION_COOKIE}=${token}` }), deps);
    const answer = await me(revoked);
    expect(answer.status).toBe(401);
    expect(await answer.json()).toEqual({
      ok: false,
      error: { code: 'unauthenticated', message: ERROR_MESSAGES.unauthenticated },
    });
    expect((await me(expiring)).status).toBe(200);
    time.advance(SESSION_LIFETIME_MS);
    expect((await me(expiring)).status).toBe(401);
  });

  it("logout and sign out everywhere need the web app's Origin and the custom header", async () => {
    const { deps } = world();
    const { token } = await signIn(deps, 'alice');
    for (const path of ['/auth/logout', '/auth/sign-out-everywhere']) {
      for (const headers of [
        { cookie: `${SESSION_COOKIE}=${token!}`, [CLIENT_HEADER]: 'web' },
        { cookie: `${SESSION_COOKIE}=${token!}`, origin: WEB_ORIGIN },
        { cookie: `${SESSION_COOKIE}=${token!}`, origin: 'https://evil.test', [CLIENT_HEADER]: 'web' },
      ]) {
        expect((await handleAuth(post(path, headers), deps)).status, path).toBe(403);
      }
    }
    expect((await handleAuth(get('/v1/me', { cookie: `${SESSION_COOKIE}=${token!}` }), deps)).status).toBe(
      200,
    );
  });

  it('sign out everywhere ends every session of the user', async () => {
    const { deps } = world();
    const laptop = (await signIn(deps, 'alice')).token!;
    const phone = (await signIn(deps, 'alice')).token!;
    expect((await handleAuth(post('/auth/sign-out-everywhere', fromWeb(phone)), deps)).status).toBe(204);
    for (const token of [laptop, phone]) {
      expect((await handleAuth(get('/v1/me', { cookie: `${SESSION_COOKIE}=${token}` }), deps)).status).toBe(
        401,
      );
    }
  });

  it("a Worker whose epoch is lower than the Directory's highest seen is refused", async () => {
    const { deps, dir } = world();
    const { token } = await signIn({ ...deps, config: { ...CONFIG, epoch: 2 } }, 'alice');
    const response = await handleAuth(get('/v1/me', { cookie: `${SESSION_COOKIE}=${token!}` }), deps);
    expect(response.status).toBe(503);
    expect(deps.lines.join('\n')).toContain('epoch_behind');
    expect(snapshot(dir.storage.db)['sessions']).toBe(1);
  });

  it('without complete configuration, sign-in answers 503 and nobody is authenticated', async () => {
    expect((await handleAuth(get('/auth/github/start'), undefined)).status).toBe(503);
    const good = {
      SESSION_EPOCH: '1',
      USER_ID_KEY: CONFIG.userIdKey,
      OAUTH_STATE_KEY: CONFIG.stateKey,
      WEB_ORIGIN,
    };
    expect(authConfig(good)).toEqual(CONFIG);
    for (const bad of [
      { ...good, SESSION_EPOCH: '0' },
      { ...good, SESSION_EPOCH: '1.5' },
      { ...good, SESSION_EPOCH: undefined },
      { ...good, USER_ID_KEY: 'short' },
      { ...good, OAUTH_STATE_KEY: undefined },
      { ...good, WEB_ORIGIN: 'http://consort.test' },
      { ...good, WEB_ORIGIN: 'https://consort.test/app' },
    ]) {
      expect(authConfig(bad)).toBeUndefined();
    }
  });

  describe('a local WEB_ORIGIN (#122)', () => {
    const configured = (webOrigin: string) =>
      authConfig({
        SESSION_EPOCH: '1',
        USER_ID_KEY: CONFIG.userIdKey,
        OAUTH_STATE_KEY: CONFIG.stateKey,
        WEB_ORIGIN: webOrigin,
      });

    it.each(['http://localhost', 'http://localhost:5173'])(
      'a local http origin is accepted: %s',
      (origin) => {
        expect(configured(origin)).toEqual({ ...CONFIG, webOrigin: origin });
      },
    );

    it.each([
      'http://localhost.example.com',
      'http://app.localhost:5173',
      'http://127.0.0.1:5173',
      'http://localhost:5173/',
      'http://localhost:5173/app',
      'http://localhost@evil.test',
      'ftp://localhost',
    ])('http is refused for any host but localhost, and so is anything but an origin: %s', (origin) => {
      expect(configured(origin)).toBeUndefined();
    });

    it('a request from another localhost port is refused', async () => {
      const { deps } = world();
      const local = { ...deps, config: configured('http://localhost:5173')! };
      const { token } = await signIn(local, 'alice');
      const logout = (origin: string) =>
        handleAuth(post('/auth/logout', { ...fromWeb(token!), origin }), local);
      for (const origin of ['http://localhost:5174', 'http://localhost', 'https://localhost:5173']) {
        expect((await logout(origin)).status, origin).toBe(403);
      }
      expect((await logout('http://localhost:5173')).status).toBe(204);
    });
  });
});

describe('the cookie authenticator on project routes', () => {
  /** A Worker with real sign-in and a project core, recording the principals that reach it. */
  async function project(members: 'none' | 'alice') {
    const { deps, dir } = world();
    const { token } = await signIn(deps, 'alice');
    const userId = await deriveUserId(CONFIG.userIdKey, ALICE_GH.id);
    const person: Principal = { kind: 'human', user_id: userId };
    const fixture = setup({ members: members === 'alice' ? [[person, member('contributor')]] : [] });
    const reached: Principal[] = [];
    const sockets: Request[] = [];
    const stub: CoordinatorStub = {
      applyCommand: (p, text) => {
        reached.push(p);
        return Promise.resolve(fixture.core.applyCommand(p, text));
      },
      issueCommandWindow: (p) => {
        reached.push(p);
        return Promise.resolve(fixture.core.issueCommandWindow(p));
      },
      readReceipt: (p, id) => Promise.resolve(fixture.core.readReceipt(p, id)),
      ...NO_READS,
      // No device is paired here, so every credential is unknown.
      authenticateCredential: () => Promise.resolve({ ok: false, error: protocolError('unauthenticated') }),
      fetch: (request) => {
        sockets.push(request);
        return Promise.resolve(new Response(null, { status: 200 }));
      },
    };
    const session = sessionAuthenticator(deps);
    const coordinatorFor = () => stub;
    const router: RouterDeps = {
      ...session,
      authenticate: deviceOrPerson(
        credentialAuthenticator({ coordinatorFor, log: deps.log }),
        session.authenticate,
      ),
      allowedOrigins: [WEB_ORIGIN],
      coordinatorFor,
    };
    const send = (path: string, init: RequestInit) =>
      handleRequest(new Request(`${WORKER}/v1/projects/${PROJECT}/${path}`, init), router);
    const command = () =>
      commandText('feature.create', FEATURE, {
        epoch: fixture.epoch,
        as: person,
      });
    return { deps, dir, token: token!, person, fixture, reached, sockets, send, command };
  }

  it('a valid session without membership gets not_a_member from the coordinator, not from the Worker', async () => {
    const { send, command, token, reached, person, dir } = await project('none');
    // An index entry for the project, which grants nothing.
    dir.storage.db
      .prepare('INSERT INTO project_index (user_id, project_id, membership_version) VALUES (?, ?, 1)')
      .run(person.user_id, PROJECT);
    const response = await send('commands', { method: 'POST', body: command(), headers: fromWeb(token) });
    expect(response.status).toBe(403);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe('not_a_member');
    // The Worker passed `{kind: human, user_id}` and let the coordinator decide.
    expect(reached).toEqual([person]);
  });

  it('a project missing from the index is still reachable by a member', async () => {
    const { send, token, reached, person, dir } = await project('alice');
    expect(snapshot(dir.storage.db)['project_index']).toBe(0);
    const response = await send('command-windows', { method: 'POST', headers: fromWeb(token) });
    expect(response.status).toBe(201);
    expect(reached).toEqual([person]);
  });

  it('a cross-site form post to the commands route is rejected', async () => {
    const { send, command, token, reached } = await project('alice');
    const cookie = `${SESSION_COOKIE}=${token}`;
    const form = { 'content-type': 'application/x-www-form-urlencoded' };
    for (const headers of [
      { ...form, cookie, origin: 'https://evil.test' },
      { ...form, cookie, origin: 'null' },
      // A form can't set the custom header, even from the web app's own origin.
      { ...form, cookie, origin: WEB_ORIGIN },
      // Nor send an Origin-less POST that a cookie alone would authenticate.
      { ...form, cookie },
    ]) {
      const response = await send('commands', { method: 'POST', body: command(), headers });
      expect(response.status).toBe(403);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe('origin_refused');
    }
    expect(reached).toEqual([]);
  });

  it('a cross-origin command or socket upgrade with a valid session cookie is refused', async () => {
    const { send, command, token, reached, sockets } = await project('alice');
    const evil = {
      cookie: `${SESSION_COOKIE}=${token}`,
      origin: 'https://evil.test',
      [CLIENT_HEADER]: 'web',
    };
    expect((await send('commands', { method: 'POST', body: command(), headers: evil })).status).toBe(403);
    expect((await send('ws/web', { headers: { ...evil, upgrade: 'websocket' } })).status).toBe(403);
    expect(reached).toEqual([]);
    expect(sockets).toEqual([]);
  });

  it('a command or socket upgrade with no Origin header and a valid session cookie is refused', async () => {
    const { send, command, token, reached, sockets, dir } = await project('alice');
    const cookie = `${SESSION_COOKIE}=${token}`;
    expect(
      (
        await send('commands', {
          method: 'POST',
          body: command(),
          headers: { cookie, [CLIENT_HEADER]: 'web' },
        })
      ).status,
    ).toBe(403);
    expect((await send('ws/web', { headers: { cookie, upgrade: 'websocket' } })).status).toBe(403);
    expect(reached).toEqual([]);
    expect(sockets).toEqual([]);
    expect(snapshot(dir.storage.db)['session_projects']).toBe(0);
  });

  it('a socket upgrade from the web app records the session and tags the socket with session_id', async () => {
    const { send, token, sockets, dir, person } = await project('alice');
    const response = await send('ws/web', {
      headers: { cookie: `${SESSION_COOKIE}=${token}`, origin: WEB_ORIGIN, upgrade: 'websocket' },
    });
    expect(response.status).toBe(200);
    const row = dir.storage.db.prepare('SELECT session_id, project_id FROM session_projects').get() as {
      session_id: string;
      project_id: string;
    };
    expect(row.project_id).toBe(PROJECT);
    const identity = JSON.parse(sockets[0]!.headers.get('x-consort-socket-identity')!) as unknown;
    expect(identity).toEqual({
      principal: person,
      credential: row.session_id,
      session: { expires_at: T0 + SESSION_LIFETIME_MS, epoch: 1 },
    });
    // The credential is the public session ID, never the cookie or its hash.
    expect(row.session_id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(row.session_id).not.toBe(await sha256Hex(token));
  });

  it('a revoked session is unauthenticated on its next project request', async () => {
    const { send, token, deps, reached } = await project('alice');
    await handleAuth(post('/auth/logout', fromWeb(token)), deps);
    const response = await send('command-windows', { method: 'POST', headers: fromWeb(token) });
    expect(response.status).toBe(401);
    expect(reached).toEqual([]);
  });

  it('reads may omit Origin, since browsers leave it off same-origin GETs', async () => {
    const { send, token } = await project('alice');
    const receipt = await send(`commands/req_${'r'.repeat(12)}`, {
      headers: { cookie: `${SESSION_COOKIE}=${token}` },
    });
    expect(receipt.status).not.toBe(401);
    expect(receipt.status).not.toBe(403);
  });

  it('a bad credential never falls back to the valid session cookie sent with it', async () => {
    const { send, token } = await project('alice');
    const read = async (headers: Record<string, string>) => {
      const response = await send(`commands/${requestId()}`, {
        headers: { cookie: `${SESSION_COOKIE}=${token}`, ...headers },
      });
      return response.status;
    };
    // The cookie alone signs Alice in.
    expect(await read({})).toBe(200);
    for (const [name, authorization] of [
      ['an unknown collector credential', `Bearer consort_collector_${'A'.repeat(43)}`],
      ['an unknown adapter credential', `Bearer consort_adapter_${'A'.repeat(43)}`],
      ['a malformed credential', 'Bearer nonsense'],
      ['another scheme', 'Basic nonsense'],
    ] as const) {
      expect(await read({ authorization }), name).toBe(401);
    }
  });

  it('a malformed session cookie is treated as no cookie', async () => {
    const { send } = await project('alice');
    const response = await send('command-windows', {
      method: 'POST',
      headers: { cookie: `${SESSION_COOKIE}=not-a-session`, origin: WEB_ORIGIN, [CLIENT_HEADER]: 'web' },
    });
    expect(response.status).toBe(401);
  });
});
