// Worker ingress: route, authenticate, then hand over to the route, which calls the project's
// object over RPC.
//
// The principal comes only from `authenticate`. Headers such as `X-Consort-Principal` and any
// actor fields in the body are never read as identity: the body's are rejected by validation,
// and headers are simply not consulted. Browsers authenticate with the session cookie (#19,
// auth/authenticator.ts), and devices with a credential from pairing (#21, auth/credentials.ts).
// An adapter's headers say which of its own runs it acts as (#24), which the object checks.
import {
  isId,
  protocolError,
  type Connections,
  type Overview,
  type PairingReview,
  type PollPairingResponse,
  type ProtocolError,
  type RoomView,
  type RunContext,
  type RunStatus,
  type StartPairingResponse,
} from '@consort/protocol';

import { clientKey } from '../auth/routes.js';
import type {
  AcceptResult,
  ApplyResult,
  CredentialIdentity,
  InitInput,
  InitResult,
  InvitationPreviewValue,
  ProjectSummaryValue,
  ReadResult,
  ReceiptResult,
  WindowResult,
} from '../do/core.js';
import type { Principal } from '../mutations/principal.js';
import { clientNetwork } from '../pairing/client.js';
import type { Replay, Snapshot } from '../replay/replay.js';
import type { SocketIdentity } from '../ws/sockets.js';

import { errorResponse, getReceipt, postCommand, postCommandWindow } from './routes/commands.js';
import { getConnections } from './routes/connections.js';
import { getEvents } from './routes/events.js';
import { postInvitationAccept, postInvitationPreview } from './routes/invitations.js';
import { postPairingPoll, postPairingReview, postPairingStart } from './routes/pairings.js';
import { getMyProjects, postProject, type ProjectDirectory } from './routes/projects.js';
import { getOverview, getRoom } from './routes/rooms.js';
import { getRunContext, getRunStatus } from './routes/runs.js';
import { getSnapshot } from './routes/snapshot.js';
import { isUpgrade, openSocket, type SocketEndpoint } from './routes/ws.js';

export interface CoordinatorStub {
  applyCommand(principal: Principal, commandText: string): Promise<ApplyResult>;
  issueCommandWindow(principal: Principal): Promise<WindowResult>;
  readReceipt(principal: Principal, requestId: string): Promise<ReceiptResult>;
  replay(principal: Principal, cursor: string | null): Promise<ReadResult<Replay>>;
  snapshot(principal: Principal): Promise<ReadResult<Snapshot>>;
  init(input: InitInput): Promise<InitResult>;
  summary(principal: Principal): Promise<ReadResult<ProjectSummaryValue>>;
  room(principal: Principal, featureId: string): Promise<ReadResult<RoomView>>;
  overview(principal: Principal): Promise<ReadResult<Overview>>;
  connections(principal: Principal): Promise<ReadResult<Connections>>;
  runStatus(principal: Principal, runId: string): Promise<ReadResult<RunStatus>>;
  runContext(principal: Principal, runId: string): Promise<ReadResult<RunContext>>;
  startPairing(input: unknown, clientHash: string): Promise<ReadResult<StartPairingResponse>>;
  reviewPairing(principal: Principal, userCodeHash: string): Promise<ReadResult<PairingReview>>;
  pollPairing(deviceCodeHash: string): Promise<ReadResult<PollPairingResponse>>;
  authenticateCredential(credentialHash: string): Promise<ReadResult<CredentialIdentity>>;
  previewInvitation(tokenHash: string): Promise<ReadResult<InvitationPreviewValue>>;
  acceptInvitation(
    principal: Principal,
    input: { readonly request_id: string; readonly token_hash: string },
  ): Promise<AcceptResult>;
  /** WebSocket upgrades only. */
  fetch(request: Request): Promise<Response>;
}

/** What a request is for, so the authenticator can apply the rules for it. */
export interface AuthTarget {
  /** Absent for routes outside any one project: creating one, and the project list. */
  readonly projectId?: string;
  /** Set for a WebSocket upgrade: the endpoint it asks for. */
  readonly socket?: SocketEndpoint;
}

/** The authenticator found a credential but refuses the request, with this error. */
export interface AuthRefusal {
  readonly refused: ProtocolError;
}

/** What a socket remembers about how it was authenticated. */
export type SocketCredential = Omit<SocketIdentity, 'principal'>;

export interface RouterDeps {
  /**
   * Derives the principal from the session or credential. Null means no credential, or one that
   * is not valid, and is answered `unauthenticated`.
   */
  authenticate(request: Request, target: AuthTarget): Promise<Principal | AuthRefusal | null>;
  /**
   * The session or credential behind an authenticated request, so a socket can be closed when it
   * is revoked or expires (#19, #21). Without one, no socket opens.
   */
  credentialOf?(request: Request, principal: Principal): Promise<SocketCredential | null>;
  coordinatorFor(projectId: string): CoordinatorStub;
  /** Project creation and listing (#20). Without it, those routes answer 503. */
  readonly projects?: ProjectDirectory;
  /**
   * The web app's origins, such as `https://consort.example`. Browsers send cookies on
   * cross-site requests, WebSocket upgrades included, so a request whose `Origin` header names
   * any other site is refused before it is authenticated, and a web socket upgrade must name
   * one of these. Empty refuses every browser. A request with no `Origin` is not refused here,
   * because adapters send none; a cookie-based authenticator must refuse it (#19, ADR 0002).
   */
  readonly allowedOrigins: readonly string[];
  /**
   * Counts a request against a limit, false once it is reached. The unauthenticated pairing
   * routes (#21) use it; without it they answer 503, so they are never left unlimited.
   */
  rateLimit?(key: string): Promise<boolean>;
}

const PROJECT_ROUTE =
  /^\/v1\/projects\/([^/]+)\/(commands|command-windows|events|snapshot|ws|invitations|rooms|overview|connections|pairings|runs)(?:\/([^/]+))?(?:\/([^/]+))?$/;

/** Routes outside any one project, and the one method each accepts. */
const TOP_ROUTES: Readonly<Record<string, { kind: 'create' | 'list'; method: string }>> = {
  '/v1/projects': { kind: 'create', method: 'POST' },
  '/v1/me/projects': { kind: 'list', method: 'GET' },
};

type Route =
  | { readonly kind: 'command' }
  | { readonly kind: 'window' }
  | { readonly kind: 'receipt'; readonly requestId: string }
  | { readonly kind: 'events' }
  | { readonly kind: 'snapshot' }
  | { readonly kind: 'ws'; readonly endpoint: SocketEndpoint }
  | { readonly kind: 'invitation'; readonly action: 'preview' | 'accept' }
  | { readonly kind: 'room'; readonly featureId: string }
  | { readonly kind: 'overview' }
  | { readonly kind: 'connections' }
  | { readonly kind: 'run'; readonly runId: string; readonly part: 'status' | 'context' }
  | { readonly kind: 'pairing'; readonly action: 'start' | 'poll' | 'review' };

/** Routes a device without a credential calls: rate-limited instead of authenticated (#21). */
const UNAUTHENTICATED: ReadonlySet<string> = new Set(['start', 'poll']);

/** The route and the one method it accepts, or undefined for anything else. */
function route(
  name: string,
  rest: string | undefined,
  part: string | undefined,
): { route: Route; method: string } | undefined {
  if (
    name === 'runs' &&
    rest !== undefined &&
    isId('run', rest) &&
    (part === 'status' || part === 'context')
  ) {
    return { route: { kind: 'run', runId: rest, part }, method: 'GET' };
  }
  if (part !== undefined) return undefined;
  if (name === 'commands' && rest === undefined) return { route: { kind: 'command' }, method: 'POST' };
  if (name === 'command-windows' && rest === undefined) return { route: { kind: 'window' }, method: 'POST' };
  if (name === 'commands' && rest !== undefined && isId('request', rest)) {
    return { route: { kind: 'receipt', requestId: rest }, method: 'GET' };
  }
  if (name === 'events' && rest === undefined) return { route: { kind: 'events' }, method: 'GET' };
  if (name === 'snapshot' && rest === undefined) return { route: { kind: 'snapshot' }, method: 'GET' };
  if (name === 'invitations' && (rest === 'preview' || rest === 'accept')) {
    return { route: { kind: 'invitation', action: rest }, method: 'POST' };
  }
  if (name === 'rooms' && rest !== undefined && isId('feature', rest)) {
    return { route: { kind: 'room', featureId: rest }, method: 'GET' };
  }
  if (name === 'overview' && rest === undefined) return { route: { kind: 'overview' }, method: 'GET' };
  if (name === 'connections' && rest === undefined) return { route: { kind: 'connections' }, method: 'GET' };
  if (name === 'pairings' && (rest === undefined || rest === 'poll' || rest === 'review')) {
    return { route: { kind: 'pairing', action: rest ?? 'start' }, method: 'POST' };
  }
  if (name === 'ws' && (rest === 'web' || rest === 'adapter')) {
    return { route: { kind: 'ws', endpoint: rest }, method: 'GET' };
  }
  return undefined;
}

export async function handleRequest(request: Request, deps: RouterDeps): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  const top = Object.hasOwn(TOP_ROUTES, pathname) ? TOP_ROUTES[pathname] : undefined;
  if (top !== undefined) return handleTopRoute(request, deps, top);
  const match = PROJECT_ROUTE.exec(pathname);
  const projectId = match?.[1] ?? '';
  const found = match === null ? undefined : route(match[2] ?? '', match[3], match[4]);
  if (found === undefined || !isId('project', projectId)) return new Response(null, { status: 404 });
  if (request.method !== found.method) {
    return new Response(null, { status: 405, headers: { allow: found.method } });
  }

  // Before authentication, so a cross-site request never reaches a session lookup.
  const origin = request.headers.get('origin');
  const browserOnly = found.route.kind === 'ws' && found.route.endpoint === 'web';
  if ((origin !== null || browserOnly) && !deps.allowedOrigins.includes(origin ?? '')) {
    return errorResponse(protocolError('origin_refused'));
  }

  // Starting and polling a pairing come from a device with no credential yet (#21).
  if (found.route.kind === 'pairing' && UNAUTHENTICATED.has(found.route.action)) {
    if (deps.rateLimit === undefined) return errorResponse(protocolError('project_unavailable'));
    if (!(await deps.rateLimit(`pairing:${clientNetwork(clientKey(request))}`))) {
      return errorResponse(protocolError('limit_exceeded'));
    }
    const stub = deps.coordinatorFor(projectId);
    return found.route.action === 'start' ? postPairingStart(request, stub) : postPairingPoll(request, stub);
  }

  // Before authentication too, so checking a socket's session, which records it (#19), only
  // happens for a real upgrade.
  if (found.route.kind === 'ws' && !isUpgrade(request)) {
    return new Response(null, { status: 426, headers: { upgrade: 'websocket' } });
  }
  const socket = found.route.kind === 'ws' ? found.route.endpoint : undefined;
  const principal = await deps.authenticate(request, {
    projectId,
    ...(socket === undefined ? {} : { socket }),
  });
  if (principal === null) return errorResponse(protocolError('unauthenticated'));
  if ('refused' in principal) return errorResponse(principal.refused);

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
    case 'room':
      return getRoom(stub, principal, found.route.featureId);
    case 'overview':
      return getOverview(stub, principal);
    case 'connections':
      return getConnections(stub, principal);
    case 'run':
      return found.route.part === 'status'
        ? getRunStatus(stub, principal, found.route.runId)
        : getRunContext(stub, principal, found.route.runId);
    case 'pairing':
      return postPairingReview(request, stub, principal);
    case 'invitation':
      return found.route.action === 'preview'
        ? postInvitationPreview(request, stub, deps.projects)
        : postInvitationAccept(request, stub, principal);
    case 'ws': {
      const credential = (await deps.credentialOf?.(request, principal)) ?? null;
      if (credential === null) return errorResponse(protocolError('unauthenticated'));
      return openSocket(stub, found.route.endpoint, { principal, ...credential });
    }
  }
}

async function handleTopRoute(
  request: Request,
  deps: RouterDeps,
  top: { readonly kind: 'create' | 'list'; readonly method: string },
): Promise<Response> {
  if (request.method !== top.method)
    return new Response(null, { status: 405, headers: { allow: top.method } });
  const origin = request.headers.get('origin');
  if (origin !== null && !deps.allowedOrigins.includes(origin)) {
    return errorResponse(protocolError('origin_refused'));
  }
  const principal = await deps.authenticate(request, {});
  if (principal === null) return errorResponse(protocolError('unauthenticated'));
  if ('refused' in principal) return errorResponse(principal.refused);
  if (deps.projects === undefined) return errorResponse(protocolError('project_unavailable'));
  return top.kind === 'create'
    ? postProject(request, principal, deps.projects, deps.coordinatorFor)
    : getMyProjects(principal, deps.projects, deps.coordinatorFor);
}
