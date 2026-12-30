// An in-memory stand-in for the coordinator's adapter routes (#13, #24), following their documented
// behaviour: connection generations, command windows, receipts, and one run's inbox by cursor. It
// proves how the adapter behaves against those rules, not that the real coordinator follows them.
import type { SocketConnection, SocketHandlers, StreamTransport, TransportRequest } from '@consort/client';
import {
  CommandWindowSchema,
  CONNECTION_GENERATION_HEADER,
  formatId,
  protocolError,
  RUN_HEADER,
  type ErrorCode,
} from '@consort/protocol';

import { cursorAt, EPOCH, inboxFrame, PROJECT } from './support.js';

type Frame = { kind: string; cursor?: string | null };

export class FakeSocket implements SocketConnection {
  readonly received: Frame[] = [];
  closed = false;
  constructor(
    readonly run: string,
    readonly generation: number,
    readonly handlers: SocketHandlers,
    readonly onFrame: (frame: Frame) => void,
  ) {}
  send(text: string): void {
    const frame = JSON.parse(text) as Frame;
    this.received.push(frame);
    this.onFrame(frame);
  }
  push(frame: object): void {
    if (!this.closed) this.handlers.message(JSON.stringify(frame));
  }
  close(): void {
    this.closed = true;
  }
  closing(reason: string, code?: ErrorCode): void {
    this.push({ kind: 'closing', reason, retry: false, ...(code === undefined ? {} : { code }) });
  }
  get acks(): (string | null | undefined)[] {
    return this.received.filter((f) => f.kind === 'cursor_ack').map((f) => f.cursor);
  }
}

export const NEXT_CHECKOUT = formatId('checkout', 'checkoutBBB2');

export interface SentCommand {
  readonly request_id: string;
  readonly type: string;
  readonly command_window_id: string;
  readonly agent?: {
    readonly connection_generation: number;
    readonly context_generation: number;
    readonly checkout_id?: string;
  };
}

export class FakeCoordinator {
  generation = 0;
  epoch = EPOCH;
  offline = false;
  /** Every request, in order: method, path and the run it was sent as. */
  readonly requests: { readonly call: string; readonly run: string | undefined }[] = [];
  readonly commands: SentCommand[] = [];
  readonly sockets: FakeSocket[] = [];
  /** Results of the commands applied, by request ID. */
  readonly applied = new Map<string, object>();
  /** Awaited before each command is handled. */
  beforeCommand: (command: SentCommand) => Promise<void> = async () => {};
  readonly windows: (string | undefined)[] = [];
  /** Refuse these commands, by type. */
  readonly refuse = new Map<string, { code: ErrorCode; field?: string }>();
  /** Apply the next command of this type, then lose the answer. `before` loses it on the way in. */
  lose: { type: string; when: 'before' | 'after' } | undefined;
  windowMs = 15 * 60_000;
  /** The run's inbox: the highest position, and the lowest that can still be replayed. */
  head = 0;
  floor = 0;
  /** Items the next snapshot carries. */
  carried: object[] = [];
  readonly endedRuns = new Set<string>();
  /** The run's checkout, once a command has changed it. */
  checkout: string | undefined;
  beforeReplay: () => void = () => {};
  #windows = 0;

  readonly transport = (headers: Record<string, string>): StreamTransport => {
    const run = headers[RUN_HEADER];
    const generation = Number(headers[CONNECTION_GENERATION_HEADER]);
    return {
      send: (request) => this.#send(request, run, generation),
      connect: (path, handlers) => this.#connect(path, handlers, run!, generation),
    };
  };

  get socket(): FakeSocket {
    return this.sockets[this.sockets.length - 1]!;
  }

  /** Commits inbox items. The live socket is sent them unless `lost`. */
  commit(count = 1, options: { lost?: boolean } = {}): void {
    for (let i = 0; i < count; i++) {
      this.head++;
      if (options.lost !== true) this.socket.push(this.#frame(this.head));
    }
  }

  /** Every connection drops, as when the network goes. */
  drop(): void {
    for (const socket of this.sockets.splice(0)) {
      socket.close();
      socket.handlers.closed(1006);
    }
  }

  #frame(seq: number): object {
    return inboxFrame(seq, { epoch: this.epoch });
  }

  async #send(request: TransportRequest, run: string | undefined, generation: number) {
    const [path, query] = request.path.replace(`/v1/projects/${PROJECT}`, '').split('?cursor=');
    this.requests.push({ call: `${request.method} ${path}`, run });
    if (this.offline) throw new Error('network down');
    const refused = (code: ErrorCode, field?: string) => ({
      status: 409,
      body: { ok: false, error: protocolError(code, { field }) },
    });
    if (run !== undefined && this.endedRuns.has(run)) return refused('run_not_active');
    if (run !== undefined && generation !== this.generation) return refused('connection_fenced');
    if (path === '/command-windows') {
      this.windows.push(run);
      const window = CommandWindowSchema.parse({
        command_window_id: formatId('command_window', `window${String(++this.#windows).padStart(8, '0')}`),
        recovery_epoch: this.epoch,
        expires_at: new Date(Date.now() + this.windowMs).toISOString(),
      });
      return { status: 201, body: window };
    }
    if (path === '/commands') {
      const command = JSON.parse(request.body!) as SentCommand;
      await this.beforeCommand(command);
      return this.#command(command, refused);
    }
    if (path?.startsWith('/commands/')) {
      const request_id = path.slice('/commands/'.length);
      const body = this.applied.has(request_id)
        ? {
            request_id,
            status: 'committed',
            command_type: 'delivery.observe',
            recorded_at: '2026-12-28T10:00:00Z',
            events: [],
            result: this.applied.get(request_id),
          }
        : { request_id, status: 'unknown' };
      return { status: 200, body };
    }
    if (path === '/snapshot') {
      const body = {
        kind: 'snapshot',
        project_id: PROJECT,
        recovery_epoch: this.epoch,
        // A run's boundary counts project events, which is not its place in its inbox.
        boundary_seq: 5000,
        cursor: cursorAt(this.head),
        membership_policy_version: 1,
        records: [],
        inbox: this.carried,
      };
      return { status: 200, body };
    }
    this.beforeReplay();
    const cursor = decodeURIComponent(query ?? '');
    const at = this.#position(cursor);
    if (typeof at !== 'number') return { status: 200, body: at };
    const frames = [];
    for (let seq = at + 1; seq <= this.head; seq++) frames.push(this.#frame(seq));
    return {
      status: 200,
      body: { kind: 'batch', frames, cursor: cursorAt(Math.max(at, this.head)), has_more: false },
    };
  }

  #command(command: SentCommand, refused: (code: ErrorCode, field?: string) => object) {
    this.commands.push(command);
    const lost = this.lose !== undefined && this.lose.type === command.type ? this.lose.when : undefined;
    if (lost !== undefined) this.lose = undefined;
    if (lost === 'before') throw new Error('request lost');
    const refusal = this.refuse.get(command.type);
    if (refusal !== undefined) return refused(refusal.code, refusal.field) as never;
    const replayed = this.applied.has(command.request_id);
    let result = this.applied.get(command.request_id) ?? {};
    // An earlier checkout is accepted only for changing it again, as in the real coordinator.
    const held = this.checkout;
    if (command.type === 'run.update_checkout') this.checkout = NEXT_CHECKOUT;
    else if (command.agent !== undefined && held !== undefined && command.agent.checkout_id !== held) {
      return refused('identity_mismatch', 'agent.checkout_id') as never;
    }
    if (command.type === 'run.update_checkout') result = { checkout_id: NEXT_CHECKOUT, changed: true };
    if (command.type === 'connection.open' && !replayed) {
      this.generation++;
      for (const socket of this.sockets) if (socket.generation < this.generation) socket.closing('fenced');
      result = {
        connection_id: formatId('connection', 'connectionAA1'),
        connection_generation: this.generation,
        observation_period_seconds: 90,
      };
    }
    this.applied.set(command.request_id, result);
    if (lost === 'after') throw new Error('answer lost');
    const body = {
      ok: true,
      request_id: command.request_id,
      outcome: 'committed',
      events: [],
      result,
      replayed,
    };
    return { status: 200, body };
  }

  #position(cursor: string): number | object {
    const { seq } = JSON.parse(Buffer.from(cursor.split('.')[1]!, 'base64url').toString()) as { seq: number };
    return seq < this.floor ? { kind: 'snapshot_required', reason: 'history_compacted' } : seq;
  }

  #connect(
    path: string,
    handlers: SocketHandlers,
    run: string,
    generation: number,
  ): Promise<SocketConnection> {
    this.requests.push({ call: `WS ${path.split('/').pop()}`, run });
    if (this.offline) return Promise.reject(new Error('network down'));
    const socket = new FakeSocket(run, generation, handlers, (frame) => {
      if (frame.kind !== 'hello') return;
      socket.push({
        kind: 'hello',
        protocol_version: { major: 1, minor: 0 },
        recovery_epoch: this.epoch,
        connection_generation: generation,
        server_time: '2026-12-28T10:00:00Z',
      });
      const at = this.#position(frame.cursor!);
      if (typeof at !== 'number') socket.push(at);
      else for (let seq = at + 1; seq <= this.head; seq++) socket.push(this.#frame(seq));
    });
    this.sockets.push(socket);
    void Promise.resolve().then(() => handlers.open());
    return Promise.resolve(socket);
  }
}
