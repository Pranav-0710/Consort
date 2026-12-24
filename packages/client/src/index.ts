// @consort/client: one coordinator client for the web app and the tools (#27).
//
// Commands: stable request IDs, command windows, and honest outcomes after a timeout.
// The event stream: resuming from an opaque cursor, and never showing a gap as current.
import { PROTOCOL_VERSION } from '@consort/protocol';

/** The protocol version this client speaks. */
export const CLIENT_PROTOCOL_VERSION = PROTOCOL_VERSION;

export {
  CoordinatorClient,
  newRequestId,
  OutcomeUnknownError,
  type ClientOptions,
  type CommandOutcome,
  type CommandStatus,
  type Intent,
} from './client.js';
export { EventStream, type StreamOptions, type StreamStatus } from './stream.js';
export {
  MemoryStore,
  type EventFrame,
  type InboxFrame,
  type RecordVersion,
  type StreamFrame,
  type StreamOwner,
  type StreamPosition,
  type StreamStore,
} from './store.js';
export { UNRECOGNISED_MESSAGE, type UnrecognisedRefusal } from './responses.js';
export {
  fetchTransport,
  WEB_CLIENT_HEADER,
  type Credentials,
  type FetchLike,
  type FetchTransportOptions,
  type SocketConnection,
  type SocketHandlers,
  type StreamTransport,
  type Transport,
  type TransportRequest,
  type TransportResponse,
  type WebSocketConstructor,
} from './transport.js';
