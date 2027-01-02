// Context generations (#25, rule H07). Each `context.begin` raises the run's generation, because the
// agent's context may have been reset or restored: what it acknowledged before says nothing about
// what it holds now. The generation is the coordinator's count, never the adapter's.
import { defineHandler, type AnyHandler } from '../mutations/registry.js';
import { currentBundle } from '../read/context.js';
import { OWN_RUN, ownRun } from '../runs/store.js';

const beginContext = defineHandler({
  type: 'context.begin',
  // Seen by the adapter's hook, not reported by the agent.
  source: 'adapter_observation',
  ...OWN_RUN,
  apply(context) {
    const { sql, payload } = context;
    const run = ownRun(sql, context.authority);
    const generation = run.context_generation + 1;
    const session = payload.client_session ?? null;
    // The session it registered with was never seen to start, so it confirms nothing.
    const known = run.context_generation === 0 ? null : run.client_session;
    // A new or cleared session has nothing to continue, and its session is the one that later
    // resumes are compared with. Anything else continues it only if the adapter names that session.
    const fresh = payload.reason === 'startup' || payload.reason === 'clear';
    const continuity = fresh || (session !== null && session === known) ? 'confirmed' : 'unconfirmed';
    sql.exec(
      'UPDATE runs SET context_generation = ?, context_continuity = ?, client_session = ? WHERE run_id = ?',
      generation,
      continuity,
      fresh ? session : known,
      run.run_id,
    );
    const { agreement, bundle_digest } = currentBundle(sql, run.package_id);
    context.emit({
      type: 'run.context_begun',
      record: { type: 'run', id: run.run_id, version: context.bumpRecord(run.run_id) },
      payload: {
        context_generation: generation,
        reason: payload.reason,
        continuity,
        agreement_version: agreement.revision,
        bundle_digest,
      },
    });
    return { result: { context_generation: generation, bundle_digest } };
  },
});

export const CONTEXT_HANDLERS: readonly AnyHandler[] = [beginContext];
