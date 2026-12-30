// One project's connection to the coordinator (#28; rules H04-H07, H10).
//
// Each attempt opens the credential's connection, which raises its generation, then follows the
// inbox of every local run on that generation. `EventStream` resumes from the stored cursor, fills
// gaps and acknowledges a frame only after it is stored. When any part of the connection is lost,
// all of it is closed and opened again, because the runs share one generation.
//
// `connected` means that the runs' inboxes are up to date on this computer. It never means that an
// agent is awake or has read anything. With no run to follow there is no socket, so nothing would
// show a lost connection: that is `idle`, never `connected`.
import {
  CoordinatorClient,
  EventStream,
  fetchTransport,
  type CommandOutcome,
  type StreamStatus,
  type StreamStore,
  type StreamTransport,
  type WebSocketConstructor,
} from '@consort/client';
import {
  CAPABILITY_FLAGS,
  CONNECTION_GENERATION_HEADER,
  ErrorResponseSchema,
  isId,
  RUN_HEADER,
  type Cursor,
  type DeclaredCapabilities,
  type ErrorCode,
} from '@consort/protocol';

import type { Daemon } from '../daemon/daemon.js';
import type { Logger } from '../log/log.js';
import type { LocalStore } from '../store/store.js';

import type { Credential } from './credentials.js';
import { LINK_CODES, LinkError, REQUEST_TIMEOUT_MS, Sender } from './sender.js';

/** `needs_attention` and `pairing_required` last until a person acts. */
export type LinkState =
  'connecting' | 'connected' | 'idle' | 'reconnecting' | 'needs_attention' | 'pairing_required';

/** Why a connection ended. `retry` when connecting again may help. */
interface End {
  readonly state: 'retry' | 'needs_attention' | 'pairing_required';
  readonly error: string;
}

export interface LinkOptions {
  readonly credential: Credential;
  readonly store: LocalStore;
  readonly daemon: Daemon;
  readonly logger: Logger;
  /** Called when the project was restored: the credential must not be used again. */
  readonly onEpochMismatch: () => void;
  /** For tests: a transport that sends these headers. */
  readonly transport?: (headers: Record<string, string>) => StreamTransport;
  /** Delay before reconnect attempt `n`, from 1. */
  readonly retryDelayMs?: (attempt: number) => number;
  readonly maxAttempts?: number;
}

/** About an hour of trying. Provisional (#69). */
const MAX_ATTEMPTS = 20;
const LONGEST_DELAY_MS = 300_000;
/** A connection that lasted this long worked, so the next loss starts counting again. */
const STABLE_MS = 60_000;

/** Refusals that the same credential would only meet again. */
const PAIR_AGAIN: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'unauthenticated',
  'credential_revoked',
  'account_deleting',
  'not_a_member',
  'not_authorized',
  'project_not_found',
]);

const CONNECTION_OPEN = {
  // shortcut: the client's version is not known here, report it when a hook sees it (#29).
  client: { name: 'claude-code', version: 'unknown' },
  adapter_version: '0.0.0',
  session_origin: 'developer_session' as const,
  capabilities: Object.fromEntries(
    CAPABILITY_FLAGS.map((flag) => [
      flag,
      { state: 'disabled', reason: 'This adapter version does not provide it yet.' },
    ]),
  ) as DeclaredCapabilities,
};

export class ProjectLink {
  readonly #o: LinkOptions;
  readonly #project: string;
  readonly #stopping = new AbortController();
  readonly #client: CoordinatorClient;
  #running: Promise<void> = Promise.resolve();
  #sending: Promise<void> = Promise.resolve();
  /** The live connection, if there is one. */
  #live: { readonly end: (end: End) => void; readonly streams: Map<string, EventStream> } | undefined;
  #wake: () => void = () => {};

  constructor(options: LinkOptions) {
    this.#o = options;
    this.#project = options.credential.project_id;
    this.#client = new CoordinatorClient({
      transport: this.#transport({}),
      projectId: this.#project,
      principal: 'adapter',
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
  }

  start(): void {
    this.#running = this.#run().catch((error: unknown) => {
      // Only a failing local store lands here. The daemon reports its own health.
      this.#o.logger.error('link.failed', { project_id: this.#project, error_name: (error as Error).name });
    });
  }

  /** Closes the connection. Resolves once nothing uses the store any more. */
  async stop(): Promise<void> {
    this.#stopping.abort();
    this.#live?.end({ state: 'retry', error: 'stopped' });
    await this.#running;
    await this.#sending;
  }

  /** Something was queued to send. */
  wake(): void {
    this.#wake();
  }

  async #run(): Promise<void> {
    const { retryDelayMs = retryDelay, maxAttempts = MAX_ATTEMPTS } = this.#o;
    this.#set('connecting');
    for (let attempt = 1; ; attempt++) {
      const started = Date.now();
      const end = await this.#connect();
      await this.#sending;
      if (this.#stopping.signal.aborted) return;
      if (end.state !== 'retry') return this.#set(end.state, end.error);
      if (Date.now() - started >= STABLE_MS) attempt = 1;
      if (attempt >= maxAttempts) return this.#set('needs_attention', 'reconnect_limit');
      this.#set('reconnecting', end.error);
      await this.#sleep(retryDelayMs(attempt));
      if (this.#stopping.signal.aborted) return;
    }
  }

  /** One connection, from opening it until it ends. */
  async #connect(): Promise<End> {
    // An earlier open whose answer was lost is settled first, under its own request ID.
    const intent = this.#client.unresolved()[0] ?? this.#client.prepare('connection.open', CONNECTION_OPEN);
    const outcome = await this.#client.send(intent);
    if (this.#stopping.signal.aborted) return { state: 'retry', error: 'stopped' };
    if (outcome.status !== 'committed') return refusal(outcome);
    const { connection_id, connection_generation } = outcome.result;
    if (!isId('connection', connection_id) || typeof connection_generation !== 'number') {
      return { state: 'needs_attention', error: 'client_outdated' };
    }
    const connection = { connection_id, connection_generation };
    this.#o.store.markContextRefresh(this.#project);

    return new Promise<End>((resolve) => {
      const streams = new Map<string, EventStream>();
      const waiting = new Set<string>();
      const end = (reason: End) => {
        if (this.#live?.streams !== streams) return;
        this.#live = undefined;
        this.#wake = () => {};
        for (const stream of streams.values()) stream.close();
        resolve(reason);
      };
      this.#live = { end, streams };
      const sender = new Sender({
        projectId: this.#project,
        store: this.#o.store,
        logger: this.#o.logger,
        connection,
        transport: (runId) => this.#transport(headersFor(runId, connection_generation)),
      });
      let opened = false;
      let full = false;
      const report = () => {
        if (this.#live?.streams !== streams) return;
        const error = full ? 'inbox_full' : undefined;
        if (streams.size === 0) this.#set('idle', error);
        else this.#set('connected', error, connection_generation);
      };
      // Nothing is sent until every inbox is current: a restored project shows itself there first.
      const ready = () => {
        if (opened || waiting.size > 0 || this.#live?.streams !== streams) return;
        opened = true;
        report();
        this.#wake = this.#pump(sender, () => this.#live?.streams === streams, end);
        this.#wake();
      };
      const drop = (runId: string) => {
        streams.get(runId)?.close();
        streams.delete(runId);
        waiting.delete(runId);
        if (opened) report();
        else ready();
      };
      const runs = this.#o.store.runs(this.#project);
      for (const { run_id } of runs) waiting.add(run_id);
      for (const { run_id } of runs) {
        this.#follow(run_id, connection_generation, streams, {
          current: () => {
            if (waiting.delete(run_id)) ready();
          },
          drop: () => drop(run_id),
          full: () => {
            full = true;
            drop(run_id);
          },
          end,
        });
      }
      ready();
    });
  }

  /** Follows one run's inbox into the daemon's store. */
  #follow(
    runId: string,
    generation: number,
    streams: Map<string, EventStream>,
    on: { current: () => void; drop: () => void; full: () => void; end: (end: End) => void },
  ): void {
    const { daemon, store, logger } = this.#o;
    const subscription = { project_id: this.#project, run_id: runId };
    let refused = 'store_write_failed';
    const inbox: StreamStore = {
      load: () => {
        const held = store.cursor(this.#project, runId);
        if (held === undefined || held.cursor === null) return undefined;
        return {
          owner: { project_id: this.#project, principal_id: runId },
          recovery_epoch: held.recovery_epoch,
          cursor: held.cursor as Cursor,
          last_seq: held.from_snapshot ? null : held.last_seq,
          from_snapshot: held.from_snapshot,
        };
      },
      replace: (snapshot) => {
        const held = store.cursor(this.#project, runId);
        if (held !== undefined && held.recovery_epoch !== snapshot.recovery_epoch) {
          refused = 'epoch_mismatch';
          throw new Error(refused);
        }
        if (!daemon.receiveSnapshot(subscription, snapshot)) throw new Error(refused);
      },
      append: (frames) => {
        for (const frame of frames) {
          const outcome = daemon.receive(subscription, frame);
          if (outcome.action === 'stored') continue;
          if (outcome.action === 'refused') refused = outcome.reason;
          throw new Error(outcome.action);
        }
      },
      // Access ended. What was already delivered stays: it can't be recalled (rule H06).
      clear: () => {},
    };
    const ended = () => {
      store.endRun(runId);
      logger.info('run.ended', subscription);
      on.drop();
    };
    const transport = this.#transport(headersFor(runId, generation));
    const stream = new EventStream({
      transport: {
        connect: (path, handlers) => transport.connect(path, handlers),
        // The stream would retry this refusal for ever: the run is over, the credential is not.
        send: async (request) => {
          const response = await transport.send(request);
          const code = ErrorResponseSchema.safeParse(response.body).data?.error.code;
          if (code === 'run_not_active' && streams.get(runId) === stream) ended();
          return response;
        },
      },
      projectId: this.#project,
      principal: { kind: 'agent_run', id: runId },
      store: inbox,
      timeoutMs: REQUEST_TIMEOUT_MS,
      onStatus: (status) => {
        if (status.state === 'current') on.current();
      },
      // Asked only once the stream has lost its connection. The link reconnects, not the stream.
      retryDelayMs: () => {
        on.end({ state: 'retry', error: 'connection_lost' });
        return 0;
      },
    });
    streams.set(runId, stream);
    void stream.start().then(
      (status) => {
        if (streams.get(runId) !== stream || (status.state === 'stopped' && status.reason === 'closed'))
          return;
        if (isRunOver(status)) return ended();
        if (status.state === 'stopped' && status.reason === 'storage_failed') {
          if (refused === 'epoch_mismatch') {
            store.forgetConnection(this.#project);
            this.#o.onEpochMismatch();
            return on.end({ state: 'pairing_required', error: refused });
          }
          if (refused === 'inbox_full') {
            // shortcut: the run waits for the next connection, resume it when #39 empties the inbox.
            logger.warn('inbox.full', subscription);
            return on.full();
          }
          return on.end({ state: 'needs_attention', error: 'store_write_failed' });
        }
        on.end(finalEnd(status));
      },
      () => on.end({ state: 'retry', error: 'stream_failed' }),
    );
  }

  /** Returns a wake-up that sends what is queued, one pass at a time. */
  #pump(sender: Sender, live: () => boolean, end: (end: End) => void): () => void {
    let busy = false;
    let again = false;
    const pass = async () => {
      try {
        while (again && live()) {
          again = false;
          for (const entry of this.#o.store.outbox()) {
            if (!live()) return;
            if (entry.project_id === this.#project) await sender.send(entry);
          }
          // Room may have opened for waiting receipts, which wake this again.
          this.#o.daemon.sweepReceipts();
        }
      } catch (error) {
        end(
          error instanceof LinkError
            ? endFor(error.code)
            : { state: 'needs_attention', error: 'store_write_failed' },
        );
      } finally {
        busy = false;
      }
    };
    return () => {
      again = true;
      if (busy) return;
      busy = true;
      this.#sending = pass();
    };
  }

  #transport(headers: Record<string, string>): StreamTransport {
    if (this.#o.transport !== undefined) return this.#o.transport(headers);
    const { origin, credential } = this.#o.credential;
    const signal = this.#stopping.signal;
    return fetchTransport({
      baseUrl: origin,
      credentials: { kind: 'bearer', token: () => credential },
      // A redirect could carry the request elsewhere, and the coordinator never sends one.
      fetch: (url, init) =>
        fetch(url, {
          ...init,
          headers: { ...init.headers, ...headers },
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        }),
      webSocket: class extends WebSocket {
        constructor(url: string, options?: { readonly headers: Record<string, string> }) {
          super(url, { headers: { ...options?.headers, ...headers } });
        }
      } as unknown as WebSocketConstructor,
    });
  }

  #set(state: LinkState, error?: string, generation?: number): void {
    this.#o.store.setConnection(this.#project, state, new Date().toISOString(), {
      ...(error === undefined ? {} : { error }),
      ...(generation === undefined ? {} : { generation }),
    });
    this.#o.logger[error === undefined ? 'info' : 'warn']('link.state', {
      project_id: this.#project,
      state,
      ...(error === undefined ? {} : { error_code: error }),
      ...(generation === undefined ? {} : { connection_generation: generation }),
    });
  }

  #sleep(ms: number): Promise<void> {
    const { signal } = this.#stopping;
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener('abort', done);
    });
  }
}

function headersFor(runId: string | undefined, generation: number): Record<string, string> {
  return runId === undefined
    ? {}
    : { [RUN_HEADER]: runId, [CONNECTION_GENERATION_HEADER]: String(generation) };
}

/** The coordinator ended this run or never gave it to this credential. The connection is fine. */
function isRunOver(status: StreamStatus): boolean {
  return (
    status.state === 'stopped' && (status.code === 'run_not_active' || status.code === 'identity_mismatch')
  );
}

/** What a refusal means for the connection. No code: no readable answer came. */
function endFor(code: ErrorCode | undefined): End {
  if (code === undefined) return { state: 'retry', error: 'no_answer' };
  if (PAIR_AGAIN.has(code)) return { state: 'pairing_required', error: code };
  // Another daemon took over. Taking the connection back would only start a fight (stress D06).
  if (code === 'connection_fenced' || code === 'unsupported_protocol_version') {
    return { state: 'needs_attention', error: code };
  }
  return { state: 'retry', error: code };
}

function refusal(outcome: Exclude<CommandOutcome, { status: 'committed' }>): End {
  const code = 'error' in outcome ? outcome.error?.code : undefined;
  if (code === 'unrecognised') return { state: 'needs_attention', error: 'client_outdated' };
  if (outcome.status === 'rejected' && code !== undefined && !LINK_CODES.has(code) && !PAIR_AGAIN.has(code)) {
    return { state: 'needs_attention', error: code };
  }
  return endFor(code);
}

function finalEnd(status: StreamStatus): End {
  if (status.state === 'access_removed') {
    return { state: 'pairing_required', error: status.code ?? 'revoked' };
  }
  const reason = 'reason' in status ? status.reason : 'stream_failed';
  return { state: 'needs_attention', error: reason === 'fenced' ? 'connection_fenced' : reason };
}

/** 1 second doubling to 5 minutes, each cut by up to half so that adapters do not return together. */
function retryDelay(attempt: number): number {
  return Math.min(LONGEST_DELAY_MS, 1000 * 2 ** (attempt - 1)) * (1 - Math.random() / 2);
}
