// Revoking paired credentials (#22; rules H06 and H11; invariant 10; stress E02 to E04). Revoking
// marks the credential, detaches its active runs and cancels what was waiting for them, with an
// event for each, in one transaction. After the commit every socket of those runs is closed as
// `revoked`, and every later request with the credential gets `credential_revoked`, a retry of an
// earlier command included: standing is resolved before any receipt is read.
//
// It keeps the credential's row, its runs and everything they reported. It cannot recall what was
// already delivered, and no event says that the agent's own process stopped.
import { protocolError } from '@consort/protocol';

import { defineHandler, type AnyHandler, type MutationContext } from '../mutations/registry.js';
import { credentialBy } from '../pairing/store.js';

import { detachRunsOf } from './runs.js';

type Revoking =
  | MutationContext<'credential.revoke'>
  | MutationContext<'credential.revoke_self'>
  | MutationContext<'member.remove'>;

/** Revokes one credential. Returns false, changing nothing, if it already was. */
function revoke(
  context: Revoking,
  id: string,
  reason: string,
  runs: 'credential_revoked' | 'member_removed',
): boolean {
  const credential = credentialBy(context.sql, { id });
  if (credential?.state !== 'active') return false;
  context.sql.exec(
    "UPDATE credentials SET state = 'revoked', revoked_at = ?, revoked_reason = ? WHERE credential_id = ?",
    context.now,
    reason,
    id,
  );
  context.emit({
    type: 'credential.revoked',
    record: { type: 'credential', id, version: context.bumpRecord(id) },
    payload: { kind: credential.kind, user_id: credential.user_id, reason },
  });
  detachRunsOf(context, { credential: id }, runs);
  return true;
}

/**
 * Revokes every credential a removed member confirmed, in the change that removes them. Pairings
 * they confirmed that no device has collected have no credential yet: `denyConfirmedPairings` ends
 * those.
 */
export function revokeCredentialsOf(context: MutationContext<'member.remove'>, userId: string): void {
  const active = context.sql
    .exec<{ credential_id: string }>(
      `SELECT credential_id FROM credentials WHERE user_id = ? AND state = 'active'
       ORDER BY created_at, credential_id`,
      userId,
    )
    .toArray();
  for (const { credential_id: id } of active) revoke(context, id, 'member_removed', 'member_removed');
}

const revokeCredential = defineHandler({
  type: 'credential.revoke',
  /** The person it acts for, or an admin. */
  authorize({ sql, principal, authority, payload }) {
    const holder = credentialBy(sql, { id: payload.credential_id })?.user_id;
    const own = principal.kind === 'human' && principal.user_id === holder;
    return own || authority.role === 'admin'
      ? undefined
      : protocolError('not_authorized', { field: 'payload.credential_id' });
  },
  apply(context) {
    const { credential_id: id, reason } = context.payload;
    return { result: { credential_id: id, changed: revoke(context, id, reason, 'credential_revoked') } };
  },
});

const revokeSelf = defineHandler({
  type: 'credential.revoke_self',
  // It ends for everything the credential covers.
  scope: ({ authority }) => (authority.scope === 'project' ? 'project' : [...(authority.scope ?? [])]),
  apply(context) {
    const { principal } = context;
    if (principal.kind !== 'adapter' && principal.kind !== 'evidence_collector') {
      throw new TypeError('credential.revoke_self is for paired credentials only');
    }
    const id = principal.kind === 'adapter' ? principal.credential_id : principal.collector_id;
    return {
      result: {
        credential_id: id,
        changed: revoke(context, id, context.payload.reason, 'credential_revoked'),
      },
    };
  },
});

export const CREDENTIAL_HANDLERS: readonly AnyHandler[] = [revokeCredential, revokeSelf];
