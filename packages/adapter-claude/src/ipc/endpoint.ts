// Where the daemon listens, and the token that proves a caller is the current OS user.
//
// On macOS and Linux the endpoint is a unix socket inside the private data folder, so the
// folder's permissions already keep other accounts out. On Windows it is a named pipe; Node
// cannot set a pipe's access list, so another local account could open it. Either way every
// call must carry the token from `ipc-token` in the private data folder, which only the current
// user can read, or it is refused before anything runs. The daemon writes a new token each time
// it starts, so a token left behind by an earlier daemon is worthless.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';

import { securePrivateFile } from '../store/paths.js';

const TOKEN_FILE = 'ipc-token';

/** The IPC endpoint for a data folder: one per OS user and folder. */
export function endpointFor(dir: string, platform = process.platform): string {
  if (platform === 'win32') {
    const tag = createHash('sha256').update(`${userInfo().username}\0${dir}`).digest('hex').slice(0, 24);
    return `\\\\.\\pipe\\consort-${tag}`;
  }
  return join(dir, 'daemon.sock');
}

/** Writes a fresh token for a starting daemon and returns it. */
export function issueToken(dir: string): string {
  const token = randomBytes(32).toString('base64url');
  const file = join(dir, TOKEN_FILE);
  writeFileSync(file, token, { encoding: 'utf8', mode: 0o600 });
  securePrivateFile(file);
  return token;
}

/** The current token, or undefined when no daemon has started in this folder. */
export function readToken(dir: string): string | undefined {
  try {
    return readFileSync(join(dir, TOKEN_FILE), 'utf8').trim();
  } catch {
    return undefined;
  }
}

/** Compares in constant time, so response timing reveals nothing about the token. */
export function tokenMatches(expected: string, offered: unknown): boolean {
  if (typeof offered !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(offered);
  return a.length === b.length && timingSafeEqual(a, b);
}
