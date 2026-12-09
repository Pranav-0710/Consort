// WebSocket endpoints:
//
//   GET /v1/projects/:id/ws/web       people: the project's events
//   GET /v1/projects/:id/ws/adapter   agent runs: that run's inbox
//
// The Worker authenticates, then passes the upgrade to the project's object on a new request that
// carries the identity it derived and none of the client's own headers. The object is reachable
// only through the Worker. A browser sends cookies on cross-site WebSocket requests too, so the
// router refuses a web upgrade whose Origin is not the web app's (RouterDeps.allowedOrigins).
import { protocolError } from '@consort/protocol';

import type { SocketIdentity } from '../../ws/sockets.js';
import type { CoordinatorStub } from '../router.js';

import { errorResponse } from './commands.js';

/** Set by the Worker only. */
export const IDENTITY_HEADER = 'x-consort-socket-identity';

const PRINCIPAL_FOR = { web: 'human', adapter: 'agent_run' } as const;
export type SocketEndpoint = keyof typeof PRINCIPAL_FOR;

export const isUpgrade = (request: Request) => request.headers.get('upgrade')?.toLowerCase() === 'websocket';

export async function openSocket(
  stub: CoordinatorStub,
  endpoint: SocketEndpoint,
  identity: SocketIdentity,
): Promise<Response> {
  if (identity.principal.kind !== PRINCIPAL_FOR[endpoint]) {
    return errorResponse(protocolError('principal_not_allowed'));
  }
  try {
    return await stub.fetch(
      new Request('https://coordinator.internal/ws', {
        headers: { upgrade: 'websocket', [IDENTITY_HEADER]: JSON.stringify(identity) },
      }),
    );
  } catch {
    return errorResponse(protocolError('project_unavailable'));
  }
}
