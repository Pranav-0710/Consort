// The two cookies sign-in uses (#19, ADR 0002 "Cookies and Origin" and "OAuth state").
//
// The session cookie has the `__Host-` prefix, so the browser only accepts it from this host,
// over HTTPS, with path `/` and no Domain: a sibling subdomain can't set or overwrite it. The
// OAuth state cookie needs path `/auth/github`, which `__Host-` forbids, so it takes `__Secure-`.
import { base64url, fromBase64url, hmac, hmacVerify, randomToken } from './crypto.js';
import { OAUTH_STATE_TTL_MS } from '../directory/core.js';

export const SESSION_COOKIE = '__Host-consort_session';
export const STATE_COOKIE = '__Secure-consort_oauth';
const STATE_PATH = '/auth/github';

/** The value of the named cookie in a request, or undefined. */
export function readCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get('cookie');
  if (header === null) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

export function sessionCookie(token: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

export interface OAuthState {
  readonly state: string;
  readonly verifier: string;
  readonly created_at: number;
}

/** A new state and PKCE verifier, 32 random bytes each. */
export function newOAuthState(now: number): OAuthState {
  return { state: randomToken(32), verifier: randomToken(32), created_at: now };
}

/** The signed state cookie: base64url JSON, a dot, then its HMAC under the cookie key. */
export async function stateCookie(key: string, value: OAuthState): Promise<string> {
  const body = base64url(new TextEncoder().encode(JSON.stringify(value)));
  const signature = base64url(await hmac(key, `oauth_state:${body}`));
  const maxAge = OAUTH_STATE_TTL_MS / 1000;
  return `${STATE_COOKIE}=${body}.${signature}; Path=${STATE_PATH}; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

export function clearStateCookie(): string {
  return `${STATE_COOKIE}=; Path=${STATE_PATH}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

/**
 * The state cookie's contents if its signature is valid and it is under 10 minutes old, or
 * undefined. A forged, altered, expired or malformed cookie all look the same to the caller.
 */
export async function readStateCookie(
  request: Request,
  key: string,
  now: number,
): Promise<OAuthState | undefined> {
  const raw = readCookie(request, STATE_COOKIE);
  const dot = raw?.indexOf('.') ?? -1;
  if (raw === undefined || dot === -1) return undefined;
  const body = raw.slice(0, dot);
  const signature = fromBase64url(raw.slice(dot + 1));
  if (signature === undefined || !(await hmacVerify(key, `oauth_state:${body}`, signature))) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(fromBase64url(body)));
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== 'object') return undefined;
  const { state, verifier, created_at: createdAt } = value as Record<string, unknown>;
  if (typeof state !== 'string' || typeof verifier !== 'string' || typeof createdAt !== 'number') {
    return undefined;
  }
  // A minute's allowance for clocks that differ between the Worker instances that set and read it.
  if (createdAt > now + 60_000 || now - createdAt >= OAUTH_STATE_TTL_MS) return undefined;
  return { state, verifier, created_at: createdAt };
}
