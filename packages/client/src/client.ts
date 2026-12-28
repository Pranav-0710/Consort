// The command side of the coordinator client (#27; rules H04, H05; invariant 5; stress C01,
// C02, C06).
//
// One user intent is one request ID, created by `prepare` and never replaced. The first send
// freezes the command (window, epoch and payload) as exact bytes; every later send of that
// intent repeats those bytes or sends nothing at all. Nothing is retried automatically: a send
// happens only when the caller asks.
//
// A send whose answer is lost has an unknown outcome. Sending that intent again first reads its
// receipt by the original request ID, and resends only if the coordinator holds no outcome and
// the original window is still valid. While any outcome is unknown, no new intent can be prepared.
//
// Near the end of the window it is too late to resend, but the original send may still arrive
// and commit (#111). The outcome then stays unknown until the window has ended by the device
// clock plus `clockMarginMs`, and the receipt is read once more after that. Only then is the
// intent final, and the caller must reconcile current state before preparing a new one.
import {
  formatId,
  PROTOCOL_VERSION,
  validateCommand,
  type AgentIdentity,
  type CommandPayload,
  type CommandType,
  type CommandWindow,
  type ExpectedVersions,
  type PrincipalKind,
  type ProtocolError,
} from '@consort/protocol';

import {
  readCommandResponse,
  readError,
  readReceipt,
  readWindow,
  type UnrecognisedRefusal,
} from './responses.js';
import { randomBytes, timeout } from './runtime.js';
import type { Transport, TransportResponse } from './transport.js';

/** What is known about an intent after the client last heard from the coordinator. */
export type CommandOutcome =
  /** Applied once. `replayed` marks the retained outcome of an earlier identical send. */
  | {
      readonly status: 'committed';
      readonly request_id: string;
      /** Sequence numbers of the events the command wrote, in order. */
      readonly events: readonly number[];
      readonly result: Record<string, unknown>;
      readonly replayed: boolean;
    }
  /** Refused. Final for this request ID: reconcile, then prepare a new intent to try again. */
  | {
      readonly status: 'rejected';
      readonly request_id: string;
      /** `unrecognised` when the coordinator is newer than this client: reload to update. */
      readonly error: ProtocolError | UnrecognisedRefusal;
      /** False when the client refused it locally and nothing reached the coordinator. */
      readonly sent: boolean;
    }
  /** The request ID was already used with different content (stress C02). Never retried. */
  | { readonly status: 'conflict'; readonly request_id: string; readonly error: ProtocolError }
  /**
   * The window expired or the project's recovery epoch changed (stress C06). The command is
   * never replayed: reconcile current state, then prepare a new intent if it is still wanted.
   */
  | {
      readonly status: 'reconcile_required';
      readonly request_id: string;
      readonly reason: 'window_invalid' | 'epoch_mismatch' | 'window_expired';
      readonly error?: ProtocolError;
    }
  /**
   * It may or may not have applied (stress C01). Send again to query it by its request ID.
   * `client_outdated`: the coordinator answered in a newer form than this client reads, so a
   * reload is needed to find out.
   */
  | {
      readonly status: 'outcome_unknown';
      readonly request_id: string;
      readonly reason:
        | 'timeout'
        | 'network'
        | 'unreadable_response'
        | 'coordinator_unsure'
        | 'receipt_unavailable'
        | 'client_outdated'
        /**
         * Too late to resend, but the original send could still commit. Send again after
         * `settles_at` (device clock) to read the receipt once the window has ended.
         */
        | 'window_closing';
      /** `window_closing` only: when the outcome can be settled. */
      readonly settles_at?: string;
    }
  /** Nothing was sent, because no command window could be obtained. Safe to send again. */
  | { readonly status: 'not_sent'; readonly request_id: string; readonly error?: ProtocolError };

export type CommandStatus = CommandOutcome['status'];

const FINAL: ReadonlySet<CommandStatus> = new Set([
  'committed',
  'rejected',
  'conflict',
  'reconcile_required',
]);

/** One user intent. Its request ID never changes. */
export interface Intent<T extends CommandType = CommandType> {
  readonly request_id: string;
  readonly type: T;
  /** `prepared` until first sent; then the status of its latest outcome. */
  readonly state: 'prepared' | 'sending' | CommandStatus;
  readonly outcome: CommandOutcome | undefined;
}

/** Thrown by `prepare` while an earlier intent's outcome is still unknown. */
export class OutcomeUnknownError extends Error {
  constructor(readonly requestIds: readonly string[]) {
    super(`Resolve the unknown outcome of ${requestIds.join(', ')} before preparing a new command.`);
    this.name = 'OutcomeUnknownError';
  }
}

export interface ClientOptions {
  readonly transport: Transport;
  readonly projectId: string;
  /** The kind of credential the transport authenticates with. */
  readonly principal: PrincipalKind;
  /** Agent runs only: the identity chain, read once when each intent is prepared. */
  readonly agentIdentity?: () => AgentIdentity;
  /** How long to wait for any one response. Default 15 seconds. */
  readonly timeoutMs?: number;
  /**
   * How far the device clock may run ahead of the coordinator's without an unknown outcome
   * becoming final too early. Default 5 minutes. See the README for the limit.
   */
  readonly clockMarginMs?: number;
  /** Clock in milliseconds. Default `Date.now`. */
  readonly now?: () => number;
  /** Request ID factory. Default: 26 random letters and digits. */
  readonly newRequestId?: () => string;
}

interface IntentRecord {
  readonly handle: IntentHandle;
  readonly request_id: string;
  readonly type: CommandType;
  readonly payload: unknown;
  readonly expected: ExpectedVersions;
  readonly agent: AgentIdentity | undefined;
  state: Intent['state'];
  outcome: CommandOutcome | undefined;
  /** Set by the first send, never changed afterwards. */
  window: CommandWindow | undefined;
  /** The exact command text, frozen by the first send. */
  body: string | undefined;
}

class IntentHandle<T extends CommandType = CommandType> implements Intent<T> {
  readonly #record: () => IntentRecord;
  constructor(
    readonly request_id: string,
    readonly type: T,
    record: () => IntentRecord,
  ) {
    this.#record = record;
  }
  get state() {
    return this.#record().state;
  }
  get outcome() {
    return this.#record().outcome;
  }
}

const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** A fresh request ID: 26 unbiased random letters and digits (about 154 bits). */
export function newRequestId(): string {
  let body = '';
  while (body.length < 26) {
    for (const byte of randomBytes(32)) {
      // 248 = 4 * 62: discard the top bytes so every character is equally likely.
      if (byte < 248 && body.length < 26) body += BASE62[byte % 62];
    }
  }
  return formatId('request', body);
}

export class CoordinatorClient {
  readonly #transport: Transport;
  readonly #projectId: string;
  readonly #principal: PrincipalKind;
  readonly #agentIdentity: (() => AgentIdentity) | undefined;
  readonly #timeoutMs: number;
  readonly #clockMarginMs: number;
  readonly #now: () => number;
  readonly #newRequestId: () => string;
  readonly #records = new Map<string, IntentRecord>();
  #window: CommandWindow | undefined;

  constructor(options: ClientOptions) {
    this.#transport = options.transport;
    this.#projectId = options.projectId;
    this.#principal = options.principal;
    this.#agentIdentity = options.agentIdentity;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
    this.#clockMarginMs = options.clockMarginMs ?? 5 * 60_000;
    this.#now = options.now ?? Date.now;
    this.#newRequestId = options.newRequestId ?? newRequestId;
  }

  /**
   * Intents whose outcome is unknown, including one being settled right now. They must be sent
   * (queried) again before anything new is prepared or sent.
   */
  unresolved(): Intent[] {
    return [...this.#records.values()]
      .filter((r) => r.outcome?.status === 'outcome_unknown')
      .map((r) => r.handle);
  }

  /**
   * Records one user intent and gives it its request ID. Nothing is sent yet. Throws
   * `OutcomeUnknownError` while any earlier intent's outcome is unknown.
   */
  prepare<T extends CommandType>(
    type: T,
    payload: CommandPayload<T>,
    expected: ExpectedVersions = {},
  ): Intent<T> {
    const unresolved = this.unresolved();
    if (unresolved.length > 0) throw new OutcomeUnknownError(unresolved.map((i) => i.request_id));

    let agent: AgentIdentity | undefined;
    if (this.#principal === 'agent_run') {
      if (this.#agentIdentity === undefined) throw new Error('agent_run clients need agentIdentity');
      agent = this.#agentIdentity();
    }

    const request_id = this.#newRequestId();
    if (this.#records.has(request_id)) throw new Error('request ID factory returned a duplicate');
    const handle = new IntentHandle(request_id, type, () => record);
    const record: IntentRecord = {
      handle,
      request_id,
      type,
      payload,
      expected,
      agent,
      state: 'prepared',
      outcome: undefined,
      window: undefined,
      body: undefined,
    };
    this.#records.set(request_id, record);
    return handle;
  }

  /**
   * Sends the intent, or settles it if an earlier send's outcome is unknown. A final outcome is
   * returned again without contacting the coordinator.
   */
  async send(intent: Intent): Promise<CommandOutcome> {
    const record = this.#own(intent);
    if (record.state === 'sending') throw new Error(`${record.request_id} is already being sent`);
    if (record.outcome !== undefined && FINAL.has(record.outcome.status)) return record.outcome;
    // An intent prepared earlier is new work too: it waits like one prepared now would.
    if (record.body === undefined) {
      const unresolved = this.unresolved();
      if (unresolved.length > 0) throw new OutcomeUnknownError(unresolved.map((i) => i.request_id));
    }

    record.state = 'sending';
    let outcome: CommandOutcome;
    try {
      outcome = record.body === undefined ? await this.#firstSend(record) : await this.#settle(record);
    } catch (error) {
      // Only a bug can land here; keep what was known rather than claiming anything new.
      record.state = record.outcome?.status ?? 'prepared';
      throw error;
    }
    record.outcome = outcome;
    record.state = outcome.status;
    return outcome;
  }

  /**
   * Reads the receipt of an intent that was sent, without ever resending it. An intent never
   * sent, or already final, is returned as it stands.
   */
  async query(intent: Intent): Promise<CommandOutcome | undefined> {
    const record = this.#own(intent);
    if (record.body === undefined || record.state === 'sending') return record.outcome;
    if (record.outcome !== undefined && FINAL.has(record.outcome.status)) return record.outcome;
    const fromReceipt = await this.#fromReceipt(record);
    if (fromReceipt !== 'unknown' && fromReceipt !== undefined) {
      record.outcome = fromReceipt;
      record.state = fromReceipt.status;
    }
    return record.outcome;
  }

  #own(intent: Intent): IntentRecord {
    const record = this.#records.get(intent.request_id);
    if (record === undefined || record.handle !== intent) throw new Error('intent belongs to another client');
    return record;
  }

  async #firstSend(record: IntentRecord): Promise<CommandOutcome> {
    const window = await this.#currentWindow();
    if (window === undefined || 'code' in window) {
      return { status: 'not_sent', request_id: record.request_id, ...(window ? { error: window } : {}) };
    }

    const envelope = {
      protocol_version: { major: PROTOCOL_VERSION.major, minor: PROTOCOL_VERSION.minor },
      project_id: this.#projectId,
      request_id: record.request_id,
      command_window_id: window.command_window_id,
      recovery_epoch: window.recovery_epoch,
      type: record.type,
      payload: record.payload,
      expected_versions: record.expected,
      ...(record.agent === undefined ? {} : { agent: record.agent }),
    };
    const validated = validateCommand(envelope, { principal: this.#principal });
    if (!validated.ok) {
      return { status: 'rejected', request_id: record.request_id, error: validated.error, sent: false };
    }

    record.window = window;
    record.body = JSON.stringify(envelope);
    const outcome = await this.#post(record);
    // A refusal this client cannot read may not be final: ask what the coordinator recorded.
    if (outcome.status === 'rejected' && outcome.error.code === 'unrecognised') {
      return this.#confirm(record, {
        status: 'outcome_unknown',
        request_id: record.request_id,
        reason: 'client_outdated',
      });
    }
    return outcome;
  }

  /** An earlier send's outcome is unknown: ask by request ID, and resend only if safe. */
  async #settle(record: IntentRecord): Promise<CommandOutcome> {
    // Read the clock before the receipt, so a receipt read as final began after the deadline.
    const startedAt = this.#now();
    const fromReceipt = await this.#fromReceipt(record);
    if (fromReceipt === undefined) {
      return { status: 'outcome_unknown', request_id: record.request_id, reason: 'receipt_unavailable' };
    }
    if (fromReceipt !== 'unknown') return fromReceipt;

    // No outcome is held. Resending is safe only under the original window, and only if the
    // request can arrive before that window closes; otherwise never replay.
    const window = record.window;
    if (window === undefined) {
      return { status: 'reconcile_required', request_id: record.request_id, reason: 'window_expired' };
    }
    const expiresAt = Date.parse(window.expires_at);
    if (this.#now() + this.#timeoutMs >= expiresAt) {
      // An earlier send may still arrive and commit until the window ends. Final only once a
      // receipt read that began after the end, with a margin for a fast device clock, says
      // nothing was applied.
      const settlesAt = expiresAt + this.#clockMarginMs;
      if (startedAt < settlesAt) {
        return {
          status: 'outcome_unknown',
          request_id: record.request_id,
          reason: 'window_closing',
          settles_at: new Date(settlesAt).toISOString(),
        };
      }
      return { status: 'reconcile_required', request_id: record.request_id, reason: 'window_expired' };
    }
    const outcome = await this.#post(record);
    // A refused resend settles the earlier send only if the coordinator recorded the refusal
    // against this request ID: then the earlier send, arriving late, meets the same refusal.
    // Many refusals are never recorded (sign-in, limits, an unavailable project), and a
    // recording can fail, so the receipt decides, not the code.
    if (outcome.status === 'rejected') {
      return this.#confirm(record, {
        status: 'outcome_unknown',
        request_id: record.request_id,
        reason: outcome.error.code === 'unrecognised' ? 'client_outdated' : 'coordinator_unsure',
      });
    }
    return outcome;
  }

  /** The recorded outcome after a refusal, or `unsettled` when the coordinator holds none. */
  async #confirm(
    record: IntentRecord,
    unsettled: Extract<CommandOutcome, { status: 'outcome_unknown' }>,
  ): Promise<CommandOutcome> {
    const fromReceipt = await this.#fromReceipt(record);
    return fromReceipt === undefined || fromReceipt === 'unknown' ? unsettled : fromReceipt;
  }

  /** The receipt's outcome, `'unknown'` when none is held, or undefined if it could not be read. */
  async #fromReceipt(record: IntentRecord): Promise<CommandOutcome | 'unknown' | undefined> {
    const response = await this.#request({
      method: 'GET',
      path: `${this.#projectPath()}/commands/${record.request_id}`,
    });
    if (typeof response === 'string') return undefined;
    const receipt = readReceipt(response, record.request_id);
    if (receipt === undefined) return undefined;
    switch (receipt.status) {
      case 'newer':
        return { status: 'outcome_unknown', request_id: record.request_id, reason: 'client_outdated' };
      case 'rejected_unrecognised':
        return { status: 'rejected', request_id: record.request_id, error: receipt.error, sent: true };
      case 'unknown':
        return 'unknown';
      case 'committed':
        return {
          status: 'committed',
          request_id: record.request_id,
          events: receipt.events,
          result: receipt.result,
          replayed: true,
        };
      case 'rejected': {
        const error = readError({ ok: false, error: receipt.error });
        return error === undefined ? undefined : this.#fromError(record.request_id, error);
      }
    }
  }

  async #post(record: IntentRecord): Promise<CommandOutcome> {
    const request_id = record.request_id;
    const response = await this.#request({
      method: 'POST',
      path: `${this.#projectPath()}/commands`,
      ...(record.body === undefined ? {} : { body: record.body }),
    });
    if (response === 'timeout') return { status: 'outcome_unknown', request_id, reason: 'timeout' };
    if (response === 'network') return { status: 'outcome_unknown', request_id, reason: 'network' };

    const answer = readCommandResponse(response, request_id);
    if (answer.ok === 'unreadable') {
      return {
        status: 'outcome_unknown',
        request_id,
        reason: answer.newer ? 'client_outdated' : 'unreadable_response',
      };
    }
    if (answer.ok) {
      return {
        status: 'committed',
        request_id,
        events: answer.events.map((e) => e.seq),
        result: answer.result,
        replayed: answer.replayed,
      };
    }
    if (answer.error.code === 'unrecognised')
      return { status: 'rejected', request_id, error: answer.error, sent: true };
    return this.#fromError(request_id, answer.error);
  }

  #fromError(request_id: string, error: ProtocolError): CommandOutcome {
    switch (error.code) {
      case 'outcome_unknown':
        return { status: 'outcome_unknown', request_id, reason: 'coordinator_unsure' };
      case 'request_id_conflict':
        return { status: 'conflict', request_id, error };
      case 'command_window_invalid':
        this.#window = undefined;
        return { status: 'reconcile_required', request_id, reason: 'window_invalid', error };
      case 'recovery_epoch_mismatch':
        this.#window = undefined;
        return { status: 'reconcile_required', request_id, reason: 'epoch_mismatch', error };
      default:
        return { status: 'rejected', request_id, error, sent: true };
    }
  }

  /** A window with enough time left for a send to arrive, issuing a new one if needed. */
  async #currentWindow(): Promise<CommandWindow | ProtocolError | undefined> {
    const cached = this.#window;
    if (cached !== undefined && this.#now() + this.#timeoutMs < Date.parse(cached.expires_at)) return cached;
    this.#window = undefined;
    const response = await this.#request({ method: 'POST', path: `${this.#projectPath()}/command-windows` });
    if (typeof response === 'string') return undefined;
    const window = readWindow(response);
    if (window !== undefined && !('code' in window)) this.#window = window;
    return window;
  }

  #projectPath(): string {
    return `/v1/projects/${this.#projectId}`;
  }

  /** One request, bounded by the timeout. A late answer after the timeout is ignored. */
  async #request(
    request: Parameters<Transport['send']>[0],
  ): Promise<TransportResponse | 'timeout' | 'network'> {
    const timer = timeout(this.#timeoutMs, () => 'timeout' as const);
    try {
      return await Promise.race([
        this.#transport.send(request).catch(() => 'network' as const),
        timer.promise,
      ]);
    } finally {
      timer.cancel();
    }
  }
}
