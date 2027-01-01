// Connections and runs (#24, rule H07, AC01): the identity chain
//   credential -> project and packages -> connection generation -> run -> context generation -> checkout
// Every link is read from storage on every request. An adapter names the run and generation it
// acts under; naming one never creates or changes a binding.
import { protocolError, type AgentEnvelope, type ErrorCode, type ValidatedCommand } from '@consort/protocol';

import { first, type SqlPort } from '../db/sql.js';
import type { Principal } from '../mutations/principal.js';
import type { Authority, AuthorityResult } from '../mutations/registry.js';
import { cancelRun, type CancelReason } from '../outbox/store.js';
import { credentialStanding, type CredentialRequest } from '../pairing/store.js';

/**
 * How long after an adapter was last heard from it still counts as connected (invariant 8).
 * Provisional (#69). An idle adapter stays connected by acknowledging its cursor again, which
 * changes nothing else.
 */
export const OBSERVATION_PERIOD_MS = 90_000;
/** Hearing from the same adapter again within this time writes nothing. */
const OBSERVATION_WRITE_MS = 15_000;

export interface ConnectionRow {
  readonly connection_id: string;
  readonly credential_id: string;
  readonly generation: number;
}

export function connectionOf(
  sql: SqlPort,
  by: { readonly id: string } | { readonly credential: string },
): ConnectionRow | undefined {
  return first(
    sql.exec<{ connection_id: string; credential_id: string; generation: number }>(
      `SELECT connection_id, credential_id, generation FROM connections
       WHERE ${'id' in by ? 'connection_id' : 'credential_id'} = ?`,
      'id' in by ? by.id : by.credential,
    ),
  );
}

export interface RunRow {
  readonly run_id: string;
  readonly credential_id: string;
  readonly user_id: string;
  readonly package_id: string;
  readonly checkout_id: string;
  readonly context_generation: number;
  /** The client session its context was last started in, as reported. */
  readonly client_session: string | null;
  readonly state: 'active' | 'detached' | 'replaced';
}

export function runOf(sql: SqlPort, runId: string): RunRow | undefined {
  return first(
    sql.exec<{
      run_id: string;
      credential_id: string;
      user_id: string;
      package_id: string;
      checkout_id: string;
      context_generation: number;
      client_session: string | null;
      state: RunRow['state'];
    }>(
      `SELECT run_id, credential_id, user_id, package_id, checkout_id, context_generation, client_session, state
       FROM runs WHERE run_id = ?`,
      runId,
    ),
  );
}

/** The sending run, which the authority port verified. */
export function ownRun(sql: SqlPort, authority: Authority): RunRow {
  const run = authority.run_id === undefined ? undefined : runOf(sql, authority.run_id);
  if (run === undefined) throw new Error('this command needs a verified run');
  return run;
}

/** For a run's reports about itself: the payload names no run, so the sending one is the target. */
export const OWN_RUN = {
  scope: ({ sql, authority }: { readonly sql: SqlPort; readonly authority: Authority }) => [
    ownRun(sql, authority).package_id,
  ],
  authorize: () => undefined,
};

/** An adapter acting for itself: whatever its credential covers. */
export function adapterStanding(
  sql: SqlPort,
  principal: Principal,
  request?: CredentialRequest,
): AuthorityResult {
  if (principal.kind !== 'adapter') return refuse('not_a_member');
  return credentialStanding(sql, principal.credential_id, 'adapter', request);
}

/**
 * An adapter acting as one of its runs. The run belongs to its credential and is active, and the
 * generation is the connection's current one. It covers the run's own package only, whatever else
 * the credential covers. With a command, the context generation and checkout it names must be the
 * run's current ones too.
 */
export function runStanding(sql: SqlPort, principal: Principal, command?: ValidatedCommand): AuthorityResult {
  if (principal.kind !== 'agent_run') return refuse('not_a_member');
  const connection = connectionOf(sql, { id: principal.connection_id });
  if (connection === undefined) return refuse('identity_mismatch', 'agent.connection_id');
  const standing = credentialStanding(sql, connection.credential_id, 'adapter');
  if (!standing.ok) return standing;
  const run = runOf(sql, principal.run_id);
  // Another credential's run is answered as an unknown one is.
  if (run?.credential_id !== connection.credential_id || run.user_id !== principal.user_id) {
    return refuse('identity_mismatch', 'agent.run_id');
  }
  if (principal.connection_generation !== connection.generation) {
    const older = principal.connection_generation < connection.generation;
    return refuse(older ? 'connection_fenced' : 'identity_mismatch', 'agent.connection_generation');
  }
  if (run.state !== 'active') return refuse('run_not_active', 'agent.run_id');
  const agent = (command?.envelope as Partial<AgentEnvelope> | undefined)?.agent;
  if (agent !== undefined) {
    if (agent.context_generation > run.context_generation) {
      return refuse('identity_mismatch', 'agent.context_generation');
    }
    // Starting the next generation may name an earlier one, which is all an adapter knows when the
    // answer that carried the current one was lost. It only ever asks for a new acknowledgement.
    if (agent.context_generation < run.context_generation && command?.type !== 'context.begin') {
      return refuse('stale_context_generation', 'agent.context_generation');
    }
    // A checkout report may name an earlier checkout of this run: that is what a retry names,
    // when the answer that carried the new checkout's ID was lost.
    const known =
      agent.checkout_id === run.checkout_id ||
      (command?.type === 'run.update_checkout' && hadCheckout(sql, run.run_id, agent.checkout_id));
    if (!known) return refuse('identity_mismatch', 'agent.checkout_id');
  }
  return {
    ok: true,
    authority: { ...standing.authority, scope: new Set([run.package_id]), run_id: run.run_id },
  };
}

function hadCheckout(sql: SqlPort, runId: string, checkoutId: string): boolean {
  return (
    first(sql.exec<{ run_id: string }>('SELECT run_id FROM checkouts WHERE checkout_id = ?', checkoutId))
      ?.run_id === runId
  );
}

function refuse(code: ErrorCode, field?: string): AuthorityResult {
  return { ok: false, error: protocolError(code, { field }) };
}

/**
 * Ends an active run: nothing more is delivered to it, and its row, checkouts and everything it
 * reported stay as they are. Says nothing about the agent's process, which the coordinator cannot
 * stop (invariant 10). The caller bumps its record and writes the event.
 */
export function endRun(
  sql: SqlPort,
  runId: string,
  end: { readonly state: 'detached' | 'replaced'; readonly reason?: string; readonly replacedBy?: string },
  now: string,
  cancel: CancelReason = 'run_ended',
): void {
  sql.exec(
    'UPDATE runs SET state = ?, ended_at = ?, ended_reason = ?, replaced_by = ? WHERE run_id = ?',
    end.state,
    now,
    end.reason ?? null,
    end.replacedBy ?? null,
    runId,
  );
  cancelRun(sql, runId, cancel, now);
}

/**
 * Records that a connection's current generation was heard from. Only a request or frame the
 * adapter itself sent counts, never something the coordinator sent it.
 */
export function heardFrom(sql: SqlPort, connectionId: string, generation: number, now: Date): void {
  sql.exec(
    `UPDATE connections SET last_seen_at = ?
     WHERE connection_id = ? AND generation = ? AND last_seen_at <= ?
       AND credential_id IN (SELECT credential_id FROM credentials WHERE state = 'active')`,
    now.toISOString(),
    connectionId,
    generation,
    new Date(now.getTime() - OBSERVATION_WRITE_MS).toISOString(),
  );
}
