// `consort daemon`: opens the local store, starts the IPC server and serves until stopped.
//
// Startup order matters, so a refused start can never disturb a daemon that is running:
//   1. Open the store. That takes the single-instance lock, so a second daemon stops here.
//   2. Listen on a fresh endpoint with a fresh token held in memory.
//   3. Only then publish the token and endpoint files, and check they are private.
//   4. Connect to the coordinator of every paired project.
import { credentialFiles, deleteCredential, readCredential } from '../connection/credentials.js';
import { ProjectLink, type LinkOptions } from '../connection/link.js';
import { Daemon } from '../daemon/daemon.js';
import { newEndpoint, newToken, publish, unpublish } from '../ipc/endpoint.js';
import { startIpcServer, type IpcServer } from '../ipc/server.js';
import { createLogger } from '../log/log.js';
import { checkPrivate, dataDir as defaultDataDir, NotPrivateError } from '../store/paths.js';
import { LocalStore, type StoreLimits } from '../store/store.js';

import { join } from 'node:path';

export interface RunningDaemon {
  readonly daemon: Daemon;
  readonly store: LocalStore;
  readonly server: IpcServer;
  readonly dataDir: string;
  stop(): Promise<void>;
}

export interface StartOptions {
  readonly dataDir?: string;
  /** For tests: overrides how each project connects. */
  readonly link?: Pick<LinkOptions, 'transport' | 'retryDelayMs' | 'maxAttempts'>;
  readonly limits?: Partial<StoreLimits>;
}

/**
 * Starts a daemon. Throws StoreLockedError (`already_running`) when another daemon holds the
 * folder, NotPrivateError when the folder cannot be made private, StoreTooNewError when a newer
 * build wrote the store.
 */
export async function startDaemon(options: StartOptions = {}): Promise<RunningDaemon> {
  const dir = options.dataDir ?? defaultDataDir();
  const store = LocalStore.open(dir, options.limits);
  let server: IpcServer | undefined;
  try {
    const logger = createLogger();
    const daemon = new Daemon(store, { logger });
    let links: ProjectLink[] = [];
    daemon.onQueued = () => links.forEach((link) => link.wake());
    const connect = () => {
      const files = new Map(credentialFiles(dir).map((file) => [file.projectId, file]));
      const now = new Date().toISOString();
      for (const { project_id, state } of store.connections()) {
        if (!files.has(project_id) && state !== 'pairing_required') {
          store.setConnection(project_id, 'not_paired', now);
        }
      }
      links = [...files.values()].flatMap((file) => {
        const credential = readCredential(file);
        if (credential === undefined) {
          store.setConnection(file.projectId, 'pairing_required', now, { error: 'credential_unreadable' });
          return [];
        }
        if (store.credentialRef(file.projectId) !== file.path) {
          store.forgetConnection(file.projectId);
          store.setCredentialRef(file.projectId, file.path);
        }
        const onEpochMismatch = () => void deleteCredential(dir, file.projectId);
        return [new ProjectLink({ ...options.link, credential, store, daemon, logger, onEpochMismatch })];
      });
      for (const link of links) link.start();
    };
    const disconnect = () => Promise.all(links.map((link) => link.stop()));
    // One at a time, so two callers can't leave two connections for one project.
    let reloading: Promise<void> = Promise.resolve();
    let stopped = false;
    const token = newToken();
    server = await startIpcServer(newEndpoint(dir), token, {
      ping: () => ({ pong: true }),
      status: () => daemon.status(),
      reload: () => {
        const result = reloading.then(async () => {
          await disconnect();
          if (!stopped) connect();
        });
        reloading = result.catch(() => {});
        return result;
      },
    });
    publish(dir, server.endpoint, token);
    for (const path of [dir, join(dir, 'ipc-token')]) {
      const check = checkPrivate(path);
      if (!check.private) throw new NotPrivateError(check.reason);
    }
    connect();
    const listening = server;
    return {
      daemon,
      store,
      server: listening,
      dataDir: dir,
      stop: async () => {
        if (stopped) return;
        stopped = true;
        unpublish(dir);
        await listening.close();
        await reloading;
        await disconnect();
        store.close();
      },
    };
  } catch (error) {
    if (server !== undefined) {
      unpublish(dir);
      await server.close();
    }
    store.close();
    throw error;
  }
}

/** Why a start failed, as a fixed message: never a path, an error message or SQL. */
function startFailure(error: unknown): string {
  switch ((error as { code?: unknown } | null)?.code) {
    case 'already_running':
      return 'another daemon is already running for this user and data folder.';
    case 'not_private':
      return 'the data folder could not be made private to this user. Check its permissions.';
    case 'store_too_new':
      return 'the local store was written by a newer version of Consort. Update Consort.';
    default:
      return 'could not start.';
  }
}

/** The command: runs in the foreground until SIGINT or SIGTERM. */
export async function runDaemon(): Promise<number> {
  let running: RunningDaemon;
  try {
    running = await startDaemon();
  } catch (error) {
    console.error(`consort daemon: ${startFailure(error)}`);
    return 1;
  }
  console.log('consort daemon: running. Stop it with Ctrl+C.');
  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  await running.stop();
  return 0;
}
