// Device-code pairing (#21):
//
//   POST /v1/projects/:id/pairings          start; unauthenticated and rate-limited by the router
//   POST /v1/projects/:id/pairings/poll     the decision; unauthenticated and rate-limited
//   POST /v1/projects/:id/pairings/review   a signed-in member reads a request by its user code
//
// Codes travel in the body, never the URL, and the Worker hashes them: the project object sees
// only SHA-256 hashes of the device and user codes. Every answer is `no-store`, since some carry
// a secret shown once.
import {
  isSupported,
  normalizeUserCode,
  PollPairingRequestSchema,
  protocolError,
  ReviewPairingRequestSchema,
  StartPairingRequestSchema,
} from '@consort/protocol';

import { sha256Hex } from '../../auth/crypto.js';
import { clientKey } from '../../auth/routes.js';
import type { Principal } from '../../mutations/principal.js';
import { clientNetwork } from '../../pairing/client.js';
import type { CoordinatorStub } from '../router.js';

import { errorResponse } from './commands.js';
import { bodyError, readJsonBody } from './projects.js';

const NO_STORE = { 'cache-control': 'no-store' };

async function answer(
  invoke: () => Promise<
    | { readonly ok: true; readonly value: object }
    | { readonly ok: false; readonly error: Parameters<typeof errorResponse>[0] }
  >,
  status = 200,
): Promise<Response> {
  let result;
  try {
    result = await invoke();
  } catch {
    // A failed start or poll is simply tried again; a lost credential means pairing again.
    return errorResponse(protocolError('project_unavailable'));
  }
  if (!result.ok) return errorResponse(result.error);
  return Response.json(result.value, { status, headers: NO_STORE });
}

export async function postPairingStart(request: Request, stub: CoordinatorStub): Promise<Response> {
  // What the adapter reports is shown to people, so a credential in it is refused.
  const read = await readJsonBody(request);
  if (!read.ok) return errorResponse(read.error);
  const parsed = StartPairingRequestSchema.safeParse(read.body);
  if (!parsed.success) return errorResponse(bodyError(parsed.error.issues));
  // Refused now, so nobody confirms an adapter that could never send a command (stress G06).
  if (!isSupported(parsed.data.protocol_version)) {
    return errorResponse(protocolError('unsupported_protocol_version', { field: 'body.protocol_version' }));
  }
  // The project sees only a hash of the caller's network, which it needs to count against.
  const client = await sha256Hex(`pairing-client:${clientNetwork(clientKey(request))}`);
  return answer(() => stub.startPairing(parsed.data, client), 201);
}

export async function postPairingPoll(request: Request, stub: CoordinatorStub): Promise<Response> {
  // The body is the device code, which is credential-shaped by design.
  const read = await readJsonBody(request, { refuseSecrets: false });
  if (!read.ok) return errorResponse(read.error);
  const parsed = PollPairingRequestSchema.safeParse(read.body);
  if (!parsed.success) return errorResponse(protocolError('pairing_invalid'));
  const hash = await sha256Hex(parsed.data.device_code);
  return answer(() => stub.pollPairing(hash));
}

export async function postPairingReview(
  request: Request,
  stub: CoordinatorStub,
  principal: Principal,
): Promise<Response> {
  const read = await readJsonBody(request, { refuseSecrets: false });
  if (!read.ok) return errorResponse(read.error);
  const parsed = ReviewPairingRequestSchema.safeParse(read.body);
  if (!parsed.success) return errorResponse(protocolError('pairing_invalid'));
  const hash = await sha256Hex(normalizeUserCode(parsed.data.user_code));
  return answer(() => stub.reviewPairing(principal, hash));
}
