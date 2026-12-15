// `consort daemon`: opens the local store, starts the IPC server and serves until stopped.
//
// Startup order matters, so a refused start can never disturb a daemon that is running:
//   1. Open the store. That takes the single-instance lock, so a second daemon stops here.
//   2. Listen on a fresh endpoint with a fresh token held in memory.
//   3. Only then publish the token and endpoint files, and check they are private.
import { Daemon, NO_LINK, type CoordinatorLink } from '../daemon/daemon.js';
import { newEndpoint, newToken, publish, unpublish } from '../ipc/endpoint.js';
import { startIpcServer, type IpcServer } from '../ipc/server.js';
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
  /** The coordinator link. None until #28, so nothing is sent or acknowledged. */
  readonly link?: CoordinatorLink;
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
    const daemon = new Daemon(store, { link: options.link ?? NO_LINK });
    const token = newToken();
    server = await startIpcServer(newEndpoint(dir), token, {
      ping: () => ({ pong: true }),
      status: () => daemon.status(),
    });
    publish(dir, server.endpoint, token);
    for (const path of [dir, join(dir, 'ipc-token')]) {
      const check = checkPrivate(path);
      if (!check.private) throw new NotPrivateError(check.reason);
    }
    let stopped = false;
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
