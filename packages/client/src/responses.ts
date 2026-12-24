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

/**
 * A refusal whose code this client does not know, because the coordinator is newer. It is still
 * a refusal; only the reason is unknown.
 */
export interface UnrecognisedRefusal {
  readonly code: 'unrecognised';
  readonly message: string;
  /** The code the coordinator sent. Shown to nobody: it may be any text. */
  readonly reported_code: string;
}

export const UNRECOGNISED_MESSAGE =
  'The coordinator answered in a newer way than this version of the client understands. Reload to update.';

export type CommandAnswer =
  | CommandCommitted
  | { readonly ok: false; readonly error: ProtocolError }
  /** A refusal with a code this client does not know. */
  | { readonly ok: false; readonly error: UnrecognisedRefusal }
  /** No readable answer: the command may or may not have applied. */
  | { readonly ok: 'unreadable'; readonly newer: boolean };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The code of a refusal this client cannot parse, when the body is still recognisably a
 * refusal: `{ ok: false, error: { code: "…" } }`.
 */
function unrecognisedCode(body: unknown): string | undefined {
  if (!isRecord(body) || body['ok'] !== false || !isRecord(body['error'])) return undefined;
  const code = body['error']['code'];
  return typeof code === 'string' && ErrorResponseSchema.safeParse(body).error !== undefined
    ? code
    : undefined;
}

function unrecognised(code: string): UnrecognisedRefusal {
  return { code: 'unrecognised', message: UNRECOGNISED_MESSAGE, reported_code: code.slice(0, 64) };
}

/**
 * True when a response is recognisably for this request but not in a shape this client knows:
 * a refusal with an unknown code, or a success body that fails the schema yet still names this
 * command's request ID (or, for reads, a `kind`). A newer coordinator answers like this; a
 * passing failure, or an answer to some other request, does not.
 */
export function isNewer(response: TransportResponse, requestId?: string): boolean {
  const { body } = response;
  if (unrecognisedCode(body) !== undefined) return true;
  if (!succeeded(response) || !isRecord(body)) return false;
  return requestId === undefined ? typeof body['kind'] === 'string' : body['request_id'] === requestId;
}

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
  if (!parsed.success) {
    const code = succeeded(response) ? undefined : unrecognisedCode(response.body);
    if (code !== undefined) return { ok: false, error: unrecognised(code) };
    return { ok: 'unreadable', newer: isNewer(response, requestId) };
  }
  if (parsed.data.ok !== succeeded(response)) return { ok: 'unreadable', newer: false };
  if (!parsed.data.ok) return { ok: false, error: toProtocolError(parsed.data.error) };
  return parsed.data.request_id === requestId ? parsed.data : { ok: 'unreadable', newer: false };
}

export function readWindow(response: TransportResponse): CommandWindow | ProtocolError | undefined {
  if (!succeeded(response)) return readError(response.body);
  return CommandWindowSchema.safeParse(response.body).data;
}

export type ReceiptAnswer =
  | ReceiptStatus
  /** Recorded as rejected, for a reason this client does not know. Still final. */
  | { readonly status: 'rejected_unrecognised'; readonly error: UnrecognisedRefusal }
  /** A receipt this client cannot read, from a newer coordinator. */
  | { readonly status: 'newer' };

/** The receipt, or undefined when there is no readable answer at all. */
export function readReceipt(response: TransportResponse, requestId: string): ReceiptAnswer | undefined {
  if (response.status !== 200) return undefined;
  const parsed = ReceiptStatusSchema.safeParse(response.body);
  if (parsed.success) return parsed.data.request_id === requestId ? parsed.data : undefined;
  const body = response.body;
  if (!isRecord(body) || body['request_id'] !== requestId) return undefined;
  if (body['status'] === 'rejected') {
    const code = unrecognisedCode({ ok: false, error: body['error'] });
    if (code !== undefined) return { status: 'rejected_unrecognised', error: unrecognised(code) };
  }
  return { status: 'newer' };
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
