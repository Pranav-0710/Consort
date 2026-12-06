// Transports carry requests to the coordinator. They know how to authenticate and nothing else:
// request identity, windows, timeouts and outcome handling live in the client, so the browser
// and the tools share exactly the same command logic.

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

export interface FetchTransportOptions {
  /** Coordinator origin, such as `https://coordinator.example`. */
  readonly baseUrl: string;
  readonly credentials: Credentials;
  /** Defaults to the global `fetch`. */
  readonly fetch?: FetchLike;
}

/** A transport over `fetch`, for browsers (session) and Node tools (bearer). */
export function fetchTransport(options: FetchTransportOptions): Transport {
  const doFetch = options.fetch ?? (globalThis as unknown as { fetch?: FetchLike }).fetch;
  if (doFetch === undefined) throw new Error('fetch is not available; pass one in FetchTransportOptions');
  const base = options.baseUrl.replace(/\/+$/, '');

  return {
    async send(request) {
      const headers: Record<string, string> = { accept: 'application/json' };
      if (request.body !== undefined) headers['content-type'] = 'application/json';
      if (options.credentials.kind === 'bearer') {
        headers['authorization'] = `Bearer ${await options.credentials.token()}`;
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
  };
}
