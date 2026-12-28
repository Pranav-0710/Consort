// GET /v1/projects/:id/connections   paired credentials, their adapters and active runs (#24)
import type { Principal } from '../../mutations/principal.js';
import type { CoordinatorStub } from '../router.js';

import { readResponse } from './snapshot.js';

export function getConnections(stub: CoordinatorStub, principal: Principal): Promise<Response> {
  return readResponse(() => stub.connections(principal));
}
