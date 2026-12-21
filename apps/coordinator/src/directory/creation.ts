// Finishing project creation (#20, ADR 0002 "Project states"): turning what a project's `init`
// answered into what the Directory records, for the creation route and for the alarm, which
// finishes any creation left `creating` for an hour.
import type { InitResult } from '../do/core.js';
import type { Logger } from '../log/log.js';

import type { CreationJob, DirectoryCore, InitAnswer } from './core.js';

/** How many abandoned creations one alarm run finishes. */
export const MAX_CREATIONS_PER_RUN = 10;

/** What `init` answered, as the Directory applies it. Undefined when the object was unavailable. */
export function answerOf(result: InitResult): InitAnswer | undefined {
  if (result.ok) return { kind: 'created' };
  switch (result.reason) {
    case 'exists':
      return { kind: 'exists', created_by: result.created_by, request_id: result.request_id };
    case 'deleted':
      return { kind: 'deleted' };
    case 'unavailable':
      return undefined;
  }
}

/** Finishes the abandoned creations that are due, one at a time. A failure waits for its retry. */
export async function finishCreations(
  core: DirectoryCore,
  init: (job: CreationJob) => Promise<InitResult>,
  log: Logger,
): Promise<void> {
  for (const job of core.claimCreations(MAX_CREATIONS_PER_RUN)) {
    let answer: InitAnswer | undefined;
    try {
      answer = answerOf(await init(job));
    } catch {
      answer = undefined;
    }
    if (answer === undefined) {
      log.error('directory.creation_unfinished', { project_id: job.project_id });
      continue;
    }
    const finished = core.finishClaimed(job.project_id, answer);
    if (!finished.ok)
      log.error('directory.creation_refused', { project_id: job.project_id, error_code: finished.code });
  }
}
