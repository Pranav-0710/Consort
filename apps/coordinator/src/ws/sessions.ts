// What a project remembers about web sessions that ended (#19, ADR 0002 "Closing sockets").
//
// Closing a session's sockets is not enough: an upgrade the Worker authenticated before the
// logout can arrive after the closure ran. So the closure is recorded in the same call, and an
// upgrade it covers is refused. The same holds for an epoch raise, which ends every older session.
import { first, type SqlPort } from '../db/sql.js';

import type { SocketIdentity } from './sockets.js';

/** Sent by the Directory (src/directory/closer.ts). Safe to repeat. */
export type WebClosure =
  /** One session ended. `until` is when it would have expired, in milliseconds since the epoch. */
  | { readonly credential: string; readonly until: number }
  /** Every web session from an epoch below this one ended. */
  | { readonly kind: 'web'; readonly below_epoch: number };

/** `ok: false` means the project could not serve it, and the Directory should try again. */
export type WebClosureResult = { readonly ok: true; readonly closed: number } | { readonly ok: false };

const CREDENTIAL = /^[A-Za-z0-9_-]{1,128}$/;
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;

export function isWebClosure(value: unknown): value is WebClosure {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if ('kind' in v) return v['kind'] === 'web' && positive(v['below_epoch']) && !('credential' in v);
  return typeof v['credential'] === 'string' && CREDENTIAL.test(v['credential']) && positive(v['until']);
}

export function recordClosure(sql: SqlPort, closure: WebClosure, now: number): void {
  if ('kind' in closure) {
    // Never lowered: a late, repeated delivery of an older raise changes nothing.
    sql.exec(
      'UPDATE web_sessions SET min_web_epoch = max(min_web_epoch, ?) WHERE id = 1',
      closure.below_epoch,
    );
  } else if (closure.until > now) {
    sql.exec(
      `INSERT INTO revoked_credentials (credential, until) VALUES (?, ?)
       ON CONFLICT (credential) DO UPDATE SET until = max(until, excluded.until)`,
      closure.credential,
      closure.until,
    );
  }
}

/** Whether the session or credential behind an upgrade has ended since it was authenticated. */
export function hasEnded(sql: SqlPort, identity: SocketIdentity, now: number): boolean {
  const revoked = first(
    sql.exec<{ n: number }>(
      'SELECT count(*) AS n FROM revoked_credentials WHERE credential = ?',
      identity.credential,
    ),
  );
  if (revoked?.n !== 0) return true;
  const { session } = identity;
  if (session === undefined) return false;
  if (session.expires_at <= now) return true;
  return session.epoch < sql.exec<{ e: number }>('SELECT min_web_epoch AS e FROM web_sessions').one().e;
}

/** Forgets sessions that have expired, and so can no longer authenticate an upgrade. */
export function pruneRevoked(sql: SqlPort, now: number): void {
  sql.exec('DELETE FROM revoked_credentials WHERE until <= ?', now);
}

export function earliestRevokedExpiry(sql: SqlPort): number | undefined {
  return (
    first(sql.exec<{ at: number | null }>('SELECT min(until) AS at FROM revoked_credentials'))?.at ??
    undefined
  );
}
