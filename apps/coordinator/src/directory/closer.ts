// The Directory's alarm: sweep, then deliver closures to projects (#19, ADR 0002).
//
// Logging out and raising the session epoch only write rows. This delivers them. A run makes at
// most MAX_CALLS calls, 6 at a time, because an invocation may have only 6 connections waiting
// for a response; the core has already set the next alarm for whatever is left. An attempt is
// counted before its call, so a run that dies part-way repeats nothing at once and loses nothing.
import type { Logger } from '../log/log.js';
import type { WebClosure, WebClosureResult } from '../ws/sessions.js';

import type { CloseJob, DirectoryCore } from './core.js';

export const MAX_CALLS = 60;
export const MAX_CONCURRENT_CALLS = 6;
/** A closure still failing this long after the logout or raise needs an operator. */
export const REPORT_AFTER_MS = 60 * 60 * 1000;

/** Asks one project to end web sessions: `ProjectCoordinator.closeSubscriptions`, over RPC. */
export type CloseInProject = (projectId: string, closure: WebClosure) => Promise<WebClosureResult>;

export async function runDirectoryAlarm(
  core: DirectoryCore,
  close: CloseInProject,
  log: Logger,
  now: () => number = Date.now,
): Promise<void> {
  core.sweep();
  const jobs = core.claimCloses(MAX_CALLS);
  const next = jobs.values();
  const worker = async () => {
    for (const job of next) {
      if (await delivered(job, close)) core.closed(job);
      else if (now() - job.queued_at >= REPORT_AFTER_MS) {
        // Never the session ID. Repeated on each later failure, which are 15 minutes apart.
        log.error('directory.socket_close_failing', { project_id: job.project_id, attempt: job.attempt });
      }
    }
  };
  await Promise.all(Array.from({ length: MAX_CONCURRENT_CALLS }, worker));
  // Delivered closures no longer need the retry that was set for them.
  if (jobs.length > 0) core.rearm();
}

async function delivered(job: CloseJob, close: CloseInProject): Promise<boolean> {
  try {
    return (await close(job.project_id, job.closure)).ok;
  } catch {
    return false;
  }
}
