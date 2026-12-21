// Project creation, the project list and invitation links (#20): the bodies of the routes that
// are not commands, because they run before the caller is a member of the project.
import { z } from 'zod';

import { repositoryRef, shortText } from './commands/common.js';
import { idSchema } from './ids.js';
import { ROLES } from './identity.js';

/** `POST /v1/projects`. A retry with the same request ID and body returns the same project. */
export const CreateProjectRequestSchema = z.strictObject({
  request_id: idSchema('request'),
  name: shortText,
  repository_remote: repositoryRef,
});
export type CreateProjectRequest = z.infer<typeof CreateProjectRequestSchema>;

/** What the creator, and every member, sees of a project. */
export const ProjectSummarySchema = z.strictObject({
  project_id: idSchema('project'),
  name: shortText,
  repository_remote: repositoryRef,
  role: z.enum(ROLES),
});
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;

/** An invitation's token as issued: `consort_invite_` and 32 random bytes in base64url. */
export const INVITATION_TOKEN = /^consort_invite_[A-Za-z0-9_-]{43}$/;
export const invitationToken = z.string().regex(INVITATION_TOKEN, 'expected an invitation token');

/** `POST /v1/projects/:id/invitations/preview`. Reading a preview changes nothing. */
export const InvitationPreviewRequestSchema = z.strictObject({ token: invitationToken });

/** All a preview shows: the project's name, the role offered and who offered it. */
export const InvitationPreviewSchema = z.strictObject({
  project_name: shortText,
  role: z.enum(ROLES),
  inviter: z.strictObject({ user_id: idSchema('user'), login: z.string().nullable() }),
});
export type InvitationPreview = z.infer<typeof InvitationPreviewSchema>;

/** `POST /v1/projects/:id/invitations/accept`. A retry with the same request ID is safe. */
export const AcceptInvitationRequestSchema = z.strictObject({
  request_id: idSchema('request'),
  token: invitationToken,
});
