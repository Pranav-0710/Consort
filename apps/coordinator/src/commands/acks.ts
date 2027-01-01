// Acknowledgements (#25; invariants 6 and 7): the agent's own report that it recognizes the exact
// context it read. This is the only code that writes one. Nothing is inferred from delivery, a
// heartbeat or a connection, and it proves neither understanding nor completion.
import { defineHandler, type AnyHandler } from '../mutations/registry.js';
import { currentBundle } from '../read/context.js';
import { OWN_RUN, ownRun } from '../runs/store.js';

const recordAcknowledgement = defineHandler({
  type: 'acknowledgement.record',
  ...OWN_RUN,
  apply(context) {
    const { sql, now, payload } = context;
    const run = ownRun(sql, context.authority);
    if (run.context_generation === 0 || payload.context_generation !== run.context_generation) {
      context.reject('stale_context_generation', 'payload.context_generation');
    }
    const { agreement, bundle_digest } = currentBundle(sql, run.package_id);
    if (payload.bundle_digest !== bundle_digest) context.reject('stale_version', 'payload.bundle_digest');
    const versions = {
      agreement_version: agreement.revision,
      contract_versions: agreement.contract_versions,
    };
    sql.exec(
      `INSERT INTO acknowledgements (run_id, context_generation, checkout_id, agreement_version,
         contract_versions, bundle_digest, concerns, acknowledged_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      run.run_id,
      run.context_generation,
      run.checkout_id,
      versions.agreement_version,
      JSON.stringify(versions.contract_versions),
      bundle_digest,
      payload.concerns ?? null,
      now,
    );
    sql.exec('UPDATE runs SET changed_since_ack = 0 WHERE run_id = ?', run.run_id);
    context.emit({
      type: 'run.acknowledged',
      record: { type: 'run', id: run.run_id, version: context.bumpRecord(run.run_id) },
      payload: {
        context_generation: run.context_generation,
        checkout_id: run.checkout_id,
        ...versions,
        bundle_digest,
        ...(payload.concerns === undefined ? {} : { concerns: payload.concerns }),
      },
    });
    return { result: { context_generation: run.context_generation, ...versions } };
  },
});

export const ACK_HANDLERS: readonly AnyHandler[] = [recordAcknowledgement];
