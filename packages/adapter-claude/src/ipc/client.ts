// Calls the local daemon. Used by `consort status` now, and by hooks and the MCP server later
// (#29, #39), which must never wait on the network: every call ends by the caller's deadline,
// with a result or a timeout error, and it never throws.
import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';

import { endpointFor, readToken } from './endpoint.js';
import type { IpcErrorCode, IpcResponse } from './server.js';

export type CallResult =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly error: { readonly code: IpcErrorCode } };

export interface CallOptions {
  /** The private data folder the daemon was started with. */
  readonly dataDir: string;
  /** How long the caller can wait, in milliseconds. */
  readonly deadlineMs: number;
  /** Overrides the endpoint derived from `dataDir`. */
  readonly endpoint?: string;
  /** Overrides the token read from `dataDir`, for tests of refused callers. */
  readonly token?: string;
}

export function callDaemon(method: string, params: unknown, options: CallOptions): Promise<CallResult> {
  const token = options.token ?? readToken(options.dataDir);
  if (token === undefined) return Promise.resolve(fail('daemon_unavailable'));
  const endpoint = options.endpoint ?? endpointFor(options.dataDir);
  const id = randomUUID();
  return new Promise<CallResult>((resolve) => {
    let settled = false;
    let buffer = '';
    const finish = (result: CallResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish(fail('timeout')), Math.max(0, options.deadlineMs));
    const socket = connect(endpoint);
    socket.setEncoding('utf8');
    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ id, token, method, params: params ?? null })}\n`);
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      let response: IpcResponse;
      try {
        response = JSON.parse(buffer.slice(0, newline)) as IpcResponse;
      } catch {
        finish(fail('bad_request'));
        return;
      }
      finish(response.ok ? { ok: true, result: response.result } : { ok: false, error: response.error });
    });
    socket.once('error', () => finish(fail('daemon_unavailable')));
    socket.once('close', () => finish(fail('daemon_unavailable')));
  });
}

function fail(code: IpcErrorCode): CallResult {
  return { ok: false, error: { code } };
}
