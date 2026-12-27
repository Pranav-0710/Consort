// Deciding a pairing request (#21), through the single mutation path (rule H01). People only:
// the catalogue refuses agent runs and collectors. Confirming is limited to packages the
// confirming person owns, checked against current ownership inside the transaction, so an owner
// removed or replaced while the review screen stayed open is refused (stress A03).
//
// Confirming issues nothing: the credential is created when the device next polls, and only its
// hash is kept (CoordinatorCore.pollPairing).
import { protocolError } from '@consort/protocol';

import { first, type SqlPort } from '../db/sql.js';
import type { Principal } from '../mutations/principal.js';
import { defineHandler, type AnyHandler, type MutationContext } from '../mutations/registry.js';

type Context = MutationContext<'pairing.confirm'> | MutationContext<'pairing.deny'>;

function userOf(principal: Principal): string {
  if (principal.kind !== 'human') throw new TypeError('pairing decisions are for people only');
  return principal.user_id;
}

/** The request, which must still be pending and unexpired to be decided. */
function requirePending(context: Context): { readonly kind: string } {
  const row = first(
    context.sql.exec<{ kind: string; state: string; expires_at: string }>(
      'SELECT kind, state, expires_at FROM pairings WHERE pairing_id = ?',
      context.payload.pairing_id,
    ),
  );
  if (row === undefined || row.state !== 'pending' || row.expires_at <= context.now) {
    context.reject('pairing_invalid', 'payload.pairing_id');
  }
  return row;
}

function packageOwner(sql: SqlPort, packageId: string): string | undefined {
  return first(
    sql.exec<{ owner: string }>(
      'SELECT owner_user_id AS owner FROM packages WHERE package_id = ?',
      packageId,
    ),
  )?.owner;
}

const confirmPairing = defineHandler({
  type: 'pairing.confirm',
  target: (payload) => payload.pairing_id,
  authorize({ sql, principal, payload }) {
    for (const [index, id] of payload.package_ids.entries()) {
      if (principal.kind !== 'human' || packageOwner(sql, id) !== principal.user_id) {
        return protocolError('not_authorized', { field: `payload.package_ids.${index}` });
      }
    }
    return undefined;
  },
  apply(context) {
    const { pairing_id: id, package_ids: packageIds } = context.payload;
    if (new Set(packageIds).size !== packageIds.length)
      context.reject('invalid_payload', 'payload.package_ids');
    const { kind } = requirePending(context);
    context.sql.exec(
      `UPDATE pairings SET state = 'confirmed', decided_by = ?, decided_at = ?, decision_request_id = ?,
         package_ids = ?, client_hash = NULL
       WHERE pairing_id = ?`,
      userOf(context.principal),
      context.now,
      context.command.envelope.request_id,
      JSON.stringify(packageIds),
      id,
    );
    const version = context.bumpRecord(id);
    context.emit({
      type: 'pairing.confirmed',
      record: { type: 'pairing', id, version },
      payload: { kind, package_ids: packageIds },
    });
    return { result: { pairing_id: id, kind, package_ids: packageIds } };
  },
});

const denyPairing = defineHandler({
  type: 'pairing.deny',
  target: (payload) => payload.pairing_id,
  apply(context) {
    const { pairing_id: id, reason } = context.payload;
    const { kind } = requirePending(context);
    context.sql.exec(
      `UPDATE pairings SET state = 'denied', decided_by = ?, decided_at = ?, decision_request_id = ?,
         deny_reason = ?, client_hash = NULL
       WHERE pairing_id = ?`,
      userOf(context.principal),
      context.now,
      context.command.envelope.request_id,
      reason ?? null,
      id,
    );
    const version = context.bumpRecord(id);
    context.emit({ type: 'pairing.denied', record: { type: 'pairing', id, version }, payload: { kind } });
    return { result: { pairing_id: id } };
  },
});

export const PAIRING_HANDLERS: readonly AnyHandler[] = [confirmPairing, denyPairing];
