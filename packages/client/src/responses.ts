// Reading coordinator responses with the protocol's own schemas. Anything the client cannot read
// is treated as not knowing, never as success or failure.
import {
  CommandResponseSchema,
  CommandWindowSchema,
  ErrorResponseSchema,
  ReceiptStatusSchema,
  ReplayResponseSchema,
  SnapshotSchema,
  type CommandCommitted,
  type CommandWindow,
  type ProtocolError,
  type ReceiptStatus,
  type ReplayResponse,
  type Snapshot,
} from '@consort/protocol';

import type { TransportResponse } from './transport.js';

export type CommandAnswer =
  | CommandCommitted
  | { readonly ok: false; readonly error: ProtocolError }
  /** No readable answer: the command may or may not have applied. */
  | { readonly ok: 'unreadable' };

/** The parsed error without the `undefined` fields Zod's optional types allow. */
function toProtocolError(error: {
  readonly code: ProtocolError['code'];
  readonly message: string;
  readonly field?: string | undefined;
  readonly limit?: number | undefined;
}): ProtocolError {
  return {
    code: error.code,
    message: error.message,
    ...(error.field === undefined ? {} : { field: error.field }),
    ...(error.limit === undefined ? {} : { limit: error.limit }),
  };
}

const succeeded = (response: TransportResponse) => response.status >= 200 && response.status < 300;

/** A refusal's protocol error, or undefined. Unknown codes are not guessed at. */
export function readError(body: unknown): ProtocolError | undefined {
  const parsed = ErrorResponseSchema.safeParse(body);
  return parsed.success ? toProtocolError(parsed.data.error) : undefined;
}

/**
 * The answer to `POST …/commands`. Success must name the request that was sent and arrive with
 * a success status; anything else that is not a protocol error is `unreadable`.
 */
export function readCommandResponse(response: TransportResponse, requestId: string): CommandAnswer {
  const parsed = CommandResponseSchema.safeParse(response.body);
  if (!parsed.success || parsed.data.ok !== succeeded(response)) return { ok: 'unreadable' };
  if (!parsed.data.ok) return { ok: false, error: toProtocolError(parsed.data.error) };
  return parsed.data.request_id === requestId ? parsed.data : { ok: 'unreadable' };
}

export function readWindow(response: TransportResponse): CommandWindow | ProtocolError | undefined {
  if (!succeeded(response)) return readError(response.body);
  return CommandWindowSchema.safeParse(response.body).data;
}

export function readReceipt(response: TransportResponse, requestId: string): ReceiptStatus | undefined {
  if (response.status !== 200) return undefined;
  const parsed = ReceiptStatusSchema.safeParse(response.body);
  return parsed.success && parsed.data.request_id === requestId ? parsed.data : undefined;
}

/** A read's value, the coordinator's refusal, or undefined when neither can be read. */
export type ReadAnswer<T> = { readonly value: T } | { readonly error: ProtocolError } | undefined;

function readValue<T>(response: TransportResponse, value: T | undefined): ReadAnswer<T> {
  if (succeeded(response)) return value === undefined ? undefined : { value };
  const error = readError(response.body);
  return error === undefined ? undefined : { error };
}

export function readReplay(response: TransportResponse): ReadAnswer<ReplayResponse> {
  return readValue(response, ReplayResponseSchema.safeParse(response.body).data);
}

export function readSnapshot(response: TransportResponse, projectId: string): ReadAnswer<Snapshot> {
  const snapshot = SnapshotSchema.safeParse(response.body).data;
  return readValue(response, snapshot?.project_id === projectId ? snapshot : undefined);
}
