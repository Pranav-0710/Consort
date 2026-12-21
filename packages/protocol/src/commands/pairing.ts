// Deciding a pairing request (#21). Starting and polling are routes of their own, because the
// adapter has no credential yet (see pairings.ts).
import { z } from 'zod';

import { idSchema } from '../ids.js';
import { boundedList, reasonText } from './common.js';

export const pairingPayloads = {
  /**
   * Allows the device to act for these packages, each of which the approver must own. An evidence
   * collector is scoped the same way, and is bound to its approver and to no run.
   */
  'pairing.confirm': z.strictObject({
    pairing_id: idSchema('pairing'),
    package_ids: boundedList(idSchema('package')).min(1),
  }),

  'pairing.deny': z.strictObject({
    pairing_id: idSchema('pairing'),
    reason: reasonText.optional(),
  }),
} as const;
