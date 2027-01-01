// One run (#25), read from stored records:
//
//   GET /v1/projects/:id/runs/:runId/status    RunStatusSchema, for members
//   GET /v1/projects/:id/runs/:runId/context   RunContextSchema, for the run itself
import type { Principal } from '../../mutations/principal.js';
import type { CoordinatorStub } from '../router.js';

import { readResponse } from './snapshot.js';

export function getRunStatus(stub: CoordinatorStub, principal: Principal, runId: string): Promise<Response> {
  return readResponse(() => stub.runStatus(principal, runId));
}

export function getRunContext(stub: CoordinatorStub, principal: Principal, runId: string): Promise<Response> {
  return readResponse(() => stub.runContext(principal, runId));
}
