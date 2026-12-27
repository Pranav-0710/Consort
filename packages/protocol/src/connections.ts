// Paired credentials and what their adapters last reported (#24, AC10):
//
//   GET /v1/projects/:id/connections   ConnectionsSchema
//
// Versions, session origin, capabilities and checkout come from the adapter and are shown as it
// reported them. The coordinator adds the credential, its scope, the generation and when it last
// heard from the adapter. Being connected says nothing about whether an agent has read anything.
import { z } from 'zod';

import { CapabilitiesSchema } from './capabilities.js';
import { reportedCheckout, shortText, versionNumber } from './commands/common.js';
import { SESSION_ORIGINS } from './commands/connection.js';
import { ProtocolVersionSchema } from './envelope.js';
import { idSchema } from './ids.js';
import { PAIRING_KINDS } from './pairings.js';
import { ConnectionStatusSchema } from './status.js';

const when = z.iso.datetime({ offset: true });

/** An active run of the connection. Detached and replaced runs are history, not connections. */
export const ConnectedRunSchema = z.strictObject({
  run_id: idSchema('run'),
  /** Name it as `expected_versions.record_version` when detaching the run. */
  record_version: versionNumber,
  package_id: idSchema('package'),
  registered_at: when,
  /** As reported by the adapter. */
  checkout: reportedCheckout.extend({ checkout_id: idSchema('checkout'), reported_at: when }),
  /** The branch or worktree changed after the run last acknowledged its context (H07). */
  changed_since_ack: z.boolean(),
});
export type ConnectedRun = z.infer<typeof ConnectedRunSchema>;

export const ConnectionViewSchema = z.strictObject({
  /** A `cred_` ID for an adapter, a `col_` ID for an evidence collector. */
  credential_id: z.union([idSchema('credential'), idSchema('collector')]),
  kind: z.enum(PAIRING_KINDS),
  /** The person who confirmed it, for whom it acts. */
  user_id: idSchema('user'),
  /** The packages it covers. */
  package_ids: z.array(idSchema('package')),
  state: z.enum(['active', 'revoked']),
  issued_at: when,
  /** Whether the adapter has been heard from lately, and when it last was. */
  status: ConnectionStatusSchema,
  /** What the adapter reported when it last connected. Null if it never has. */
  connection: z
    .strictObject({
      connection_id: idSchema('connection'),
      connection_generation: versionNumber,
      opened_at: when,
      client: z.strictObject({ name: shortText, version: shortText }),
      adapter_version: shortText,
      protocol_version: ProtocolVersionSchema,
      session_origin: z.enum(SESSION_ORIGINS),
      /** Each with its source, and a reason when it is disabled. None is a permission. */
      capabilities: CapabilitiesSchema,
    })
    .nullable(),
  /** Always empty for an evidence collector, which is never a run. */
  runs: z.array(ConnectedRunSchema),
});
export type ConnectionView = z.infer<typeof ConnectionViewSchema>;

/** Every credential the project has issued, newest first. Not paged yet (#58). */
export const ConnectionsSchema = z.strictObject({
  project_id: idSchema('project'),
  connections: z.array(ConnectionViewSchema),
});
export type Connections = z.infer<typeof ConnectionsSchema>;
