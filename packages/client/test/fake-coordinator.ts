// An in-memory stand-in for the coordinator's command routes (apps/coordinator, #10 and #11),
// following their documented behaviour: windows bound to an epoch and an expiry, receipts kept
// per request ID, the same content replayed, different content refused as a conflict. It proves
// how the client behaves against those rules, not that the real coordinator follows them.
import type { Transport, TransportRequest, TransportResponse } from '../src/transport.js';

export const PROJECT = 'prj_clienttest0001';
const WINDOW_MS = 15 * 60 * 1000;

interface Receipt {
  readonly body: string;
  readonly type: string;
  readonly events: number[];
}

export class FakeCoordinator implements Transport {
  readonly requests: TransportRequest[] = [];
  now = Date.parse('2026-12-06T10:00:00Z');
  epoch = 'ep_recoveryepoch01';
  /** Commit the next command, then never answer (the response is lost). */
  loseNextResponse = false;
  /** Answer the next command with this status and body instead of processing it. */
  nextCommandAnswer: TransportResponse | undefined;
  /** Fail window requests with a network error. */
  windowsUnavailable = false;
  /** Record refusals from `nextCommandAnswer` against the request ID, as the project does. */
  recordRefusals = false;
  /** Hold the next command on the network, unprocessed, until `deliverHeld`. */
  holdNextCommand = false;
  #heldCommand: { body: string; resolve: (response: TransportResponse) => void } | undefined;
  /** Keep receipt reads unanswered until `releaseReceipts`. */
  holdReceipts = false;
  readonly #held: (() => void)[] = [];

  readonly #windows = new Map<string, { expires: number; epoch: string }>();
  readonly #receipts = new Map<string, Receipt>();
  #seq = 100;
  #windowCount = 0;

  /** Commands that reached the coordinator, in order. */
  get commandPosts(): TransportRequest[] {
    return this.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/commands'));
  }

  get receiptReads(): TransportRequest[] {
    return this.requests.filter((r) => r.method === 'GET');
  }

  async send(request: TransportRequest): Promise<TransportResponse> {
    this.requests.push(request);
    const base = `/v1/projects/${PROJECT}`;
    if (request.method === 'POST' && request.path === `${base}/command-windows`) return this.#issueWindow();
    if (request.method === 'POST' && request.path === `${base}/commands`)
      return this.#command(request.body ?? '');
    if (request.method === 'GET' && request.path.startsWith(`${base}/commands/`)) {
      return this.#receipt(request.path.slice(`${base}/commands/`.length));
    }
    return { status: 404, body: undefined };
  }

  #issueWindow(): Promise<TransportResponse> {
    if (this.windowsUnavailable) return Promise.reject(new Error('network down'));
    this.#windowCount++;
    const id = `cw_window${String(this.#windowCount).padStart(6, '0')}`;
    const expires = this.now + WINDOW_MS;
    this.#windows.set(id, { expires, epoch: this.epoch });
    return Promise.resolve({
      status: 201,
      body: {
        command_window_id: id,
        recovery_epoch: this.epoch,
        expires_at: new Date(expires).toISOString(),
      },
    });
  }

  #command(body: string): Promise<TransportResponse> {
    if (this.holdNextCommand) {
      this.holdNextCommand = false;
      return new Promise((resolve) => (this.#heldCommand = { body, resolve }));
    }
    if (this.nextCommandAnswer !== undefined) {
      const answer = this.nextCommandAnswer;
      this.nextCommandAnswer = undefined;
      const refusal = (answer.body as { ok?: unknown; error?: unknown } | undefined)?.error;
      if (this.recordRefusals && refusal !== undefined) {
        const { request_id } = JSON.parse(body) as { request_id: string };
        this.#refusals.set(request_id, refusal);
      }
      return Promise.resolve(answer);
    }
    const command = JSON.parse(body) as {
      request_id: string;
      command_window_id: string;
      recovery_epoch: string;
      type: string;
    };
    const window = this.#windows.get(command.command_window_id);
    if (window === undefined || window.expires <= this.now) return error(409, 'command_window_invalid');
    if (command.recovery_epoch !== this.epoch || window.epoch !== this.epoch) {
      return error(409, 'recovery_epoch_mismatch');
    }

    const existing = this.#receipts.get(command.request_id);
    if (existing !== undefined) {
      if (existing.body !== body) return error(409, 'request_id_conflict');
      return committed(command.request_id, existing, true);
    }
    const receipt: Receipt = { body, type: command.type, events: [++this.#seq] };
    this.#receipts.set(command.request_id, receipt);
    if (this.loseNextResponse) {
      this.loseNextResponse = false;
      return new Promise(() => {});
    }
    return committed(command.request_id, receipt, false);
  }

  #receipt(requestId: string): Promise<TransportResponse> {
    if (this.holdReceipts) {
      return new Promise((resolve) => this.#held.push(() => void this.#receipt(requestId).then(resolve)));
    }
    const refusal = this.#refusals.get(requestId);
    if (refusal !== undefined) {
      return Promise.resolve({
        status: 200,
        body: {
          request_id: requestId,
          command_type: 'change_request.accept',
          recorded_at: new Date(this.now).toISOString(),
          status: 'rejected',
          error: refusal,
        },
      });
    }
    const receipt = this.#receipts.get(requestId);
    return Promise.resolve({
      status: 200,
      body:
        receipt === undefined
          ? { request_id: requestId, status: 'unknown' }
          : {
              request_id: requestId,
              command_type: receipt.type,
              recorded_at: new Date(this.now).toISOString(),
              status: 'committed',
              events: receipt.events,
              result: {},
            },
    });
  }

  readonly #refusals = new Map<string, unknown>();

  releaseReceipts(): void {
    for (const release of this.#held.splice(0)) release();
  }

  /** The held command reaches the coordinator now, and is processed like any other. */
  async deliverHeld(): Promise<TransportResponse> {
    const held = this.#heldCommand;
    if (held === undefined) throw new Error('no command is held');
    this.#heldCommand = undefined;
    const response = await this.#command(held.body);
    held.resolve(response);
    return response;
  }

  /** A send that was slow reaches the coordinator now and commits. */
  commitLate(requestId: string, body: string): void {
    const command = JSON.parse(body) as { type: string };
    this.#receipts.set(requestId, { body, type: command.type, events: [++this.#seq] });
  }

  /** Commands applied, counting each request ID once. */
  committedCount(): number {
    return this.#receipts.size;
  }

  /** Simulates the coordinator having applied a command with other content under this ID. */
  seedReceipt(requestId: string, body: string): void {
    this.#receipts.set(requestId, { body, type: 'change_request.accept', events: [++this.#seq] });
  }
}

function committed(request_id: string, receipt: Receipt, replayed: boolean): Promise<TransportResponse> {
  return Promise.resolve({
    status: 200,
    body: {
      ok: true,
      request_id,
      outcome: 'committed',
      events: receipt.events.map((seq) => ({ seq, type: 'change_request.accepted' })),
      result: {},
      replayed,
    },
  });
}

function error(status: number, code: string): Promise<TransportResponse> {
  return Promise.resolve({ status, body: { ok: false, error: { code, message: code } } });
}
