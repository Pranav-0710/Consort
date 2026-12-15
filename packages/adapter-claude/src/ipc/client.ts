// Calls the local daemon. Used by `consort status` now, and by hooks and the MCP server later
// (#29, #39), which must never wait on the network: every call ends by the caller's deadline,
// with a result or an error, and it never throws.
//
// The caller proves it holds the token without sending it, and accepts a result only with the
// daemon's proof for the same nonce (endpoint.ts). Anything else on the endpoint, such as a
// process another account started there, gets nothing usable and is answered `untrusted_reply`.
import { randomBytes, randomUUID } from 'node:crypto';
import { connect } from 'node:net';

import { proofMatches, readEndpoint, readToken, replyProof, requestProof } from './endpoint.js';
import type { IpcErrorCode } from './server.js';

export type CallResult =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly error: { readonly code: IpcErrorCode } };

export interface CallOptions {
  /** The private data folder the daemon was started with. */
  readonly dataDir: string;
  /** How long the caller can wait, in milliseconds. */
  readonly deadlineMs: number;
  /** Overrides the token read from `dataDir`, for tests of refused callers. */
  readonly token?: string;
  /** Overrides the endpoint read from `dataDir`, for tests of impostor endpoints. */
  readonly endpoint?: string;
}

/** Longest reply accepted, in bytes. */
const MAX_REPLY_BYTES = 1024 * 1024;

export function callDaemon(method: string, params: unknown, options: CallOptions): Promise<CallResult> {
  const token = options.token ?? readToken(options.dataDir);
  const endpoint = options.endpoint ?? readEndpoint(options.dataDir);
  if (token === undefined || endpoint === undefined) return Promise.resolve(fail('daemon_unavailable'));
  const id = randomUUID();
  const nonce = randomBytes(16).toString('base64url');
  // Serialized before connecting: parameters that are not plain JSON (a BigInt, a cycle) are the
  // caller's mistake, answered as one, and must not throw later inside a socket event.
  let line: string;
  try {
    line = `${JSON.stringify({
      id,
      nonce,
      method,
      params: params ?? null,
      proof: requestProof(token, id, nonce, method),
    })}\n`;
  } catch {
    return Promise.resolve(fail('bad_request'));
  }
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
    socket.once('connect', () => socket.write(line));
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) {
        if (Buffer.byteLength(buffer) > MAX_REPLY_BYTES) finish(fail('untrusted_reply'));
        return;
      }
      finish(readReply(buffer.slice(0, newline), token, id, nonce));
    });
    socket.once('error', () => finish(fail('daemon_unavailable')));
    socket.once('close', () => finish(fail('daemon_unavailable')));
  });
}

/** Accepts a reply only if it is well formed and, unless it is a refusal, proven by the daemon. */
function readReply(line: string, token: string, id: string, nonce: string): CallResult {
  let reply: unknown;
  try {
    reply = JSON.parse(line);
  } catch {
    return fail('untrusted_reply');
  }
  if (reply === null || typeof reply !== 'object') return fail('untrusted_reply');
  const r = reply as Record<string, unknown>;
  const error = r['error'] as { code?: unknown } | undefined;
  // A refusal needs no proof: the daemon could not prove anything to a caller it refused, and a
  // refusal carries no content to trust.
  if (r['ok'] === false && error?.code === 'unauthorized') return fail('unauthorized');
  if (r['id'] !== id || !proofMatches(replyProof(token, id, nonce), r['proof'])) {
    return fail('untrusted_reply');
  }
  if (r['ok'] === true) return { ok: true, result: r['result'] ?? null };
  const code = typeof error?.code === 'string' ? (error.code as IpcErrorCode) : 'internal';
  return fail(code);
}

function fail(code: IpcErrorCode): CallResult {
  return { ok: false, error: { code } };
}
