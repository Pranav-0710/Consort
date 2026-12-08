// The daemon's local IPC server: one JSON request per line, one JSON response per line.
//
// A request is `{ id, nonce, method, params, proof }`, where `proof` is an HMAC of the id, nonce
// and method under the token (endpoint.ts). A request without a valid proof is answered
// `unauthorized` and the connection is closed, before any method runs. Every reply to an
// authorized request carries the daemon's own proof for that nonce.
//
// Limits keep any local account, authorized or not, from holding the daemon's resources:
//   - a connection must send an authorized request within the authorization deadline, or it is
//     closed
//   - at most `MAX_CONNECTIONS` are open at once
//   - a request line longer than `MAX_REQUEST_BYTES` closes the connection
//   - a nonce is accepted once, so a captured request cannot be replayed
import { rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';

import { securePrivateFile } from '../store/paths.js';

import { proofMatches, replyProof, requestProof } from './endpoint.js';

/** Longest request line accepted, in bytes. */
export const MAX_REQUEST_BYTES = 256 * 1024;
export const MAX_CONNECTIONS = 32;
/** How long a new connection has to send an authorized request. */
export const AUTH_DEADLINE_MS = 1_000;
/** Recent nonces remembered for replay refusal. */
const NONCE_MEMORY = 4_096;

export type IpcErrorCode =
  | 'unauthorized'
  | 'bad_request'
  | 'unknown_method'
  | 'internal'
  | 'timeout'
  | 'daemon_unavailable'
  | 'untrusted_reply';

export type IpcReply =
  | { readonly id: string; readonly ok: true; readonly result: unknown; readonly proof: string }
  | {
      readonly id: string;
      readonly ok: false;
      readonly error: { readonly code: IpcErrorCode };
      readonly proof?: string;
    };

export type IpcHandler = (params: unknown) => unknown;

export interface IpcServer {
  readonly endpoint: string;
  close(): Promise<void>;
}

/**
 * Starts listening on `endpoint`. The caller holds the single-instance lock (the store), so a
 * unix socket file already at the path is a leftover from a daemon that died, and is removed.
 */
export async function startIpcServer(
  endpoint: string,
  token: string,
  handlers: Readonly<Record<string, IpcHandler>>,
): Promise<IpcServer> {
  const isPipe = endpoint.startsWith('\\\\.\\pipe\\');
  if (!isPipe) rmSync(endpoint, { force: true });
  const seen = new NonceMemory(NONCE_MEMORY);
  // Every open connection, so closing the server can end them instead of waiting on them.
  const open = new Set<Socket>();
  const server = createServer((socket) => {
    open.add(socket);
    socket.once('close', () => open.delete(socket));
    serve(socket, token, handlers, seen);
  });
  server.maxConnections = MAX_CONNECTIONS;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, () => {
      server.off('error', reject);
      resolve();
    });
  });
  if (!isPipe) securePrivateFile(endpoint);
  return {
    endpoint,
    close: () => closeServer(server, open, isPipe ? undefined : endpoint),
  };
}

function serve(
  socket: Socket,
  token: string,
  handlers: Readonly<Record<string, IpcHandler>>,
  seen: NonceMemory,
): void {
  let buffer = '';
  let authorized = false;
  const deadline = setTimeout(() => {
    if (!authorized) socket.destroy();
  }, AUTH_DEADLINE_MS);
  socket.setEncoding('utf8');
  socket.on('error', () => socket.destroy());
  socket.on('close', () => clearTimeout(deadline));
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (Buffer.byteLength(line) > MAX_REQUEST_BYTES) {
        socket.destroy();
        return;
      }
      if (handleLine(socket, line, token, handlers, seen)) authorized = true;
      newline = buffer.indexOf('\n');
    }
    if (Buffer.byteLength(buffer) > MAX_REQUEST_BYTES) socket.destroy();
  });
}

/** Handles one request line. True when the request was authorized. */
function handleLine(
  socket: Socket,
  line: string,
  token: string,
  handlers: Readonly<Record<string, IpcHandler>>,
  seen: NonceMemory,
): boolean {
  let request: unknown;
  try {
    request = JSON.parse(line);
  } catch {
    reply(socket, { id: '', ok: false, error: { code: 'bad_request' } }, true);
    return false;
  }
  const r = (request !== null && typeof request === 'object' ? request : {}) as Record<string, unknown>;
  const id = typeof r['id'] === 'string' ? r['id'] : '';
  const nonce = typeof r['nonce'] === 'string' ? r['nonce'] : '';
  const method = typeof r['method'] === 'string' ? r['method'] : '';
  if (
    id === '' ||
    nonce.length < 16 ||
    !proofMatches(requestProof(token, id, nonce, method), r['proof']) ||
    !seen.add(nonce)
  ) {
    reply(socket, { id, ok: false, error: { code: 'unauthorized' } }, true);
    return false;
  }
  const proof = replyProof(token, id, nonce);
  const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined;
  if (handler === undefined) {
    reply(socket, { id, ok: false, error: { code: 'unknown_method' }, proof });
    return true;
  }
  void Promise.resolve()
    .then(() => handler(r['params'] ?? null))
    .then(
      (result) => reply(socket, { id, ok: true, result: result ?? null, proof }),
      () => reply(socket, { id, ok: false, error: { code: 'internal' }, proof }),
    );
  return true;
}

function reply(socket: Socket, response: IpcReply, close = false): void {
  if (socket.destroyed) return;
  socket.write(`${JSON.stringify(response)}\n`);
  if (close) socket.end();
}

/**
 * Stops listening and ends every open connection. `server.close()` alone waits for each client
 * to disconnect, and an authorized connection has no idle limit, so one long-lived client (an
 * MCP server, say) would keep a stopping daemon, and its store lock, alive indefinitely.
 */
function closeServer(server: Server, open: Set<Socket>, socketPath: string | undefined): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      if (socketPath !== undefined) rmSync(socketPath, { force: true });
      resolve();
    });
    for (const socket of open) socket.destroy();
  });
}

/** A bounded set of recently used nonces. */
class NonceMemory {
  readonly #limit: number;
  readonly #set = new Set<string>();

  constructor(limit: number) {
    this.#limit = limit;
  }

  /** False when the nonce was already used. */
  add(nonce: string): boolean {
    if (this.#set.has(nonce)) return false;
    this.#set.add(nonce);
    if (this.#set.size > this.#limit) this.#set.delete(this.#set.values().next().value!);
    return true;
  }
}
