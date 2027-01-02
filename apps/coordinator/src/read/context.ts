// The context a run is given (#25): its package's current agreement with its contract pins, and the
// accepted version of each pinned contract. Worked out when it is read, so a revision shows at once
// and an acknowledgement of the one before it no longer matches (invariant 7).
import { canonicalPayloadHash, type RunContext } from '@consort/protocol';

import { first, type SqlPort } from '../db/sql.js';
import type { RunRow } from '../runs/store.js';

import { currentAgreement } from './room.js';

export type Bundle = Omit<RunContext, 'run_id' | 'context_generation'>;

export function currentBundle(sql: SqlPort, packageId: string): Bundle {
  const pkg = first(
    sql.exec<{ agreement_id: string }>('SELECT agreement_id FROM packages WHERE package_id = ?', packageId),
  );
  if (pkg === undefined) throw new Error(`package ${packageId} has no row`);
  const agreement = currentAgreement(sql, pkg.agreement_id);
  // A contract is versioned by its record, as an agreement is (#43 records them).
  const targets = sql
    .exec<{ id: string; version: number }>(
      "SELECT id, version FROM records WHERE type = 'contract' AND id IN (SELECT value FROM json_each(?))",
      JSON.stringify(Object.keys(agreement.contract_versions)),
    )
    .toArray();
  const bundle = {
    package_id: packageId,
    agreement,
    contract_targets: Object.fromEntries(targets.map(({ id, version }) => [id, version])),
  };
  return { ...bundle, bundle_digest: canonicalPayloadHash(bundle) };
}

/** Undefined until the run's first `context.begin`. */
export function runContext(sql: SqlPort, run: RunRow): RunContext | undefined {
  if (run.context_generation === 0) return undefined;
  return {
    run_id: run.run_id,
    context_generation: run.context_generation,
    ...currentBundle(sql, run.package_id),
  };
}
