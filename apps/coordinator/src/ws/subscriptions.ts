// Live subscriptions (issue #13; rules H05, H06, H10; stress C05, C07, E03, E04, G03, G04).
//
// A web socket is a position in the event log. After every commit, hello and acknowledgement the
// log is read from that position in bounded batches, so a live event and a replayed one take the
// same path and a missed broadcast costs nothing. Each batch resolves the principal's current
// standing in the same transaction that reads it. A socket may be sent only so many events beyond
// the last it acknowledged, so a long replay advances at the client's pace.
//
// An adapter socket carries its run's inbox. The outbox (src/outbox) decides what to send and
// when; this is its transport.
//
// After `snapshot_required` a socket is sent nothing more until the client has fetched a snapshot
// and said hello again, on the same socket or a new one, with the snapshot's cursor.
import {
  ClientFrameSchema,
  isSupported,
  PROTOCOL_VERSION,
  protocolError,
  type ErrorCode,
  type ProtocolError,
  type ServerFrame,
} from '@consort/protocol';

import type { SqlPort } from '../db/sql.js';
import type { ProjectMeta } from '../mutations/apply.js';
import { Rejection } from '../mutations/errors.js';
import { principalKey, type Principal } from '../mutations/principal.js';
import type { Authority } from '../mutations/registry.js';
import type { RunTransport } from '../outbox/ports.js';
import type { CarriedInbox, ResyncResult } from '../outbox/store.js';
import {
  checkCursor,
  eventsHeldAfter,
  headSeq,
  viewFor,
  type CursorCheck,
  type SnapshotReason,
  type View,
} from '../replay/cursor.js';
import {
  awaitingResync,
  inboxFrame,
  readEvents,
  unreadableEvent,
  type ReplayConfig,
} from '../replay/replay.js';

import { hasEnded } from './sessions.js';
import {
  attachmentOf,
  isExpired,
  matches,
  runTag,
  tagFor,
  tagsFor,
  update,
  type Attachment,
  type Socket,
  type SocketHost,
  type SocketIdentity,
  type SubscriptionFilter,
} from './sockets.js';

type ClosingFrame = Extract<ServerFrame, { kind: 'closing' }>;
export type ClosingReason = ClosingFrame['reason'];

/** Application close codes, alongside the `closing` frame that explains them. */
export const CLOSE_CODES = {
  revoked: 4401,
  expired: 4402,
  fenced: 4409,
  protocol_unsupported: 4426,
  shutdown: 4503,
} as const satisfies Record<ClosingReason, number>;
/** The client sent something that is not a protocol frame. No `closing` frame describes this. */
export const CLOSE_BAD_FRAME = 4400;

/** Far above any hello or acknowledgement: a cursor is at most 1,200 characters. */
const MAX_FRAME_CHARS = 8 * 1024;

type Refused = { readonly ok: false; readonly error: ProtocolError };

export interface SubscriptionOptions {
  readonly host: SocketHost;
  readonly config: ReplayConfig;
  readonly now: () => Date;
  readonly report: (error: unknown) => void;
  /** Runs `body` in one transaction, after resolving the principal's current standing in it. */
  readonly withStanding: <T extends { readonly ok: boolean }>(
    principal: Principal,
    body: (sql: SqlPort, standing: { readonly meta: ProjectMeta; readonly authority: Authority }) => T,
  ) => T | Refused;
  /** The run outbox. */
  readonly runs: {
    connected(runId: string): void;
    acknowledge(runId: string, seq: number): unknown;
    resyncCompleted(runId: string, boundarySeq: number, carried: CarriedInbox): ResyncResult | undefined;
  };
}

export type OpenResult =
  { readonly ok: true; readonly attachment: Attachment; readonly tags: readonly string[] } | Refused;

export class Subscriptions {
  readonly #o: SubscriptionOptions;

  constructor(options: SubscriptionOptions) {
    this.#o = options;
  }

  /**
   * Authorizes a new connection. The runtime then accepts the socket with these tags and this
   * attachment. A run has one socket: a new one closes the run's others, whether they hold an older
   * connection generation or this one (rule H07).
   */
  open(identity: SocketIdentity): OpenResult {
    const opened = this.#view(identity.principal, (sql, view) => {
      // The session was live when the Worker checked it, but may have ended since (ADR 0002).
      if (hasEnded(sql, identity, this.#o.now().getTime())) {
        throw new Rejection(protocolError('unauthenticated'));
      }
      const run_id = view.kind === 'adapter' ? view.principal.id : null;
      return { ok: true as const, run_id };
    });
    if (!opened.ok) return opened;
    const { run_id } = opened;
    // Current: resolving the run's standing just refused any other.
    const generation = identity.principal.kind === 'agent_run' ? identity.principal.connection_generation : 0;
    if (run_id !== null) this.close({ run_id, max_generation: generation }, 'fenced');
    else {
      const full = this.#atLimit(identity);
      if (full !== undefined) return { ok: false, error: full };
    }
    const attachment: Attachment = {
      principal: identity.principal,
      credential: identity.credential,
      ...(identity.session === undefined ? {} : { session: identity.session }),
      state: 'new',
      run_id,
      generation,
      position: 0,
      acked: 0,
      stamp: '',
      opened_at: this.#o.now().getTime(),
    };
    return { ok: true, attachment, tags: tagsFor(attachment) };
  }

  /** A frame from a client. Never throws. */
  message(socket: Socket, data: unknown): void {
    this.#guard(socket, () => {
      const attachment = attachmentOf(socket);
      if (attachment === undefined || this.#closeIfExpired(socket, attachment)) return;
      const raw = typeof data === 'string' && data.length <= MAX_FRAME_CHARS ? parse(data) : undefined;
      // Before the frame's shape is judged: a newer client's hello may carry fields unknown here.
      if (speaksUnsupported(raw)) {
        this.#close(socket, 'protocol_unsupported', 'unsupported_protocol_version');
        return;
      }
      const frame = ClientFrameSchema.safeParse(raw);
      if (!frame.success) {
        this.#drop(socket, CLOSE_BAD_FRAME, 'bad_frame');
      } else if (frame.data.kind === 'hello') {
        this.#hello(socket, attachment, frame.data.cursor);
      } else if (attachment.state === 'live') {
        this.#acknowledge(socket, attachment, frame.data.cursor);
      }
      // An acknowledgement before hello, or while a snapshot is awaited, refers to nothing.
    });
  }

  /** The socket closed or failed: it is sent nothing more. */
  gone(socket: Socket): void {
    this.#drop(socket, 1000, '');
  }

  /**
   * After a commit: closes every socket whose principal lost access, tells those whose view
   * changed to take a snapshot, and sends web sockets what they have not seen. Never throws.
   */
  refresh(): void {
    let sockets: readonly Socket[] = [];
    try {
      sockets = this.#o.host.sockets();
    } catch (error) {
      this.#o.report(error);
    }
    // Standing is resolved once per principal, not once per socket (rule H10). Only a live
    // socket with something new to send does further work, and that work checks standing again
    // for every batch it reads. A run has one socket, so its generation needs no telling apart.
    const byPrincipal = new Map<string, { principal: Principal; sockets: Socket[] }>();
    for (const socket of sockets) {
      const attachment = attachmentOf(socket);
      if (attachment === undefined || this.#closeIfExpired(socket, attachment)) continue;
      const key = principalKey(attachment.principal);
      const group = byPrincipal.get(key) ?? { principal: attachment.principal, sockets: [] };
      group.sockets.push(socket);
      byPrincipal.set(key, group);
    }
    for (const { principal, sockets: group } of byPrincipal.values()) {
      let standing: { readonly ok: true; readonly view: View; readonly head: number } | Refused;
      try {
        standing = this.#view(principal, (sql, view) => ({ ok: true as const, view, head: headSeq(sql) }));
      } catch (error) {
        this.#o.report(error);
        standing = { ok: false, error: protocolError('internal_error') };
      }
      for (const socket of group) {
        this.#guard(socket, () => {
          if (!standing.ok) return this.#closeFor(socket, standing.error);
          this.#refreshOne(socket, standing.view, standing.head);
        });
      }
    }
  }

  /**
   * Closes every matching socket with a `closing` frame and a close code, and returns how many.
   * Nothing is sent to them afterwards (stress E03). A filter must name something, and
   * `max_generation` only together with `run_id`.
   */
  close(filter: SubscriptionFilter, reason: ClosingReason, code?: ErrorCode): number {
    if (Object.values(filter).every((value) => value === undefined)) {
      throw new TypeError('close: an empty filter would close every socket');
    }
    // A person's sockets all have generation 0, so a generation alone would match every one.
    if (filter.max_generation !== undefined && filter.run_id === undefined) {
      throw new TypeError('close: max_generation needs the run_id it counts within');
    }
    let closed = 0;
    for (const socket of this.#o.host.sockets(tagFor(filter))) {
      const attachment = attachmentOf(socket);
      if (attachment === undefined || !matches(attachment, filter)) continue;
      this.#close(socket, reason, code);
      closed += 1;
    }
    return closed;
  }

  /** Closes every socket whose session has expired. Never throws. */
  closeExpired(): void {
    for (const { socket, attachment } of this.#open()) this.#closeIfExpired(socket, attachment);
  }

  /** When the next open socket's session expires, or undefined when none will. */
  earliestExpiry(): number | undefined {
    const times = this.#open().flatMap(({ attachment }) => attachment.session?.expires_at ?? []);
    return times.length === 0 ? undefined : Math.min(...times);
  }

  #open(): Array<{ socket: Socket; attachment: Attachment }> {
    return this.#o.host.sockets().flatMap((socket) => {
      const attachment = attachmentOf(socket);
      return attachment === undefined ? [] : [{ socket, attachment }];
    });
  }

  #closeIfExpired(socket: Socket, attachment: Attachment): boolean {
    if (!isExpired(attachment, this.#o.now().getTime())) return false;
    this.#close(socket, 'expired', 'unauthenticated');
    return true;
  }

  /** The run outbox's way to its adapters (src/outbox/ports.ts). */
  readonly transport: RunTransport = {
    connectedRuns: () => [
      ...new Set(
        this.#o.host.sockets().flatMap((socket) => {
          const attachment = attachmentOf(socket);
          return attachment?.state === 'live' && attachment.run_id !== null ? [attachment.run_id] : [];
        }),
      ),
    ],
    connection: (runId) => {
      const socket = this.#liveRun(runId);
      return socket === undefined ? undefined : attachmentOf(socket)?.principal;
    },
    send: (delivery) => {
      const socket = this.#liveRun(delivery.run_id);
      const attachment = socket === undefined ? undefined : attachmentOf(socket);
      if (socket === undefined || attachment === undefined) throw new Error('no live connection');
      const frame = this.#view(attachment.principal, (sql, view) =>
        standsAs(view, attachment)
          ? { ok: true as const, frame: inboxFrame(sql, view, delivery) }
          : { ok: true as const, frame: undefined },
      );
      if (!frame.ok) this.#closeFor(socket, frame.error);
      else if (frame.frame === undefined) this.#requireSnapshot(socket, 'scope_changed');
      else if (this.#send(socket, frame.frame)) return;
      // The socket is no longer live, so the outbox gives the item its attempt back.
      throw new Error('the connection ended');
    },
  };

  /** One socket after a commit, given its principal's standing and the log's head. */
  #refreshOne(socket: Socket, view: View, head: number): void {
    const attachment = attachmentOf(socket);
    if (attachment === undefined) return;
    if (attachment.state === 'new') {
      if (this.#silent(attachment)) this.#close(socket, 'expired', 'limit_exceeded');
      return;
    }
    if (attachment.state !== 'live') return;
    if (!standsAs(view, attachment)) return this.#requireSnapshot(socket, 'scope_changed');
    // A web socket already sent everything has nothing to read.
    if (attachment.run_id === null && attachment.position >= head) return;
    this.#check(socket);
  }

  /** A socket that opened long enough ago to have said hello, and has not. */
  #silent(attachment: Attachment): boolean {
    return this.#o.now().getTime() - (attachment.opened_at ?? 0) > this.#o.config.helloTimeoutMs;
  }

  /**
   * Refuses a person's new socket at the limits, after closing their sockets that never said
   * hello. Undefined when it may open.
   */
  #atLimit(identity: SocketIdentity): ProtocolError | undefined {
    const key = principalKey(identity.principal);
    let mine = 0;
    let session = 0;
    for (const socket of this.#o.host.sockets(`principal:${key}`)) {
      const attachment = attachmentOf(socket);
      if (attachment === undefined) continue;
      if (attachment.state === 'new' && this.#silent(attachment)) {
        this.#close(socket, 'expired', 'limit_exceeded');
        continue;
      }
      mine += 1;
      if (attachment.credential === identity.credential) session += 1;
    }
    const { maxSocketsPerUser, maxSocketsPerCredential } = this.#o.config;
    if (session >= maxSocketsPerCredential) {
      return protocolError('limit_exceeded', {
        field: 'sockets_per_session',
        limit: maxSocketsPerCredential,
      });
    }
    if (mine >= maxSocketsPerUser) {
      return protocolError('limit_exceeded', { field: 'sockets_per_user', limit: maxSocketsPerUser });
    }
    return undefined;
  }

  #hello(socket: Socket, attachment: Attachment, cursor: string | null): void {
    const checked = this.#view(attachment.principal, (sql, view) => ({
      ok: true as const,
      view,
      bound: isBound(view, attachment),
      at: checkCursor(sql, view, cursor),
    }));
    if (!checked.ok) return this.#closeFor(socket, checked.error);
    if (!checked.bound) return this.#close(socket, 'fenced', 'identity_mismatch');
    const { view, at } = checked;
    const greeted = this.#send(socket, {
      kind: 'hello',
      protocol_version: { ...PROTOCOL_VERSION },
      recovery_epoch: view.meta.recovery_epoch,
      ...(attachment.run_id === null ? {} : { connection_generation: attachment.generation }),
      server_time: this.#o.now().toISOString(),
    });
    if (!greeted) return;
    if (!at.ok) return this.#requireSnapshot(socket, at.reason);
    const { run_id } = attachment;
    if (run_id === null) {
      update(socket, { state: 'live', position: at.seq, acked: at.seq, stamp: view.stamp });
      this.#check(socket);
      return;
    }
    // Presenting a snapshot's cursor is how the run shows it holds that snapshot, and the inbox
    // items it carried up to the cursor's position.
    if (at.snapshotBoundary !== undefined) {
      this.#o.runs.resyncCompleted(run_id, at.snapshotBoundary, {
        through: at.seq,
        recovery_epoch: view.meta.recovery_epoch,
        authority: view.authority,
      });
    }
    // A client's cursor only ever passes what it has durably stored (stress C05).
    this.#o.runs.acknowledge(run_id, at.seq);
    update(socket, { state: 'live', stamp: view.stamp });
    this.#check(socket);
    if (attachmentOf(socket)?.state === 'live') this.#o.runs.connected(run_id);
  }

  #acknowledge(socket: Socket, attachment: Attachment, cursor: string): void {
    const checked = this.#view(attachment.principal, (sql, view) => ({
      ok: true as const,
      at: standsAs(view, attachment)
        ? checkCursor(sql, view, cursor)
        : ({ ok: false, reason: 'scope_changed' } satisfies CursorCheck),
    }));
    if (!checked.ok) return this.#closeFor(socket, checked.error);
    if (!checked.at.ok) return this.#requireSnapshot(socket, checked.at.reason);
    if (attachment.run_id !== null) {
      this.#o.runs.acknowledge(attachment.run_id, checked.at.seq);
      return;
    }
    // Never past what was sent here: another tab's cursor is valid but may be further on.
    const seq = Math.min(checked.at.seq, attachment.position);
    update(socket, { acked: Math.max(attachment.acked, seq) });
    this.#check(socket);
  }

  /**
   * Brings one socket up to date with the principal's current standing and, for a live web
   * socket, with the event log.
   */
  #check(socket: Socket): void {
    for (;;) {
      const attachment = attachmentOf(socket);
      if (attachment === undefined) return;
      const live = attachment.state === 'live';
      const room = this.#o.config.maxUnacked - (attachment.position - attachment.acked);
      const limit = Math.max(0, Math.min(this.#o.config.batchSize, room));
      const step = this.#view(attachment.principal, (sql, view) => {
        const none = { ok: true as const, frames: [], resync: undefined };
        if (!live) return none;
        const resync = this.#whyResync(sql, view, attachment);
        if (resync !== undefined) return { ...none, resync };
        if (view.kind === 'adapter') return none;
        const read = readEvents(sql, view, attachment.position, limit);
        return { ...none, frames: read.frames, unreadable: read.unreadable };
      });
      if (!step.ok) return this.#closeFor(socket, step.error);
      if (step.resync !== undefined) return this.#requireSnapshot(socket, step.resync);
      for (const frame of step.frames) {
        if (!this.#send(socket, frame)) return;
      }
      const last = step.frames.at(-1);
      if (last !== undefined) update(socket, { position: last.event.seq });
      if ('unreadable' in step && step.unreadable !== undefined) {
        // A retryable close would bring the client straight back to the same event.
        this.#o.report(unreadableEvent(step.unreadable));
        return this.#requireSnapshot(socket, 'gap_unavailable');
      }
      if (last === undefined) return;
      if (step.frames.length < limit) return;
    }
  }

  /** Why a live subscription cannot simply continue, if it cannot. */
  #whyResync(sql: SqlPort, view: View, attachment: Attachment): SnapshotReason | undefined {
    if (!standsAs(view, attachment)) return 'scope_changed';
    if (view.kind === 'adapter') {
      return awaitingResync(sql, view.principal.id) ? 'gap_unavailable' : undefined;
    }
    const held = eventsHeldAfter(sql, attachment.position);
    return held === true ? undefined : held;
  }

  #liveRun(runId: string): Socket | undefined {
    return this.#o.host
      .sockets(runTag(runId))
      .find((socket) => attachmentOf(socket)?.state === 'live' && attachmentOf(socket)?.run_id === runId);
  }

  #view<T extends { readonly ok: boolean }>(
    principal: Principal,
    body: (sql: SqlPort, view: View) => T,
  ): T | Refused {
    return this.#o.withStanding(principal, (sql, { meta, authority }) => {
      const view = viewFor(principal, authority, meta);
      if (view === undefined) throw new Rejection(protocolError('principal_not_allowed'));
      return body(sql, view);
    });
  }

  /** False when the socket turned out to be gone. */
  #send(socket: Socket, frame: ServerFrame): boolean {
    try {
      socket.send(JSON.stringify(frame));
      return true;
    } catch {
      this.#drop(socket, 1011, 'send_failed');
      return false;
    }
  }

  #requireSnapshot(socket: Socket, reason: SnapshotReason): void {
    update(socket, { state: 'snapshot' });
    this.#send(socket, { kind: 'snapshot_required', reason });
  }

  /** Closes a socket whose principal was refused. A fault of ours is worth a retry. */
  #closeFor(socket: Socket, error: ProtocolError): void {
    const ours = error.code === 'internal_error' || error.code === 'project_unavailable';
    // A detached or replaced run's credential still works: only this run's socket is finished.
    const fenced = error.code === 'connection_fenced' || error.code === 'run_not_active';
    const reason = ours ? 'shutdown' : fenced ? 'fenced' : 'revoked';
    this.#close(socket, reason, error.code);
  }

  #close(socket: Socket, reason: ClosingReason, code?: ErrorCode): void {
    // An expired session can be renewed and a restart passes; the rest will fail the same way.
    const retry = reason === 'shutdown' || reason === 'expired';
    const frame: ServerFrame = { kind: 'closing', reason, retry, ...(code === undefined ? {} : { code }) };
    if (this.#send(socket, frame)) this.#drop(socket, CLOSE_CODES[reason], reason);
  }

  #drop(socket: Socket, code: number, reason: string): void {
    try {
      // First, so nothing is sent to a socket that is still closing.
      update(socket, { state: 'closed' });
      socket.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  /** A fault on one socket closes that socket and reaches no other. */
  #guard(socket: Socket, work: () => void): void {
    try {
      work();
    } catch (error) {
      this.#o.report(error);
      this.#close(socket, 'shutdown', 'internal_error');
    }
  }
}

/** The connection is still bound to the run it was opened for. */
function isBound(view: View, attachment: Attachment): boolean {
  return attachment.run_id === null ? view.kind === 'web' : attachment.run_id === view.principal.id;
}

/** The subscription's standing is what it was when it began. */
function standsAs(view: View, attachment: Attachment): boolean {
  return isBound(view, attachment) && view.stamp === attachment.stamp;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A hello that names a protocol version this coordinator cannot speak. */
function speaksUnsupported(raw: unknown): boolean {
  if (raw === null || typeof raw !== 'object') return false;
  const { kind, protocol_version: version } = raw as Record<string, unknown>;
  if (kind !== 'hello' || version === null || typeof version !== 'object') return false;
  const { major, minor } = version as Record<string, unknown>;
  return typeof major === 'number' && typeof minor === 'number' && !isSupported({ major, minor });
}
