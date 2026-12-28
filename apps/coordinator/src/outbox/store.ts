// The run outbox's rows (issue #12; rules H05, H06, H10; stress C03, C04, C08, H05).
//
// A row is one inbox item addressed to one run, at a fixed position in that run's inbox:
//   pending ──send──▶ sent ──cursor ack, or carried in a resync snapshot──▶ acked
//      │               │ └─no ack in time──▶ sent again, until maxAttempts, then stalled
//      │               │                     (a new connection makes a stalled row pending again)
//      └───────────────┴──revoked, out of scope, another epoch, unreadable or
//                         superseded by a snapshot──▶ cancelled
// A send never acknowledges anything: only the run's cursor acknowledgement settles a row. Rows
// for a run with no live connection are not touched, so an offline adapter consumes no attempts.
// Delivery never deletes a row; pruning settled rows belongs to the retention policy (#73).
//
// A run's frames form one stream: every position except those cancelled before they were ever
// sent. Each frame's `prev_seq` names the position before it in that stream (protocol gap.ts),
// so a position that was never sent never opens a gap. A position cancelled after it was sent
// stays in the stream: a client that missed it will ask for it, and #13's gap fetch must answer
// that it was cancelled (or send a snapshot) rather than leave the client waiting.
//
// A run whose outbox is full stops receiving items and is marked for a resync: its next
// connection starts from a snapshot of current state (#13) instead of a backlog, and nobody
// else's command is refused.
//
// Everything here runs inside a transaction the caller opened.
import { InboxItemSchema, type InboxItem } from '@consort/protocol';

import { first, type SqlPort } from '../db/sql.js';
import { loadMeta, writeEvent, type ProjectMeta } from '../mutations/apply.js';
import { newId } from '../mutations/ids.js';
import type { Authority } from '../mutations/registry.js';

import { DEFAULT_OUTBOX_CONFIG, retryDelay, type OutboxConfig } from './config.js';
import type { OutboxDelivery } from './ports.js';

export type OutboxState = 'pending' | 'sent' | 'acked' | 'stalled' | 'cancelled';
export type CancelReason =
  'revoked' | 'run_ended' | 'out_of_scope' | 'epoch_changed' | 'malformed' | 'superseded';

/** Rows still waiting to be delivered or settled by an acknowledgement. */
const OPEN = "('pending', 'sent', 'stalled')";
/** Rows the outbox still sends. A stalled row waits for an acknowledgement or a new connection. */
const DUE = "('pending', 'sent')";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export interface EnqueueInput {
  readonly run_id: string;
  /**
   * The package the item concerns, checked against the run's credential scope at every send:
   * a package-scoped run receives only items for its packages. `'project'` reaches only runs
   * scoped to the whole project, so an item addressed to a package-scoped run (#35) must name
   * that run's package, or it is cancelled as out of scope.
   */
  readonly scope: string;
  /** The item without the fields the outbox fills in. */
  readonly item: DistributiveOmit<InboxItem, 'item_id' | 'project_id' | 'run_id'>;
  /** The command whose transaction is enqueuing this item. */
  readonly causal_request_id: string;
  readonly now: string;
}

export type EnqueueResult =
  | { readonly queued: true; readonly item_id: string; readonly seq: number }
  /** The run's outbox is full, or it already awaits a resync: its snapshot covers the item. */
  | { readonly queued: false; readonly reason: 'resync_required' };

/**
 * Adds an inbox item for a run, inside the transaction of the change that caused it, so the
 * change and its delivery intent commit together (rule H05). Creates the item's `delivery`
 * record. When the run already holds `maxOpenPerRun` unsettled items, or awaits a resync, the
 * item is not queued and the run is marked for a resync instead (rule H10): nothing is evicted,
 * and the causing command still commits.
 */
export function enqueueInboxItem(
  sql: SqlPort,
  input: EnqueueInput,
  config: Pick<OutboxConfig, 'maxOpenPerRun'> = DEFAULT_OUTBOX_CONFIG,
): EnqueueResult {
  const meta = loadMeta(sql);
  if (meta === undefined) throw new Error('enqueueInboxItem: no project');
  const resyncing =
    first(
      sql.exec<{ since: string | null }>(
        'SELECT resync_since AS since FROM outbox_positions WHERE run_id = ?',
        input.run_id,
      ),
    )?.since ?? null;
  const open =
    first(
      sql.exec<{ n: number }>(
        `SELECT count(*) AS n FROM outbox WHERE run_id = ? AND state IN ${OPEN}`,
        input.run_id,
      ),
    )?.n ?? 0;
  if (resyncing !== null || open >= config.maxOpenPerRun) {
    sql.exec(
      `INSERT INTO outbox_positions (run_id, last_seq, resync_since, dropped, last_dropped_seq)
       VALUES (?, 0, ?, 1, ?)
       ON CONFLICT (run_id) DO UPDATE
         SET resync_since = coalesce(resync_since, excluded.resync_since),
             dropped = dropped + 1,
             last_dropped_seq = max(coalesce(last_dropped_seq, 0), excluded.last_dropped_seq)`,
      input.run_id,
      input.now,
      input.item.source_seq,
    );
    return { queued: false, reason: 'resync_required' };
  }
  const item_id = newId('inbox_item');
  // Throws on a malformed item, which rolls the whole command back.
  const item = InboxItemSchema.parse({
    ...input.item,
    item_id,
    project_id: meta.project_id,
    run_id: input.run_id,
  });
  const seq = sql
    .exec<{ last_seq: number }>(
      `INSERT INTO outbox_positions (run_id, last_seq) VALUES (?, 1)
       ON CONFLICT (run_id) DO UPDATE SET last_seq = last_seq + 1
       RETURNING last_seq`,
      input.run_id,
    )
    .one().last_seq;
  sql.exec(
    "INSERT INTO records (id, type, version, created_at, updated_at) VALUES (?, 'delivery', 1, ?, ?)",
    item_id,
    input.now,
    input.now,
  );
  sql.exec(
    `INSERT INTO outbox
      (run_id, seq, item_id, scope, item, recovery_epoch, causal_request_id, state, attempts,
       next_attempt_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
    input.run_id,
    seq,
    item_id,
    input.scope,
    JSON.stringify(item),
    meta.recovery_epoch,
    input.causal_request_id,
    input.now,
    input.now,
  );
  return { queued: true, item_id, seq };
}

export type ResyncResult =
  /**
   * Items are queued for the run again. Of its backlog up to the boundary, `acked` rows were
   * carried in the snapshot it presented and `superseded` rows were not.
   */
  | { readonly ok: true; readonly acked: number; readonly superseded: number }
  /** Not awaiting a resync, or the snapshot is older than an item that was not queued. */
  | { readonly ok: false; readonly reason: 'not_resyncing' | 'snapshot_too_old' };

/**
 * What the run's snapshot carried: its inbox through `through`, in `recovery_epoch`, as
 * `authority` could see it.
 */
export interface CarriedInbox {
  readonly through: number;
  readonly recovery_epoch: string;
  readonly authority: Authority;
}

/**
 * The run took a snapshot of project state as of event `boundarySeq` (#13). If that covers
 * every item it was not sent, it is no longer behind and items are queued for it again. Its
 * unsettled items from events up to the boundary are settled, which also frees its outbox:
 * those the snapshot carried (`carried`) as acknowledged, since the run holds them, and the
 * rest as superseded. The snapshot carried every readable row in scope up to its position,
 * because nothing is queued while a run awaits a resync. An older snapshot leaves it awaiting a
 * newer one.
 */
export function clearResync(
  sql: SqlPort,
  runId: string,
  boundarySeq: number,
  now: string,
  carried?: CarriedInbox,
): ResyncResult {
  const row = first(
    sql.exec<{ since: string | null; last: number | null }>(
      'SELECT resync_since AS since, last_dropped_seq AS last FROM outbox_positions WHERE run_id = ?',
      runId,
    ),
  );
  if (row === undefined || row.since === null) return { ok: false, reason: 'not_resyncing' };
  if ((row.last ?? 0) > boundarySeq) return { ok: false, reason: 'snapshot_too_old' };
  let acked = 0;
  if (carried !== undefined) {
    const open = sql
      .exec<{ id: number; scope: string; item: string }>(
        `SELECT id, scope, item FROM outbox
          WHERE run_id = ? AND state IN ${OPEN} AND seq <= ? AND recovery_epoch = ?
            AND json_extract(item, '$.source_seq') <= ?`,
        runId,
        carried.through,
        carried.recovery_epoch,
        boundarySeq,
      )
      .toArray();
    for (const candidate of open) {
      // The same rules the snapshot applied when it chose what to carry.
      if (!covers(carried.authority, candidate.scope)) continue;
      if (!InboxItemSchema.safeParse(safeJson(candidate.item)).success) continue;
      sql.exec("UPDATE outbox SET state = 'acked', settled_at = ? WHERE id = ?", now, candidate.id);
      acked += 1;
    }
  }
  const superseded = sql.exec(
    `UPDATE outbox SET state = 'cancelled', cancel_reason = 'superseded', settled_at = ?
      WHERE run_id = ? AND state IN ${OPEN} AND json_extract(item, '$.source_seq') <= ?`,
    now,
    runId,
    boundarySeq,
  ).rowsWritten;
  sql.exec(
    'UPDATE outbox_positions SET resync_since = NULL, dropped = 0, last_dropped_seq = NULL WHERE run_id = ?',
    runId,
  );
  return { ok: true, acked, superseded };
}

type DueRow = {
  readonly id: number;
  readonly state: string;
  readonly next_attempt_at: string;
  readonly last_sent_at: string | null;
  readonly seq: number;
  readonly item_id: string;
  readonly scope: string;
  readonly item: string;
  readonly recovery_epoch: string;
  readonly causal_request_id: string;
  readonly attempts: number;
  readonly stalled_at: string | null;
};

/** A claimed row as it was before the claim, so an item that never left can be given back. */
export interface Claim {
  readonly id: number;
  readonly state: string;
  readonly attempts: number;
  readonly next_attempt_at: string;
  readonly last_sent_at: string | null;
}

export interface ClaimResult {
  /** Items to send now, in inbox order. Each is already recorded as sent. */
  readonly deliveries: readonly OutboxDelivery[];
  /** `claims[i]` is the row behind `deliveries[i]` as it stood before this claim. */
  readonly claims: readonly Claim[];
  /** `delivery.stalled` and `delivery.cancelled` events written by this claim. */
  readonly events: ReturnType<typeof writeEvent>[];
}

/**
 * Picks a connected run's due rows and records each as sent before it leaves, so the attempt is
 * counted even if the send never returns, and the retry is scheduled in storage, never in a
 * timer (rule H10). A row whose run is no longer authorized for it is cancelled instead, and a
 * row out of attempts becomes stalled with a `delivery.stalled` event (stress H05).
 */
export function claimDue(
  sql: SqlPort,
  input: {
    readonly meta: ProjectMeta;
    readonly runId: string;
    readonly authority: Authority;
    readonly now: Date;
    readonly config: OutboxConfig;
    readonly random: () => number;
  },
): ClaimResult {
  const now = input.now.toISOString();
  const rows = sql
    .exec<DueRow>(
      `SELECT id, state, next_attempt_at, last_sent_at, seq, item_id, scope, item, recovery_epoch,
              causal_request_id, attempts, stalled_at
         FROM outbox
        WHERE run_id = ? AND state IN ${DUE} AND next_attempt_at <= ?
        ORDER BY seq
        LIMIT ?`,
      input.runId,
      now,
      input.config.batchSize,
    )
    .toArray();
  const deliveries: OutboxDelivery[] = [];
  const claims: Claim[] = [];
  const events: ReturnType<typeof writeEvent>[] = [];
  for (const row of rows) {
    // Restored rows from an earlier incarnation are history, not instructions (rule H09).
    if (row.recovery_epoch !== input.meta.recovery_epoch) {
      cancelRow(sql, row.id, 'epoch_changed', now);
      continue;
    }
    if (!covers(input.authority, row.scope)) {
      cancelRow(sql, row.id, 'out_of_scope', now);
      continue;
    }
    // A stored item that no longer reads as an inbox item (say, after a schema change) can never
    // be sent: cancel it visibly rather than let it block the run's batch on every pass.
    const item = InboxItemSchema.safeParse(safeJson(row.item));
    if (!item.success) {
      cancelRow(sql, row.id, 'malformed', now);
      events.push(
        deliveryEvent(sql, input.meta, row, now, 'delivery.cancelled', {
          run_id: input.runId,
          item_id: row.item_id,
          seq: row.seq,
          reason: 'malformed',
        }),
      );
      continue;
    }
    if (row.attempts >= input.config.maxAttempts) {
      sql.exec(
        "UPDATE outbox SET state = 'stalled', stalled_at = coalesce(stalled_at, ?) WHERE id = ?",
        now,
        row.id,
      );
      // Reported once: a revived row that stalls again adds nothing to the project log (H10).
      if (row.stalled_at === null) {
        events.push(
          deliveryEvent(sql, input.meta, row, now, 'delivery.stalled', {
            run_id: input.runId,
            item_id: row.item_id,
            seq: row.seq,
            attempts: row.attempts,
          }),
        );
      }
      continue;
    }
    const attempts = row.attempts + 1;
    const next = new Date(
      input.now.getTime() + retryDelay(input.config, attempts, input.random),
    ).toISOString();
    sql.exec(
      "UPDATE outbox SET state = 'sent', attempts = ?, last_sent_at = ?, next_attempt_at = ? WHERE id = ?",
      attempts,
      now,
      next,
      row.id,
    );
    // Read after this loop's own cancellations, so a position cancelled just now is skipped.
    // Walks back from this position and stops at the first match, so the cost is the run of
    // never-sent cancellations just before it, not the run's whole history.
    const prev =
      first(
        sql.exec<{ seq: number }>(
          `SELECT seq FROM outbox
            WHERE run_id = ? AND seq < ? AND recovery_epoch = ?
              AND NOT (state = 'cancelled' AND last_sent_at IS NULL)
            ORDER BY seq DESC
            LIMIT 1`,
          input.runId,
          row.seq,
          input.meta.recovery_epoch,
        ),
      )?.seq ?? 0;
    deliveries.push({
      run_id: input.runId,
      seq: row.seq,
      prev_seq: prev,
      recovery_epoch: row.recovery_epoch,
      item: item.data,
    });
    claims.push({
      id: row.id,
      state: row.state,
      attempts: row.attempts,
      next_attempt_at: row.next_attempt_at,
      last_sent_at: row.last_sent_at,
    });
  }
  return { deliveries, claims, events };
}

/**
 * Gives claimed rows that never reached the transport back their state, attempt count and retry
 * time, so a connection that closed before they left costs them nothing (stress C08).
 */
export function unclaim(sql: SqlPort, claims: readonly Claim[]): void {
  for (const claim of claims) {
    sql.exec(
      `UPDATE outbox SET state = ?, attempts = ?, next_attempt_at = ?, last_sent_at = ?
        WHERE id = ? AND state = 'sent' AND attempts = ?`,
      claim.state,
      claim.attempts,
      claim.next_attempt_at,
      claim.last_sent_at,
      claim.id,
      claim.attempts + 1,
    );
  }
}

/** Cancels every unsettled row of a run, for example when its credential is revoked (H06). */
export function cancelRun(sql: SqlPort, runId: string, reason: CancelReason, now: string): number {
  return sql.exec(
    `UPDATE outbox SET state = 'cancelled', cancel_reason = ?, settled_at = ?
      WHERE run_id = ? AND state IN ${OPEN}`,
    reason,
    now,
    runId,
  ).rowsWritten;
}

export type AckResult =
  | { readonly ok: true; readonly acked: number }
  | { readonly ok: false; readonly reason: 'beyond_sent_position' };

/**
 * Settles every unsettled row of the run up to `seq`. The caller has verified the cursor and
 * the connection it came from (#13). A cursor acknowledgement is cumulative by protocol: the
 * client confirms it stored everything up to `seq`, which it cannot do across a gap, so earlier
 * stalled rows are settled too. A position beyond the last one ever sent is refused, and an
 * acknowledgement below an earlier one changes nothing.
 */
export function acknowledge(sql: SqlPort, runId: string, seq: number, now: string): AckResult {
  const sent =
    first(
      sql.exec<{ sent: number | null }>(
        'SELECT max(seq) AS sent FROM outbox WHERE run_id = ? AND last_sent_at IS NOT NULL',
        runId,
      ),
    )?.sent ?? null;
  if (sent === null || seq > sent) return { ok: false, reason: 'beyond_sent_position' };
  const acked = sql.exec(
    `UPDATE outbox SET state = 'acked', settled_at = ?
      WHERE run_id = ? AND seq <= ? AND state IN ${OPEN}`,
    now,
    runId,
    seq,
  ).rowsWritten;
  return { ok: true, acked };
}

/**
 * A new connection needs everything the run has not acknowledged: every unsettled row is due
 * now. A stalled row becomes pending with a fresh attempt count, since a new connection is new
 * evidence the run can receive; its stall stays in the event log.
 */
export function makeDueNow(sql: SqlPort, runId: string, now: string): void {
  sql.exec(
    `UPDATE outbox SET next_attempt_at = ? WHERE run_id = ? AND state IN ${DUE} AND next_attempt_at > ?`,
    now,
    runId,
    now,
  );
  sql.exec(
    "UPDATE outbox SET state = 'pending', attempts = 0, next_attempt_at = ? WHERE run_id = ? AND state = 'stalled'",
    now,
    runId,
  );
}

/** Those of the given runs that have a row due now. */
export function dueRuns(sql: SqlPort, runIds: readonly string[], now: string): string[] {
  if (runIds.length === 0) return [];
  return sql
    .exec<{ run_id: string }>(
      `SELECT DISTINCT run_id FROM outbox
        WHERE state IN ${DUE} AND next_attempt_at <= ? AND run_id IN (SELECT value FROM json_each(?))
        ORDER BY run_id`,
      now,
      JSON.stringify(runIds),
    )
    .toArray()
    .map((row) => row.run_id);
}

/** The earliest retry among the given runs, or undefined when none of them has one. */
export function earliestDue(sql: SqlPort, runIds: readonly string[]): string | undefined {
  if (runIds.length === 0) return undefined;
  return (
    first(
      sql.exec<{ at: string | null }>(
        `SELECT min(next_attempt_at) AS at FROM outbox
          WHERE state IN ${DUE} AND run_id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(runIds),
      ),
    )?.at ?? undefined
  );
}

/**
 * What the run's transport status shows (#25): unsettled items, how many of them stalled, how
 * long the oldest has waited, and whether the run awaits a resync. Cancelled and acknowledged
 * items are not pending.
 */
export interface OutboxStatus {
  readonly pending: number;
  readonly stalled: number;
  readonly oldest_pending_at?: string;
  readonly oldest_pending_age_ms?: number;
  /** Set while the run awaits a snapshot because its outbox filled: since when, items not queued. */
  readonly resync?: { readonly since: string; readonly dropped: number };
}

export function outboxStatus(sql: SqlPort, runId: string, now: Date): OutboxStatus {
  const row = first(
    sql.exec<{ pending: number; stalled: number; oldest: string | null }>(
      `SELECT count(*) AS pending,
              coalesce(sum(state = 'stalled'), 0) AS stalled,
              min(created_at) AS oldest
         FROM outbox WHERE run_id = ? AND state IN ${OPEN}`,
      runId,
    ),
  );
  const resync = first(
    sql.exec<{ since: string | null; dropped: number }>(
      'SELECT resync_since AS since, dropped FROM outbox_positions WHERE run_id = ?',
      runId,
    ),
  );
  const oldest = row?.oldest ?? undefined;
  return {
    pending: row?.pending ?? 0,
    stalled: row?.stalled ?? 0,
    ...(oldest === undefined
      ? {}
      : {
          oldest_pending_at: oldest,
          oldest_pending_age_ms: Math.max(0, now.getTime() - Date.parse(oldest)),
        }),
    ...(resync === undefined || resync.since === null
      ? {}
      : { resync: { since: resync.since, dropped: resync.dropped } }),
  };
}

/** Whether a credential's scope still covers a row's package, as the mutation path checks it. */
function covers(authority: Authority, scope: string): boolean {
  const allowed = authority.scope;
  if (allowed === 'project') return true;
  if (allowed === undefined || scope === 'project') return false;
  return allowed.has(scope);
}

function cancelRow(sql: SqlPort, id: number, reason: CancelReason, now: string): void {
  sql.exec(
    "UPDATE outbox SET state = 'cancelled', cancel_reason = ?, settled_at = ? WHERE id = ?",
    reason,
    now,
    id,
  );
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Bumps the item's delivery record and writes an event about it, attributed to the system. */
function deliveryEvent(
  sql: SqlPort,
  meta: ProjectMeta,
  row: DueRow,
  now: string,
  type: 'delivery.stalled' | 'delivery.cancelled',
  payload: Record<string, unknown>,
): ReturnType<typeof writeEvent> {
  const version = sql
    .exec<{ version: number }>(
      'UPDATE records SET version = version + 1, updated_at = ? WHERE id = ? RETURNING version',
      now,
      row.item_id,
    )
    .one().version;
  return writeEvent(
    sql,
    meta,
    { type, record: { type: 'delivery', id: row.item_id, version }, payload },
    { actor: { kind: 'system' }, source: 'coordinator', request_id: row.causal_request_id, now },
  );
}
