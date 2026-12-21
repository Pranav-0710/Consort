// Features, work packages, shared contracts, change requests, reconciliation and ownership.
// Acceptance-style commands name the authority versions they expect in the envelope; see the
// catalogue's `requiredVersions`.
import { z } from 'zod';

import { idSchema } from '../ids.js';
import {
  agreementDraft,
  bodyText,
  boundedList,
  contractVersions,
  keyedText,
  reasonText,
  shortText,
  stableKey,
} from './common.js';

const changeTarget = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('agreement'), package_id: idSchema('package') }),
  z.strictObject({ kind: z.literal('contract'), contract_id: idSchema('contract') }),
]);

/**
 * A requirement or criterion in a revised agreement. Leave `id` out for a new one and the
 * coordinator issues the next unused key (`R4`, `AC3`). A key that an earlier revision used and
 * a later one dropped is never issued or accepted again (#23).
 */
const revisedItem = z.strictObject({ id: stableKey.optional(), text: bodyText });

export const workPayloads = {
  'feature.create': z.strictObject({
    title: shortText,
    goal: bodyText,
    /** The feature's own success criteria, with stable IDs. Package criteria live in agreements. */
    criteria: boundedList(keyedText).optional(),
    /** The human responsible for the feature. The sender when left out. */
    responsible_owner_id: idSchema('user').optional(),
  }),

  'package.create': z.strictObject({
    feature_id: idSchema('feature'),
    title: shortText,
    owner_id: idSchema('user'),
    agreement: agreementDraft,
  }),

  /**
   * A new revision of a package's task agreement, by its current owner (#23). Earlier revisions
   * are never edited: reverting is another revision. Anyone else proposes a change request (#43).
   */
  'agreement.revise': z.strictObject({
    package_id: idSchema('package'),
    goal: bodyText,
    requirements: boundedList(revisedItem),
    exclusions: boundedList(reasonText).optional(),
    acceptance_criteria: boundedList(revisedItem),
    /** Shared-contract pins. Empty until contracts exist (#43). */
    contract_versions: contractVersions.optional(),
    reason: reasonText.optional(),
  }),

  'contract.create': z.strictObject({
    title: shortText,
    body: bodyText,
    owner_id: idSchema('user'),
  }),

  'change_request.propose': z.strictObject({
    target: changeTarget,
    proposed_change: bodyText,
    reason: reasonText,
    /** Declared, not complete: agents' impact suggestions do not prove coverage. */
    declared_impact: z
      .strictObject({
        package_ids: boundedList(idSchema('package')),
        requirement_ids: boundedList(stableKey),
      })
      .optional(),
  }),

  'change_request.accept': z.strictObject({
    change_request_id: idSchema('change_request'),
  }),

  'change_request.reject': z.strictObject({
    change_request_id: idSchema('change_request'),
    reason: reasonText,
  }),

  'change_request.withdraw': z.strictObject({
    change_request_id: idSchema('change_request'),
    reason: reasonText.optional(),
  }),

  'reconciliation.accept': z.strictObject({
    package_id: idSchema('package'),
    contract_id: idSchema('contract'),
    agreement_change: bodyText.optional(),
  }),

  'reconciliation.record_blocker': z.strictObject({
    package_id: idSchema('package'),
    contract_id: idSchema('contract'),
    reason: reasonText,
  }),

  'ownership.transfer': z.strictObject({
    target: changeTarget,
    new_owner_id: idSchema('user'),
    reason: reasonText,
  }),

  'ownership.reassign_orphaned': z.strictObject({
    target: changeTarget,
    new_owner_id: idSchema('user'),
    reason: reasonText,
  }),
} as const;
