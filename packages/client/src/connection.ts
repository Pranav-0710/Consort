// One WebSocket subscription: parses what arrives and hands it over in order.
import {
  AgentServerFrameSchema,
  ServerFrameSchema,
  type ClientFrame,
  type ServerFrame,
} from '@consort/protocol';

import { timeout } from './runtime.js';
import type { SocketConnection, SocketHandlers } from './transport.js';

type ClosingFrame = Extract<ServerFrame, { kind: 'closing' }>;

/** Why a connection ended: the coordinator's own words when it gave any. */
export interface ConnectionEnd {
  readonly closing?: ClosingFrame;
  readonly code?: number;
}

/**
 * Frames wait in a queue until read. A `closing` frame does not wait: it ends the connection at
 * once and discards what was queued, so losing access takes effect before anything else
 * (rule H06). Discarded frames were never acknowledged, so nothing is lost by it.
 */
export class Connection implements SocketHandlers {
  readonly #agent: boolean;
  readonly #onEnd: () => void;
  #socket: SocketConnection | undefined;
  #queue: (ServerFrame | 'unreadable' | 'newer')[] = [];
  #wake: (() => void) | undefined;
  #opened = false;
  #end: ConnectionEnd | undefined;

  constructor(agent: boolean, onEnd: () => void) {
    this.#agent = agent;
    this.#onEnd = onEnd;
  }

  get ended(): ConnectionEnd | undefined {
    return this.#end;
  }

  get hasFrames(): boolean {
    return this.#queue.length > 0;
  }

  attach(socket: SocketConnection): void {
    this.#socket = socket;
    if (this.#end !== undefined) this.#closeSocket();
    this.#wake?.();
  }

  open(): void {
    this.#opened = true;
    this.#wake?.();
  }

  message(text: string | undefined): void {
    if (this.#end !== undefined) return;
    const frame = this.#parse(text);
    if (typeof frame !== 'string' && frame.kind === 'closing') return this.end({ closing: frame });
    this.#queue.push(frame);
    this.#wake?.();
  }

  closed(code: number | undefined): void {
    this.end(code === undefined ? {} : { code });
  }

  /** Ends the connection. Only the first reason counts. */
  end(reason: ConnectionEnd = {}): void {
    if (this.#end !== undefined) return;
    this.#end = reason;
    this.#queue = [];
    this.#closeSocket();
    this.#wake?.();
    this.#onEnd();
  }

  send(frame: ClientFrame): void {
    if (this.#end !== undefined) return;
    try {
      this.#socket?.send(JSON.stringify(frame));
    } catch {
      this.end();
    }
  }

  /** Resolves true once the socket is open, false if it ended or `ms` passed first. */
  async untilOpen(ms: number): Promise<boolean> {
    return this.#until(() => this.#opened && this.#socket !== undefined, ms);
  }

  /**
   * The next frame, or undefined if the connection ended or `ms` passed first. `newer` is a
   * well-formed frame this client cannot read; `unreadable` is not a frame at all.
   */
  async next(ms: number): Promise<ServerFrame | 'unreadable' | 'newer' | undefined> {
    return (await this.#until(() => this.hasFrames, ms)) ? this.#queue.shift() : undefined;
  }

  async #until(ready: () => boolean, ms: number): Promise<boolean> {
    if (this.#end === undefined && !ready()) {
      const timer = timeout(ms, () => undefined);
      const woken = new Promise<void>((resolve) => {
        this.#wake = () => {
          if (this.#end !== undefined || ready()) resolve();
        };
      });
      await Promise.race([woken, timer.promise]);
      this.#wake = undefined;
      timer.cancel();
    }
    return this.#end === undefined && ready();
  }

  #parse(text: string | undefined): ServerFrame | 'unreadable' | 'newer' {
    let json: unknown;
    try {
      json = text === undefined ? undefined : JSON.parse(text);
    } catch {
      return 'unreadable';
    }
    if (typeof json !== 'object' || json === null || typeof (json as { kind?: unknown }).kind !== 'string') {
      return 'unreadable';
    }
    const frame = (this.#agent ? AgentServerFrameSchema : ServerFrameSchema).safeParse(json).data;
    // A person's stream never carries inbox items, nor an agent's raw events.
    if (frame !== undefined && !this.#agent && frame.kind === 'inbox') return 'unreadable';
    return frame ?? 'newer';
  }

  #closeSocket(): void {
    try {
      this.#socket?.close();
    } catch {
      // Already closed.
    }
  }
}
