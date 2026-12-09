// WebSocket frames (rules H05, H06, H10, H12).
//
// WebSockets notify and transport; they are not storage. Every event and inbox frame names its
// recovery epoch, the previous sequence on its subscription (see gap.ts) and the cursor the
// client acknowledges once it has durably stored the frame, so the cursor never advances past
// unstored work (stress C05).
//
// Agent connections receive `AgentServerFrameSchema`, which has no event frame: an agent only
// ever sees the closed inbox set with untrusted text marked, never raw events such as
// discussion messages. Web clients receive `ServerFrameSchema`.
import { z } from 'zod';

import { DeclaredCapabilitiesSchema } from './capabilities.js';
import { versionNumber } from './commands/common.js';
import { CursorSchema } from './cursor.js';
import { ProtocolVersionSchema } from './envelope.js';
import { ERROR_MESSAGES, type ErrorCode } from './errors.js';
import { EventRecordSchema, sequenceNumber } from './events.js';
import { idSchema } from './ids.js';
import { InboxItemSchema } from './inbox.js';

const when = z.iso.datetime({ offset: true });
const errorCode = z.enum(Object.keys(ERROR_MESSAGES) as [ErrorCode, ...ErrorCode[]]);

/** First frame from a client: what it speaks and where it wants to resume. */
export const ClientHelloFrameSchema = z.strictObject({
  kind: z.literal('hello'),
  protocol_version: ProtocolVersionSchema,
  /** Null to start from a snapshot. */
  cursor: CursorSchema.nullable(),
  /** Adapters only: what this connection declares it can do. Never a permission. */
  capabilities: DeclaredCapabilitiesSchema.optional(),
});

/**
 * Client confirms it durably stored everything up to this cursor.
 *
 * Flow control on a web subscription: the coordinator sends at most a fixed number of events
 * beyond the last one acknowledged (200 for now; the load tests in #69 may change it), then
 * stops until an acknowledgement arrives. No frame announces the pause, so a client that
 * never acknowledges sees its stream stop. Acknowledge after storing each batch, and at
 * least every 100 events. Acknowledging a later cursor covers everything before it.
 *
 * On an agent's inbox, an acknowledgement settles every item up to its cursor. Items not
 * acknowledged are sent again, on this connection after a while or on the next one.
 */
export const CursorAckFrameSchema = z.strictObject({
  kind: z.literal('cursor_ack'),
  cursor: CursorSchema,
});

export const ClientFrameSchema = z.discriminatedUnion('kind', [ClientHelloFrameSchema, CursorAckFrameSchema]);
export type ClientFrame = z.infer<typeof ClientFrameSchema>;

export const ServerHelloFrameSchema = z.strictObject({
  kind: z.literal('hello'),
  protocol_version: ProtocolVersionSchema,
  recovery_epoch: idSchema('recovery_epoch'),
  /** Adapters only: the new connection generation. Older generations are fenced (H07). */
  connection_generation: versionNumber.optional(),
  server_time: when,
});

export const EventFrameSchema = z.strictObject({
  kind: z.literal('event'),
  /** Sequence of the previous frame on this subscription; 0 for the first. */
  prev_seq: versionNumber,
  event: EventRecordSchema,
  cursor: CursorSchema,
});

/**
 * One inbox item on a run's inbox subscription. `seq` is the item's position in that inbox,
 * assigned by the coordinator and strictly increasing per subscription. It is deliberately not
 * `item.source_seq`: one event can create several items for the same run (an accepted shared
 * change can add a revision and a reconciliation obligation), and each needs its own position
 * so neither is mistaken for a duplicate. A subscription carries event frames or inbox frames,
 * never both, so each stream has one order.
 */
export const InboxFrameSchema = z.strictObject({
  kind: z.literal('inbox'),
  recovery_epoch: idSchema('recovery_epoch'),
  prev_seq: versionNumber,
  seq: sequenceNumber,
  item: InboxItemSchema,
  cursor: CursorSchema,
});

export const SnapshotRequiredFrameSchema = z.strictObject({
  kind: z.literal('snapshot_required'),
  reason: z.enum([
    'cursor_invalid',
    'history_compacted',
    'scope_changed',
    'recovery_epoch_changed',
    'gap_unavailable',
  ]),
});

export const ClosingFrameSchema = z.strictObject({
  kind: z.literal('closing'),
  reason: z.enum(['revoked', 'expired', 'fenced', 'protocol_unsupported', 'shutdown']),
  code: errorCode.optional(),
  /** False when reconnecting with the same credential cannot succeed. */
  retry: z.boolean(),
});

export const BackpressureFrameSchema = z.strictObject({
  kind: z.literal('backpressure'),
  /** Delay before the client sends more. Accepted changes are never dropped to relieve load. */
  retry_after_ms: z.int().min(0).max(3_600_000),
});

/** Frames a web client receives. */
export const ServerFrameSchema = z.discriminatedUnion('kind', [
  ServerHelloFrameSchema,
  EventFrameSchema,
  InboxFrameSchema,
  SnapshotRequiredFrameSchema,
  ClosingFrameSchema,
  BackpressureFrameSchema,
]);
export type ServerFrame = z.infer<typeof ServerFrameSchema>;

/** Frames an agent adapter receives: no raw events, only inbox items. */
export const AgentServerFrameSchema = z.discriminatedUnion('kind', [
  ServerHelloFrameSchema,
  InboxFrameSchema,
  SnapshotRequiredFrameSchema,
  ClosingFrameSchema,
  BackpressureFrameSchema,
]);
export type AgentServerFrame = z.infer<typeof AgentServerFrameSchema>;

/** What `checkSequence` needs from an event or inbox frame. */
export function frameSequence(frame: z.infer<typeof EventFrameSchema> | z.infer<typeof InboxFrameSchema>): {
  recovery_epoch: string;
  prev_seq: number;
  seq: number;
} {
  return frame.kind === 'event'
    ? { recovery_epoch: frame.event.recovery_epoch, prev_seq: frame.prev_seq, seq: frame.event.seq }
    : { recovery_epoch: frame.recovery_epoch, prev_seq: frame.prev_seq, seq: frame.seq };
}
