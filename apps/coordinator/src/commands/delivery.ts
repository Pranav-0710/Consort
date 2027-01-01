// Delivery observations (#25; invariant 6; stress C04): what an adapter reports having received, or
// put in its agent's context. Each is stored once per subject, run, generation and kind. None is an
// acknowledgement, and nothing here writes one.
import { first } from '../db/sql.js';
import { defineHandler, type AnyHandler } from '../mutations/registry.js';
import { currentBundle } from '../read/context.js';
import { OWN_RUN, ownRun } from '../runs/store.js';

const observeDelivery = defineHandler({
  type: 'delivery.observe',
  source: 'adapter_observation',
  ...OWN_RUN,
  apply(context) {
    const { sql, now, payload } = context;
    const run = ownRun(sql, context.authority);
    const { item_id: itemId, observation: kind } = payload;
    const checkpoint = payload.observation === 'context_supplied' ? payload.checkpoint : undefined;
    let subject: string;
    if (itemId !== undefined) {
      const item = first(sql.exec<{ run_id: string }>('SELECT run_id FROM outbox WHERE item_id = ?', itemId));
      // Another run's item is answered as an unknown one is.
      if (item?.run_id !== run.run_id) context.reject('unknown_reference', 'payload.item_id');
      subject = itemId;
    } else {
      if (run.context_generation === 0) {
        context.reject('stale_context_generation', 'agent.context_generation');
      }
      subject = currentBundle(sql, run.package_id).bundle_digest;
      if (payload.observation !== 'context_supplied' || payload.bundle_digest !== subject) {
        context.reject('stale_version', 'payload.bundle_digest');
      }
    }
    const stored = first(
      sql.exec<{ subject: string }>(
        `INSERT INTO delivery_observations (run_id, subject, kind, context_generation, checkpoint, observed_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING subject`,
        run.run_id,
        subject,
        kind,
        run.context_generation,
        checkpoint ?? null,
        now,
      ),
    );
    if (stored === undefined) return { result: { recorded: false } };
    const observed = {
      context_generation: run.context_generation,
      ...(checkpoint === undefined ? {} : { checkpoint }),
    };
    context.emit(
      itemId === undefined
        ? {
            type: 'run.context_supplied',
            record: { type: 'run', id: run.run_id, version: context.bumpRecord(run.run_id) },
            payload: { ...observed, bundle_digest: subject },
          }
        : {
            type: 'delivery.observed',
            record: { type: 'delivery', id: itemId, version: context.bumpRecord(itemId) },
            payload: { ...observed, run_id: run.run_id, observation: kind },
          },
    );
    return { result: { recorded: true } };
  },
});

export const DELIVERY_HANDLERS: readonly AnyHandler[] = [observeDelivery];
