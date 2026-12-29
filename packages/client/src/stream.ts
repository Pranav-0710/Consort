// The event stream (#27; rules H05, H06; stress C05, C07, E04).
//
// Every attempt takes the same path:
//
//   1. Catch up over HTTP from the saved cursor, or take a snapshot when there is none or the
//      coordinator asks for one. A browser cannot see why a WebSocket was refused, so this is
//      also where a refusal is learned.
//   2. Subscribe with the cursor.
//   3. Catch up once more. The subscription is already live, so nothing can fall between the two.
//      Only then is the state `current`: no frame announces that a subscription is up to date.
//
// From then on every frame must directly follow the last one applied. If one does not, the state
// is stale until the gap is filled, or a snapshot replaces it.
//
// Losing access clears the store before anyone is told. Nothing here reads a cursor or decides
// authority.
import {
  checkSequence,
  frameSequence,
  PROTOCOL_VERSION,
  type ErrorCode,
  type ProtocolError,
  type Snapshot,
} from '@consort/protocol';

import { Connection, type ConnectionEnd } from './connection.js';
import { isNewer, readReplay, readSnapshot, type ReadAnswer } from './responses.js';
import { randomBytes, timeout } from './runtime.js';
import type { StreamFrame, StreamPosition, StreamStore } from './store.js';
import type { StreamTransport, TransportResponse } from './transport.js';

export type StreamStatus =
  /** Nothing is held yet. */
  | { readonly state: 'connecting' }
  /** Everything up to now was received, and the subscription is live. */
  | { readonly state: 'current' }
  /** What is held may be behind. Never show it as current. */
  | {
      readonly state: 'stale';
      readonly reason: 'catching_up' | 'gap' | 'snapshot_required' | 'disconnected';
    }
  /** Final. Access or the session ended, and the store was cleared first. */
  | {
      readonly state: 'access_removed';
      readonly reason: 'revoked' | 'session_ended';
      readonly code?: ErrorCode;
      /** False if the store failed to clear. The caller must then delete the state itself. */
      readonly cleared: boolean;
    }
  /** Final. Reconnecting the same way cannot help. */
  | {
      readonly state: 'stopped';
      readonly reason:
        | 'fenced'
        | 'protocol_unsupported'
        | 'refused'
        | 'storage_failed'
        | 'closed'
        /** The coordinator sent something this version cannot read. Reload to update the client. */
        | 'client_outdated'
        /** `onStatus` or `onChange` threw. What is shown is no longer followed. */
        | 'callback_failed';
      readonly code?: ErrorCode;
      /** For `callback_failed`: what the callback threw. */
      readonly error?: unknown;
    };

export interface StreamOptions {
  readonly transport: StreamTransport;
  readonly projectId: string;
  /** People follow the project's events; an agent run follows its own inbox. */
  readonly principal: { readonly kind: 'human' | 'agent_run'; readonly id: string };
  readonly store: StreamStore;
  /**
   * Told of every change of status, in order. If it throws, the stream stops with
   * `callback_failed`, which it is then told of once more.
   */
  readonly onStatus: (status: StreamStatus) => void;
  /**
   * Told after frames are stored, or a snapshot replaced the state, whatever the status. If it
   * throws, the stream stops with `callback_failed`.
   */
  readonly onChange?: () => void;
  /** How long to wait for any one response. Default 15 seconds. */
  readonly timeoutMs?: number;
  /**
   * After this long without a frame, ask over HTTP whether anything was missed, because a dead
   * connection can look like a quiet one. Default 60 seconds.
   */
  readonly idleCheckMs?: number;
  /** Delay before reconnect attempt `n`, from 1. Default: 1 second doubling to 30, with jitter. */
  readonly retryDelayMs?: (attempt: number) => number;
  /** Clock in milliseconds. Default `Date.now`. */
  readonly now?: () => number;
}

/** The protocol asks for an acknowledgement at least every 100 events. */
const ACK_EVERY = 50;
/** Snapshots taken in a row without becoming current before the attempt is given up. */
const MAX_SNAPSHOTS = 3;

/** The attempt failed in a way that may pass. */
class Interrupted extends Error {}

/** The stream is over, with this status. */
class Finished extends Error {
  constructor(readonly status: Extract<StreamStatus, { state: 'access_removed' | 'stopped' }>) {
    super(status.state);
  }
}

export class EventStream {
  readonly #o: StreamOptions;
  readonly #timeoutMs: number;
  readonly #idleCheckMs: number;
  readonly #now: () => number;
  readonly #base: string;
  readonly #agent: boolean;
  #status: StreamStatus = { state: 'connecting' };
  #position: StreamPosition | undefined;
  #connection: Connection | undefined;
  #running: Promise<StreamStatus> | undefined;
  #closed = false;
  /** Cuts short the request or delay being waited for. */
  #interrupt: (() => void) | undefined;
  /** Frames received since the last acknowledgement, duplicates included. */
  #unacked = 0;
  /** The coordinator asked for quiet until then. */
  #quietUntil = 0;

  constructor(options: StreamOptions) {
    this.#o = options;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
    this.#idleCheckMs = options.idleCheckMs ?? 60_000;
    this.#now = options.now ?? Date.now;
    this.#base = `/v1/projects/${options.projectId}`;
    this.#agent = options.principal.kind === 'agent_run';
  }

  get status(): StreamStatus {
    return this.#status;
  }

  /** Follows the stream until it is closed or ends for good. Resolves to the final status. */
  start(): Promise<StreamStatus> {
    this.#running ??= this.#run();
    return this.#running;
  }

  /** Stops following. What is stored stays, so a later stream resumes from it. */
  close(): void {
    this.#closed = true;
    this.#connection?.end();
    this.#interrupt?.();
  }

  async #run(): Promise<StreamStatus> {
    try {
      await this.#load();
      for (let attempt = 1; ; attempt++) {
        try {
          await this.#attempt(() => (attempt = 0));
        } catch (error) {
          if (!(error instanceof Interrupted)) throw error;
        } finally {
          this.#connection?.end();
        }
        this.#stopIfClosed();
        this.#finishIfFinal(this.#connection?.ended);
        this.#connection = undefined;
        this.#stale('disconnected');
        await this.#wait((this.#o.retryDelayMs ?? retryDelay)(Math.max(attempt, 1)));
      }
    } catch (error) {
      if (!(error instanceof Finished)) throw error;
      let { status } = error;
      if (status.state === 'access_removed') {
        this.#position = undefined;
        try {
          await this.#o.store.clear();
        } catch {
          status = { ...status, cleared: false };
        }
      }
      // A final status is told even if telling the previous one failed. If this throws too,
      // `status` still says it.
      try {
        this.#publish(status);
      } catch {
        this.#status = status;
      }
      return status;
    }
  }

  async #load(): Promise<void> {
    const saved = await this.#stored(() => this.#o.store.load());
    if (saved === undefined) return;
    const { projectId, principal } = this.#o;
    if (saved.owner.project_id === projectId && saved.owner.principal_id === principal.id) {
      this.#position = saved;
    } else {
      // Another project's or person's state: neither shown nor resumed from (stress E04).
      await this.#stored(() => this.#o.store.clear());
    }
  }

  /** One connection, from catching up until it ends. */
  async #attempt(becameCurrent: () => void): Promise<void> {
    if (this.#position !== undefined) this.#stale('catching_up');
    if (this.#position === undefined || !(await this.#catchUp())) await this.#takeSnapshot();

    const connection = new Connection(this.#agent, () => this.#interrupt?.());
    this.#connection = connection;
    this.#unacked = 0;
    this.#quietUntil = 0;
    this.#o.transport.connect(`${this.#base}/ws/${this.#agent ? 'adapter' : 'web'}`, connection).then(
      (socket) => connection.attach(socket),
      () => connection.end(),
    );
    if (!(await connection.untilOpen(this.#timeoutMs))) throw new Interrupted();
    await this.#subscribe(connection);

    for (;;) {
      if (!connection.hasFrames) {
        this.#acknowledge(connection);
        // Every frame that has arrived is applied, and none is missing.
        if (connection.ended === undefined && !this.#closed) {
          this.#publish({ state: 'current' });
          becameCurrent();
        }
      }
      const quiet = this.#unacked > 0 ? Math.max(1, this.#quietUntil - this.#now()) : Infinity;
      const frame = await connection.next(Math.min(this.#idleCheckMs, quiet));
      if (connection.ended !== undefined) throw new Interrupted();
      if (frame !== undefined) await this.#receive(connection, frame);
      else if (this.#idleCheckMs <= quiet) await this.#checkIdle(connection);
    }
  }

  /** Says hello and catches up, taking snapshots as long as the coordinator asks for them. */
  async #subscribe(connection: Connection): Promise<void> {
    for (let snapshots = 0; ; snapshots++) {
      await this.#hello(connection);
      if (await this.#catchUp()) return;
      if (snapshots >= MAX_SNAPSHOTS) throw new Interrupted();
      await this.#takeSnapshot();
    }
  }

  async #hello(connection: Connection): Promise<void> {
    connection.send({
      kind: 'hello',
      protocol_version: { major: PROTOCOL_VERSION.major, minor: PROTOCOL_VERSION.minor },
      cursor: this.#held().cursor,
    });
    const deadline = this.#now() + this.#timeoutMs;
    for (;;) {
      const frame = await connection.next(Math.max(0, deadline - this.#now()));
      if (frame === undefined) throw new Interrupted();
      // Anything before the answer belongs to the subscription this hello replaces.
      if (frame === 'newer') this.#outdated();
      if (frame !== 'unreadable' && frame.kind === 'hello') return;
    }
  }

  async #receive(
    connection: Connection,
    frame: Exclude<Awaited<ReturnType<Connection['next']>>, undefined>,
  ): Promise<void> {
    // A frame from a newer coordinator would only arrive again after reconnecting.
    if (frame === 'newer') this.#outdated();
    // What a garbled frame said is unknown: start again from the last known position.
    if (frame === 'unreadable') throw new Interrupted();
    switch (frame.kind) {
      case 'snapshot_required':
        return this.#resync(connection);
      case 'backpressure':
        this.#quietUntil = this.#now() + frame.retry_after_ms;
        return;
      case 'event':
      case 'inbox':
        this.#unacked++;
        await this.#follow(connection, frame);
        if (this.#unacked >= ACK_EVERY) this.#acknowledge(connection);
        return;
      case 'hello':
      case 'closing':
        return;
    }
  }

  async #follow(connection: Connection, frame: StreamFrame): Promise<void> {
    const decision = this.#decide(frame);
    if (decision === 'duplicate') return;
    if (decision === 'apply') return this.#append([frame]);
    if (decision === 'resync') return this.#resync(connection);

    // Frames before this one are missing (stress C07). Nothing is current until they are here.
    // A run's first frames after a snapshot also come this way, only to learn where its inbox is.
    if (this.#held().last_seq !== null) this.#stale('gap');
    if (!(await this.#catchUp())) return this.#resync(connection);
    const after = this.#decide(frame);
    if (after === 'apply') await this.#append([frame]);
    else if (after !== 'duplicate') await this.#resync(connection);
  }

  #decide(frame: StreamFrame): 'apply' | 'duplicate' | 'fetch_gap' | 'resync' {
    const { recovery_epoch, last_seq, from_snapshot } = this.#held();
    const sequence = frameSequence(frame);
    if (last_seq === null) return sequence.recovery_epoch === recovery_epoch ? 'fetch_gap' : 'resync';
    return checkSequence({ recovery_epoch, last_seq, from_snapshot }, sequence).action;
  }

  async #resync(connection: Connection): Promise<void> {
    await this.#takeSnapshot();
    await this.#subscribe(connection);
  }

  /** A quiet connection may be a dead one. */
  async #checkIdle(connection: Connection): Promise<void> {
    const before = this.#held().cursor;
    if (!(await this.#catchUp())) return this.#resync(connection);
    // Replay had something the subscription never delivered.
    if (this.#held().cursor !== before && !connection.hasFrames) throw new Interrupted();
  }

  /** Confirms everything stored so far, unless the coordinator asked for quiet. */
  #acknowledge(connection: Connection): void {
    if (this.#unacked === 0 || this.#now() < this.#quietUntil) return;
    connection.send({ kind: 'cursor_ack', cursor: this.#held().cursor });
    this.#unacked = 0;
  }

  /** Applies every batch after the cursor. False when only a snapshot can continue. */
  async #catchUp(): Promise<boolean> {
    for (;;) {
      const held = this.#held();
      const answer = await this.#read(
        `${this.#base}/events?cursor=${encodeURIComponent(held.cursor)}`,
        readReplay,
      );
      if (answer.kind === 'snapshot_required') return false;

      const frames: StreamFrame[] = [];
      // The first frame follows the cursor by definition, so it also says where the cursor is.
      const first = answer.frames[0];
      let state = {
        recovery_epoch: held.recovery_epoch,
        last_seq: held.last_seq ?? first?.prev_seq ?? 0,
        from_snapshot: held.from_snapshot,
      };
      for (const frame of answer.frames) {
        if ((frame.kind === 'inbox') !== this.#agent) throw new Interrupted();
        const sequence = frameSequence(frame);
        const { action } = checkSequence(state, sequence);
        if (action === 'duplicate') continue;
        if (action !== 'apply') return false;
        frames.push(frame);
        state = { ...state, last_seq: sequence.seq, from_snapshot: false };
      }
      if (frames.length > 0) await this.#append(frames);
      if (!answer.has_more) return true;
      // More was promised but this batch led nowhere: asking again would not end.
      if (frames.length === 0) return false;
    }
  }

  async #takeSnapshot(): Promise<void> {
    this.#stale('snapshot_required');
    const snapshot: Snapshot = await this.#read(`${this.#base}/snapshot`, (response) =>
      readSnapshot(response, this.#o.projectId),
    );
    const position: StreamPosition = {
      owner: { project_id: this.#o.projectId, principal_id: this.#o.principal.id },
      recovery_epoch: snapshot.recovery_epoch,
      cursor: snapshot.cursor,
      last_seq: this.#agent ? null : snapshot.boundary_seq,
      from_snapshot: true,
    };
    await this.#stored(() => this.#o.store.replace(snapshot, position));
    this.#changed(position);
    this.#stale('catching_up');
  }

  async #append(frames: readonly StreamFrame[]): Promise<void> {
    const last = frames[frames.length - 1]!;
    const position: StreamPosition = {
      ...this.#held(),
      cursor: last.cursor,
      last_seq: frameSequence(last).seq,
      from_snapshot: false,
    };
    await this.#stored(() => this.#o.store.append(frames, position));
    this.#changed(position);
  }

  /** The write is done, so it counts even if access ended meanwhile. Then nobody is told of it. */
  #changed(position: StreamPosition): void {
    this.#position = position;
    this.#stopIfClosed();
    if (this.#connection?.ended !== undefined) throw new Interrupted();
    this.#callback(() => this.#o.onChange?.());
  }

  /** Runs a caller's callback. One that throws ends the stream, so nothing claims to follow it. */
  #callback(run: () => void): void {
    try {
      run();
    } catch (error) {
      throw new Finished({ state: 'stopped', reason: 'callback_failed', error });
    }
  }

  #outdated(): never {
    throw new Finished({ state: 'stopped', reason: 'client_outdated' });
  }

  #held(): StreamPosition {
    if (this.#position === undefined) throw new Error('no position is held');
    return this.#position;
  }

  /** Without the store nothing can be acknowledged or shown, so its failure ends the stream. */
  async #stored<T>(work: () => T | Promise<T>): Promise<T> {
    let result: T;
    try {
      result = await work();
    } catch {
      throw new Finished({ state: 'stopped', reason: 'storage_failed' });
    }
    return result;
  }

  async #read<T>(path: string, read: (response: TransportResponse) => ReadAnswer<T>): Promise<T> {
    const request = this.#o.transport.send({ method: 'GET', path }).catch(() => undefined);
    const response = await this.#interruptible(request, this.#timeoutMs);
    this.#stopIfClosed();
    if (response === undefined || this.#connection?.ended !== undefined) throw new Interrupted();
    const answer = read(response);
    if (answer === undefined) {
      if (isNewer(response)) this.#outdated();
      throw new Interrupted();
    }
    if ('error' in answer) {
      this.#finishIfRefused(answer.error);
      throw new Interrupted();
    }
    return answer.value;
  }

  async #wait(ms: number): Promise<void> {
    await this.#interruptible(new Promise<undefined>(() => {}), ms);
    this.#stopIfClosed();
  }

  /** Waits for `work`, or undefined once `ms` pass, the connection ends or the stream closes. */
  async #interruptible<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
    if (this.#closed) return undefined;
    const timer = timeout(ms, () => undefined);
    const interrupted = new Promise<undefined>((resolve) => {
      this.#interrupt = () => resolve(undefined);
    });
    try {
      return await Promise.race([work, timer.promise, interrupted]);
    } finally {
      this.#interrupt = undefined;
      timer.cancel();
    }
  }

  #stopIfClosed(): void {
    if (this.#closed) throw new Finished({ state: 'stopped', reason: 'closed' });
  }

  /** A refusal the same credential would only meet again. Others may pass. */
  #finishIfRefused({ code }: ProtocolError): void {
    switch (code) {
      case 'unauthenticated':
        throw new Finished({ state: 'access_removed', reason: 'session_ended', code, cleared: true });
      case 'credential_revoked':
      case 'not_a_member':
      case 'not_authorized':
      case 'principal_not_allowed':
      case 'project_not_found':
      case 'account_deleting':
        throw new Finished({ state: 'access_removed', reason: 'revoked', code, cleared: true });
      case 'connection_fenced':
      case 'identity_mismatch':
        throw new Finished({ state: 'stopped', reason: 'fenced', code });
      case 'origin_refused':
        throw new Finished({ state: 'stopped', reason: 'refused', code });
      default:
    }
  }

  /** The coordinator closed the connection and said that reconnecting cannot succeed. */
  #finishIfFinal(end: ConnectionEnd | undefined): void {
    const reason = end?.closing === undefined ? CLOSE_REASONS[end?.code ?? 0] : end.closing.reason;
    if (reason === undefined || end?.closing?.retry === true) return;
    const code = end?.closing?.code;
    const detail = code === undefined ? {} : { code };
    switch (reason) {
      case 'revoked':
      case 'expired': {
        const session = reason === 'expired' || code === 'unauthenticated';
        throw new Finished({
          state: 'access_removed',
          reason: session ? 'session_ended' : 'revoked',
          ...detail,
          cleared: true,
        });
      }
      case 'fenced':
      case 'protocol_unsupported':
        throw new Finished({ state: 'stopped', reason, ...detail });
      case 'shutdown':
        throw new Finished({ state: 'stopped', reason: 'refused', ...detail });
    }
  }

  /** Marks what is held as possibly behind. With nothing held, there is nothing to mark. */
  #stale(reason: Extract<StreamStatus, { state: 'stale' }>['reason']): void {
    this.#publish(this.#position === undefined ? { state: 'connecting' } : { state: 'stale', reason });
  }

  #publish(status: StreamStatus): void {
    const reason = (s: StreamStatus) => ('reason' in s ? s.reason : undefined);
    if (this.#status.state === status.state && reason(this.#status) === reason(status)) return;
    this.#status = status;
    this.#callback(() => this.#o.onStatus(status));
  }
}

/** Final close codes, for a socket whose `closing` frame did not arrive (coordinator CLOSE_CODES). */
const CLOSE_REASONS: Readonly<Record<number, 'revoked' | 'fenced' | 'protocol_unsupported'>> = {
  4401: 'revoked',
  4409: 'fenced',
  4426: 'protocol_unsupported',
};

/** 1 second doubling to 30, each cut by up to half so that clients do not return together. */
function retryDelay(attempt: number): number {
  const full = Math.min(30_000, 1000 * 2 ** Math.min(attempt - 1, 5));
  return full * (1 - (randomBytes(1)[0] ?? 0) / 510);
}
