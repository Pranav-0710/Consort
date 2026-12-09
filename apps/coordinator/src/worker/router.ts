// Worker ingress: route, authenticate, then hand over to the route, which calls the project's
// object over RPC.
//
// The principal comes only from `authenticate`. Headers such as `X-Consort-Principal` and any
// actor fields in the body are never read as identity: the body's are rejected by validation,
// and headers are simply not consulted. Until sign-in (#19) and pairing (#21) land, the deployed
// Worker's authenticator accepts nobody, so no unauthenticated route can reach a project.
import { isId } from '@consort/protocol';

import type { ApplyResult, ReadResult, ReceiptResult, WindowResult } from '../do/core.js';
import type { Principal } from '../mutations/principal.js';
import type { Replay, Snapshot } from '../replay/replay.js';

import { getReceipt, postCommand, postCommandWindow } from './routes/commands.js';
import { getEvents } from './routes/events.js';
import { getSnapshot } from './routes/snapshot.js';
import { isUpgrade, openSocket, type SocketEndpoint } from './routes/ws.js';

export interface CoordinatorStub {
  applyCommand(principal: Principal, commandText: string): Promise<ApplyResult>;
  issueCommandWindow(principal: Principal): Promise<WindowResult>;
  readReceipt(principal: Principal, requestId: string): Promise<ReceiptResult>;
  replay(principal: Principal, cursor: string | null): Promise<ReadResult<Replay>>;
  snapshot(principal: Principal): Promise<ReadResult<Snapshot>>;
  /** WebSocket upgrades only. */
  fetch(request: Request): Promise<Response>;
}

export interface RouterDeps {
  /** Derives the principal from the session or credential. Null means not authenticated. */
  authenticate(request: Request): Promise<Principal | null>;
  /**
   * The ID of the session or credential behind an authenticated request, so a socket can be
   * closed when it is revoked (#19, #21). Without one, no socket opens.
   */
  credentialOf?(request: Request, principal: Principal): Promise<string | null>;
  coordinatorFor(projectId: string): CoordinatorStub;
  /**
   * The web app's origins, such as `https://consort.example`. Browsers send cookies on
   * cross-site requests, WebSocket upgrades included, so a request whose `Origin` header names
   * any other site is refused before it is authenticated, and a web socket upgrade must name
   * one of these. Empty refuses every browser. A request with no `Origin` is not refused here,
   * because adapters send none; a cookie-based authenticator must refuse it (#19, ADR 0002).
   */
  readonly allowedOrigins: readonly string[];
}

const PROJECT_ROUTE =
  /^\/v1\/projects\/([^/]+)\/(commands|command-windows|events|snapshot|ws)(?:\/([^/]+))?$/;

type Route =
  | { readonly kind: 'command' }
  | { readonly kind: 'window' }
  | { readonly kind: 'receipt'; readonly requestId: string }
  | { readonly kind: 'events' }
  | { readonly kind: 'snapshot' }
  | { readonly kind: 'ws'; readonly endpoint: SocketEndpoint };

/** The route and the one method it accepts, or undefined for anything else. */
function route(name: string, rest: string | undefined): { route: Route; method: string } | undefined {
  if (name === 'commands' && rest === undefined) return { route: { kind: 'command' }, method: 'POST' };
  if (name === 'command-windows' && rest === undefined) return { route: { kind: 'window' }, method: 'POST' };
  if (name === 'commands' && rest !== undefined && isId('request', rest)) {
    return { route: { kind: 'receipt', requestId: rest }, method: 'GET' };
  }
  if (name === 'events' && rest === undefined) return { route: { kind: 'events' }, method: 'GET' };
  if (name === 'snapshot' && rest === undefined) return { route: { kind: 'snapshot' }, method: 'GET' };
  if (name === 'ws' && (rest === 'web' || rest === 'adapter')) {
    return { route: { kind: 'ws', endpoint: rest }, method: 'GET' };
  }
  return undefined;
}

export async function handleRequest(request: Request, deps: RouterDeps): Promise<Response> {
  const match = PROJECT_ROUTE.exec(new URL(request.url).pathname);
  const projectId = match?.[1] ?? '';
  const found = match === null ? undefined : route(match[2] ?? '', match[3]);
  if (found === undefined || !isId('project', projectId)) return new Response(null, { status: 404 });
  if (request.method !== found.method) {
    return new Response(null, { status: 405, headers: { allow: found.method } });
  }

  // Before authentication, so a cross-site request never reaches a session lookup.
  const origin = request.headers.get('origin');
  const browserOnly = found.route.kind === 'ws' && found.route.endpoint === 'web';
  if ((origin !== null || browserOnly) && !deps.allowedOrigins.includes(origin ?? '')) {
    return new Response(null, { status: 403 });
  }

  const principal = await deps.authenticate(request);
  // The authenticated error body arrives with sign-in (#19).
  if (principal === null) return new Response(null, { status: 401 });

  const stub = deps.coordinatorFor(projectId);
  switch (found.route.kind) {
    case 'command':
      return postCommand(request, stub, projectId, principal);
    case 'window':
      return postCommandWindow(stub, principal);
    case 'receipt':
      return getReceipt(stub, principal, found.route.requestId);
    case 'events':
      return getEvents(request, stub, principal);
    case 'snapshot':
      return getSnapshot(stub, principal);
    case 'ws': {
      if (!isUpgrade(request)) {
        return new Response(null, { status: 426, headers: { upgrade: 'websocket' } });
      }
      const credential = (await deps.credentialOf?.(request, principal)) ?? null;
      if (credential === null) return new Response(null, { status: 401 });
      return openSocket(stub, found.route.endpoint, { principal, credential });
    }
  }
}
