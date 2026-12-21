// Sign-in fixtures (#19): a Directory on Node's SQLite, a fake GitHub and the Worker's auth deps.
// Nothing here talks to GitHub or Cloudflare.
import { DirectoryCore } from '../../src/directory/core.js';
import { githubOAuth, type GitHubPort, type GitHubProfile } from '../../src/auth/github.js';
import type { AuthConfig, AuthDeps, DirectoryStub } from '../../src/auth/session.js';
import { createLogger } from '../../src/log/log.js';

import { WEB_ORIGIN } from './harness.js';
import { memoryStorage, type TestStorage } from './sqlite.js';

export const T0 = Date.parse('2026-12-18T09:00:00.000Z');
export const WORKER = 'https://coordinator.test';

export const CONFIG: AuthConfig = {
  epoch: 1,
  userIdKey: 'test-user-id-key-0123456789abcdef0123',
  stateKey: 'test-state-key-0123456789abcdef012345',
  webOrigin: WEB_ORIGIN,
};

/** A clock tests move by hand. */
export function clock(start = T0) {
  let now = start;
  return { now: () => now, advance: (ms: number) => void (now += ms), set: (ms: number) => void (now = ms) };
}

export function directory(options: { storage?: TestStorage; now?: () => number } = {}) {
  const storage = options.storage ?? memoryStorage();
  const alarms: Array<number | null> = [];
  const core = new DirectoryCore(storage, {
    now: options.now ?? (() => T0),
    alarm: { set: (at) => alarms.push(at), clear: () => alarms.push(null) },
  });
  core.start();
  const stub: DirectoryStub = {
    consumeOAuthState: (input) => Promise.resolve(core.consumeOAuthState(input)),
    signIn: (input) => Promise.resolve(core.signIn(input)),
    authenticate: (input) => Promise.resolve(core.authenticate(input)),
    logout: (input) => Promise.resolve(core.logout(input)),
    signOutEverywhere: (input) => Promise.resolve(core.signOutEverywhere(input)),
    me: (input) => Promise.resolve(core.me(input)),
    reserveProject: (input) => Promise.resolve(core.reserveProject(input)),
    finishCreation: (input) => Promise.resolve(core.finishCreation(input)),
    listProjects: (input) => Promise.resolve(core.listProjects(input)),
    logins: (input) => Promise.resolve(core.logins(input)),
  };
  return { storage, core, stub, alarms };
}

/** A GitHub that answers each code with the profile mapped to it. */
export function fakeGitHub(profiles: Record<string, GitHubProfile> = {}) {
  const exchanges: Array<{ code: string; verifier: string }> = [];
  const port: GitHubPort = {
    authorizeUrl: ({ state, challenge, redirect_uri }) =>
      `https://github.test/authorize?state=${state}&code_challenge=${challenge}&redirect_uri=${encodeURIComponent(redirect_uri)}`,
    identify: ({ code, verifier }) => {
      exchanges.push({ code, verifier });
      return Promise.resolve(profiles[code]);
    },
  };
  return { port, exchanges, profiles };
}

export const CLIENT = { client_id: 'test-client-id', client_secret: 'test-client-secret' };

/** Token-shaped, and built at runtime so the secret scan finds no literal. */
export const GITHUB_TOKEN = ['gho', 'Ab3'.repeat(12)].join('_');

/** An answer to one of the two requests, or a function that fails as the network would. */
type Answer = () => Response;

/**
 * The real GitHub port over a mocked `fetch`, recording every request it sends. By default the
 * exchange returns GITHUB_TOKEN and the profile read returns Alice's account.
 */
export function mockedGitHub(answers: { token?: Answer; user?: Answer } = {}) {
  const requests: Request[] = [];
  const send = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    requests.push(request);
    const answer =
      request.url === 'https://github.com/login/oauth/access_token'
        ? (answers.token ?? (() => Response.json({ access_token: GITHUB_TOKEN, token_type: 'bearer' })))
        : request.url === 'https://api.github.com/user'
          ? (answers.user ?? (() => Response.json({ id: 1001, login: 'alice', email: 'a@example.test' })))
          : undefined;
    if (answer === undefined) return Promise.reject(new Error(`unexpected request to ${request.url}`));
    return Promise.resolve().then(answer);
  };
  return { port: githubOAuth({ ...CLIENT, fetch: send as typeof fetch }), requests };
}

export function authDeps(
  overrides: Partial<AuthDeps> & { lines?: string[] } = {},
): AuthDeps & { lines: string[] } {
  const lines = overrides.lines ?? [];
  return {
    config: overrides.config ?? CONFIG,
    directory: overrides.directory ?? directory().stub,
    github: overrides.github ?? fakeGitHub().port,
    rateLimit: overrides.rateLimit ?? (() => Promise.resolve(true)),
    log: overrides.log ?? createLogger((_level, line) => lines.push(line)),
    ...(overrides.now === undefined ? {} : { now: overrides.now }),
    lines,
  };
}

/** Every Set-Cookie header of a response. */
export function setCookies(response: Response): string[] {
  return response.headers.getSetCookie();
}

/** The value a Set-Cookie header sets for `name`, or undefined. */
export function cookieValue(response: Response, name: string): string | undefined {
  for (const header of setCookies(response)) {
    const [pair] = header.split(';');
    const eq = pair!.indexOf('=');
    if (pair!.slice(0, eq) === name) return pair!.slice(eq + 1);
  }
  return undefined;
}
