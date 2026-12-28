// Issues and checks cursors (issue #13; rule H06; stress E04, G03, G04).
//
// A cursor is a signed position in one view. It never grants access: every read resolves the
// caller's current standing first, builds the view that standing allows, and only then compares
// the cursor's claims with that view. The signing key is random per project, is created on first
// use and never leaves the project's object.
import { sha256Hex, utf8Encode, type Cursor } from '@consort/protocol';
import { formatCursor, parseCursor, signedPart, type CursorClaims } from '@consort/protocol/internal';

import { first, type SqlPort } from '../db/sql.js';
import type { ProjectMeta } from '../mutations/apply.js';
import type { Principal } from '../mutations/principal.js';
import type { Authority } from '../mutations/registry.js';
import { windowScope } from '../mutations/windows.js';

/** What one principal may follow now, derived from its current standing on every read. */
export interface View {
  readonly kind: 'web' | 'adapter';
  readonly meta: ProjectMeta;
  readonly authority: Authority;
  readonly principal: CursorClaims['principal'];
  /** Changes whenever the principal's credential scope or bound run does. */
  readonly scopeKey: string;
  /** The standing this view was built from. A subscription begun under another must resync. */
  readonly stamp: string;
}

/**
 * The caller's view, or undefined when its kind of principal has none: an evidence collector, or an
 * adapter that is not acting as one of its runs.
 */
export function viewFor(principal: Principal, authority: Authority, meta: ProjectMeta): View | undefined {
  if (principal.kind === 'evidence_collector' || principal.kind === 'adapter') return undefined;
  const adapter = principal.kind === 'agent_run';
  // The core never hands over an agent without a verified run; refuse rather than guess.
  if (adapter && authority.run_id === undefined) return undefined;
  const scopeKey = sha256Hex(utf8Encode(windowScope(authority))).slice(0, 16);
  return {
    kind: adapter ? 'adapter' : 'web',
    meta,
    authority,
    principal: adapter
      ? { kind: 'agent_run', id: authority.run_id! }
      : { kind: 'human', id: principal.user_id },
    scopeKey,
    stamp: `${authority.membership_policy_version}:${scopeKey}`,
  };
}

export type SnapshotReason =
  'cursor_invalid' | 'history_compacted' | 'scope_changed' | 'recovery_epoch_changed' | 'gap_unavailable';

export type CursorCheck =
  | {
      readonly ok: true;
      readonly seq: number;
      /** For a run's snapshot cursor: the event the snapshot was taken at. */
      readonly snapshotBoundary?: number;
    }
  | { readonly ok: false; readonly reason: SnapshotReason };

/**
 * A cursor for a position in the view. `snapshotBoundary` marks a run's snapshot cursor with the
 * event its snapshot was taken at, so presenting the cursor later proves which snapshot it holds.
 */
export function issueCursor(sql: SqlPort, view: View, seq: number, snapshotBoundary?: number): Cursor {
  const claims: CursorClaims = {
    project_id: view.meta.project_id,
    recovery_epoch: view.meta.recovery_epoch,
    principal: view.principal,
    scope:
      view.kind === 'web'
        ? `events:${view.scopeKey}`
        : snapshotBoundary === undefined
          ? `run-inbox:${view.scopeKey}`
          : `run-snapshot:${view.scopeKey}:${snapshotBoundary}`,
    membership_policy_version: view.authority.membership_policy_version,
    seq,
    retention_boundary: retentionFloor(sql),
  };
  return formatCursor(claims, sign(sql, signedPart(claims)));
}

/**
 * Checks a cursor against the caller's current view. A bad signature, or another project's,
 * principal's or kind of view's cursor, is simply invalid: the answer says nothing about what it
 * would have opened.
 */
export function checkCursor(sql: SqlPort, view: View, text: string | null): CursorCheck {
  const parsed = text === null ? undefined : parseCursor(text);
  if (parsed === undefined || !equal(sign(sql, parsed.signedPart), parsed.signature)) {
    return refuse('cursor_invalid');
  }
  const { claims } = parsed;
  if (
    claims.project_id !== view.meta.project_id ||
    claims.principal.kind !== view.principal.kind ||
    claims.principal.id !== view.principal.id
  ) {
    return refuse('cursor_invalid');
  }
  const [name, scopeKey, boundary] = claims.scope.split(':');
  const names = view.kind === 'web' ? ['events'] : ['run-inbox', 'run-snapshot'];
  if (!names.includes(name ?? '')) return refuse('cursor_invalid');
  if (claims.recovery_epoch !== view.meta.recovery_epoch) return refuse('recovery_epoch_changed');
  if (
    scopeKey !== view.scopeKey ||
    claims.membership_policy_version !== view.authority.membership_policy_version
  ) {
    return refuse('scope_changed');
  }
  // The floor only rises, so a cursor from above it belongs to history this object does not hold.
  if (claims.retention_boundary > retentionFloor(sql)) return refuse('cursor_invalid');
  const held = view.kind === 'web' ? eventsHeldAfter(sql, claims.seq) : inboxHeldAfter(sql, view, claims.seq);
  if (held !== true) return refuse(held);
  return {
    ok: true,
    seq: claims.seq,
    ...(name === 'run-snapshot' ? { snapshotBoundary: Number(boundary) } : {}),
  };
}

/** The oldest event still kept. Events before it have been compacted. */
export function retentionFloor(sql: SqlPort): number {
  return first(sql.exec<{ floor: number }>('SELECT retention_floor AS floor FROM replay_state'))?.floor ?? 1;
}

/** The last event written, even if every event has since been compacted. */
export function headSeq(sql: SqlPort): number {
  const last = first(sql.exec<{ seq: number | null }>('SELECT max(seq) AS seq FROM events'))?.seq ?? 0;
  return Math.max(last, retentionFloor(sql) - 1);
}

/**
 * Compacts the log: events before `floor` are deleted, and a cursor that still needs one gets a
 * snapshot instead. The retention policy (#73) decides when. The floor never falls, and never
 * passes the end of the log. Runs inside the caller's transaction.
 */
export function compactEvents(sql: SqlPort, floor: number): void {
  const next = Math.min(Math.max(floor, retentionFloor(sql)), headSeq(sql) + 1);
  sql.exec('UPDATE replay_state SET retention_floor = ?', next);
  sql.exec('DELETE FROM events WHERE seq < ?', next);
}

/** True when every event after `seq` is still kept, otherwise why a snapshot is needed. */
export function eventsHeldAfter(sql: SqlPort, seq: number): true | SnapshotReason {
  if (seq > headSeq(sql)) return 'cursor_invalid';
  return seq >= retentionFloor(sql) - 1 ? true : 'history_compacted';
}

/** The same for a run's inbox, whose positions have no gaps until settled rows are pruned (#73). */
function inboxHeldAfter(sql: SqlPort, view: View, seq: number): true | SnapshotReason {
  const last =
    first(
      sql.exec<{ seq: number }>(
        'SELECT last_seq AS seq FROM outbox_positions WHERE run_id = ?',
        view.principal.id,
      ),
    )?.seq ?? 0;
  if (seq > last) return 'cursor_invalid';
  if (seq === last) return true;
  const next = first(
    sql.exec('SELECT 1 AS n FROM outbox WHERE run_id = ? AND seq = ?', view.principal.id, seq + 1),
  );
  return next === undefined ? 'history_compacted' : true;
}

function refuse(reason: SnapshotReason): CursorCheck {
  return { ok: false, reason };
}

/**
 * HMAC-SHA-256 (RFC 2104), hex. Built on the protocol's synchronous SHA-256, because a cursor is
 * signed inside synchronous delivery and Web Crypto is asynchronous.
 */
export function hmacSha256Hex(key: Uint8Array, message: Uint8Array): string {
  const padded = new Uint8Array(64);
  padded.set(key.length > 64 ? fromHex(sha256Hex(key)) : key);
  const inner = new Uint8Array(64 + message.length);
  inner.set(padded.map((byte) => byte ^ 0x36));
  inner.set(message, 64);
  const outer = new Uint8Array(96);
  outer.set(padded.map((byte) => byte ^ 0x5c));
  outer.set(fromHex(sha256Hex(inner)), 64);
  return sha256Hex(outer);
}

function sign(sql: SqlPort, text: string): string {
  return hmacSha256Hex(cursorKey(sql), utf8Encode(text));
}

function cursorKey(sql: SqlPort): Uint8Array {
  const stored = first(sql.exec<{ key: string | null }>('SELECT cursor_key AS key FROM replay_state'))?.key;
  if (typeof stored === 'string') return fromHex(stored);
  const key = crypto.getRandomValues(new Uint8Array(32));
  sql.exec(
    'UPDATE replay_state SET cursor_key = ?',
    [...key].map((byte) => byte.toString(16).padStart(2, '0')).join(''),
  );
  return key;
}

function fromHex(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));
}

/** Compares without stopping at the first difference. */
function equal(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}
