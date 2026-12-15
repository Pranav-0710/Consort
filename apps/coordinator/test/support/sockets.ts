// Hibernatable WebSockets as the coordinator sees them. This is not workerd: the attachment is
// cloned as the runtime clones it, tags are fixed when the socket is accepted, and a closed
// socket refuses sends but, as in the runtime, may still be listed.
import {
  AgentServerFrameSchema,
  PROTOCOL_VERSION,
  ServerFrameSchema,
  type ServerFrame,
} from '@consort/protocol';

import type { CoordinatorCore } from '../../src/do/core.js';
import type { Principal } from '../../src/mutations/principal.js';
import type { Socket, SocketHost } from '../../src/ws/sockets.js';

type EventFrame = Extract<ServerFrame, { kind: 'event' }>;
type InboxFrame = Extract<ServerFrame, { kind: 'inbox' }>;

export interface TestSocket extends Socket {
  readonly tags: readonly string[];
  /** Every frame sent, each checked against the protocol's schema for that kind of client. */
  readonly frames: ServerFrame[];
  readonly closed: { code: number; reason: string } | undefined;
  events(): EventFrame[];
  items(): InboxFrame[];
  last(): ServerFrame | undefined;
  /** Runs after each frame, as concurrent work between two sends would. */
  onSend: ((frame: ServerFrame) => void) | undefined;
  /** The network is gone: the next send throws. */
  broken: boolean;
}

export function testHost(): SocketHost & { list: TestSocket[] } {
  const host = {
    list: [] as TestSocket[],
    sockets: (tag?: string) => host.list.filter((s) => tag === undefined || s.tags.includes(tag)),
  };
  return host;
}

/** Opens a socket the way the Durable Object does. */
export function connect(
  core: CoordinatorCore,
  host: ReturnType<typeof testHost>,
  principal: Principal,
  credential = 'session-1',
): TestSocket {
  const opened = core.openSocket({ principal, credential });
  if (!opened.ok) throw new Error(`refused: ${opened.error.code}`);
  const schema = principal.kind === 'agent_run' ? AgentServerFrameSchema : ServerFrameSchema;
  let attachment: unknown = structuredClone(opened.attachment);
  let closed: { code: number; reason: string } | undefined;
  const socket: TestSocket = {
    tags: opened.tags,
    frames: [],
    onSend: undefined,
    broken: false,
    get closed() {
      return closed;
    },
    send: (text) => {
      if (closed !== undefined || socket.broken) throw new Error('socket is closed');
      const frame = schema.parse(JSON.parse(text)) as ServerFrame;
      socket.frames.push(frame);
      socket.onSend?.(frame);
    },
    close: (code = 1000, reason = '') => {
      closed ??= { code, reason };
    },
    serializeAttachment: (value) => {
      attachment = structuredClone(value);
    },
    deserializeAttachment: () => structuredClone(attachment),
    events: () => socket.frames.filter((f) => f.kind === 'event'),
    items: () => socket.frames.filter((f) => f.kind === 'inbox'),
    last: () => socket.frames.at(-1),
  };
  host.list.push(socket);
  return socket;
}

export function hello(core: CoordinatorCore, socket: Socket, cursor: string | null): void {
  core.socketMessage(socket, JSON.stringify({ kind: 'hello', protocol_version: PROTOCOL_VERSION, cursor }));
}

export function ack(core: CoordinatorCore, socket: Socket, cursor: string): void {
  core.socketMessage(socket, JSON.stringify({ kind: 'cursor_ack', cursor }));
}
