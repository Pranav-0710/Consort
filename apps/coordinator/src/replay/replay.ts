// Replay batches and snapshots (issue #13; rules H06, H10; stress C07, G04).
//
// People follow the project's event log: rooms are visible to every member. An agent run follows
// only its own inbox and never sees an event. Everything here runs inside one transaction, after
// the caller's current standing has been resolved in that same transaction.
import {
  EventRecordSchema,
  InboxItemSchema,
  type Cursor,
  type InboxItem,
  type ServerFrame,
} from '@consort/protocol';

import { first, type SqlPort, type SqlRow } from '../db/sql.js';

import { checkCursor, headSeq, issueCursor, type SnapshotReason, type View } from './cursor.js';

/** Provisional until the soak tests in #69. */
export interface ReplayConfig {
  /** Frames read and sent under one authorization check. */
  readonly batchSize: number;
  /** Events a web socket may be sent beyond the last it acknowledged. */
  readonly maxUnacked: number;
}

export const DEFAULT_REPLAY_CONFIG: ReplayConfig = { batchSize: 100, maxUnacked: 200 };

export type EventFrame = Extract<ServerFrame, { kind: 'event' }>;
export type InboxFrame = Extract<ServerFrame, { kind: 'inbox' }>;

export type Replay =
  | {
      readonly kind: 'batch';
      readonly frames: readonly (EventFrame | InboxFrame)[];
      /** Where to continue: the last frame's cursor, or the caller's own when there is none. */
      readonly cursor: string;
      readonly has_more: boolean;
    }
  | { readonly kind: 'snapshot_required'; readonly reason: SnapshotReason };

export interface Snapshot {
  readonly kind: 'snapshot';
  readonly project_id: string;
  readonly recovery_epoch: string;
  /** The last event this snapshot reflects. */
  readonly boundary_seq: number;
  /** Where to continue from. Nothing between the snapshot and the next frame is missed. */
  readonly cursor: Cursor;
  /**
   * Current records the caller may see. Issues that own a record type add its contents here, and
   * must leave out what has been redacted (#73).
   */
  readonly records: readonly { readonly id: string; readonly type: string; readonly version: number }[];
  /** For a run that fell too far behind: the unsettled items its cursor moves past. */
  readonly inbox: readonly InboxItem[];
}

/** One batch after the cursor, or why the caller needs a snapshot first. */
export function replay(sql: SqlPort, view: View, cursor: string | null, config: ReplayConfig): Replay {
  const at = checkCursor(sql, view, cursor);
  if (!at.ok) return { kind: 'snapshot_required', reason: at.reason };
  if (view.kind === 'adapter' && awaitingResync(sql, view.principal.id)) {
    return { kind: 'snapshot_required', reason: 'gap_unavailable' };
  }
  const read = view.kind === 'web' ? readEvents : readInbox;
  // One more than the batch says whether anything follows it.
  const rows = read(sql, view, at.seq, config.batchSize + 1);
  const frames = rows.slice(0, config.batchSize);
  return {
    kind: 'batch',
    frames,
    cursor: frames.at(-1)?.cursor ?? cursor!,
    has_more: rows.length > frames.length,
  };
}

interface EventRow extends SqlRow {
  seq: number;
  recovery_epoch: string;
  type: string;
  record_type: string;
  record_id: string;
  record_version: number;
  actor: string;
  source: string;
  causal_request_id: string;
  server_time: string;
  payload: string;
}

/** Up to `limit` events after `after`, as frames for a web subscription that stands there. */
export function readEvents(sql: SqlPort, view: View, after: number, limit: number): EventFrame[] {
  let prev = after;
  return sql
    .exec<EventRow>(
      'SELECT * FROM events WHERE seq > ? AND recovery_epoch = ? ORDER BY seq LIMIT ?',
      after,
      view.meta.recovery_epoch,
      limit,
    )
    .toArray()
    .map((row) => {
      const frame: EventFrame = {
        kind: 'event',
        prev_seq: prev,
        event: EventRecordSchema.parse({
          seq: row.seq,
          recovery_epoch: row.recovery_epoch,
          type: row.type,
          record: { type: row.record_type, id: row.record_id, version: row.record_version },
          actor: JSON.parse(row.actor),
          source: row.source,
          causal_request_id: row.causal_request_id,
          server_time: row.server_time,
          payload: JSON.parse(row.payload),
        }),
        cursor: issueCursor(sql, view, row.seq),
      };
      prev = row.seq;
      return frame;
    });
}

/**
 * Up to `limit` items of the run's inbox after `after`, for a client that found a gap. Only
 * positions the outbox has already sent, because it refuses an acknowledgement beyond them; the
 * rest arrive over the socket. A cancelled position is left out and `prev_seq` links across it,
 * so the client never waits for it.
 */
function readInbox(sql: SqlPort, view: View, after: number, limit: number): InboxFrame[] {
  const scope = scopeFilter(view);
  const rows = sql
    .exec<{ seq: number; item: string }>(
      `SELECT seq, item FROM outbox
        WHERE run_id = ? AND seq > ? AND recovery_epoch = ? AND state <> 'cancelled'
          AND seq <= (SELECT max(seq) FROM outbox WHERE run_id = ? AND last_sent_at IS NOT NULL)
          ${scope.sql}
        ORDER BY seq LIMIT ?`,
      view.principal.id,
      after,
      view.meta.recovery_epoch,
      view.principal.id,
      ...scope.bindings,
      limit,
    )
    .toArray();
  const frames: InboxFrame[] = [];
  let prev = after;
  for (const row of rows) {
    const item = parseItem(row.item);
    if (item === undefined) continue;
    frames.push(inboxFrame(sql, view, { seq: row.seq, prev_seq: prev, item }));
    prev = row.seq;
  }
  return frames;
}

/** The frame around one inbox item, with its signed cursor. */
export function inboxFrame(
  sql: SqlPort,
  view: View,
  at: { readonly seq: number; readonly prev_seq: number; readonly item: InboxItem },
): InboxFrame {
  return {
    kind: 'inbox',
    recovery_epoch: view.meta.recovery_epoch,
    prev_seq: at.prev_seq,
    seq: at.seq,
    item: at.item,
    cursor: issueCursor(sql, view, at.seq),
  };
}

/** The caller's view of the project as it stands now, and the cursor that follows it. */
export function takeSnapshot(sql: SqlPort, view: View): Snapshot {
  const boundary_seq = headSeq(sql);
  const base = {
    kind: 'snapshot',
    project_id: view.meta.project_id,
    recovery_epoch: view.meta.recovery_epoch,
    boundary_seq,
  } as const;
  if (view.kind === 'web') {
    // Delivery records are transport bookkeeping, one per inbox item.
    const records = sql
      .exec<Snapshot['records'][number] & SqlRow>(
        "SELECT id, type, version FROM records WHERE type <> 'delivery' ORDER BY id",
      )
      .toArray();
    return { ...base, cursor: issueCursor(sql, view, boundary_seq), records, inbox: [] };
  }

  const runId = view.principal.id;
  const resync = awaitingResync(sql, runId);
  return {
    ...base,
    cursor: issueCursor(sql, view, inboxPosition(sql, view, resync), boundary_seq),
    records: runRecords(sql, view),
    // Completing a resync settles these as superseded, so the snapshot has to carry them.
    inbox: resync ? openItems(sql, view) : [],
  };
}

/** Whether the run's outbox filled, so it must take a snapshot before it is sent anything. */
export function awaitingResync(sql: SqlPort, runId: string): boolean {
  const row = first(
    sql.exec<{ since: string | null }>(
      'SELECT resync_since AS since FROM outbox_positions WHERE run_id = ?',
      runId,
    ),
  );
  return (row?.since ?? null) !== null;
}

/**
 * Where a run's snapshot leaves it: just before its first unsettled item, so the stream still
 * carries every one of them, or past everything when a resync is about to settle them all.
 */
function inboxPosition(sql: SqlPort, view: View, resync: boolean): number {
  const open = resync
    ? undefined
    : first(
        sql.exec<{ seq: number | null }>(
          `SELECT min(seq) AS seq FROM outbox
            WHERE run_id = ? AND recovery_epoch = ? AND state IN ('pending', 'sent', 'stalled')`,
          view.principal.id,
          view.meta.recovery_epoch,
        ),
      )?.seq;
  if (typeof open === 'number') return open - 1;
  return (
    first(
      sql.exec<{ seq: number }>(
        'SELECT last_seq AS seq FROM outbox_positions WHERE run_id = ?',
        view.principal.id,
      ),
    )?.seq ?? 0
  );
}

/** An agent sees its own run and the packages its credential names, nothing else. */
function runRecords(sql: SqlPort, view: View): Snapshot['records'] {
  const scope = view.authority.scope;
  const packages = scope === undefined ? [] : scope === 'project' ? null : [...scope];
  return sql
    .exec<Snapshot['records'][number] & SqlRow>(
      `SELECT id, type, version FROM records
        WHERE (type = 'run' AND id = ?)
           OR (type = 'package' ${packages === null ? '' : 'AND id IN (SELECT value FROM json_each(?))'})
        ORDER BY id`,
      view.principal.id,
      ...(packages === null ? [] : [JSON.stringify(packages)]),
    )
    .toArray();
}

function openItems(sql: SqlPort, view: View): InboxItem[] {
  const scope = scopeFilter(view);
  return sql
    .exec<{ item: string }>(
      `SELECT item FROM outbox
        WHERE run_id = ? AND recovery_epoch = ? AND state IN ('pending', 'sent', 'stalled') ${scope.sql}
        ORDER BY seq`,
      view.principal.id,
      view.meta.recovery_epoch,
      ...scope.bindings,
    )
    .toArray()
    .flatMap((row) => parseItem(row.item) ?? []);
}

/**
 * Limits inbox rows to the credential's packages. It must agree with `covers` in outbox/store.ts,
 * which applies the same rule when an item is sent.
 */
function scopeFilter(view: View): { readonly sql: string; readonly bindings: readonly string[] } {
  const scope = view.authority.scope;
  if (scope === 'project') return { sql: '', bindings: [] };
  const packages = [...(scope ?? [])].filter((id) => id !== 'project');
  return { sql: 'AND scope IN (SELECT value FROM json_each(?))', bindings: [JSON.stringify(packages)] };
}

function parseItem(text: string): InboxItem | undefined {
  try {
    return InboxItemSchema.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}
