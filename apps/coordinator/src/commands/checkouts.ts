// A run's checkout (#24, rules H07 and H08, stress D05): repository, worktree, branch, HEAD and
// dirty flag, as the adapter reported them. A different branch or worktree is a different checkout,
// so it gets a new record and marks the run `changed_since_ack`. What was acknowledged under the
// earlier one stays, with the checkout it was about.
import type { CommandPayload, EventRecord } from '@consort/protocol';

import { first, type SqlPort } from '../db/sql.js';
import { defineHandler, type AnyHandler, type MutationContext } from '../mutations/registry.js';
import { runOf } from '../runs/store.js';

type Reported = CommandPayload<'run.update_checkout'>;
type Context = MutationContext<'run.register'> | MutationContext<'run.update_checkout'>;

/** Repository names are compared as GitHub compares them: in any case, with or without `.git`. */
function sameRepository(a: string, b: string): boolean {
  const normalized = (name: string) => name.toLowerCase().replace(/\.git$/, '');
  return normalized(a) === normalized(b);
}

/**
 * Refuses a checkout of any repository but the project's, and returns it with the repository named
 * as the project names it, whichever case or suffix the adapter sent. A matching one still proves
 * nothing.
 */
export function ofProjectRepository(context: Context, reported: Reported, field: string): Reported {
  const project = first(
    context.sql.exec<{ remote: string | null }>('SELECT repository_remote AS remote FROM meta WHERE id = 1'),
  )?.remote;
  if (project === undefined || project === null || !sameRepository(project, reported.repository)) {
    context.reject('checkout_mismatch', field);
  }
  return { ...reported, repository: project };
}

/** Records a new checkout for a run and returns its ID. */
export function recordCheckout(context: Context, runId: string, reported: Reported): string {
  const { id, version } = context.createRecord('checkout', 'checkout');
  context.sql.exec(
    `INSERT INTO checkouts (checkout_id, run_id, repository, worktree, branch, commit_sha, dirty,
       recorded_at, reported_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    runId,
    reported.repository,
    reported.worktree,
    reported.branch,
    reported.commit,
    reported.dirty ? 1 : 0,
    context.now,
    context.now,
  );
  context.emit({
    type: 'checkout.recorded',
    record: { type: 'checkout', id, version },
    payload: eventPayload(runId, reported),
  });
  return id;
}

function eventPayload(runId: string, reported: Reported): EventRecord['payload'] {
  const { worktree, branch, commit, dirty } = reported;
  return { run_id: runId, worktree, branch, commit, dirty };
}

function currentCheckout(sql: SqlPort, checkoutId: string) {
  return sql
    .exec<{ worktree: string; branch: string; commit_sha: string; dirty: number }>(
      'SELECT worktree, branch, commit_sha, dirty FROM checkouts WHERE checkout_id = ?',
      checkoutId,
    )
    .one();
}

const updateCheckout = defineHandler({
  type: 'run.update_checkout',
  // Read from git by the adapter, not reported by the agent.
  source: 'adapter_observation',
  scope: ({ sql, authority }) => {
    const run = authority.run_id === undefined ? undefined : runOf(sql, authority.run_id);
    return run === undefined ? [] : [run.package_id];
  },
  // The payload names no run: the sending run, which the authority port verified, is the target.
  authorize: () => undefined,
  apply(context) {
    const { payload, sql, now } = context;
    const run = runOf(sql, context.authority.run_id!)!;
    const reported = ofProjectRepository(context, payload, 'payload.repository');
    const previous = run.checkout_id;
    const before = currentCheckout(sql, previous);
    if (before.branch !== reported.branch || before.worktree !== reported.worktree) {
      const id = recordCheckout(context, run.run_id, reported);
      sql.exec('UPDATE runs SET checkout_id = ?, changed_since_ack = 1 WHERE run_id = ?', id, run.run_id);
      context.emit({
        type: 'run.checkout_changed',
        record: { type: 'run', id: run.run_id, version: context.bumpRecord(run.run_id) },
        payload: { checkout_id: id, previous_checkout_id: previous },
      });
      return { result: { checkout_id: id, changed: true } };
    }
    sql.exec(
      'UPDATE checkouts SET commit_sha = ?, dirty = ?, reported_at = ? WHERE checkout_id = ?',
      reported.commit,
      reported.dirty ? 1 : 0,
      now,
      previous,
    );
    if (before.commit_sha !== reported.commit || (before.dirty === 1) !== reported.dirty) {
      context.emit({
        type: 'checkout.updated',
        record: { type: 'checkout', id: previous, version: context.bumpRecord(previous) },
        payload: eventPayload(run.run_id, reported),
      });
    }
    return { result: { checkout_id: previous, changed: false } };
  },
});

export const CHECKOUT_HANDLERS: readonly AnyHandler[] = [updateCheckout];
