// Opening an adapter's connection (#24, rule H07). A credential has one connection. Each open
// raises its generation, which fences whatever still holds an older one: its commands are refused
// with `connection_fenced` and its sockets are closed as `fenced` after the commit.
//
// Everything in the payload is the adapter's own account of itself. It is stored and shown, and
// nothing reads it to decide what a connection may do.
import type { Principal } from '../mutations/principal.js';
import { defineHandler, type AnyHandler } from '../mutations/registry.js';
import { connectionOf, OBSERVATION_PERIOD_MS } from '../runs/store.js';

/** The catalogue admits only adapters to these commands. */
export function adapterOf(principal: Principal): Extract<Principal, { kind: 'adapter' }> {
  if (principal.kind !== 'adapter') throw new TypeError('this command is for adapters only');
  return principal;
}

const openConnection = defineHandler({
  type: 'connection.open',
  // It opens for everything the credential covers.
  scope: ({ authority }) => (authority.scope === 'project' ? 'project' : [...(authority.scope ?? [])]),
  apply(context) {
    const { credential_id: credentialId } = adapterOf(context.principal);
    const { client, adapter_version, session_origin, capabilities } = context.payload;
    const { protocol_version: protocol } = context.command.envelope;
    const existing = connectionOf(context.sql, { credential: credentialId });
    const id = existing?.connection_id ?? context.createRecord('connection', 'connection').id;
    const version = existing === undefined ? 1 : context.bumpRecord(id);
    const generation = context.sql
      .exec<{ generation: number }>(
        `INSERT INTO connections (connection_id, credential_id, generation, client_name, client_version,
           adapter_version, protocol_major, protocol_minor, session_origin, capabilities, opened_at, last_seen_at)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (credential_id) DO UPDATE SET generation = generation + 1,
           client_name = excluded.client_name, client_version = excluded.client_version,
           adapter_version = excluded.adapter_version, protocol_major = excluded.protocol_major,
           protocol_minor = excluded.protocol_minor, session_origin = excluded.session_origin,
           capabilities = excluded.capabilities, opened_at = excluded.opened_at,
           last_seen_at = excluded.last_seen_at
         RETURNING generation`,
        id,
        credentialId,
        client.name,
        client.version,
        adapter_version,
        protocol.major,
        protocol.minor,
        session_origin,
        JSON.stringify(capabilities),
        context.now,
        context.now,
      )
      .one().generation;
    context.emit({
      type: 'connection.opened',
      record: { type: 'connection', id, version },
      payload: { credential_id: credentialId, connection_generation: generation, session_origin },
    });
    return {
      result: {
        connection_id: id,
        connection_generation: generation,
        // Silent for longer than this, the connection shows as disconnected.
        observation_period_seconds: OBSERVATION_PERIOD_MS / 1000,
      },
    };
  },
});

export const CONNECTION_HANDLERS: readonly AnyHandler[] = [openConnection];
