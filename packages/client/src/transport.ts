// Transports carry requests to the coordinator. They know how to authenticate and nothing else:
// request identity, windows, timeouts, outcome handling and stream state live above them, so the
// browser and the tools share exactly the same command and stream logic.

export interface TransportRequest {
  readonly method: 'GET' | 'POST';
  /** Path below the coordinator origin, such as `/v1/projects/prj_…/commands`. */
  readonly path: string;
  /** Exact JSON text to send. Retries send these same bytes. */
  readonly body?: string;
}

export interface TransportResponse {
  readonly status: number;
  /** Parsed JSON, or `undefined` when the body was empty or not JSON. */
  readonly body: unknown;
}

export interface Transport {
  /** Rejects on network failure. The client decides what a failure means for each request. */
  send(request: TransportRequest): Promise<TransportResponse>;
}

export interface SocketHandlers {
  open(): void;
  /** One text frame. `undefined` for anything that was not text. */
  message(text: string | undefined): void;
  /** The connection ended or never opened. `code` is the WebSocket close code, if there was one. */
  closed(code: number | undefined): void;
}

export interface SocketConnection {
  send(text: string): void;
  close(): void;
}

/** A transport that can also hold a subscription open. */
export interface StreamTransport extends Transport {
  /** Opens a WebSocket on `path`. Rejects if it cannot even be attempted. */
  connect(path: string, handlers: SocketHandlers): Promise<SocketConnection>;
}

/** How the transport proves who is calling. Never placed in a command or a log. */
export type Credentials =
  /** Browser: the coordinator's session cookie, sent by the browser itself. */
  | { readonly kind: 'session' }
  /** Tools and the adapter: a scoped platform credential, read fresh for every request. */
  | { readonly kind: 'bearer'; readonly token: () => string | Promise<string> };

interface FetchResponseLike {
  readonly status: number;
  text(): Promise<string>;
}

interface FetchInitLike {
  method: string;
  headers: Record<string, string>;
  body?: string;
  credentials: 'include' | 'omit';
  cache: 'no-store';
}

export type FetchLike = (url: string, init: FetchInitLike) => Promise<FetchResponseLike>;

interface WebSocketLike {
  onopen: (() => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: ((event: { readonly code?: number }) => void) | null;
  send(text: string): void;
  close(): void;
}

/**
 * The standard `WebSocket` constructor. A browser sends its session cookie by itself. The second
 * argument is used only for bearer credentials: Node's built-in `WebSocket` accepts headers there.
 */
export type WebSocketConstructor = new (
  url: string,
  options?: { readonly headers: Record<string, string> },
) => WebSocketLike;

export interface FetchTransportOptions {
  /** Coordinator origin, such as `https://coordinator.example`. */
  readonly baseUrl: string;
  readonly credentials: Credentials;
  /** Defaults to the global `fetch`. */
  readonly fetch?: FetchLike;
  /** Defaults to the global `WebSocket`. Needed only to follow the event stream. */
  readonly webSocket?: WebSocketConstructor;
}

/** Marks a cookie request as sent by the web app's own code. */
export const WEB_CLIENT_HEADER = 'x-consort-client';

/** A transport over `fetch` and `WebSocket`, for browsers (session) and Node tools (bearer). */
export function fetchTransport(options: FetchTransportOptions): StreamTransport {
  const doFetch = options.fetch ?? (globalThis as unknown as { fetch?: FetchLike }).fetch;
  if (doFetch === undefined) throw new Error('fetch is not available; pass one in FetchTransportOptions');
  const base = options.baseUrl.replace(/\/+$/, '');

  return {
    async send(request) {
      const headers: Record<string, string> = { accept: 'application/json' };
      if (request.body !== undefined) headers['content-type'] = 'application/json';
      if (options.credentials.kind === 'bearer') {
        headers['authorization'] = `Bearer ${await options.credentials.token()}`;
      } else {
        // The coordinator refuses a cookie request that changes state without this header,
        // which a cross-site form cannot send (apps/coordinator README, "Cookies and Origin").
        headers[WEB_CLIENT_HEADER] = 'web';
      }
      const response = await doFetch(`${base}${request.path}`, {
        method: request.method,
        headers,
        ...(request.body === undefined ? {} : { body: request.body }),
        credentials: options.credentials.kind === 'session' ? 'include' : 'omit',
        cache: 'no-store',
      });
      const text = await response.text();
      let body: unknown;
      try {
        body = text === '' ? undefined : JSON.parse(text);
      } catch {
        body = undefined;
      }
      return { status: response.status, body };
    },

    async connect(path, handlers) {
      const Socket =
        options.webSocket ?? (globalThis as unknown as { WebSocket?: WebSocketConstructor }).WebSocket;
      if (Socket === undefined) {
        throw new Error('WebSocket is not available; pass one in FetchTransportOptions');
      }
      const url = `${base.replace(/^http/, 'ws')}${path}`;
      const socket =
        options.credentials.kind === 'bearer'
          ? new Socket(url, { headers: { authorization: `Bearer ${await options.credentials.token()}` } })
          : new Socket(url);
      socket.onopen = () => handlers.open();
      socket.onmessage = (event) => handlers.message(typeof event.data === 'string' ? event.data : undefined);
      socket.onerror = () => handlers.closed(undefined);
      socket.onclose = (event) => handlers.closed(event.code);
      return { send: (text) => socket.send(text), close: () => socket.close() };
    },
  };
}
