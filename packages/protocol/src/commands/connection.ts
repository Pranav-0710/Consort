// Commands an adapter sends for itself, before it can act as a run (#24).
//
// `connection.open` starts a new generation of the credential's one connection and fences the
// older ones. `run.register` binds a new run to the credential, its person and one of its work
// packages. The person comes from the credential, never from the payload.
import { z } from 'zod';

import { DeclaredCapabilitiesSchema } from '../capabilities.js';
import { idSchema } from '../ids.js';

import { reportedCheckout, shortText, versionNumber } from './common.js';

/**
 * Whose agent session this is: one the developer started in their own client, or one the adapter
 * started and manages. The two do not offer the same control (AGENT_CAPABILITY_MATRIX §4).
 */
export const SESSION_ORIGINS = ['developer_session', 'platform_managed'] as const;
export type SessionOrigin = (typeof SESSION_ORIGINS)[number];

export const connectionPayloads = {
  /** The protocol version is the envelope's. */
  'connection.open': z.strictObject({
    client: z.strictObject({ name: shortText, version: shortText }),
    adapter_version: shortText,
    session_origin: z.enum(SESSION_ORIGINS),
    /** Stored as reported. No flag grants anything. */
    capabilities: DeclaredCapabilitiesSchema,
  }),

  /**
   * Always creates a run, and marks the package's previous one replaced. To resume a run instead,
   * keep using its ID; when that is allowed is decided by the session-binding rule (#16).
   */
  'run.register': z.strictObject({
    connection_id: idSchema('connection'),
    connection_generation: versionNumber,
    /** One of the packages the credential covers. */
    package_id: idSchema('package'),
    /** The client's own session ID, as observed. Only as reliable as #16 says it is. */
    client_session: shortText.optional(),
    checkout: reportedCheckout,
  }),
} as const;
