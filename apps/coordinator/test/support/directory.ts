// Sign-in fixtures (#19): a Directory on Node's SQLite, a fake GitHub and the Worker's auth deps.
// Nothing here talks to GitHub or Cloudflare.
import { DirectoryCore } from '../../src/directory/core.js';
import type { GitHubPort, GitHubProfile } from '../../src/auth/github.js';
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
  };
  return { storage, core, stub, alarms };
}

/**
 * A GitHub that answers each code with the profile mapped to it, and records every token it
 * issued, so tests can search storage and logs for them.
 */
export function fakeGitHub(profiles: Record<string, GitHubProfile> = {}) {
  const tokens: string[] = [];
  const exchanges: Array<{ code: string; verifier: string }> = [];
  const port: GitHubPort = {
    authorizeUrl: ({ state, challenge, redirect_uri }) =>
      `https://github.test/authorize?state=${state}&code_challenge=${challenge}&redirect_uri=${encodeURIComponent(redirect_uri)}`,
    identify: ({ code, verifier }) => {
      exchanges.push({ code, verifier });
      const profile = profiles[code];
      if (profile !== undefined) tokens.push(['gho', 'faketoken', code.padEnd(36, 'x')].join('_'));
      return Promise.resolve(profile);
    },
  };
  return { port, tokens, exchanges, profiles };
}

export function authDeps(
  overrides: Partial<AuthDeps> & { lines?: string[] } = {},
): AuthDeps & { lines: string[] } {
  const lines = overrides.lines ?? [];
  return {
    config: CONFIG,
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
