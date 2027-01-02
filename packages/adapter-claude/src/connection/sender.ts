// Sends outbox entries, each under one request ID for good (rules H04, H05; stress C01, C06).
//
// `CoordinatorClient` has the same rules but keeps a sent command only in memory. Here the window
// an entry is first sent under is on disk before the send, so they also hold across a restart:
//   - A lost answer is settled by reading the receipt for the original request ID.
//   - It is sent again only if the coordinator holds no outcome and that window is still open.
//   - Otherwise it becomes `needs_reconciliation` and is never sent again.
import {
  CommandResponseSchema,
  CommandWindowSchema,
  ErrorResponseSchema,
  isId,
  PROTOCOL_VERSION,
  ReceiptStatusSchema,
  type CommandWindow,
  type ErrorCode,
} from '@consort/protocol';
import type { Transport, TransportRequest, TransportResponse } from '@consort/client';

import type { Logger } from '../log/log.js';
import type { LocalStore, OutboxEntry } from '../store/store.js';

/** Time a request may take. A window that closes sooner is not used. */
export const REQUEST_TIMEOUT_MS = 15_000;

/** The entry stays queued, and the connection has to be made again or given up. */
export class LinkError extends Error {
  /** `code` is undefined when no readable answer came. */
  constructor(readonly code: ErrorCode | undefined) {
    super(code ?? 'no answer');
  }
}

/**
 * Refusals about the connection or the coordinator, not about the entry. `not_authorized` is not
 * one: the coordinator also answers it for a single command, such as detaching another run.
 */
export const LINK_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'unauthenticated',
  'credential_revoked',
  'account_deleting',
  'not_a_member',
  'project_not_found',
  'connection_fenced',
  'unsupported_protocol_version',
  'project_unavailable',
  'internal_error',
  'limit_exceeded',
  'outcome_unknown',
]);

export interface SenderOptions {
  readonly projectId: string;
  readonly store: LocalStore;
  readonly logger: Logger;
  readonly connection: { readonly connection_id: string; readonly connection_generation: number };
  /** Authenticates as the named run, or as the adapter itself. */
  readonly transport: (runId?: string) => Transport;
}

interface Queued {
  readonly type: string;
  readonly payload: unknown;
  readonly expected_versions?: unknown;
  readonly agent?: { readonly run_id: string; readonly context_generation: number };
}

export class Sender {
  readonly #o: SenderOptions;
  /** One window per principal: the adapter, and each run. */
  readonly #windows = new Map<string | undefined, CommandWindow>();
  /** Commands this coordinator does not accept yet. They wait for a later connection. */
  readonly #unavailable = new Set<string>();

  constructor(options: SenderOptions) {
    this.#o = options;
  }

  /** Sends the entry, or settles an earlier send. Throws LinkError if the connection is at fault. */
  async send(entry: OutboxEntry): Promise<void> {
    const { store, projectId } = this.#o;
    const id = entry.request_id;
    const command = entry.payload as Queued;
    if (this.#unavailable.has(command.type)) return;
    const runId = command.agent?.run_id;
    const run = store.runs(projectId).find((r) => r.run_id === runId);
    // An ended run may send nothing, and its receipts can no longer be read.
    if (runId !== undefined && run === undefined) return this.#refused(entry, { code: 'run_not_active' });

    const earlier = entry.command_window;
    if (earlier !== null) {
      if (await this.#settled(entry, runId)) return;
      if (!usable(earlier)) return store.holdOutbox(id, 'needs_reconciliation');
    }
    const window = earlier ?? (await this.#window(runId));
    store.markSending(id, window);
    const response = await this.#request(runId, {
      method: 'POST',
      path: `/v1/projects/${projectId}/commands`,
      body: JSON.stringify({
        protocol_version: PROTOCOL_VERSION,
        project_id: projectId,
        request_id: id,
        command_window_id: window.command_window_id,
        recovery_epoch: window.recovery_epoch,
        type: command.type,
        payload: command.payload,
        expected_versions: command.expected_versions ?? {},
        // The connection is the current one; the context is the one it was queued under.
        ...(command.agent === undefined
          ? {}
          : { agent: { ...this.#o.connection, ...command.agent, checkout_id: run?.checkout_id } }),
      }),
    });
    const answer = CommandResponseSchema.safeParse(response.body).data;
    if (answer === undefined) throw new LinkError(undefined);
    if (answer.ok) {
      if (answer.request_id !== id) throw new LinkError(undefined);
      return this.#committed(entry, answer.result);
    }
    if (LINK_CODES.has(answer.error.code)) throw new LinkError(answer.error.code);
    if (earlier === null) return this.#refused(entry, answer.error);
    // The first send may still have been applied. Only a recorded outcome settles it.
    if (!(await this.#settled(entry, runId))) store.holdOutbox(id, 'needs_reconciliation');
  }

  /** Reads the entry's receipt. False if the coordinator holds no outcome. */
  async #settled(entry: OutboxEntry, runId: string | undefined): Promise<boolean> {
    const response = await this.#request(runId, {
      method: 'GET',
      path: `/v1/projects/${this.#o.projectId}/commands/${entry.request_id}`,
    });
    const receipt = ReceiptStatusSchema.safeParse(response.body).data;
    if (receipt === undefined) {
      const error = ErrorResponseSchema.safeParse(response.body).data?.error;
      if (error === undefined || LINK_CODES.has(error.code)) throw new LinkError(error?.code);
      this.#refused(entry, error);
      return true;
    }
    if (receipt.request_id !== entry.request_id) throw new LinkError(undefined);
    if (receipt.status === 'committed') this.#committed(entry, receipt.result);
    if (receipt.status === 'rejected') this.#refused({ ...entry, command_window: null }, receipt.error);
    return receipt.status !== 'unknown';
  }

  #committed(entry: OutboxEntry, result: Readonly<Record<string, unknown>>): void {
    const { type, agent } = entry.payload as Queued;
    // The coordinator accepts the run's later commands only from its new checkout.
    if (type === 'run.update_checkout' && agent !== undefined && isId('checkout', result['checkout_id'])) {
      this.#o.store.setCheckout(agent.run_id, result['checkout_id']);
    }
    this.#o.store.removeOutbox(entry.request_id);
  }

  /** The entry itself was refused. `command_window` is set if an earlier send may have applied. */
  #refused(
    entry: OutboxEntry,
    error: { readonly code: ErrorCode; readonly field?: string | undefined },
  ): void {
    const { code, field } = error;
    const { store, projectId, logger } = this.#o;
    const { type, agent } = entry.payload as Queued;
    logger.warn('outbox.refused', {
      project_id: projectId,
      request_id: entry.request_id,
      command_type: type,
      error_code: code,
    });
    if (code === 'run_not_active' && agent !== undefined) store.endRun(agent.run_id);
    if (entry.command_window !== null) return store.holdOutbox(entry.request_id, 'needs_reconciliation');
    // It was true of an earlier context, or of a bundle revised since. #59 submits it as history,
    // never as current.
    if (
      code === 'stale_context_generation' ||
      (code === 'stale_version' && type === 'delivery.observe') ||
      (code === 'identity_mismatch' && field === 'agent.context_generation')
    ) {
      return store.holdOutbox(entry.request_id, 'stale_context');
    }
    switch (code) {
      case 'command_unavailable':
        this.#unavailable.add(type);
        return store.markUnsent(entry.request_id);
      case 'command_window_invalid':
      case 'recovery_epoch_mismatch':
        this.#windows.delete(agent?.run_id);
        return store.holdOutbox(entry.request_id, 'needs_reconciliation');
      default:
        return store.removeOutbox(entry.request_id);
    }
  }

  async #window(runId: string | undefined): Promise<CommandWindow> {
    const held = this.#windows.get(runId);
    if (held !== undefined && usable(held)) return held;
    const response = await this.#request(runId, {
      method: 'POST',
      path: `/v1/projects/${this.#o.projectId}/command-windows`,
    });
    const window = CommandWindowSchema.safeParse(response.body).data;
    if (window === undefined) {
      throw new LinkError(ErrorResponseSchema.safeParse(response.body).data?.error.code);
    }
    this.#windows.set(runId, window);
    return window;
  }

  async #request(runId: string | undefined, request: TransportRequest): Promise<TransportResponse> {
    try {
      return await this.#o.transport(runId).send(request);
    } catch {
      throw new LinkError(undefined);
    }
  }
}

function usable(window: CommandWindow): boolean {
  return Date.now() + REQUEST_TIMEOUT_MS < Date.parse(window.expires_at);
}
