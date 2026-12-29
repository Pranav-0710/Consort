// Registering and detaching runs (#24; rules H07, H11; AC01).
//
// A run is one execution attempt. It is bound for good to the credential that registered it, the
// person that credential acts for, and one of the packages it covers; none of them is taken from
// the payload unchecked. Registering always creates a run and replaces the package's previous one,
// so a restarted agent never inherits an acknowledgement. What the replaced run was waiting for is
// not moved to the new one (COLLABORATION_PROTOCOL §6).
import { protocolError } from '@consort/protocol';

import { first } from '../db/sql.js';
import { defineHandler, type AnyHandler, type MutationContext } from '../mutations/registry.js';
import type { CancelReason } from '../outbox/store.js';
import { connectionOf, endRun, heardFrom, runOf } from '../runs/store.js';

import { ofProjectRepository, recordCheckout } from './checkouts.js';
import { adapterOf } from './connections.js';

const registerRun = defineHandler({
  type: 'run.register',
  scope: ({ payload }) => [payload.package_id],
  apply(context: MutationContext<'run.register'>) {
    const { sql, now, payload } = context;
    const adapter = adapterOf(context.principal);
    const connection = connectionOf(sql, { id: payload.connection_id });
    if (connection === undefined || connection.credential_id !== adapter.credential_id) {
      context.reject('identity_mismatch', 'payload.connection_id');
    }
    if (payload.connection_generation !== connection.generation) {
      const older = payload.connection_generation < connection.generation;
      context.reject(older ? 'connection_fenced' : 'identity_mismatch', 'payload.connection_generation');
    }
    const checkout = ofProjectRepository(context, payload.checkout, 'payload.checkout.repository');

    const run = context.createRecord('run', 'run');
    const previous = first(
      sql.exec<{ run_id: string }>(
        "SELECT run_id FROM runs WHERE package_id = ? AND state = 'active'",
        payload.package_id,
      ),
    )?.run_id;
    if (previous !== undefined) {
      endRun(sql, previous, { state: 'replaced', replacedBy: run.id }, now);
      context.emit({
        type: 'run.replaced',
        record: { type: 'run', id: previous, version: context.bumpRecord(previous) },
        payload: { replaced_by: run.id },
      });
    }
    const checkoutId = recordCheckout(context, run.id, checkout);
    sql.exec(
      `INSERT INTO runs (run_id, credential_id, user_id, package_id, checkout_id, client_session, state,
         registered_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`,
      run.id,
      adapter.credential_id,
      adapter.user_id,
      payload.package_id,
      checkoutId,
      payload.client_session ?? null,
      now,
    );
    context.emit({
      type: 'run.registered',
      record: { type: 'run', ...run },
      payload: {
        user_id: adapter.user_id,
        package_id: payload.package_id,
        connection_id: connection.connection_id,
        connection_generation: connection.generation,
        checkout_id: checkoutId,
      },
    });
    heardFrom(sql, connection.connection_id, connection.generation, new Date(now));
    return {
      result: {
        run_id: run.id,
        record_version: run.version,
        package_id: payload.package_id,
        checkout_id: checkoutId,
        context_generation: 0,
      },
    };
  },
});

type Ending =
  | MutationContext<'run.detach'>
  | MutationContext<'member.remove'>
  | MutationContext<'member.set_role'>
  | MutationContext<'credential.revoke'>
  | MutationContext<'credential.revoke_self'>;

function detach(context: Ending, id: string, reason: string, cancel?: CancelReason): void {
  endRun(context.sql, id, { state: 'detached', reason }, context.now, cancel);
  context.emit({
    type: 'run.detached',
    record: { type: 'run', id, version: context.bumpRecord(id) },
    payload: { reason },
  });
}

/**
 * Detaches every active run acting for a person, or registered by a credential, that may no longer
 * act, in the change that stops them. Otherwise the runs would stay listed as active for good.
 */
export function detachRunsOf(
  context: Ending,
  of: { readonly user: string } | { readonly credential: string },
  reason: 'member_removed' | 'member_demoted' | 'credential_revoked',
): void {
  const runs = context.sql
    .exec<{ run_id: string }>(
      `SELECT run_id FROM runs WHERE ${'user' in of ? 'user_id' : 'credential_id'} = ? AND state = 'active'
       ORDER BY registered_at, run_id`,
      'user' in of ? of.user : of.credential,
    )
    .toArray();
  const cancel = reason === 'member_demoted' ? 'run_ended' : 'revoked';
  for (const { run_id: id } of runs) detach(context, id, reason, cancel);
}

const detachRun = defineHandler({
  type: 'run.detach',
  target: (payload) => payload.run_id,
  scope: ({ sql, payload }) => {
    const run = runOf(sql, payload.run_id);
    return run === undefined ? [] : [run.package_id];
  },
  /** The run itself, or the person it acts for. */
  authorize({ sql, principal, authority, payload }) {
    const own =
      principal.kind === 'human'
        ? runOf(sql, payload.run_id)?.user_id === principal.user_id
        : authority.run_id === payload.run_id;
    return own ? undefined : protocolError('not_authorized', { field: 'payload.run_id' });
  },
  apply(context) {
    const { run_id: id, reason } = context.payload;
    if (runOf(context.sql, id)?.state !== 'active') context.reject('run_not_active', 'payload.run_id');
    detach(context, id, reason);
    return { result: { run_id: id } };
  },
});

export const RUN_HANDLERS: readonly AnyHandler[] = [registerRun, detachRun];
