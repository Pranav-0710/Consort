// Project membership and invitations (#20).
//
// An invitation is accepted through its own route, not as a command: the person accepting it is
// not a member yet, so they have no command window (see the coordinator's invitations route).
import { z } from 'zod';

import { idSchema } from '../ids.js';
import { reasonText, role, shortText } from './common.js';

/**
 * Who becomes an admin in the same change, when it would otherwise leave the project with no
 * active admin (rule H03, stress A06). Must be another active member.
 */
const successor = idSchema('user').optional();

export const membershipPayloads = {
  /** Returns the invitation's token once. Only its hash is stored. */
  'invitation.create': z.strictObject({
    role,
    note: shortText.optional(),
  }),

  'invitation.revoke': z.strictObject({
    invitation_id: idSchema('invitation'),
  }),

  'member.set_role': z.strictObject({
    user_id: idSchema('user'),
    role,
    successor_user_id: successor,
  }),

  'member.remove': z.strictObject({
    user_id: idSchema('user'),
    reason: reasonText,
    successor_user_id: successor,
  }),
} as const;
