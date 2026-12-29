// Revoking a paired credential (#22; rules H06, H11). It ends what the credential can do on the
// platform: its requests are refused, its sockets close, its runs are detached and what was still
// waiting for them is cancelled. It cannot recall what was already delivered, and says nothing
// about the agent's own process, which keeps running until someone stops it on that machine
// (invariant 10). Anything shown to a person about revoking must say both.
import { z } from 'zod';

import { idSchema } from '../ids.js';
import { reasonText } from './common.js';

export const credentialPayloads = {
  /**
   * From the person it acts for, or an admin. Names no expected version: a credential is only ever
   * revoked once, and revoking one again changes nothing.
   */
  'credential.revoke': z.strictObject({
    /** An adapter's `cred_` ID or an evidence collector's `col_` ID. */
    credential_id: z.union([idSchema('credential'), idSchema('collector')]),
    reason: reasonText,
  }),

  /**
   * From the credential itself, for example when it is unpaired on its own machine. A retry gets
   * `credential_revoked`, because the credential that would retry no longer works.
   */
  'credential.revoke_self': z.strictObject({ reason: reasonText }),
} as const;
