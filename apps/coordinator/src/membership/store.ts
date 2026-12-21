// Membership and invitations, in the project's own storage (#20). The project coordinator is the
// only authority on membership: the Directory's index is a hint for listing (ADR 0002).
//
// A member's version is their `member` record's version, and the project's membership-policy
// version is in `meta`. Every membership change raises both, in the transaction that makes it.
import { protocolError, sha256Hex, utf8Encode, type Role } from '@consort/protocol';

import { base64url } from '../auth/crypto.js';
import { first, type SqlPort } from '../db/sql.js';
import type { AuthorityPort, AuthorityResult } from '../mutations/registry.js';

/** How long an invitation can be accepted. Provisional (#69). */
export const INVITATION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/** How many index updates one delivery carries. */
export const INDEX_BATCH = 50;
/** First retry of a failed index delivery; it doubles up to the cap. */
export const INDEX_RETRY_MS = 5_000;
export const INDEX_RETRY_MAX_MS = 15 * 60 * 1000;

const NOT_A_MEMBER: AuthorityResult = { ok: false, error: protocolError('not_a_member') };

export function activeMember(sql: SqlPort, userId: string): { readonly role: Role } | undefined {
  return first(
    sql.exec<{ role: Role }>("SELECT role FROM members WHERE user_id = ? AND state = 'active'", userId),
  );
}

export function policyVersion(sql: SqlPort): number {
  return sql.exec<{ v: number }>('SELECT membership_policy_version AS v FROM meta WHERE id = 1').one().v;
}

/** Raises the membership-policy version and returns the new one. */
export function raisePolicy(sql: SqlPort): number {
  return sql
    .exec<{ v: number }>(
      'UPDATE meta SET membership_policy_version = membership_policy_version + 1 WHERE id = 1 RETURNING membership_policy_version AS v',
    )
    .one().v;
}

export function activeAdmins(sql: SqlPort): number {
  return sql
    .exec<{ n: number }>("SELECT count(*) AS n FROM members WHERE role = 'admin' AND state = 'active'")
    .one().n;
}

/**
 * Current standing, read inside every transaction (rule H01). Only people are members. Agents
 * and evidence collectors act through credentials, which pairing (#21) and run binding (#24)
 * add; until then they are refused.
 */
export const MEMBERSHIP_AUTHORITY: AuthorityPort = {
  resolve(sql, principal) {
    if (principal.kind !== 'human') return NOT_A_MEMBER;
    const member = activeMember(sql, principal.user_id);
    if (member === undefined) return NOT_A_MEMBER;
    return { ok: true, authority: { role: member.role, membership_policy_version: policyVersion(sql) } };
  },
};

/**
 * Adds a member, or re-admits a removed one, outside the command path: at creation and when an
 * invitation is accepted. Returns their new member version.
 */
export function admit(sql: SqlPort, userId: string, role: Role, now: string): number {
  sql.exec(
    `INSERT INTO members (user_id, role, state, joined_at, updated_at) VALUES (?, ?, 'active', ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET role = excluded.role, state = 'active',
       joined_at = excluded.joined_at, updated_at = excluded.updated_at`,
    userId,
    role,
    now,
    now,
  );
  const bumped = first(
    sql.exec<{ version: number }>(
      "UPDATE records SET version = version + 1, updated_at = ? WHERE id = ? AND type = 'member' RETURNING version",
      now,
      userId,
    ),
  );
  if (bumped !== undefined) return bumped.version;
  sql.exec(
    "INSERT INTO records (id, type, version, created_at, updated_at) VALUES (?, 'member', 1, ?, ?)",
    userId,
    now,
    now,
  );
  return 1;
}

/** Queues the change for the Directory's index. A newer change for the same user replaces it. */
export function queueIndexUpdate(
  sql: SqlPort,
  update: { readonly user_id: string; readonly membership_version: number; readonly listed: boolean },
  now: string,
): void {
  sql.exec(
    `INSERT INTO index_updates (user_id, membership_version, listed, attempts, next_attempt_at, created_at)
     VALUES (?, ?, ?, 0, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET membership_version = excluded.membership_version,
       listed = excluded.listed, attempts = 0, next_attempt_at = excluded.next_attempt_at,
       created_at = excluded.created_at`,
    update.user_id,
    update.membership_version,
    update.listed ? 1 : 0,
    now,
    now,
  );
}

/**
 * Revokes a removed member's paired credentials (#21), in the transaction that removes them, so
 * none authenticates again. A pairing they confirmed but whose device has not claimed it yet is
 * denied when the device polls, because the confirmation no longer holds. Closing the credentials'
 * sockets, cancelling their deliveries and the revocation events arrive with #22.
 */
export function revokeMemberCredentials(sql: SqlPort, userId: string, now: string): void {
  sql.exec(
    `UPDATE credentials SET state = 'revoked', revoked_at = ?, revoked_reason = 'member_removed'
     WHERE user_id = ? AND state = 'active'`,
    now,
    userId,
  );
}

/** A new invitation token and the hash that is stored in its place. */
export function newInvitationToken(): { readonly token: string; readonly hash: string } {
  const token = `consort_invite_${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
  return { token, hash: invitationTokenHash(token) };
}

/** Lowercase hex SHA-256 of the token, the same as the Worker's `sha256Hex`. */
export function invitationTokenHash(token: string): string {
  return sha256Hex(utf8Encode(token));
}
