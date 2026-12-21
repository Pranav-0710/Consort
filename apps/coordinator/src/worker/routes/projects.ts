// Project creation and the project list (#20, ADR 0002 "Project states", "The project index is a
// hint").
//
//   POST /v1/projects       create a project; a retry with the same request ID returns it again
//   GET  /v1/me/projects    the projects the caller is a member of, as each project says
//
// Creation reserves the ID in the Directory, calls the project's `init`, then marks it active.
// If any step after the reservation fails, the client retries with the same request ID, and
// the Directory's alarm finishes the creation within the hour anyway.
//
// The list starts from the Directory's index, which is only a hint: each listed project is asked
// for its summary, which checks membership, and any project that refuses is left out.
import {
  CreateProjectRequestSchema,
  findSecretIn,
  LIMITS,
  normalizeStrings,
  protocolError,
  type ProtocolError,
} from '@consort/protocol';

import type { DirectoryRefusal, DirectoryResult, InitAnswer, ProjectState } from '../../directory/core.js';
import { answerOf } from '../../directory/creation.js';
import type { Principal } from '../../mutations/principal.js';
import type { CoordinatorStub } from '../router.js';

import { errorResponse, readBounded } from './commands.js';

/** The Directory's project methods, with the Worker's session epoch already applied. */
export interface ProjectDirectory {
  reserve(input: {
    readonly user_id: string;
    readonly request_id: string;
    readonly payload: { readonly name: string; readonly repository_remote: string };
  }): Promise<DirectoryResult<{ project_id: string; state: 'creating' | 'active' }>>;
  finish(projectId: string, answer: InitAnswer): Promise<DirectoryResult<{ state: ProjectState }>>;
  list(userId: string): Promise<DirectoryResult<{ projects: readonly { readonly project_id: string }[] }>>;
  logins(userIds: readonly string[]): Promise<DirectoryResult<{ logins: Readonly<Record<string, string>> }>>;
}

/** How many projects the list asks for summaries at once. */
const LIST_CONCURRENCY = 6;

/**
 * Reads a JSON body up to the command size limit and normalizes its text. Unless told otherwise
 * it refuses any recognised credential, as commands are refused (H07). Only a body whose schema
 * has no free text, such as one carrying an invitation token, which is a credential by design,
 * skips that check. Fields are named from the body's top level.
 */
export async function readJsonBody(
  request: Request,
  options: { readonly refuseSecrets: boolean } = { refuseSecrets: true },
): Promise<{ ok: true; body: unknown } | { ok: false; error: ProtocolError }> {
  const text = await readBounded(request, LIMITS.commandBytes);
  if (text === undefined) {
    return {
      ok: false,
      error: protocolError('payload_too_large', { field: 'body', limit: LIMITS.commandBytes }),
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: protocolError('invalid_payload', { field: 'body' }) };
  }
  const normalized = normalizeStrings(raw);
  if (!options.refuseSecrets) return { ok: true, body: normalized };
  const secret = findSecretIn(normalized, 'body') ?? findSecretIn(raw, 'body');
  if (secret !== undefined)
    return { ok: false, error: protocolError('secret_detected', { field: secret.field }) };
  return { ok: true, body: normalized };
}

/** The first failing field of a body, as `invalid_payload` or `payload_too_large`. */
export function bodyError(
  issues: readonly { path: readonly PropertyKey[]; code: string; maximum?: unknown }[],
): ProtocolError {
  const issue = issues[0];
  const field = ['body', ...(issue?.path ?? []).map(String)].join('.');
  return issue?.code === 'too_big'
    ? protocolError('payload_too_large', { field, limit: Number(issue.maximum) })
    : protocolError('invalid_payload', { field });
}

function directoryError(code: DirectoryRefusal): ProtocolError {
  switch (code) {
    case 'request_id_conflict':
      return protocolError('request_id_conflict', { field: 'request_id' });
    case 'project_closed':
      return protocolError('project_not_found');
    case 'account_deleting':
      return protocolError('account_deleting');
    case 'unauthenticated':
      return protocolError('unauthenticated');
    default:
      return protocolError('project_unavailable');
  }
}

export async function postProject(
  request: Request,
  principal: Principal,
  directory: ProjectDirectory,
  coordinatorFor: (projectId: string) => CoordinatorStub,
): Promise<Response> {
  if (principal.kind !== 'human') return errorResponse(protocolError('principal_not_allowed'));
  const read = await readJsonBody(request);
  if (!read.ok) return errorResponse(read.error);
  const parsed = CreateProjectRequestSchema.safeParse(read.body);
  if (!parsed.success) return errorResponse(bodyError(parsed.error.issues));
  const { request_id, name, repository_remote } = parsed.data;

  let reserved;
  try {
    reserved = await directory.reserve({
      user_id: principal.user_id,
      request_id,
      payload: { name, repository_remote },
    });
  } catch {
    // Nothing was reserved, or the retry will find the reservation.
    return errorResponse(protocolError('project_unavailable'));
  }
  if (!reserved.ok) return errorResponse(directoryError(reserved.code));
  const projectId = reserved.project_id;
  const stub = coordinatorFor(projectId);

  if (reserved.state === 'creating') {
    let answer: InitAnswer | undefined;
    try {
      answer = answerOf(
        await stub.init({
          project_id: projectId,
          created_by: principal.user_id,
          request_id,
          name,
          repository_remote,
        }),
      );
    } catch {
      answer = undefined;
    }
    // The reservation stands: a retry, or the Directory's alarm, finishes it.
    if (answer === undefined) return errorResponse(protocolError('project_unavailable'));
    let finished;
    try {
      finished = await directory.finish(projectId, answer);
    } catch {
      return errorResponse(protocolError('project_unavailable'));
    }
    if (!finished.ok) return errorResponse(directoryError(finished.code));
    if (finished.state !== 'active') return errorResponse(protocolError('project_not_found'));
  }

  try {
    const summary = await stub.summary(principal);
    if (!summary.ok) return errorResponse(summary.error);
    return Response.json(summary.value, { status: 201, headers: { 'cache-control': 'no-store' } });
  } catch {
    return errorResponse(protocolError('project_unavailable'));
  }
}

export async function getMyProjects(
  principal: Principal,
  directory: ProjectDirectory,
  coordinatorFor: (projectId: string) => CoordinatorStub,
): Promise<Response> {
  if (principal.kind !== 'human') return errorResponse(protocolError('principal_not_allowed'));
  let listed;
  try {
    listed = await directory.list(principal.user_id);
  } catch {
    return errorResponse(protocolError('project_unavailable'));
  }
  if (!listed.ok) return errorResponse(directoryError(listed.code));

  const ids = listed.projects.map((project) => project.project_id);
  const summaries: unknown[] = new Array(ids.length);
  let incomplete = false;
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const index = next++;
      try {
        const summary = await coordinatorFor(ids[index]!).summary(principal);
        if (summary.ok) summaries[index] = summary.value;
        // A stale index entry: the project says this person is not a member. Show nothing of it.
        else if (summary.error.code !== 'not_a_member' && summary.error.code !== 'project_not_found') {
          incomplete = true;
        }
      } catch {
        incomplete = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(LIST_CONCURRENCY, ids.length) }, worker));
  return Response.json(
    { projects: summaries.filter((s) => s !== undefined), ...(incomplete ? { incomplete: true } : {}) },
    { status: 200, headers: { 'cache-control': 'no-store' } },
  );
}
