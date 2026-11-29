// Where the daemon listens, and how each side proves to the other that it is the current user.
//
// Both rest on two files in the private data folder, which only the current user can read:
//   - `daemon.endpoint` names the endpoint. It is random for each daemon start, so another
//     account cannot predict it and claim it first (a Windows named pipe is open to every local
//     account, since Node cannot set its access list).
//   - `ipc-token` holds a random secret, new for each daemon start.
// The token itself never crosses the endpoint. A request carries a fresh nonce and an HMAC of it
// under the token, and the daemon's reply carries an HMAC of the same nonce, so a caller accepts
// no answer from anything that does not hold the token. The daemon publishes both files only
// after it is listening, each by writing a temporary file and renaming it into place.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { securePrivateFile } from '../store/paths.js';

const TOKEN_FILE = 'ipc-token';
const ENDPOINT_FILE = 'daemon.endpoint';
/** Unix socket paths longer than this fail to bind on macOS (104 bytes, with room to spare). */
const MAX_SOCKET_PATH = 100;

/** A fresh endpoint for a starting daemon. */
export function newEndpoint(dir: string, platform = process.platform): string {
  const tag = randomBytes(16).toString('hex');
  if (platform === 'win32') return `\\\\.\\pipe\\consort-${tag}`;
  const inFolder = join(dir, 'daemon.sock');
  // A folder too deep for a socket path falls back to the temp folder, under a random name.
  return Buffer.byteLength(inFolder) <= MAX_SOCKET_PATH ? inFolder : join(tmpdir(), `consort-${tag}.sock`);
}

export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Makes a running daemon reachable: writes its token and endpoint, each atomically. */
export function publish(dir: string, endpoint: string, token: string): void {
  writeAtomic(dir, TOKEN_FILE, token);
  writeAtomic(dir, ENDPOINT_FILE, endpoint);
}

/** Removes a stopping daemon's endpoint, so callers learn at once that it has gone. */
export function unpublish(dir: string): void {
  rmSync(join(dir, ENDPOINT_FILE), { force: true });
}

export function readToken(dir: string): string | undefined {
  return readSmall(join(dir, TOKEN_FILE));
}

export function readEndpoint(dir: string): string | undefined {
  return readSmall(join(dir, ENDPOINT_FILE));
}

/** What a caller sends to prove it holds the token, for one request. */
export function requestProof(token: string, id: string, nonce: string, method: string): string {
  return mac(token, `request\0${id}\0${nonce}\0${method}`);
}

/** What the daemon sends back to prove it holds the token, for the same request. */
export function replyProof(token: string, id: string, nonce: string): string {
  return mac(token, `reply\0${id}\0${nonce}`);
}

/** Compares in constant time, so response timing reveals nothing about either value. */
export function proofMatches(expected: string, offered: unknown): boolean {
  if (typeof offered !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(offered);
  return a.length === b.length && timingSafeEqual(a, b);
}

function mac(token: string, message: string): string {
  return createHmac('sha256', token).update(message).digest('base64url');
}

function writeAtomic(dir: string, name: string, content: string): void {
  const temporary = join(dir, `.${name}.${randomBytes(6).toString('hex')}`);
  writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600 });
  securePrivateFile(temporary);
  renameSync(temporary, join(dir, name));
}

function readSmall(file: string): string | undefined {
  try {
    const text = readFileSync(file, 'utf8').trim();
    return text === '' ? undefined : text;
  } catch {
    return undefined;
  }
}
