// Feature rooms and the project overview (#23), read from stored records:
//
//   GET /v1/projects/:id/rooms/:featureId   RoomViewSchema
//   GET /v1/projects/:id/overview           OverviewSchema
import type { Principal } from '../../mutations/principal.js';
import type { CoordinatorStub } from '../router.js';

import { readResponse } from './snapshot.js';

export function getRoom(stub: CoordinatorStub, principal: Principal, featureId: string): Promise<Response> {
  return readResponse(() => stub.room(principal, featureId));
}

export function getOverview(stub: CoordinatorStub, principal: Principal): Promise<Response> {
  return readResponse(() => stub.overview(principal));
}
