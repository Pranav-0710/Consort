// Membership commands (#20): invitations, role changes and removal, all through the single
// mutation path (rule H01). Accepting an invitation is not a command, because the person is not
// a member yet: CoordinatorCore.acceptInvitation does it.
//
// The project always keeps an active admin (rule H03, stress A06). A change that would leave it
// without one is refused unless it names `successor_user_id`, another active member, who becomes
// an admin in the same change.
import type { Role } from '@consort/protocol';

import {
  activeAdmins,
  activeMember,
  INVITATION_LIFETIME_MS,
  newInvitationToken,
  queueIndexUpdate,
  raisePolicy,
  revokeMemberCredentials,
} from '../membership/store.js';
import type { Principal } from '../mutations/principal.js';
import { defineHandler, type AnyHandler, type MutationContext } from '../mutations/registry.js';
import { CONFIRMATION_LAPSED, denyConfirmedPairings } from '../pairing/store.js';

import { detachRunsOf } from './runs.js';

type MemberChange = MutationContext<'member.set_role'> | MutationContext<'member.remove'>;

/** The catalogue admits only people to these commands. */
function userOf(principal: Principal): string {
  if (principal.kind !== 'human') throw new TypeError('membership commands are for people only');
  return principal.user_id;
}

function requireActive(context: MemberChange, userId: string, field: string): { readonly role: Role } {
  const member = activeMember(context.sql, userId);
  if (member === undefined) context.reject('not_a_member', field);
  return member;
}

function setRole(context: MemberChange, userId: string, from: Role, to: Role): void {
  context.sql.exec('UPDATE members SET role = ?, updated_at = ? WHERE user_id = ?', to, context.now, userId);
  const version = context.bumpRecord(userId);
  context.emit({
    type: 'member.role_changed',
    record: { type: 'member', id: userId, version },
    payload: { role: to, previous_role: from },
  });
  queueIndexUpdate(context.sql, { user_id: userId, membership_version: version, listed: true }, context.now);
}

/**
 * Revokes every pending invitation the person created. Only admins can invite, so this runs when
 * someone stops being an admin, in the same change: otherwise a removed or demoted admin could
 * keep a token and accept it later, undoing the change.
 */
function revokeInvitationsBy(context: MemberChange, userId: string): void {
  const revoked = context.sql
    .exec<{ invitation_id: string }>(
      `UPDATE invitations SET state = 'revoked', settled_at = ?
       WHERE invited_by = ? AND state = 'pending' RETURNING invitation_id`,
      context.now,
      userId,
    )
    .toArray();
  for (const { invitation_id: id } of revoked) {
    const version = context.bumpRecord(id);
    context.emit({ type: 'invitation.revoked', record: { type: 'invitation', id, version } });
  }
}

/**
 * Promotes the named successor, if any, then refuses the change if no active admin is left.
 * Returns whether the successor's role changed.
 */
function keepAnAdmin(context: MemberChange, target: string): boolean {
  const successor = context.payload.successor_user_id;
  let promoted = false;
  if (successor !== undefined) {
    const field = 'payload.successor_user_id';
    if (successor === target) context.reject('invalid_payload', field);
    const member = requireActive(context, successor, field);
    if (member.role !== 'admin') {
      setRole(context, successor, member.role, 'admin');
      promoted = true;
    }
  }
  if (activeAdmins(context.sql) === 0) context.reject('last_admin', 'payload.successor_user_id');
  return promoted;
}

const createInvitation = defineHandler({
  type: 'invitation.create',
  apply(context) {
    const { token, hash } = newInvitationToken();
    const record = context.createRecord('invitation', 'invitation');
    const expiresAt = new Date(Date.parse(context.now) + INVITATION_LIFETIME_MS).toISOString();
    const { role, note } = context.payload;
    context.sql.exec(
      `INSERT INTO invitations (invitation_id, token_hash, role, note, invited_by, created_at, expires_at, state)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
      record.id,
      hash,
      role,
      note ?? null,
      userOf(context.principal),
      context.now,
      expiresAt,
    );
    context.emit({
      type: 'invitation.created',
      record: { type: 'invitation', id: record.id, version: record.version },
      payload: { role, expires_at: expiresAt },
    });
    return {
      result: { invitation_id: record.id, role, expires_at: expiresAt },
      revealed: { token },
    };
  },
});

const revokeInvitation = defineHandler({
  type: 'invitation.revoke',
  target: (payload) => payload.invitation_id,
  apply(context) {
    const id = context.payload.invitation_id;
    const row = context.sql
      .exec<{ state: string }>('SELECT state FROM invitations WHERE invitation_id = ?', id)
      .toArray()[0];
    if (row?.state !== 'pending') context.reject('invitation_invalid', 'payload.invitation_id');
    context.sql.exec(
      "UPDATE invitations SET state = 'revoked', settled_at = ? WHERE invitation_id = ?",
      context.now,
      id,
    );
    const version = context.bumpRecord(id);
    context.emit({ type: 'invitation.revoked', record: { type: 'invitation', id, version } });
    return { result: { invitation_id: id } };
  },
});

const setMemberRole = defineHandler({
  type: 'member.set_role',
  apply(context) {
    const { user_id: target, role } = context.payload;
    const member = requireActive(context, target, 'payload.user_id');
    const changed = member.role !== role;
    if (changed) setRole(context, target, member.role, role);
    if (member.role === 'admin' && role !== 'admin') revokeInvitationsBy(context, target);
    // A reader's credentials act for nothing. If they are promoted again, the adapter registers anew.
    if (role === 'reader') detachRunsOf(context, target, 'member_demoted');
    const promoted = keepAnAdmin(context, target);
    if (!changed && !promoted) return { result: { changed: false } };
    return { result: { changed: true, membership_policy_version: raisePolicy(context.sql) } };
  },
});

const removeMember = defineHandler({
  type: 'member.remove',
  apply(context) {
    const { user_id: target, reason } = context.payload;
    requireActive(context, target, 'payload.user_id');
    context.sql.exec(
      "UPDATE members SET state = 'removed', updated_at = ? WHERE user_id = ?",
      context.now,
      target,
    );
    const version = context.bumpRecord(target);
    context.emit({
      type: 'member.removed',
      record: { type: 'member', id: target, version },
      payload: { reason },
    });
    queueIndexUpdate(
      context.sql,
      { user_id: target, membership_version: version, listed: false },
      context.now,
    );
    revokeMemberCredentials(context.sql, target, context.now);
    detachRunsOf(context, target, 'member_removed');
    for (const { pairing_id: id, kind } of denyConfirmedPairings(context.sql, target, context.now)) {
      context.emit({
        type: 'pairing.denied',
        record: { type: 'pairing', id, version: context.bumpRecord(id) },
        payload: { kind, reason: CONFIRMATION_LAPSED },
      });
    }
    revokeInvitationsBy(context, target);
    keepAnAdmin(context, target);
    return { result: { membership_policy_version: raisePolicy(context.sql) } };
  },
});

export const MEMBERSHIP_HANDLERS: readonly AnyHandler[] = [
  createInvitation,
  revokeInvitation,
  setMemberRole,
  removeMember,
];
