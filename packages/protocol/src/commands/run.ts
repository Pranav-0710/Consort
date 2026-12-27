// Commands an agent run sends about itself. The work package and human come from the run's
// registration, never from the payload, so none of these carries a package or user ID.
import { z } from 'zod';

import { ACKNOWLEDGEMENT_KINDS, type DeliveryObservationKind } from '../delivery.js';
import { idSchema } from '../ids.js';
import { LIMITS } from '../limits.js';
import {
  bodyText,
  boundedList,
  contractVersions,
  reasonText,
  reportedCheckout,
  shortText,
  stableKey,
  versionNumber,
} from './common.js';

const planStep = z.strictObject({
  id: stableKey,
  text: z.string().min(1).max(LIMITS.planStepChars),
  status: z.enum(['pending', 'in_progress', 'done', 'blocked', 'dropped']),
  depends_on: boundedList(stableKey).optional(),
  blocker: reasonText.optional(),
  evidence_ids: boundedList(idSchema('evidence')).optional(),
});

/** The accepted versions a plan or acknowledgement is based on. */
const basedOn = z.strictObject({
  agreement_version: versionNumber,
  contract_versions: contractVersions,
});

export const runPayloads = {
  'plan.publish': z.strictObject({
    based_on: basedOn,
    summary: shortText.optional(),
    steps: boundedList(planStep, LIMITS.planSteps),
  }),

  /** Facts 3 and 5: what the agent itself reports. Delivery facts use `delivery.observe`. */
  'acknowledgement.record': z.strictObject({
    kind: z.enum(ACKNOWLEDGEMENT_KINDS),
    versions: basedOn,
    /** The inbox item being acknowledged, when there is one. */
    item_id: idSchema('inbox_item').optional(),
    change_request_id: idSchema('change_request').optional(),
    concerns: reasonText.optional(),
    evidence_ids: boundedList(idSchema('evidence')).optional(),
  }),

  /**
   * Placeholder for #35: facts 1 and 2, reported by the adapter, not the model. `queued` is
   * recorded by the coordinator itself, so an adapter cannot report it.
   */
  'delivery.observe': z.discriminatedUnion('observation', [
    z.strictObject({
      item_id: idSchema('inbox_item'),
      observation: z.literal('adapter_received' satisfies DeliveryObservationKind),
    }),
    z.strictObject({
      item_id: idSchema('inbox_item'),
      observation: z.literal('context_supplied' satisfies DeliveryObservationKind),
      /** The client checkpoint, for example a hook event name. */
      checkpoint: shortText,
    }),
  ]),

  /**
   * What the run's checkout looks like now (#24). A different branch or worktree gets a new
   * checkout record and marks the run `changed_since_ack`; a new commit or dirty flag updates the
   * current record. Name the run's current checkout in the `agent` block, or an earlier one of
   * its own when retrying.
   */
  'run.update_checkout': reportedCheckout,

  /** Stops future delivery to the run and keeps its history. It does not stop the agent (#24). */
  'run.detach': z.strictObject({
    run_id: idSchema('run'),
    reason: reasonText,
  }),

  /** Placeholder for #59: an attributed report about an earlier run, appended as history only. */
  'report.ingest_historical': z.strictObject({
    original_run_id: idSchema('run'),
    original_context_generation: versionNumber,
    kind: z.enum(['plan', 'acknowledgement', 'question', 'evidence']),
    body: bodyText,
    observed_at: z.iso.datetime({ offset: true }),
  }),
} as const;
