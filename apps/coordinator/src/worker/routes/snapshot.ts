// GET /v1/projects/:id/snapshot   the caller's current view, and the cursor that follows it
import { protocolError, type ProtocolError } from '@consort/protocol';

import type { Principal } from '../../mutations/principal.js';
import type { CoordinatorStub } from '../router.js';

import { errorResponse } from './commands.js';

export function getSnapshot(stub: CoordinatorStub, principal: Principal): Promise<Response> {
  return readResponse(() => stub.snapshot(principal));
}

/** Answers with what the object returned. A failed read changed nothing: the client asks again. */
export async function readResponse(
  read: () => Promise<
    { readonly ok: true; readonly value: object } | { readonly ok: false; readonly error: ProtocolError }
  >,
): Promise<Response> {
  let result;
  try {
    result = await read();
  } catch {
    return errorResponse(protocolError('project_unavailable'));
  }
  if (!result.ok) return errorResponse(result.error);
  return Response.json(result.value, { headers: { 'cache-control': 'no-store' } });
}
