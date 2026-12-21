import { RunStatusSchema, type RunStatus } from '@consort/protocol';

import type { BundleVersions, RunView } from '../src/data/types';

export const CONTRACT = 'ctr_checkoutapi0001';
export const AS_OF = '2026-11-12T10:30:00Z';
/** The viewer's clock in tests: the moment the coordinator assembled the view. */
export const NOW = Date.parse(AS_OF);

export const bundle = (agreement_version: number, contract = 2): BundleVersions => ({
  agreement_version,
  contract_versions: { [CONTRACT]: contract },
});

export const live: Extract<RunStatus['connection'], { state: 'connected' }> = {
  state: 'connected',
  connection_generation: 1,
  last_observed_at: '2026-11-12T10:29:50Z',
  observation_expires_at: '2026-11-12T10:31:50Z',
};

/** A schema-valid run status. Every test status goes through the protocol schema. */
export function runStatus(patch: Partial<RunStatus> = {}): RunStatus {
  return RunStatusSchema.parse({
    run_id: 'run_testrun000001',
    as_of: AS_OF,
    connection: live,
    transport: { state: 'synchronized', last_seq: 10 },
    context: { generation: 1, continuity: 'confirmed' },
    acknowledgement: { state: 'none' },
    checkout: { freshness: 'current', checkout_id: 'chk_testcheckout01' },
    delivery: { queued: 0, adapter_received: 0, context_supplied: 0 },
    plan: { state: 'none' },
    inbox: { pending: 0 },
    reconciliation: { open_obligations: 0 },
    uncertain_effects: { count: 0 },
    ...patch,
  });
}

export function runView(status: RunStatus, patch: Partial<RunView> = {}): RunView {
  return {
    run_id: status.run_id,
    agent: 'Test agent',
    status,
    adoption: { state: 'not_applicable' },
    implementation: { state: 'none' },
    verification: { state: 'none', criterion_id: 'AC1' },
    ...patch,
  };
}
