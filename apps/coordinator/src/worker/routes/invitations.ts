// Invitation links (#20). Neither route is a command, because the caller is not a member yet.
//
//   POST /v1/projects/:id/invitations/preview   what the invitation offers, and nothing more
//   POST /v1/projects/:id/invitations/accept    become a member; a retry is safe
//
// The token travels in the body, never the URL, and the Worker hashes it: the project object
// sees only its SHA-256, which is what it stores.
import {
  AcceptInvitationRequestSchema,
  InvitationPreviewRequestSchema,
  protocolError,
} from '@consort/protocol';

import { sha256Hex } from '../../auth/crypto.js';
import type { Principal } from '../../mutations/principal.js';
import type { CoordinatorStub } from '../router.js';

import { errorResponse } from './commands.js';
import { bodyError, readJsonBody, type ProjectDirectory } from './projects.js';

const NO_STORE = { 'cache-control': 'no-store' };

export async function postInvitationPreview(
  request: Request,
  stub: CoordinatorStub,
  directory: ProjectDirectory | undefined,
): Promise<Response> {
  // The schema holds only the token, so there is no free text to check for credentials.
  const read = await readJsonBody(request, { refuseSecrets: false });
  if (!read.ok) return errorResponse(read.error);
  const parsed = InvitationPreviewRequestSchema.safeParse(read.body);
  if (!parsed.success) return errorResponse(bodyError(parsed.error.issues));
  let preview;
  try {
    preview = await stub.previewInvitation(await sha256Hex(parsed.data.token));
  } catch {
    return errorResponse(protocolError('project_unavailable'));
  }
  if (!preview.ok) return errorResponse(preview.error);
  const inviter = preview.value.invited_by;
  let login: string | null = null;
  try {
    const found = await directory?.logins([inviter]);
    if (found?.ok) login = found.logins[inviter] ?? null;
  } catch {
    // The login is for display only; the preview stands without it.
  }
  return Response.json(
    {
      project_name: preview.value.project_name,
      role: preview.value.role,
      inviter: { user_id: inviter, login },
    },
    { status: 200, headers: NO_STORE },
  );
}

export async function postInvitationAccept(
  request: Request,
  stub: CoordinatorStub,
  principal: Principal,
): Promise<Response> {
  const read = await readJsonBody(request, { refuseSecrets: false });
  if (!read.ok) return errorResponse(read.error);
  const parsed = AcceptInvitationRequestSchema.safeParse(read.body);
  if (!parsed.success) return errorResponse(bodyError(parsed.error.issues));
  let accepted;
  try {
    accepted = await stub.acceptInvitation(principal, {
      request_id: parsed.data.request_id,
      token_hash: await sha256Hex(parsed.data.token),
    });
  } catch {
    // It may have committed: the client retries with the same request ID.
    return errorResponse(protocolError('outcome_unknown'));
  }
  if (!accepted.ok) return errorResponse(accepted.error);
  return Response.json(
    {
      project_id: accepted.project_id,
      role: accepted.role,
      ...(accepted.replayed ? { replayed: true } : {}),
    },
    { status: 200, headers: NO_STORE },
  );
}
