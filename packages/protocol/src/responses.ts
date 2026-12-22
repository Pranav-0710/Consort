// HTTP response bodies (#13; rules H04, H06, H10; stress C07, G04).
//
// What the coordinator answers on its HTTP routes, so the web client and the adapter validate
// it with the same schemas the coordinator types it from:
//
//   POST /v1/projects/:id/commands   CommandResponseSchema
//   GET  /v1/projects/:id/events     ReplayBatchSchema, or a snapshot_required frame
//   GET  /v1/projects/:id/snapshot   SnapshotSchema
//
// Any of them can instead fail with ErrorResponseSchema. Command windows and receipts have
// their own schemas in receipts.ts.
import { z } from 'zod';

import { versionNumber } from './commands/common.js';
import { CursorSchema } from './cursor.js';
import { ERROR_MESSAGES, type ErrorCode } from './errors.js';
import { eventType, RECORD_TYPES, sequenceNumber } from './events.js';
import { EventFrameSchema, InboxFrameSchema, SnapshotRequiredFrameSchema } from './frames.js';
import { anyIdSchema, idSchema } from './ids.js';
import { InboxItemSchema } from './inbox.js';

const errorCode = z.enum(Object.keys(ERROR_MESSAGES) as [ErrorCode, ...ErrorCode[]]);

/** A refusal, as `protocolError` builds it. */
export const ProtocolErrorSchema = z.strictObject({
  code: errorCode,
  message: z.string().max(500),
  field: z.string().max(200).optional(),
  limit: z.int().min(0).optional(),
});

/** Any route's refusal. `replayed` marks the retained rejection of an earlier identical command. */
export const ErrorResponseSchema = z.strictObject({
  ok: z.literal(false),
  error: ProtocolErrorSchema,
  replayed: z.literal(true).optional(),
});
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;

/** A committed command, or the retained outcome of an earlier identical request (invariant 5). */
export const CommandCommittedSchema = z.strictObject({
  ok: z.literal(true),
  request_id: idSchema('request'),
  outcome: z.literal('committed'),
  /** The events the command wrote, in order. */
  events: z.array(z.strictObject({ seq: sequenceNumber, type: eventType })).max(1000),
  result: z.record(z.string(), z.unknown()),
  /** True when this is the retained outcome of an earlier identical request. */
  replayed: z.boolean(),
});
export type CommandCommitted = z.infer<typeof CommandCommittedSchema>;

/** `POST /v1/projects/:id/commands`. */
export const CommandResponseSchema = z.discriminatedUnion('ok', [
  CommandCommittedSchema,
  ErrorResponseSchema,
]);
export type CommandResponse = z.infer<typeof CommandResponseSchema>;

/**
 * One batch after a cursor. People receive event frames and an agent run its own inbox frames,
 * never both. `cursor` is where to continue: the last frame's, or the caller's own when there
 * are none. `has_more` says the next batch can be fetched at once.
 */
export const ReplayBatchSchema = z.strictObject({
  kind: z.literal('batch'),
  frames: z.array(z.union([EventFrameSchema, InboxFrameSchema])).max(1000),
  cursor: CursorSchema,
  has_more: z.boolean(),
});
export type ReplayBatch = z.infer<typeof ReplayBatchSchema>;

/** `GET /v1/projects/:id/events`: a batch, or why the caller must take a snapshot first. */
export const ReplayResponseSchema = z.discriminatedUnion('kind', [
  ReplayBatchSchema,
  SnapshotRequiredFrameSchema,
]);
export type ReplayResponse = z.infer<typeof ReplayResponseSchema>;

/** A current record the caller may see, by identity and version. */
export const SnapshotRecordSchema = z.strictObject({
  id: anyIdSchema,
  type: z.enum(RECORD_TYPES),
  version: versionNumber,
});

/**
 * `GET /v1/projects/:id/snapshot`: the caller's view of the project at a recorded event
 * boundary. Continuing from `cursor` misses nothing between the snapshot and the next frame.
 * Snapshots are not paged yet; their size limits come from the load tests (#69).
 */
export const SnapshotSchema = z.strictObject({
  kind: z.literal('snapshot'),
  project_id: idSchema('project'),
  recovery_epoch: idSchema('recovery_epoch'),
  /** The last event this snapshot reflects. 0 before the first. */
  boundary_seq: versionNumber,
  cursor: CursorSchema,
  /**
   * The project's membership version at this snapshot, for commands that must name it, such as
   * `invitation.create`. The cursor carries it too, but clients never read inside a cursor.
   */
  membership_policy_version: versionNumber,
  /**
   * Current records the caller may see. Issues that own a record type add its contents here, and
   * must leave out what has been redacted (#73).
   */
  records: z.array(SnapshotRecordSchema),
  /**
   * For a run that fell too far behind and must resync: the unsettled inbox items its cursor
   * moves past. Presenting this snapshot's cursor settles them as received. Empty for people.
   */
  inbox: z.array(InboxItemSchema),
});
export type Snapshot = z.infer<typeof SnapshotSchema>;
