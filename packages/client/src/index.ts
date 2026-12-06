// @consort/client: one coordinator client for the web app and the tools (#27).
//
// This first part covers commands: stable request IDs, command windows, and honest outcomes
// after a timeout. Following events from a cursor arrives with the event stream (#13).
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
export {
  fetchTransport,
  type Credentials,
  type FetchLike,
  type FetchTransportOptions,
  type Transport,
  type TransportRequest,
  type TransportResponse,
} from './transport.js';
