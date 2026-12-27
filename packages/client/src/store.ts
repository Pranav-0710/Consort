// Where a stream keeps what it received, and how far it got.
import type { Cursor, EventFrameSchema, InboxFrameSchema, Snapshot } from '@consort/protocol';

export type EventFrame = ReturnType<(typeof EventFrameSchema)['parse']>;
export type InboxFrame = ReturnType<(typeof InboxFrameSchema)['parse']>;
/** People receive event frames; an agent run receives its own inbox frames. */
export type StreamFrame = EventFrame | InboxFrame;

/** Whose view of which project a position belongs to. A cursor is never used by anyone else (E04). */
export interface StreamOwner {
  readonly project_id: string;
  /** The person's user ID, or the agent run's ID. */
  readonly principal_id: string;
}

/** How far a stream got. Save it as it is: the cursor is opaque. */
export interface StreamPosition {
  readonly owner: StreamOwner;
  readonly recovery_epoch: string;
  readonly cursor: Cursor;
  /**
   * The last sequence applied, or null when only the cursor knows. A run's snapshot names a
   * project event, not a place in the run's inbox, so its first frames come from replay.
   */
  readonly last_seq: number | null;
  /** True after a snapshot and before any frame (protocol `SequenceState`). */
  readonly from_snapshot: boolean;
}

/**
 * Keeps the state a stream delivers. Each write must be durable, and must hold the state and its
 * position together, before it returns: only then is the cursor acknowledged (stress C05).
 */
export interface StreamStore {
  /** The saved position, or undefined to start from a snapshot. */
  load(): StreamPosition | undefined | Promise<StreamPosition | undefined>;
  /** Replaces everything held with this snapshot. */
  replace(snapshot: Snapshot, position: StreamPosition): void | Promise<void>;
  /** Adds frames, in order. Each is new and directly follows what is already held. */
  append(frames: readonly StreamFrame[], position: StreamPosition): void | Promise<void>;
  /** Deletes everything, the position included, because access ended or it is another identity's. */
  clear(): void | Promise<void>;
}

export type RecordVersion = Snapshot['records'][number];

/** Keeps the current version of every record in memory, for a page that starts fresh each load. */
export class MemoryStore implements StreamStore {
  readonly #records = new Map<string, RecordVersion>();
  #inbox: InboxFrame['item'][] = [];
  #position: StreamPosition | undefined;

  records(): RecordVersion[] {
    return [...this.#records.values()];
  }

  record(id: string): RecordVersion | undefined {
    return this.#records.get(id);
  }

  /** An agent run's items, in the order received. */
  inbox(): readonly InboxFrame['item'][] {
    return [...this.#inbox];
  }

  load(): StreamPosition | undefined {
    return this.#position;
  }

  replace(snapshot: Snapshot, position: StreamPosition): void {
    this.#records.clear();
    for (const record of snapshot.records) this.#records.set(record.id, record);
    this.#inbox = [...snapshot.inbox];
    this.#position = position;
  }

  append(frames: readonly StreamFrame[], position: StreamPosition): void {
    for (const frame of frames) {
      if (frame.kind === 'event') this.#records.set(frame.event.record.id, frame.event.record);
      else this.#inbox.push(frame.item);
    }
    this.#position = position;
  }

  clear(): void {
    this.#records.clear();
    this.#inbox = [];
    this.#position = undefined;
  }
}
