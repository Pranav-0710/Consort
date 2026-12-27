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
  type ReplayResponse,
  type ServerFrame,
  type Snapshot,
} from '@consort/protocol';

import { first, type SqlPort, type SqlRow } from '../db/sql.js';

import { checkCursor, headSeq, issueCursor, type View } from './cursor.js';

/** Provisional until the soak tests in #69. */
export interface ReplayConfig {
  /** Frames read and sent under one authorization check. */
  readonly batchSize: number;
  /** Events a web socket may be sent beyond the last it acknowledged. */
  readonly maxUnacked: number;
  /**
   * Open web sockets one person may hold in the project, and one session may hold. Every commit
   * costs work per open socket, so one member's idle tabs must not slow everyone (rule H10). An
   * agent run holds one: its new connection fences the older ones.
   */
  readonly maxSocketsPerUser: number;
  readonly maxSocketsPerCredential: number;
  /** A socket that has not said hello by then is closed. */
  readonly helloTimeoutMs: number;
}

export const DEFAULT_REPLAY_CONFIG: ReplayConfig = {
  batchSize: 100,
  maxUnacked: 200,
  maxSocketsPerUser: 20,
  maxSocketsPerCredential: 10,
  helloTimeoutMs: 30_000,
};

export type EventFrame = Extract<ServerFrame, { kind: 'event' }>;
export type InboxFrame = Extract<ServerFrame, { kind: 'inbox' }>;

/** `GET /events`: its shape lives in the protocol (ReplayResponseSchema). */
export type Replay = ReplayResponse;
export type { Snapshot };

/**
 * One batch after the cursor, or why the caller needs a snapshot first. `report` hears about a
 * stored event that no longer reads as one.
 */
export function replay(
  sql: SqlPort,
  view: View,
  cursor: string | null,
  config: ReplayConfig,
  report: (error: unknown) => void = () => {},
): Replay {
  const at = checkCursor(sql, view, cursor);
  if (!at.ok) return { kind: 'snapshot_required', reason: at.reason };
  if (view.kind === 'adapter' && awaitingResync(sql, view.principal.id)) {
    return { kind: 'snapshot_required', reason: 'gap_unavailable' };
  }
  // One more than the batch says whether anything follows it.
  let rows: (EventFrame | InboxFrame)[];
  if (view.kind === 'web') {
    const read = readEvents(sql, view, at.seq, config.batchSize + 1);
    if (read.unreadable !== undefined) {
      report(unreadableEvent(read.unreadable));
      // The events before it can still be sent. The next request then starts at the bad event.
      if (read.frames.length === 0) return { kind: 'snapshot_required', reason: 'gap_unavailable' };
      return { kind: 'batch', frames: read.frames, cursor: read.frames.at(-1)!.cursor, has_more: true };
    }
    rows = read.frames;
  } else {
    rows = readInbox(sql, view, at.seq, config.batchSize + 1);
  }
  const frames = rows.slice(0, config.batchSize);
  return {
    kind: 'batch',
    frames,
    cursor: frames.at(-1)?.cursor ?? (cursor as Cursor),
    has_more: rows.length > frames.length,
  };
}

/** What the operator is told about a stored event that no longer reads as one. */
export function unreadableEvent(seq: number): Error {
  return new Error(`event ${seq} no longer reads as an event record; readers are sent to a snapshot`);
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

export interface EventRead {
  /** The readable events, in order, up to the first that is not. */
  readonly frames: EventFrame[];
  /**
   * The first stored event that no longer reads as an event record, say after a protocol change.
   * It is never skipped silently: a reader that reaches it is sent to a snapshot, whose cursor
   * lies past it.
   */
  readonly unreadable?: number;
}

/** Up to `limit` events after `after`, as frames for a web subscription that stands there. */
export function readEvents(sql: SqlPort, view: View, after: number, limit: number): EventRead {
  const rows = sql
    .exec<EventRow>(
      'SELECT * FROM events WHERE seq > ? AND recovery_epoch = ? ORDER BY seq LIMIT ?',
      after,
      view.meta.recovery_epoch,
      limit,
    )
    .toArray();
  const frames: EventFrame[] = [];
  let prev = after;
  for (const row of rows) {
    const event = EventRecordSchema.safeParse({
      seq: row.seq,
      recovery_epoch: row.recovery_epoch,
      type: row.type,
      record: { type: row.record_type, id: row.record_id, version: row.record_version },
      actor: safeJson(row.actor),
      source: row.source,
      causal_request_id: row.causal_request_id,
      server_time: row.server_time,
      payload: safeJson(row.payload),
    });
    if (!event.success) return { frames, unreadable: row.seq };
    frames.push({
      kind: 'event',
      prev_seq: prev,
      event: event.data,
      cursor: issueCursor(sql, view, row.seq),
    });
    prev = row.seq;
  }
  return { frames };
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
    membership_policy_version: view.authority.membership_policy_version,
  } as const;
  if (view.kind === 'web') {
    // Delivery records are transport bookkeeping, one per inbox item. A pairing request nobody has
    // decided on came from an unauthenticated device, so it is shown only to whoever has its code.
    const records = sql
      .exec<Snapshot['records'][number] & SqlRow>(
        `SELECT id, type, version FROM records
          WHERE type <> 'delivery' AND id NOT IN (SELECT pairing_id FROM pairings WHERE state = 'pending')
          ORDER BY id`,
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
    // The run holds these once it presents this snapshot's cursor, so completing the resync
    // settles them as acknowledged.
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
  return InboxItemSchema.safeParse(safeJson(text)).data;
}

/** Undefined for text that is not JSON, so the schema rejects it. */
function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
