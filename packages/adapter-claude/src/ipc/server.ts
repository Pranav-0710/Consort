// The daemon's local IPC server: one JSON request per line, one JSON response per line.
//
// A request is `{ id, token, method, params }`. A request whose token does not match is answered
// `unauthorized` and the connection is closed, before any method runs. A line longer than the
// limit closes the connection: a local caller cannot make the daemon buffer without bound.
import { existsSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';

import { securePrivateFile } from '../store/paths.js';

import { tokenMatches } from './endpoint.js';

/** Longest request line accepted, in bytes. */
export const MAX_REQUEST_BYTES = 256 * 1024;

export type IpcErrorCode =
  'unauthorized' | 'bad_request' | 'unknown_method' | 'internal' | 'timeout' | 'daemon_unavailable';

export type IpcResponse =
  | { readonly id: string; readonly ok: true; readonly result: unknown }
  | { readonly id: string; readonly ok: false; readonly error: { readonly code: IpcErrorCode } };

export type IpcHandler = (params: unknown) => unknown;

export interface IpcServer {
  readonly endpoint: string;
  close(): Promise<void>;
}

/**
 * Starts listening on `endpoint`. A stale unix socket file from a crashed daemon is removed
 * first; a live daemon on the same endpoint makes this fail with EADDRINUSE.
 */
export async function startIpcServer(
  endpoint: string,
  token: string,
  handlers: Readonly<Record<string, IpcHandler>>,
): Promise<IpcServer> {
  const isPipe = endpoint.startsWith('\\\\.\\pipe\\');
  if (!isPipe && existsSync(endpoint) && !(await isLive(endpoint))) unlinkSync(endpoint);
  const server = createServer((socket) => serve(socket, token, handlers));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, () => {
      server.off('error', reject);
      resolve();
    });
  });
  if (!isPipe) securePrivateFile(endpoint);
  return { endpoint, close: () => closeServer(server) };
}

function serve(socket: Socket, token: string, handlers: Readonly<Record<string, IpcHandler>>): void {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('error', () => socket.destroy());
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > MAX_REQUEST_BYTES && !buffer.includes('\n')) {
      socket.destroy();
      return;
    }
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      void handleLine(socket, line, token, handlers);
      newline = buffer.indexOf('\n');
    }
  });
}

async function handleLine(
  socket: Socket,
  line: string,
  token: string,
  handlers: Readonly<Record<string, IpcHandler>>,
): Promise<void> {
  let request: { id?: unknown; token?: unknown; method?: unknown; params?: unknown };
  try {
    request = JSON.parse(line) as typeof request;
  } catch {
    reply(socket, { id: '', ok: false, error: { code: 'bad_request' } }, true);
    return;
  }
  const id = typeof request.id === 'string' ? request.id : '';
  if (!tokenMatches(token, request.token)) {
    reply(socket, { id, ok: false, error: { code: 'unauthorized' } }, true);
    return;
  }
  const handler = typeof request.method === 'string' ? handlers[request.method] : undefined;
  if (handler === undefined || !Object.hasOwn(handlers, String(request.method))) {
    reply(socket, { id, ok: false, error: { code: 'unknown_method' } });
    return;
  }
  try {
    const result: unknown = await handler(request.params);
    reply(socket, { id, ok: true, result: result ?? null });
  } catch {
    reply(socket, { id, ok: false, error: { code: 'internal' } });
  }
}

function reply(socket: Socket, response: IpcResponse, close = false): void {
  if (socket.destroyed) return;
  socket.write(`${JSON.stringify(response)}\n`);
  if (close) socket.end();
}

/** Whether a daemon is still accepting on a unix socket path. */
async function isLive(endpoint: string): Promise<boolean> {
  const { connect } = await import('node:net');
  return new Promise((resolve) => {
    const probe = connect(endpoint);
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', () => resolve(false));
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}
