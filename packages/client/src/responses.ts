// Reading coordinator responses. Anything the client cannot read is treated as not knowing,
// never as success or failure.
import {
  CommandWindowSchema,
  ERROR_MESSAGES,
  ReceiptStatusSchema,
  type CommandWindow,
  type ErrorCode,
  type ProtocolError,
  type ReceiptStatus,
} from '@consort/protocol';

import type { TransportResponse } from './transport.js';

export interface CommittedResponse {
  readonly ok: true;
  readonly request_id: string;
  readonly events: readonly { readonly seq: number; readonly type: string }[];
  readonly result: Record<string, unknown>;
  /** True when the coordinator returned the retained outcome of an earlier identical send. */
  readonly replayed: boolean;
}

export type CommandResponse =
  | CommittedResponse
  | { readonly ok: false; readonly error: ProtocolError }
  /** No readable answer: the command may or may not have applied. */
  | { readonly ok: 'unreadable' };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, value);
}

/** A protocol error body, or undefined. Unknown codes are not guessed at. */
export function readError(body: unknown): ProtocolError | undefined {
  if (!isRecord(body) || body['ok'] !== false || !isRecord(body['error'])) return undefined;
  const error = body['error'];
  const code = error['code'];
  if (!isErrorCode(code)) return undefined;
  const field = error['field'];
  const limit = error['limit'];
  return {
    code,
    message: typeof error['message'] === 'string' ? error['message'] : ERROR_MESSAGES[code],
    ...(typeof field === 'string' ? { field } : {}),
    ...(typeof limit === 'number' ? { limit } : {}),
  };
}

/**
 * The answer to `POST …/commands`. Success must name the request that was sent; a body that
 * is not a recognisable success or protocol error is `unreadable`.
 */
export function readCommandResponse(response: TransportResponse, requestId: string): CommandResponse {
  const { body } = response;
  if (response.status >= 200 && response.status < 300) {
    if (
      isRecord(body) &&
      body['ok'] === true &&
      body['outcome'] === 'committed' &&
      body['request_id'] === requestId &&
      Array.isArray(body['events']) &&
      isRecord(body['result'])
    ) {
      const events = body['events'].filter(
        (e): e is { seq: number; type: string } =>
          isRecord(e) && typeof e['seq'] === 'number' && typeof e['type'] === 'string',
      );
      if (events.length === body['events'].length) {
        return {
          ok: true,
          request_id: requestId,
          events: events.map((e) => ({ seq: e.seq, type: e.type })),
          result: body['result'],
          replayed: body['replayed'] === true,
        };
      }
    }
    return { ok: 'unreadable' };
  }
  const error = readError(body);
  return error === undefined ? { ok: 'unreadable' } : { ok: false, error };
}

export function readWindow(response: TransportResponse): CommandWindow | ProtocolError | undefined {
  if (response.status === 201 || response.status === 200) {
    const parsed = CommandWindowSchema.safeParse(response.body);
    return parsed.success ? parsed.data : undefined;
  }
  return readError(response.body);
}

export function readReceipt(response: TransportResponse, requestId: string): ReceiptStatus | undefined {
  if (response.status !== 200) return undefined;
  const parsed = ReceiptStatusSchema.safeParse(response.body);
  return parsed.success && parsed.data.request_id === requestId ? parsed.data : undefined;
}
