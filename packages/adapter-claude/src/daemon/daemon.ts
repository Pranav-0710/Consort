// The adapter daemon: the one local process that talks to the coordinator (issue #14).
//
// Everything it receives is stored before it is acknowledged, and everything it must send is
// stored before it is sent, so a crash loses nothing that was confirmed either way:
//   1. An inbox frame arrives on a run's subscription.
//   2. Its position is checked against the stored cursor (protocol gap.ts).
//   3. The item and the new cursor are written in one transaction, with an `adapter_received`
//      report queued beside them.
//   4. Only then is the cursor acknowledged to the coordinator.
// If the process dies before step 3 commits, the cursor never moved, the coordinator never got
// an acknowledgement, and it sends the item again (stress C05). If the store cannot be written,
// the daemon stops acknowledging and reporting receipt, and says so (stress H02).
//
// The coordinator connection itself arrives in #28; until then the link is a port, and tests
// drive it with a fake.
//
// An outbox payload is what #28 will wrap in a command envelope: `{ type, payload }`, where
// `payload` is exactly the command's protocol payload. A command the daemon sends on a run's
// behalf also carries `agent: { run_id, context_generation }`, fixed when it is queued, because
// the generation it was observed under must not change if the run moves on before it is sent.
//
// Nothing credential-shaped is written to the outbox (#97, rule H12). The coordinator refuses
// such a command with `secret_detected` (#26), but an outbox entry is on disk and retried until
// then, so the daemon runs the same check first and refuses the entry before it is stored. The
// coordinator's check stays the authoritative one; this one only keeps the value off this disk.
import {
  canonicalJson,
  checkSequence,
  findSecret,
  formatId,
  InboxFrameSchema,
  isId,
  normalizeText,
  type CommandPayload,
  type SecretKind,
} from '@consort/protocol';

import { createLogger, type Logger } from '../log/log.js';
import type { LocalStore, NewOutboxEntry } from '../store/store.js';

/** The coordinator side, as #28 will provide it. */
export interface CoordinatorLink {
  /** Confirms the client durably stored everything up to `cursor` on this run's subscription. */
  acknowledge(subscription: Subscription, cursor: string): void;
}

/** No coordinator connection: nothing is acknowledged. The daemon's default until #28. */
export const NO_LINK: CoordinatorLink = { acknowledge: () => {} };

export interface Subscription {
  readonly project_id: string;
  readonly run_id: string;
}

export type ReceiveOutcome =
  /** Stored (or already stored) and acknowledged. */
  | { readonly action: 'stored'; readonly duplicate: boolean }
  /** Earlier positions are missing: fetch them first (#28). Nothing was stored. */
  | { readonly action: 'fetch_gap'; readonly after_seq: number; readonly before_seq: number }
  /** The stream disagrees with what was stored, or the project was restored: take a snapshot. */
  | { readonly action: 'resync' }
  /** Not stored and not acknowledged, so the coordinator will send it again. */
  | { readonly action: 'refused'; readonly reason: 'malformed' | 'wrong_subscription' | 'inbox_full' }
  /** The store cannot be written. Nothing is acknowledged until the daemon restarts. */
  | { readonly action: 'recovery_needed' };

export type Health = 'ok' | 'recovery_needed';

export interface DaemonStatus {
  readonly health: Health;
  readonly connections: readonly {
    readonly project_id: string;
    readonly state: string;
    readonly connection_generation: number | null;
    readonly last_error: string | null;
  }[];
  readonly cursors: readonly {
    readonly project_id: string;
    readonly run_id: string;
    readonly recovery_epoch: string;
    readonly last_seq: number;
  }[];
  readonly queues: {
    readonly inbox: number;
    readonly outbox_commands: number;
    readonly outbox_reports: number;
    /** Stored items whose `adapter_received` report is waiting for outbox room. */
    readonly receipts_waiting: number;
  };
  /**
   * The most recent problem since the daemon started, as a short code, or null. Either a store
   * failure (`store_write_failed`, with health `recovery_needed`) or a queue entry refused for
   * holding a credential (`secret_detected (<kind> at <field>)`, with health still `ok`). A
   * refusal never replaces a store failure: once health is `recovery_needed`, nothing more is
   * queued or checked. It is not cleared by later successful calls.
   */
  readonly last_error: string | null;
}

export type QueueResult =
  | { readonly ok: true; readonly request_id: string; readonly queued: boolean }
  | {
      readonly ok: false;
      readonly reason: 'outbox_full' | 'invalid_request' | 'request_id_conflict' | 'recovery_needed';
    }
  /**
   * Text in the payload looks like a credential, so nothing was stored and the request ID is
   * still free. `field` is the dotted path, rooted at `command` or `report`; nothing here holds
   * any part of the matched text.
   */
  | {
      readonly ok: false;
      readonly reason: 'secret_detected';
      readonly kind: SecretKind;
      readonly field: string;
    };

/** A field path that is safe to show in `consort status`: dotted identifiers only. */
const PLAIN_FIELD = /^[A-Za-z0-9_.]{1,128}$/;

/** Receipt reports moved from waiting into the outbox per call, so one pass stays short. */
const RECEIPT_SWEEP = 50;

export class Daemon {
  readonly #store: LocalStore;
  readonly #link: CoordinatorLink;
  readonly #now: () => Date;
  readonly #logger: Logger;
  #health: Health = 'ok';
  #lastError: string | null = null;

  constructor(
    store: LocalStore,
    options: { link?: CoordinatorLink; now?: () => Date; logger?: Logger } = {},
  ) {
    this.#store = store;
    this.#link = options.link ?? NO_LINK;
    this.#now = options.now ?? (() => new Date());
    this.#logger = options.logger ?? createLogger();
  }

  get health(): Health {
    return this.#health;
  }

  /** Handles one frame from a run's inbox subscription. Never throws. */
  receive(subscription: Subscription, raw: unknown): ReceiveOutcome {
    if (this.#health === 'recovery_needed') return { action: 'recovery_needed' };
    const parsed = InboxFrameSchema.safeParse(raw);
    if (!parsed.success) return { action: 'refused', reason: 'malformed' };
    const frame = parsed.data;
    if (frame.item.run_id !== subscription.run_id || frame.item.project_id !== subscription.project_id) {
      return { action: 'refused', reason: 'wrong_subscription' };
    }
    let outcome: ReceiveOutcome;
    let ackCursor: string | null;
    try {
      const stored = this.#store.cursor(subscription.project_id, subscription.run_id);
      const decision = checkSequence(
        {
          recovery_epoch: stored?.recovery_epoch ?? frame.recovery_epoch,
          last_seq: stored?.last_seq ?? 0,
          from_snapshot: stored?.from_snapshot ?? false,
        },
        { recovery_epoch: frame.recovery_epoch, prev_seq: frame.prev_seq, seq: frame.seq },
      );
      if (decision.action === 'fetch_gap' || decision.action === 'resync') return decision;
      if (decision.action === 'duplicate') {
        // A position already stored. If it carries an item that was never stored, the stream
        // disagrees with what this daemon holds, and only a snapshot can settle it.
        if (!this.#store.hasItem(frame.item.item_id)) return { action: 'resync' };
        outcome = { action: 'stored', duplicate: true };
        // Acknowledge where the subscription actually is, never an older position.
        ackCursor = stored?.cursor ?? null;
      } else {
        const now = this.#now().toISOString();
        const result = this.#store.persistFrame(
          {
            project_id: subscription.project_id,
            run_id: subscription.run_id,
            recovery_epoch: frame.recovery_epoch,
            seq: frame.seq,
            cursor: frame.cursor,
            item: { item_id: frame.item.item_id, type: frame.item.type },
          },
          frame.item,
          now,
          (generation) => this.#receivedReport(frame.item.item_id, subscription, generation),
        );
        if (!result.ok) return { action: 'refused', reason: result.reason };
        outcome = { action: 'stored', duplicate: !result.stored };
        ackCursor = frame.cursor;
        this.#sweepReceipts();
      }
    } catch (error) {
      this.#fail(error);
      return { action: 'recovery_needed' };
    }
    // Only now is the position on disk, so only now may the coordinator stop resending it.
    if (ackCursor !== null) {
      try {
        this.#link.acknowledge(subscription, ackCursor);
      } catch {
        // The item is stored; the link (#28) resends the acknowledgement when it reconnects.
      }
    }
    return outcome;
  }

  /**
   * Moves waiting receipt reports into the outbox while there is room. Called after each stored
   * item, and by the coordinator link (#28) whenever the outbox drains. Never throws.
   */
  sweepReceipts(): void {
    if (this.#health === 'recovery_needed') return;
    try {
      this.#sweepReceipts();
    } catch (error) {
      this.#fail(error);
    }
  }

  /**
   * Queues a command to send to the coordinator. Its request ID is fixed from now on, so a
   * restart resends the same request and the coordinator replays its retained outcome (#11).
   */
  queueCommand(projectId: string, requestId: string, payload: unknown): QueueResult {
    return this.#queue({ request_id: requestId, project_id: projectId, kind: 'command', payload });
  }

  /** Queues an optional report. A full outbox refuses it visibly, and never drops a command. */
  queueReport(
    projectId: string,
    payload: unknown,
    requestId = formatId('request', randomBody()),
  ): QueueResult {
    return this.#queue({ request_id: requestId, project_id: projectId, kind: 'report', payload });
  }

  /** What `consort status` prints: states, positions and counts, never credentials or contents. */
  status(): DaemonStatus {
    try {
      return {
        health: this.#health,
        connections: this.#store
          .connections()
          .map(({ project_id, state, connection_generation, last_error }) => ({
            project_id,
            state,
            connection_generation,
            last_error,
          })),
        cursors: this.#store.cursors().map(({ project_id, run_id, recovery_epoch, last_seq }) => ({
          project_id,
          run_id,
          recovery_epoch,
          last_seq,
        })),
        queues: this.#store.depths(),
        last_error: this.#lastError,
      };
    } catch (error) {
      this.#fail(error);
      return {
        health: this.#health,
        connections: [],
        cursors: [],
        queues: { inbox: 0, outbox_commands: 0, outbox_reports: 0, receipts_waiting: 0 },
        last_error: this.#lastError,
      };
    }
  }

  #sweepReceipts(): void {
    const now = this.#now().toISOString();
    for (const waiting of this.#store.waitingReceipts(RECEIPT_SWEEP)) {
      // The generation the item arrived under, not the run's generation now.
      const entry = this.#receivedReport(
        waiting.item_id,
        { project_id: waiting.project_id, run_id: waiting.run_id },
        waiting.context_generation,
      );
      if (!this.#store.queueReceipt(waiting.item_id, entry, now)) return;
    }
  }

  #queue(entry: NewOutboxEntry): QueueResult {
    if (this.#health === 'recovery_needed') return { ok: false, reason: 'recovery_needed' };
    if (!isId('request', entry.request_id) || !isId('project', entry.project_id)) {
      return { ok: false, reason: 'invalid_request' };
    }
    // One plain-JSON copy of the payload is checked and stored, so what is stored is exactly
    // what was checked: each field is read once, and a getter or a `toJSON` cannot show the scan
    // one value and the store another. A payload that is not plain JSON is the caller's mistake,
    // not a store failure.
    let snapshot: NewOutboxEntry;
    try {
      snapshot = { ...entry, payload: JSON.parse(canonicalJson(entry.payload)) as unknown };
    } catch {
      return { ok: false, reason: 'invalid_request' };
    }
    const secret = findCredential(snapshot.payload, snapshot.kind);
    if (secret !== undefined) {
      this.#refuseSecret(snapshot, secret);
      return { ok: false, reason: 'secret_detected', kind: secret.kind, field: secret.field };
    }
    try {
      const result = this.#store.enqueue(snapshot, this.#now().toISOString());
      return result.ok
        ? { ok: true, request_id: entry.request_id, queued: result.queued }
        : { ok: false, reason: result.reason };
    } catch (error) {
      this.#fail(error);
      return { ok: false, reason: 'recovery_needed' };
    }
  }

  /**
   * The `delivery.observe` report that a stored item was received (delivery.ts, fact 1), under
   * the context generation the item arrived in.
   */
  #receivedReport(itemId: string, subscription: Subscription, contextGeneration: number): NewOutboxEntry {
    const payload: CommandPayload<'delivery.observe'> = { item_id: itemId, observation: 'adapter_received' };
    return {
      request_id: formatId('request', randomBody()),
      project_id: subscription.project_id,
      kind: 'report',
      payload: {
        type: 'delivery.observe',
        agent: { run_id: subscription.run_id, context_generation: contextGeneration },
        payload,
      },
    };
  }

  /** Records a refused credential as its kind and field only. Never throws. */
  #refuseSecret(entry: NewOutboxEntry, secret: { kind: SecretKind; field: string }): void {
    const shown = PLAIN_FIELD.test(secret.field) ? ` at ${secret.field}` : '';
    this.#lastError = `secret_detected (${secret.kind}${shown})`;
    const type = (entry.payload as { type?: unknown } | null)?.type;
    try {
      this.#logger.warn('outbox.secret_refused', {
        project_id: entry.project_id,
        request_id: entry.request_id,
        ...(typeof type === 'string' ? { command_type: type } : {}),
        error_code: 'secret_detected',
        field: secret.field,
      });
    } catch {
      // A failing log sink must not turn a refusal into a crash.
    }
  }

  /** A store failure: stop claiming durable receipt until restart (stress H02). */
  #fail(error: unknown): void {
    this.#health = 'recovery_needed';
    // The error's code only: messages can carry paths or SQL.
    const code = (error as { code?: unknown } | null)?.code;
    this.#lastError = `store_write_failed${typeof code === 'string' ? ` (${code})` : ''}`;
  }
}

/** Whether `text` holds a credential, after normalization (which joins a token split by controls) or as given. */
function credentialIn(text: string): SecretKind | undefined {
  return findSecret(normalizeText(text)) ?? findSecret(text);
}

/**
 * The first credential in a plain-JSON payload, checked as the coordinator checks text (#26).
 * Unlike the coordinator, the adapter has no schema to limit object keys, so every key is
 * checked the same way as every string value. The path is rooted at `command` or `report` and
 * uses normalized keys, so it carries no control or bidirectional characters back to the caller.
 */
function findCredential(payload: unknown, root: string): { kind: SecretKind; field: string } | undefined {
  const stack: Array<{ value: unknown; path: string }> = [{ value: payload, path: root }];
  while (stack.length > 0) {
    const next = stack.pop()!;
    if (typeof next.value === 'string') {
      const kind = credentialIn(next.value);
      if (kind !== undefined) return { kind, field: next.path };
    } else if (Array.isArray(next.value)) {
      for (let i = next.value.length - 1; i >= 0; i--) {
        stack.push({ value: next.value[i] as unknown, path: `${next.path}.${i}` });
      }
    } else if (next.value !== null && typeof next.value === 'object') {
      const entries = Object.entries(next.value);
      for (let i = entries.length - 1; i >= 0; i--) {
        const [key, child] = entries[i]!;
        const kind = credentialIn(key);
        if (kind !== undefined) return { kind, field: next.path };
        stack.push({ value: child, path: `${next.path}.${normalizeText(key)}` });
      }
    }
  }
  return undefined;
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** 24 random base-62 characters for a client-generated request ID. */
function randomBody(): string {
  let body = '';
  while (body.length < 24) {
    for (const byte of crypto.getRandomValues(new Uint8Array(48))) {
      // 248 is the largest multiple of 62 below 256; rejecting the rest keeps the draw unbiased.
      if (byte < 248 && body.length < 24) body += ALPHABET[byte % 62];
    }
  }
  return body;
}
