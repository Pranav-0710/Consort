// Hashing, signing and random values for sign-in (#19). Web Crypto only, so the same code runs in
// the Worker and in Node's tests.
import { platformCredential } from '@consort/protocol';

const encoder = new TextEncoder();

export function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64url(text: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  try {
    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** `n` random bytes in base64url. */
export function randomToken(bytes: number): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256Hex(text: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
}

function hmacKey(secret: string) {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

export async function hmac(secret: string, text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(secret), encoder.encode(text)));
}

/** Checks an HMAC in constant time, through Web Crypto's own verify. */
export async function hmacVerify(secret: string, text: string, signature: Uint8Array): Promise<boolean> {
  return crypto.subtle.verify('HMAC', await hmacKey(secret), signature, encoder.encode(text));
}

/**
 * The user ID for a GitHub account: `usr_` and the first 32 hex characters of HMAC-SHA-256,
 * keyed by USER_ID_KEY, over `github:<id>` (ADR 0002, "User IDs"). The same account always gets
 * the same ID, including after a Directory restore, and without the key the ID can't be traced
 * back to the account.
 */
export async function deriveUserId(userIdKey: string, githubId: number): Promise<string> {
  const mac = await hmac(userIdKey, `github:${githubId}`);
  return `usr_${hex(mac.buffer as ArrayBuffer).slice(0, 32)}`;
}

/** The PKCE S256 challenge for a verifier (RFC 7636). */
export async function pkceChallenge(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(verifier))));
}

/** A new web session: the cookie's value, its hash, and its public socket tag. */
export async function newSession(): Promise<{ token: string; hash: string; session_id: string }> {
  // `consort_web_…`, so the secret scanner recognises a pasted cookie (#26).
  const token = platformCredential('web', randomToken(32));
  // 16 bytes is 22 base64url characters, the form ADR 0002 gives `session_id`.
  return { token, hash: await sha256Hex(token), session_id: randomToken(16) };
}
