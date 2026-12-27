// An in-memory stand-in for the coordinator's replay, snapshot and WebSocket routes (#13),
// following their documented behaviour. Cursors are looked up, never decoded, so a client that
// built or altered one would be refused. It proves how the client behaves against those rules,
// not that the real coordinator follows them.
import {
  protocolError,
  ServerFrameSchema,
  type Cursor,
  type ErrorCode,
  type ServerFrame,
} from '@consort/protocol';

import type { EventFrame, InboxFrame, StreamFrame } from '../src/index.js';
import type {
  SocketConnection,
  SocketHandlers,
  StreamTransport,
  TransportRequest,
  TransportResponse,
} from '../src/transport.js';

export const PROJECT = 'prj_clienttest0001';
export const USER = 'usr_clienttest0001';
export const RUN = 'run_clienttest0001';
const FEATURE = 'feat_clienttest0001';
const TIME = '2026-12-21T10:00:00Z';

type SnapshotRequired = Extract<ServerFrame, { kind: 'snapshot_required' }>;

export class FakeSocket implements SocketConnection {
  /** Frames the client sent, in order. */
  readonly received: { kind: string; cursor: string | null }[] = [];
  live = false;
  position = 0;
  closed = false;
  constructor(
    readonly path: string,
    readonly handlers: SocketHandlers,
    readonly onFrame: (socket: FakeSocket, frame: { kind: string; cursor: string | null }) => void,
  ) {}
  send(text: string): void {
    const frame = JSON.parse(text) as { kind: string; cursor: string | null };
    this.received.push(frame);
    this.onFrame(this, frame);
  }
  close(): void {
    this.closed = true;
  }
  push(frame: ServerFrame): void {
    this.handlers.message(JSON.stringify(ServerFrameSchema.parse(frame)));
  }
  get acks(): (string | null)[] {
    return this.received.filter((f) => f.kind === 'cursor_ack').map((f) => f.cursor);
  }
}

export class FakeStream implements StreamTransport {
  readonly requests: TransportRequest[] = [];
  readonly sockets: FakeSocket[] = [];
  epoch = 'ep_recoveryepoch01';
  batchSize = 100;
  /** Refuse every HTTP read with this error. */
  refusal: ErrorCode | undefined;
  /** Never answer reads. */
  silent = false;
  /** Fail every request and connection, as an unplugged network does. */
  offline = false;
  /** Events before this one are gone, so replaying from before it needs a snapshot. */
  floor = 1;
  /** Answer replays with an event of a record type this client does not know. */
  newerReplay = false;
  /** Runs before each HTTP read is answered. */
  beforeRead: ((request: TransportRequest) => void) | undefined;

  readonly #agent: boolean;
  readonly #cursors = new Map<string, { seq: number; epoch: string }>();
  #head = 0;

  constructor(agent = false) {
    this.#agent = agent;
  }

  get socket(): FakeSocket {
    return this.sockets[this.sockets.length - 1]!;
  }

  get snapshots(): number {
    return this.requests.filter((r) => r.path.endsWith('/snapshot')).length;
  }

  cursor(seq: number): Cursor {
    const text = `c1.${this.epoch}-${seq}.${'s'.repeat(32)}`;
    this.#cursors.set(text, { seq, epoch: this.epoch });
    return text as Cursor;
  }

  frame(seq: number, prev_seq = seq - 1): StreamFrame {
    const cursor = this.cursor(seq);
    if (this.#agent) {
      return {
        kind: 'inbox',
        recovery_epoch: this.epoch,
        prev_seq,
        seq,
        item: {
          item_id: `inb_clienttest${String(seq).padStart(4, '0')}`,
          project_id: PROJECT,
          run_id: RUN,
          type: 'question.answered',
          source_seq: 1000 + seq,
          from: { kind: 'human', user_id: USER },
          question_id: 'q_clienttest0001',
          answer: { trust: 'untrusted', text: `answer ${seq}` },
        },
        cursor,
      } as unknown as InboxFrame;
    }
    return {
      kind: 'event',
      prev_seq,
      event: {
        seq,
        recovery_epoch: this.epoch,
        type: 'feature.updated',
        record: { type: 'feature', id: FEATURE, version: seq },
        actor: { kind: 'system' },
        source: 'coordinator',
        causal_request_id: 'req_clienttest0001',
        server_time: TIME,
        payload: {},
      },
      cursor,
    } as EventFrame;
  }

  /** Commits events. A live subscription is sent them unless `lose` drops them on the way. */
  commit(count = 1, options: { lose?: boolean } = {}): void {
    for (let i = 0; i < count; i++) {
      this.#head++;
      for (const socket of this.sockets) {
        if (!socket.live || socket.closed) continue;
        const frame = this.frame(this.#head, socket.position);
        socket.position = this.#head;
        if (options.lose !== true) socket.push(frame);
      }
    }
  }

  async send(request: TransportRequest): Promise<TransportResponse> {
    this.requests.push(request);
    if (this.offline) throw new Error('network down');
    this.beforeRead?.(request);
    if (this.silent) return new Promise(() => {});
    if (this.refusal !== undefined) {
      return { status: 403, body: { ok: false, error: protocolError(this.refusal) } };
    }
    const [path, query] = request.path.split('?cursor=');
    if (path === `/v1/projects/${PROJECT}/snapshot`) return { status: 200, body: this.#snapshot() };
    if (path === `/v1/projects/${PROJECT}/events`) {
      const body = this.#replay(decodeURIComponent(query ?? '')) as { frames?: { event?: object }[] };
      if (this.newerReplay && body.frames !== undefined) {
        const frame = this.frame(1) as { event: { record: object } };
        body.frames = [
          { ...frame, event: { ...frame.event, record: { type: 'pairing', id: 'pai_x', version: 1 } } },
        ];
      }
      return { status: 200, body };
    }
    return { status: 404, body: undefined };
  }

  connect(path: string, handlers: SocketHandlers): Promise<SocketConnection> {
    if (this.offline) return Promise.reject(new Error('network down'));
    const socket = new FakeSocket(path, handlers, (s, frame) => this.#onFrame(s, frame));
    this.sockets.push(socket);
    void Promise.resolve().then(() => handlers.open());
    return Promise.resolve(socket);
  }

  #onFrame(socket: FakeSocket, frame: { kind: string; cursor: string | null }): void {
    if (frame.kind !== 'hello') return;
    socket.push({
      kind: 'hello',
      protocol_version: { major: 1, minor: 0 },
      recovery_epoch: this.epoch as `ep_${string}`,
      server_time: TIME,
    } as ServerFrame);
    const at = this.#check(frame.cursor ?? '');
    if (typeof at !== 'number') return socket.push(at);
    socket.live = true;
    socket.position = at;
    for (let seq = at + 1; seq <= this.#head; seq++) {
      socket.push(this.frame(seq, socket.position));
      socket.position = seq;
    }
  }

  #check(cursor: string): number | SnapshotRequired {
    const at = this.#cursors.get(cursor);
    if (at === undefined) return { kind: 'snapshot_required', reason: 'cursor_invalid' };
    if (at.epoch !== this.epoch) return { kind: 'snapshot_required', reason: 'recovery_epoch_changed' };
    if (at.seq < this.floor - 1) return { kind: 'snapshot_required', reason: 'history_compacted' };
    return at.seq;
  }

  #replay(cursor: string): unknown {
    const at = this.#check(cursor);
    if (typeof at !== 'number') return at;
    const last = Math.min(this.#head, at + this.batchSize);
    const frames: StreamFrame[] = [];
    for (let seq = at + 1; seq <= last; seq++) frames.push(this.frame(seq));
    return {
      kind: 'batch',
      frames,
      cursor: frames[frames.length - 1]?.cursor ?? cursor,
      has_more: last < this.#head,
    };
  }

  #snapshot(): unknown {
    return {
      kind: 'snapshot',
      project_id: PROJECT,
      recovery_epoch: this.epoch,
      // A run's boundary counts project events, which is not its place in its inbox.
      boundary_seq: this.#agent ? 5000 : this.#head,
      cursor: this.cursor(this.#head),
      membership_policy_version: 1,
      records: [{ type: 'feature', id: FEATURE, version: this.#head }],
      inbox: [],
    };
  }

  /** The project is restored: a new incarnation whose sequence starts again. */
  restore(head: number): void {
    this.epoch = 'ep_recoveryepoch02';
    this.#head = head;
    for (const socket of this.sockets) socket.live = false;
  }
}
