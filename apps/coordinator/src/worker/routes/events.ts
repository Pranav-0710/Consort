// GET /v1/projects/:id/events?cursor=…   the next batch after a cursor, to catch up or fill a gap
//
// People get events; an agent run gets its own inbox items. The answer is a `batch`, or
// `snapshot_required` with the reason. A cursor is a position, not a secret, so it may be in a URL.
import type { Principal } from '../../mutations/principal.js';
import type { CoordinatorStub } from '../router.js';

import { readResponse } from './snapshot.js';

export function getEvents(request: Request, stub: CoordinatorStub, principal: Principal): Promise<Response> {
  const cursor = new URL(request.url).searchParams.get('cursor');
  return readResponse(() => stub.replay(principal, cursor));
}
