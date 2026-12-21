// Where the daemon keeps its local state, and making that folder private to the current OS user.
//
// The folder holds the store, the IPC token and the IPC endpoint name. Everything the daemon
// protects locally rests on this folder being readable by the current user only:
//   - On macOS and Linux it is mode 0700 and each file in it 0600.
//   - On Windows its access list is cut down to one allow entry, the current user's SID: the
//     inherited entries are dropped, and so is any explicit entry for another principal (a
//     reused folder, or a temp folder that grants SYSTEM and Administrators). Files in it are
//     reset to inherit from it. Administrators can still take ownership, as with any user file.
// The daemon checks the result before it starts and refuses to run if the folder is readable by
// anyone else. Checks compare SIDs read from `icacls /save` (SDDL), never localized names.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { randomBytes } from 'node:crypto';

/**
 * The per-user data folder. `CONSORT_DATA_DIR` overrides it, for tests and side-by-side setups.
 * An empty or relative `LOCALAPPDATA` or `XDG_DATA_HOME` is ignored, as the XDG spec requires,
 * so the store never lands in whatever folder the daemon happened to start in.
 */
export function dataDir(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  const override = env['CONSORT_DATA_DIR'];
  if (override !== undefined && override !== '') return override;
  if (platform === 'win32') {
    return join(absolute(env['LOCALAPPDATA'], win32) ?? join(homedir(), 'AppData', 'Local'), 'Consort');
  }
  if (platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Consort');
  return join(absolute(env['XDG_DATA_HOME'], posix) ?? join(homedir(), '.local', 'share'), 'consort');
}

/** `value` when it is an absolute path, otherwise undefined. */
function absolute(value: string | undefined, paths: typeof win32 | typeof posix): string | undefined {
  return value !== undefined && value !== '' && paths.isAbsolute(value) ? value : undefined;
}

/** The folder or a file in it could not be made private to the current user. */
export class NotPrivateError extends Error {
  readonly code = 'not_private';
  constructor(readonly reason: string) {
    super(`not private: ${reason}`);
    this.name = 'NotPrivateError';
  }
}

/** Creates the folder if needed and restricts it to the current user. Idempotent. */
export function securePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    chmodSync(dir, 0o700);
    return;
  }
  const self = currentUserSid();
  // Drop inherited entries and replace the user's own with full control.
  icacls([dir, '/inheritance:r', '/grant:r', `*${self}:(OI)(CI)F`]);
  // Then remove every explicit grant to anyone else.
  for (const { trustee, sid } of allowTrustees(dir)) {
    if (sid === self) continue;
    if (sid === undefined) throw new NotPrivateError(`unrecognised access entry ${trustee}`);
    icacls([dir, '/remove:g', `*${sid}`]);
  }
  const check = checkPrivate(dir);
  if (!check.private) throw new NotPrivateError(check.reason);
}

/**
 * Restricts one file in the private folder: mode 0600 on unix; on Windows its own entries are
 * reset so it inherits only the folder's.
 */
export function securePrivateFile(file: string): void {
  if (process.platform === 'win32') icacls([file, '/reset']);
  else chmodSync(file, 0o600);
}

export type PrivacyCheck = { readonly private: true } | { readonly private: false; readonly reason: string };

/**
 * Whether another local account could read `path`. On unix that is any group or other
 * permission bit; on Windows, any allow entry for a SID other than the current user's.
 */
export function checkPrivate(path: string): PrivacyCheck {
  if (process.platform !== 'win32') {
    const mode = statSync(path).mode & 0o777;
    return (mode & 0o077) === 0
      ? { private: true }
      : { private: false, reason: `mode ${mode.toString(8)} grants group or other access` };
  }
  const self = currentUserSid();
  // An entry whose SID cannot be worked out counts as someone else's.
  const others = allowTrustees(path)
    .filter(({ sid }) => sid !== self)
    .map(({ trustee }) => trustee);
  return others.length === 0
    ? { private: true }
    : { private: false, reason: `also readable by ${others.join(', ')}` };
}

interface AllowEntry {
  /** As SDDL writes it: a SID, or an alias such as BA, SY or LA. */
  readonly trustee: string;
  /** The SID it stands for, or undefined when it cannot be worked out. */
  readonly sid: string | undefined;
}

/** The allow entries on `path`, each with the SID it grants. */
function allowTrustees(path: string): AllowEntry[] {
  return sddlAllowTrustees(path).map((trustee) => ({ trustee, sid: sidOf(trustee) }));
}

/**
 * The SID an SDDL trustee stands for. Most aliases are fixed SIDs. A few are relative to this
 * machine or its domain, such as LA (the built-in Administrator, which is the account GitHub's
 * Windows runners use) and LG, so those are asked of Windows itself, once each.
 */
function sidOf(trustee: string): string | undefined {
  if (trustee.startsWith('S-')) return trustee;
  const fixed = SDDL_ALIASES[trustee];
  if (fixed !== undefined) return fixed;
  if (!/^[A-Z]{2}$/.test(trustee)) return undefined;
  if (!resolvedAliases.has(trustee)) resolvedAliases.set(trustee, resolveAlias(trustee));
  return resolvedAliases.get(trustee);
}

const resolvedAliases = new Map<string, string | undefined>();

function resolveAlias(alias: string): string | undefined {
  try {
    // The alias is two capital letters (checked above), so it is safe inside the command.
    const out = execFileSync(
      join(
        process.env['SystemRoot'] ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      ),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `[Security.Principal.SecurityIdentifier]::new('${alias}').Value`,
      ],
      { encoding: 'latin1', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    return /^S-1-[\d-]+$/.test(out) ? out : undefined;
  } catch {
    return undefined;
  }
}

/** Trustees of the allow entries on `path`, as SIDs or SDDL aliases (such as BA or SY). */
function sddlAllowTrustees(path: string): string[] {
  const out = join(tmpdir(), `consort-acl-${randomBytes(8).toString('hex')}.txt`);
  try {
    icacls([path, '/save', out, '/q']);
    // icacls writes UTF-16LE: the path on one line, its SDDL on the next.
    const sddl =
      readFileSync(out, 'utf16le')
        .replace(/^\uFEFF/, '')
        .split(/\r?\n/)[1] ?? '';
    return parseAllowTrustees(sddl);
  } finally {
    if (existsSync(out)) rmSync(out, { force: true });
  }
}

/** Entry types that grant access: plain, object, callback and callback-object allow entries. */
const ALLOW_TYPES = new Set(['A', 'OA', 'XA', 'ZA']);

/**
 * The trustees an SDDL string's access list allows. No access list at all, or a NULL one
 * (`NO_ACCESS_CONTROL`), lets everyone in, so it reads as an allow entry for Everyone (WD).
 * Exported for tests.
 */
export function parseAllowTrustees(sddl: string): string[] {
  const start = sddl.indexOf('D:');
  if (start < 0) return ['WD'];
  // The access list runs until the audit list (S:), if there is one.
  const end = sddl.indexOf('S:', start);
  const dacl = sddl.slice(start, end < 0 ? undefined : end);
  if (dacl.includes('NO_ACCESS_CONTROL')) return ['WD'];
  const trustees: string[] = [];
  // Each entry: (type;flags;rights;object;inherited object;trustee[;condition]). Deny entries
  // don't grant.
  for (const match of dacl.matchAll(/\(([A-Z]+);[^;]*;[^;]*;[^;]*;[^;]*;([^;)]+)/g)) {
    if (ALLOW_TYPES.has(match[1]!)) trustees.push(match[2]!);
  }
  return trustees;
}

/** The well-known SIDs SDDL writes as two-letter aliases. */
const SDDL_ALIASES: Readonly<Record<string, string>> = {
  AN: 'S-1-5-7',
  AO: 'S-1-5-32-548',
  AU: 'S-1-5-11',
  BA: 'S-1-5-32-544',
  BG: 'S-1-5-32-546',
  BO: 'S-1-5-32-551',
  BU: 'S-1-5-32-545',
  CG: 'S-1-3-1',
  CO: 'S-1-3-0',
  ED: 'S-1-5-9',
  IU: 'S-1-5-4',
  LS: 'S-1-5-19',
  NO: 'S-1-5-32-556',
  NS: 'S-1-5-20',
  NU: 'S-1-5-2',
  OW: 'S-1-3-4',
  PS: 'S-1-5-10',
  PU: 'S-1-5-32-547',
  RC: 'S-1-5-12',
  RD: 'S-1-5-32-555',
  RU: 'S-1-5-32-554',
  SO: 'S-1-5-32-549',
  SU: 'S-1-5-6',
  SY: 'S-1-5-18',
  WD: 'S-1-1-0',
};

/**
 * A Windows system tool by its full path. A bare name could resolve to something else first on
 * PATH (Git Bash ships its own `whoami`), and the daemon must not run whatever PATH offers.
 */
function windowsTool(name: string): string {
  return join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', `${name}.exe`);
}

function icacls(args: readonly string[]): void {
  execFileSync(windowsTool('icacls'), args, { stdio: 'ignore', windowsHide: true });
}

let cachedSid: string | undefined;

/** The current Windows account's SID. Cached: it cannot change for the life of the process. */
function currentUserSid(): string {
  if (cachedSid !== undefined) return cachedSid;
  // `whoami /user /fo csv /nh` prints "DOMAIN\user","S-1-5-...". Only the ASCII SID is read, so
  // the console code page of the name does not matter.
  const line = execFileSync(windowsTool('whoami'), ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'latin1',
    windowsHide: true,
  });
  const match = /"(S-1-[\d-]+)"\s*$/.exec(line.trim());
  if (match === null) throw new Error('could not read the current Windows user');
  cachedSid = match[1]!;
  return cachedSid;
}
