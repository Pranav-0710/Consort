// A run's status as separate facts (#25; finding F09, invariants 6 and 8), worked out from stored
// records when it is read. None is derived from another: being connected says nothing about what was
// supplied, and what was supplied says nothing about what the agent acknowledged. Plans (#33),
// reconciliation (#44) and uncertain effects (#59) are empty until those issues record them.
import type { RunStatus } from '@consort/protocol';

import { first, type SqlPort } from '../db/sql.js';
import { outboxStatus } from '../outbox/store.js';

import { connectionStatus, type Observed } from './connections.js';
import { currentBundle, type Bundle } from './context.js';

type Row = Observed & {
  readonly run_id: string;
  readonly package_id: string;
  readonly checkout_id: string;
  readonly context_generation: number;
  readonly context_continuity: RunStatus['context']['continuity'];
  readonly changed_since_ack: number;
  readonly run_state: string;
};

/** The status of any run, ended ones included. Undefined when the project has no such run. */
export function runStatus(sql: SqlPort, runId: string, now: Date): RunStatus | undefined {
  const run = first(
    sql.exec<Row>(
      `SELECT r.run_id, r.package_id, r.checkout_id, r.context_generation, r.context_continuity,
         r.changed_since_ack, r.state AS run_state, k.state, c.connection_id, c.generation, c.last_seen_at
       FROM runs r JOIN credentials k ON k.credential_id = r.credential_id
         LEFT JOIN connections c ON c.credential_id = r.credential_id
       WHERE r.run_id = ?`,
      runId,
    ),
  );
  if (run === undefined) return undefined;
  // An ended run is not connected, even while its adapter carries on with other runs.
  const observed = connectionStatus(run, now);
  const connection =
    run.run_state !== 'active' && observed.state === 'connected'
      ? ({ state: 'disconnected' } as const)
      : observed;
  const live = connection.state === 'connected';
  const bundle = currentBundle(sql, run.package_id);
  const items = itemCounts(sql, runId);
  return {
    run_id: runId,
    as_of: now.toISOString(),
    connection,
    transport: transport(sql, runId, now, live),
    context: {
      generation: run.context_generation,
      continuity: run.context_continuity,
      ...suppliedAt(sql, run, bundle),
    },
    acknowledgement: acknowledgement(sql, run, bundle),
    // A checkout nobody reports on now may have changed since.
    checkout: {
      freshness: run.changed_since_ack === 1 ? 'changed' : live ? 'current' : 'unknown',
      checkout_id: run.checkout_id,
    },
    delivery: {
      queued: items.queued,
      adapter_received: items.adapter_received,
      context_supplied: items.context_supplied,
    },
    plan: { state: 'none' },
    // Nothing settles an item until an agent can acknowledge one (#35).
    inbox: {
      pending: items.queued,
      ...(items.oldest === null ? {} : { oldest_pending_at: items.oldest }),
    },
    reconciliation: { open_obligations: 0 },
    uncertain_effects: { count: 0 },
  };
}

function transport(sql: SqlPort, runId: string, now: Date, live: boolean): RunStatus['transport'] {
  const { pending, resync } = outboxStatus(sql, runId, now);
  const received = sql
    .exec<{ seq: number | null }>(
      "SELECT max(seq) AS seq FROM outbox WHERE run_id = ? AND state = 'acked'",
      runId,
    )
    .one().seq;
  const state =
    resync !== undefined
      ? 'snapshot_required'
      : !live
        ? 'unknown'
        : pending > 0
          ? 'catching_up'
          : 'synchronized';
  return { state, last_seq: received ?? 0 };
}

/** The run's inbox items, and how many its adapter reported receiving and supplying. */
function itemCounts(sql: SqlPort, runId: string) {
  const reported = (kind: string) =>
    `count(CASE WHEN EXISTS (SELECT 1 FROM delivery_observations d
       WHERE d.run_id = o.run_id AND d.subject = o.item_id AND d.kind = '${kind}') THEN 1 END) AS ${kind}`;
  return sql
    .exec<{ queued: number; oldest: string | null; adapter_received: number; context_supplied: number }>(
      `SELECT count(*) AS queued, min(created_at) AS oldest, ${reported('adapter_received')},
         ${reported('context_supplied')}
       FROM outbox o WHERE run_id = ? AND state <> 'cancelled'`,
      runId,
    )
    .one();
}

function suppliedAt(sql: SqlPort, run: Row, bundle: Bundle): { supplied_at?: string } {
  const row = first(
    sql.exec<{ observed_at: string }>(
      `SELECT observed_at FROM delivery_observations
       WHERE run_id = ? AND subject = ? AND kind = 'context_supplied' AND context_generation = ?`,
      run.run_id,
      bundle.bundle_digest,
      run.context_generation,
    ),
  );
  return row === undefined ? {} : { supplied_at: row.observed_at };
}

/** Only what the agent itself recorded, compared with the current generation and bundle. */
function acknowledgement(sql: SqlPort, run: Row, bundle: Bundle): RunStatus['acknowledgement'] {
  if (run.context_generation === 0) return { state: 'none' };
  const last = first(
    sql.exec<{
      context_generation: number;
      agreement_version: number;
      contract_versions: string;
      bundle_digest: string;
      concerns: string | null;
    }>(
      `SELECT context_generation, agreement_version, contract_versions, bundle_digest, concerns
       FROM acknowledgements WHERE run_id = ? ORDER BY id DESC LIMIT 1`,
      run.run_id,
    ),
  );
  if (last === undefined) return { state: 'pending' };
  const versions = {
    agreement_version: last.agreement_version,
    contract_versions: JSON.parse(last.contract_versions) as Record<string, number>,
    ...(last.concerns === null ? {} : { concerns: last.concerns }),
  };
  if (last.context_generation !== run.context_generation) {
    return { state: 'pending', earlier: { ...versions, context_generation: last.context_generation } };
  }
  return { state: last.bundle_digest === bundle.bundle_digest ? 'acknowledged' : 'outdated', ...versions };
}
