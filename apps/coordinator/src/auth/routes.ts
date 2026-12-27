// Sign-in routes (#19, ADR 0002):
//
//   GET  /auth/github/start          sets the signed state cookie and sends the browser to GitHub
//   GET  /auth/github/callback       checks the state, exchanges the code, starts a session
//   POST /auth/logout                revokes this session
//   POST /auth/sign-out-everywhere   revokes every session of this user
//   GET  /v1/me                      the signed-in user and their project index hint
//
// The start route stores nothing, so looping it can't fill storage or block anyone else. Both
// OAuth routes are rate-limited per client before they reach the Directory. The callback checks
// the state cookie's signature, age and match with the query before anything else, then has the
// Directory mark the state used, and only then talks to GitHub. The GitHub token stays inside
// the GitHub port (github.ts): nothing here sees, stores or logs it.
import { protocolError, type ErrorCode } from '@consort/protocol';

import { SESSION_LIFETIME_MS } from '../directory/core.js';
import { errorResponse } from '../worker/routes/commands.js';

import { fromWebApp, refusal, sessionToken } from './authenticator.js';
import {
  clearSessionCookie,
  clearStateCookie,
  newOAuthState,
  readStateCookie,
  sessionCookie,
  stateCookie,
} from './cookies.js';
import { deriveUserId, newSession, pkceChallenge, sha256Hex } from './crypto.js';
import type { AuthDeps } from './session.js';

const ROUTES: Readonly<Record<string, string>> = {
  '/auth/github/start': 'GET',
  '/auth/github/callback': 'GET',
  '/auth/logout': 'POST',
  '/auth/sign-out-everywhere': 'POST',
  '/v1/me': 'GET',
};

/** Whether this path belongs to sign-in rather than to a project. */
export function isAuthPath(pathname: string): boolean {
  return Object.hasOwn(ROUTES, pathname);
}

/** Answers a sign-in route. Without configuration, every route answers 503. */
export async function handleAuth(request: Request, deps: AuthDeps | undefined): Promise<Response> {
  const url = new URL(request.url);
  const method = ROUTES[url.pathname];
  if (method === undefined) return new Response(null, { status: 404 });
  if (request.method !== method) return new Response(null, { status: 405, headers: { allow: method } });
  if (deps === undefined) return fail('sign_in_unavailable');
  try {
    switch (url.pathname) {
      case '/auth/github/start':
        return await start(request, url, deps);
      case '/auth/github/callback':
        return await callback(request, url, deps);
      case '/auth/logout':
        return await logout(request, deps);
      case '/auth/sign-out-everywhere':
        return await signOutEverywhere(request, deps);
      default:
        return await me(request, deps);
    }
  } catch (error) {
    // The Directory or a key failed. Nothing about the request is logged, only that it failed.
    deps.log.error('auth.failed', { error_name: error instanceof Error ? error.name : 'unknown' });
    return fail('sign_in_unavailable');
  }
}

async function start(request: Request, url: URL, deps: AuthDeps): Promise<Response> {
  if (!(await deps.rateLimit(`start:${clientKey(request)}`))) return fail('limit_exceeded');
  const state = newOAuthState(now(deps));
  const location = deps.github.authorizeUrl({
    state: state.state,
    challenge: await pkceChallenge(state.verifier),
    redirect_uri: redirectUri(url),
  });
  return redirect(location, [await stateCookie(deps.config.stateKey, state)]);
}

async function callback(request: Request, url: URL, deps: AuthDeps): Promise<Response> {
  if (!(await deps.rateLimit(`callback:${clientKey(request)}`))) return fail('limit_exceeded');
  // Every answer from here clears the state cookie: it is good for one attempt.
  const refused = (code: ErrorCode) => fail(code, [clearStateCookie()]);
  const cookie = await readStateCookie(request, deps.config.stateKey, now(deps));
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  if (cookie === undefined || state === null || code === null || code.length === 0 || code.length > 512) {
    return refused('unauthenticated');
  }
  const stateHash = await sha256Hex(state);
  if (stateHash !== (await sha256Hex(cookie.state))) return refused('unauthenticated');

  const consumed = await deps.directory.consumeOAuthState({
    epoch: deps.config.epoch,
    state_hash: stateHash,
  });
  if (!consumed.ok) return refused(refusal(consumed.code, deps.log)?.refused.code ?? 'unauthenticated');

  const profile = await deps.github.identify({
    code,
    verifier: cookie.verifier,
    redirect_uri: redirectUri(url),
  });
  if (profile === undefined) return refused('unauthenticated');

  const session = await newSession();
  const signedIn = await deps.directory.signIn({
    epoch: deps.config.epoch,
    user_id: await deriveUserId(deps.config.userIdKey, profile.id),
    github_id: profile.id,
    login: profile.login,
    session_hash: session.hash,
    session_id: session.session_id,
  });
  if (!signedIn.ok) return refused(refusal(signedIn.code, deps.log)?.refused.code ?? 'unauthenticated');
  deps.log.info('auth.signed_in', { user_id: signedIn.user.user_id });
  return redirect(`${deps.config.webOrigin}/`, [
    sessionCookie(session.token, SESSION_LIFETIME_MS / 1000),
    clearStateCookie(),
  ]);
}

async function logout(request: Request, deps: AuthDeps): Promise<Response> {
  if (!fromWebApp(request, deps.config.webOrigin, false)) return fail('origin_refused');
  const token = sessionToken(request);
  if (token !== undefined) {
    const result = await deps.directory.logout({
      epoch: deps.config.epoch,
      session_hash: await sha256Hex(token),
    });
    if (!result.ok) {
      const answer = refusal(result.code, deps.log);
      if (answer !== null) return fail(answer.refused.code);
    }
  }
  // Logging out without a session, or twice, still clears the cookie and succeeds.
  return new Response(null, { status: 204, headers: noStore([clearSessionCookie()]) });
}

async function signOutEverywhere(request: Request, deps: AuthDeps): Promise<Response> {
  if (!fromWebApp(request, deps.config.webOrigin, false)) return fail('origin_refused');
  const token = sessionToken(request);
  if (token === undefined) return fail('unauthenticated');
  const result = await deps.directory.signOutEverywhere({
    epoch: deps.config.epoch,
    session_hash: await sha256Hex(token),
  });
  if (!result.ok) return fail(refusal(result.code, deps.log)?.refused.code ?? 'unauthenticated');
  return new Response(null, { status: 204, headers: noStore([clearSessionCookie()]) });
}

async function me(request: Request, deps: AuthDeps): Promise<Response> {
  if (!fromWebApp(request, deps.config.webOrigin, false)) return fail('origin_refused');
  const token = sessionToken(request);
  if (token === undefined) return fail('unauthenticated');
  const result = await deps.directory.me({ epoch: deps.config.epoch, session_hash: await sha256Hex(token) });
  if (!result.ok) return fail(refusal(result.code, deps.log)?.refused.code ?? 'unauthenticated');
  // The index is a hint for listing: a project's name and the caller's role come from that
  // project's coordinator, after it checks membership (#20).
  return Response.json(
    {
      user: result.user,
      session: { expires_at: new Date(result.session.expires_at).toISOString() },
      projects: result.projects,
    },
    { status: 200, headers: noStore() },
  );
}

const now = (deps: AuthDeps) => (deps.now ?? Date.now)();

/** The callback URL on this Worker. It must match the GitHub app's registered callback. */
const redirectUri = (url: URL) => `${url.origin}/auth/github/callback`;

/** Cloudflare sets `CF-Connecting-IP` on every request; it is the key, never logged. */
/** Who a rate limit counts against: the connecting address Cloudflare reports. */
export const clientKey = (request: Request) => request.headers.get('cf-connecting-ip') ?? 'unknown';

function noStore(cookies: readonly string[] = []): Headers {
  const headers = new Headers({ 'cache-control': 'no-store' });
  for (const cookie of cookies) headers.append('set-cookie', cookie);
  return headers;
}

function redirect(location: string, cookies: readonly string[]): Response {
  const headers = noStore(cookies);
  headers.set('location', location);
  return new Response(null, { status: 302, headers });
}

function fail(code: ErrorCode, cookies: readonly string[] = []): Response {
  const response = errorResponse(protocolError(code));
  const headers = noStore(cookies);
  response.headers.forEach((value, name) => headers.set(name, value));
  return new Response(response.body, { status: response.status, headers });
}
