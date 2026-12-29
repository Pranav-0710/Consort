// Where each project's platform credential lives: one private file per pairing in the data folder.
//
// The store records only the file's path. The file's name carries the credential's ID, so pairing
// again is noticed as a different path. The credential itself is never printed, logged or sent
// over IPC: a running daemon is only told to read the folder again.
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { isId, PAIRED_CREDENTIAL } from '@consort/protocol';

import { checkPrivate, securePrivateFile } from '../store/paths.js';

export interface Credential {
  readonly project_id: string;
  /** The coordinator this credential is for. It is sent nowhere else. */
  readonly origin: string;
  readonly credential: string;
}

const FILE = /^credential\.(prj_[A-Za-z0-9]+)\.(cred_[A-Za-z0-9]+)\.json$/;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The project a panel address such as `https://consort.example/projects/prj_…` names. Plain http
 * is accepted only on this computer, because the credential travels in every request.
 */
export function parseProjectUrl(
  text: string,
): { readonly origin: string; readonly projectId: string } | undefined {
  if (!URL.canParse(text)) return undefined;
  const url = new URL(text);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname)))
    return undefined;
  const projectId = /^\/projects\/([^/]+)/.exec(url.pathname)?.[1];
  return isId('project', projectId) ? { origin: url.origin, projectId } : undefined;
}

/** Paths of a project's credential files. More than one only if replacing one was interrupted. */
export function credentialFiles(dir: string, projectId?: string): { path: string; projectId: string }[] {
  return readdirSync(dir).flatMap((name) => {
    const id = FILE.exec(name)?.[1];
    return id === undefined || (projectId !== undefined && id !== projectId)
      ? []
      : [{ path: join(dir, name), projectId: id }];
  });
}

/** The credential in a file, or undefined if it is damaged or another account could read it. */
export function readCredential(file: { path: string; projectId: string }): Credential | undefined {
  try {
    if (!checkPrivate(file.path).private) return undefined;
    const { origin, credential } = JSON.parse(readFileSync(file.path, 'utf8')) as Record<string, unknown>;
    if (typeof credential !== 'string' || !PAIRED_CREDENTIAL.test(credential)) return undefined;
    const target = parseProjectUrl(`${String(origin)}/projects/${file.projectId}`);
    return target === undefined
      ? undefined
      : { project_id: file.projectId, origin: target.origin, credential };
  } catch {
    return undefined;
  }
}

/**
 * Reserves a private file for a credential that is still to come. The coordinator hands it out
 * once, so whether it can be saved must be known before asking for it.
 */
export function reserveCredential(dir: string): {
  save(credentialId: string, credential: Credential): void;
  discard(): void;
} {
  const temporary = join(dir, `.credential.${randomBytes(6).toString('hex')}`);
  writeFileSync(temporary, '', { mode: 0o600 });
  securePrivateFile(temporary);
  return {
    save: (credentialId, { project_id, origin, credential }) => {
      const earlier = credentialFiles(dir, project_id);
      writeFileSync(temporary, JSON.stringify({ origin, credential }));
      renameSync(temporary, join(dir, `credential.${project_id}.${credentialId}.json`));
      for (const { path } of earlier) rmSync(path, { force: true });
    },
    discard: () => rmSync(temporary, { force: true }),
  };
}

/** Deletes a project's credential from this computer. False if there was none. */
export function deleteCredential(dir: string, projectId: string): boolean {
  const files = credentialFiles(dir, projectId);
  for (const { path } of files) rmSync(path, { force: true });
  return files.length > 0;
}
