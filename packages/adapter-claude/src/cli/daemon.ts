// `consort daemon`: opens the local store, starts the IPC server and serves until stopped.
import { Daemon, NO_LINK, type CoordinatorLink } from '../daemon/daemon.js';
import { endpointFor, issueToken } from '../ipc/endpoint.js';
import { startIpcServer, type IpcServer } from '../ipc/server.js';
import { dataDir as defaultDataDir } from '../store/paths.js';
import { LocalStore, type StoreLimits } from '../store/store.js';

export interface RunningDaemon {
  readonly daemon: Daemon;
  readonly store: LocalStore;
  readonly server: IpcServer;
  readonly dataDir: string;
  stop(): Promise<void>;
}

export interface StartOptions {
  readonly dataDir?: string;
  readonly endpoint?: string;
  /** The coordinator link. None until #28, so nothing is sent or acknowledged. */
  readonly link?: CoordinatorLink;
  readonly limits?: Partial<StoreLimits>;
}

/** Starts a daemon. Fails if the store cannot be opened or another daemon holds the endpoint. */
export async function startDaemon(options: StartOptions = {}): Promise<RunningDaemon> {
  const dir = options.dataDir ?? defaultDataDir();
  const store = LocalStore.open(dir, options.limits);
  try {
    const daemon = new Daemon(store, { link: options.link ?? NO_LINK });
    const token = issueToken(dir);
    const server = await startIpcServer(options.endpoint ?? endpointFor(dir), token, {
      ping: () => ({ pong: true }),
      status: () => daemon.status(),
    });
    let stopped = false;
    return {
      daemon,
      store,
      server,
      dataDir: dir,
      stop: async () => {
        if (stopped) return;
        stopped = true;
        await server.close();
        store.close();
      },
    };
  } catch (error) {
    store.close();
    throw error;
  }
}

/** The command: runs in the foreground until SIGINT or SIGTERM. */
export async function runDaemon(): Promise<number> {
  let running: RunningDaemon;
  try {
    running = await startDaemon();
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    console.error(
      code === 'EADDRINUSE'
        ? 'consort daemon: another daemon is already running for this user.'
        : `consort daemon: could not start (${typeof code === 'string' ? code : 'error'}).`,
    );
    return 1;
  }
  console.log(`consort daemon: listening on ${running.server.endpoint}`);
  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  await running.stop();
  return 0;
}
