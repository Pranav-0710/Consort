// Where the daemon keeps its local state, and making that folder private to the current OS user.
//
// The folder holds the store, the IPC token and (on unix) the IPC socket. Everything the
// daemon protects locally rests on this folder being readable by the current user only:
//   - On macOS and Linux it is mode 0700 and each file in it 0600.
//   - On Windows its inherited access list is replaced with one entry: the current user's SID
//     with full control. Administrators can still take ownership, as with any file a user owns;
//     no ordinary account can read it.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** The per-user data folder. `CONSORT_DATA_DIR` overrides it, for tests and side-by-side setups. */
export function dataDir(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  const override = env['CONSORT_DATA_DIR'];
  if (override !== undefined && override !== '') return override;
  if (platform === 'win32') {
    return join(env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local'), 'Consort');
  }
  if (platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Consort');
  return join(env['XDG_DATA_HOME'] ?? join(homedir(), '.local', 'share'), 'consort');
}

/**
 * A Windows system tool by its full path. A bare name could resolve to something else first on
 * PATH (Git Bash ships its own `whoami`), and the daemon must not run whatever PATH offers.
 */
function windowsTool(name: string): string {
  return join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', `${name}.exe`);
}

/** Creates the folder if needed and restricts it to the current user. Idempotent. */
export function securePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    // /inheritance:r drops every inherited entry; /grant:r leaves only the current user.
    const grant = `*${currentUser().sid}:(OI)(CI)F`;
    execFileSync(windowsTool('icacls'), [dir, '/inheritance:r', '/grant:r', grant], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    chmodSync(dir, 0o700);
  }
}

/** Restricts one file in the private folder. On Windows the folder's access list already applies. */
export function securePrivateFile(file: string): void {
  if (process.platform !== 'win32') chmodSync(file, 0o600);
}

export type PrivacyCheck = { readonly private: true } | { readonly private: false; readonly reason: string };

/**
 * Whether another local account could read `path`. On unix that is any group or other
 * permission bit; on Windows, any access entry for a principal other than the current user.
 */
export function checkPrivate(path: string): PrivacyCheck {
  if (process.platform !== 'win32') {
    const mode = statSync(path).mode & 0o777;
    return (mode & 0o077) === 0
      ? { private: true }
      : { private: false, reason: `mode ${mode.toString(8)} grants group or other access` };
  }
  const user = currentUser();
  const self = new Set([user.name.toLowerCase(), user.sid.toLowerCase(), `*${user.sid.toLowerCase()}`]);
  const output = execFileSync(windowsTool('icacls'), [path], { encoding: 'utf8', windowsHide: true });
  // Each entry reads `PRINCIPAL:(flags)(rights)`; the first line also starts with the path.
  const principals = output
    .split(/\r?\n/)
    .map((line) => (line.startsWith(path) ? line.slice(path.length) : line).trim())
    .filter((line) => line.includes(':('))
    .map((line) => line.slice(0, line.indexOf(':(')).trim().toLowerCase());
  const others = principals.filter((p) => !self.has(p));
  return others.length === 0
    ? { private: true }
    : { private: false, reason: `also readable by ${others.join(', ')}` };
}

let cachedUser: { readonly name: string; readonly sid: string } | undefined;

/** The current Windows account. Cached: it cannot change for the life of the process. */
function currentUser(): { readonly name: string; readonly sid: string } {
  if (cachedUser !== undefined) return cachedUser;
  // `whoami /user /fo csv /nh` prints one line: "DOMAIN\user","S-1-5-...".
  const line = execFileSync(windowsTool('whoami'), ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  const match = /^"([^"]+)","(S-[\d-]+)"/.exec(line.trim());
  if (match === null) throw new Error('could not read the current Windows user');
  cachedUser = { name: match[1]!, sid: match[2]! };
  return cachedUser;
}
