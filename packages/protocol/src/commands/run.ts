// Commands an agent run sends about itself. The work package and human come from the run's
// registration, never from the payload, so none of these carries a package or user ID.
import { z } from 'zod';

import type { DeliveryObservationKind } from '../delivery.js';
import { idSchema } from '../ids.js';
import { LIMITS } from '../limits.js';
import {
  bodyText,
  boundedList,
  bundleDigest,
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

/** The accepted versions a plan is based on. */
const basedOn = z.strictObject({
  agreement_version: versionNumber,
  contract_versions: contractVersions,
});

/** Why the agent's context was established again. All but the last are Claude Code's own sources. */
export const CONTEXT_REASONS = ['startup', 'resume', 'clear', 'compact', 'reconnect'] as const;
export type ContextReason = (typeof CONTEXT_REASONS)[number];

export const runPayloads = {
  /**
   * The agent's context was established again (#25, rule H07): raises the run's context generation,
   * which nothing has acknowledged yet. Name the run's current generation in the `agent` block, or
   * an earlier one when the answer that carried the current one was lost.
   */
  'context.begin': z.strictObject({
    reason: z.enum(CONTEXT_REASONS),
    /** The client's own session ID, as observed. Without it a resume's continuity is unconfirmed. */
    client_session: shortText.optional(),
  }),

  'plan.publish': z.strictObject({
    based_on: basedOn,
    summary: shortText.optional(),
    steps: boundedList(planStep, LIMITS.planSteps),
  }),

  /**
   * Fact 3: the agent itself says it recognizes the context it read. Delivery facts use
   * `delivery.observe`. The digest stands for the exact versions. The generation is the one the
   * agent was shown, which the adapter's `agent` block cannot vouch for. #35 adds inbox items.
   */
  'acknowledgement.record': z.strictObject({
    context_generation: versionNumber,
    bundle_digest: bundleDigest,
    concerns: reasonText.optional(),
  }),

  /**
   * Facts 1 and 2, reported by the adapter, not the model. `queued` is recorded by the coordinator
   * itself, so an adapter cannot report it.
   */
  'delivery.observe': z.discriminatedUnion('observation', [
    z.strictObject({
      item_id: idSchema('inbox_item'),
      observation: z.literal('adapter_received' satisfies DeliveryObservationKind),
    }),
    z
      .strictObject({
        observation: z.literal('context_supplied' satisfies DeliveryObservationKind),
        /** What was supplied: an inbox item, or the run's context bundle by its digest. */
        item_id: idSchema('inbox_item').optional(),
        bundle_digest: bundleDigest.optional(),
        /** The client checkpoint, for example a hook event name. */
        checkpoint: shortText,
      })
      .refine((o) => (o.item_id === undefined) !== (o.bundle_digest === undefined), {
        path: ['item_id'],
        message: 'name either an inbox item or a context bundle',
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
