// One SQLite-backed Durable Object per project (decision record 0001, issue #10).
//
// A thin wrapper: all logic is in CoordinatorCore, which is tested against the same SQL
// semantics. Migrations run in blockConcurrencyWhile, so no request is served before the schema
// is current. Every RPC method is synchronous end to end, so no other request can interleave
// with a mutation's checks and writes.
import { DurableObject } from 'cloudflare:workers';

import type { StoragePort } from '../db/sql.js';
import type { Directory } from '../directory/directory.js';
import { DIRECTORY_NAME } from '../directory/name.js';
import type { Principal } from '../mutations/principal.js';
import { PRODUCTION_REGISTRY } from '../mutations/production.js';
import type { AlarmPort } from '../outbox/ports.js';
import type {
  Connections,
  Overview,
  PairingReview,
  PollPairingResponse,
  RoomView,
  RunContext,
  RunStatus,
  StartPairingResponse,
} from '@consort/protocol';

import type { Replay, Snapshot } from '../replay/replay.js';
import { errorResponse } from '../worker/routes/commands.js';
import { IDENTITY_HEADER, isUpgrade } from '../worker/routes/ws.js';
import type { WebClosure, WebClosureResult } from '../ws/sessions.js';

import {
  CoordinatorCore,
  type AcceptResult,
  type ApplyResult,
  type CredentialIdentity,
  type InvitationPreviewValue,
  type ProjectSummaryValue,
  type InitInput,
  type InitResult,
  type ReadResult,
  type ReceiptResult,
  type WindowResult,
} from './core.js';

export function storagePort(storage: DurableObjectStorage): StoragePort {
  return {
    sql: storage.sql,
    transactionSync: (fn) => storage.transactionSync(fn),
  };
}

/**
 * The object's one alarm. Setting it is a storage write, so it commits like one. A failed write
 * calls `onFailure`, so the core forgets the value it thought it set and writes it again.
 */
export function alarmPort(storage: DurableObjectStorage, onFailure: () => void): AlarmPort {
  const failed = (error: unknown) => {
    console.error('alarm update failed', error instanceof Error ? error.name : 'unknown');
    onFailure();
  };
  return {
    set: (atMs) => void storage.setAlarm(atMs).catch(failed),
    clear: () => void storage.deleteAlarm().catch(failed),
  };
}

/** A project reaches the Directory only to keep its project index current (#20). */
export interface ProjectEnv {
  readonly DIRECTORY: DurableObjectNamespace<Directory>;
}

export class ProjectCoordinator extends DurableObject<ProjectEnv> {
  readonly #core: CoordinatorCore;

  constructor(ctx: DurableObjectState, env: ProjectEnv) {
    super(ctx, env);
    this.#core = new CoordinatorCore(storagePort(ctx.storage), {
      registry: PRODUCTION_REGISTRY,
      sockets: { sockets: (tag) => ctx.getWebSockets(tag) },
      alarm: alarmPort(ctx.storage, () => this.#core.alarmWriteFailed()),
    });
    void ctx.blockConcurrencyWhile(async () => {
      this.#core.start();
    });
  }

  /**
   * Outbox retries (#12), session expiry (#19) and index updates (#20). Never throws, so the
   * runtime never retries it: a failed delivery is retried from the object's own schedule.
   */
  override async alarm(): Promise<void> {
    this.#core.deliver();
    const batch = this.#core.claimIndexUpdates();
    if (batch === undefined) return;
    try {
      const directory = this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName(DIRECTORY_NAME));
      const result = await directory.applyIndexUpdates(batch);
      this.#core.indexDelivered(batch, result.ok ? undefined : new Error(result.code));
    } catch (error) {
      this.#core.indexDelivered(batch, error);
    }
  }

  /** Creates the project. Called only by the project-creation route (#20). */
  init(input: InitInput): InitResult {
    // The Worker addresses each project's object by its ID, so the two must agree: a project
    // can never be created inside another project's object.
    const name = this.ctx.id.name;
    if (name !== undefined && name !== input.project_id)
      throw new TypeError('init: wrong object for project');
    return this.#core.init(input);
  }

  /** The project's name, remote and the caller's role (#20). */
  summary(principal: Principal): ReadResult<ProjectSummaryValue> {
    return this.#core.summary(principal);
  }

  /** Starts pairing a device. Called only by the unauthenticated, rate-limited route (#21). */
  startPairing(input: unknown, clientHash: string): ReadResult<StartPairingResponse> {
    return this.#core.startPairing(input, clientHash);
  }

  /** A pending pairing request for a member. The Worker passes the user code's hash (#21). */
  reviewPairing(principal: Principal, userCodeHash: string): ReadResult<PairingReview> {
    return this.#core.reviewPairing(principal, userCodeHash);
  }

  /** A pairing decision for the device. The Worker passes the device code's hash (#21). */
  pollPairing(deviceCodeHash: string): ReadResult<PollPairingResponse> {
    return this.#core.pollPairing(deviceCodeHash);
  }

  /** Who a paired credential belongs to. The Worker passes the credential's hash (#21). */
  authenticateCredential(credentialHash: string): ReadResult<CredentialIdentity> {
    return this.#core.authenticateCredential(credentialHash);
  }

  /** A feature room from its stored records (#23). */
  room(principal: Principal, featureId: string): ReadResult<RoomView> {
    return this.#core.room(principal, featureId);
  }

  /** Every feature room in the project (#23). */
  overview(principal: Principal): ReadResult<Overview> {
    return this.#core.overview(principal);
  }

  /** Paired credentials, their adapters and active runs (#24). */
  connections(principal: Principal): ReadResult<Connections> {
    return this.#core.connections(principal);
  }

  /** One run's separate status facts (#25). */
  runStatus(principal: Principal, runId: string): ReadResult<RunStatus> {
    return this.#core.runStatus(principal, runId);
  }

  /** The context a run is given, for that run (#25). */
  runContext(principal: Principal, runId: string): ReadResult<RunContext> {
    return this.#core.runContext(principal, runId);
  }

  /** What an invitation offers. The Worker passes the token's hash, never the token. */
  previewInvitation(tokenHash: string): ReadResult<InvitationPreviewValue> {
    return this.#core.previewInvitation(tokenHash);
  }

  acceptInvitation(principal: Principal, input: { request_id: string; token_hash: string }): AcceptResult {
    return this.#core.acceptInvitation(principal, input);
  }

  /** The principal is derived by the Worker from authentication, never read from the command. */
  applyCommand(principal: Principal, commandText: string): ApplyResult {
    return this.#core.applyCommand(principal, commandText);
  }

  /** Issues a command window for the authenticated principal (#11). */
  issueCommandWindow(principal: Principal): WindowResult {
    return this.#core.issueCommandWindow(principal);
  }

  /** The principal's own receipt for a request (#11). */
  readReceipt(principal: Principal, requestId: string): ReceiptResult {
    return this.#core.readReceipt(principal, requestId);
  }

  /** The next batch after a cursor (#13). */
  replay(principal: Principal, cursor: string | null): ReadResult<Replay> {
    return this.#core.replay(principal, cursor);
  }

  /** The principal's current view (#13). */
  snapshot(principal: Principal): ReadResult<Snapshot> {
    return this.#core.snapshot(principal);
  }

  /** Ends web sessions here. Called only by the Directory (#19, ADR 0002 "Closing sockets"). */
  closeSubscriptions(closure: WebClosure): WebClosureResult {
    return this.#core.endWebSessions(closure);
  }

  /** WebSocket upgrades from the Worker (worker/routes/ws.ts), and nothing else. */
  override fetch(request: Request): Response {
    if (!isUpgrade(request)) return new Response(null, { status: 426 });
    const opened = this.#core.openSocket(parseJson(request.headers.get(IDENTITY_HEADER)));
    if (!opened.ok) return errorResponse(opened.error);
    const { 0: client, 1: server } = new WebSocketPair();
    // Hibernation: the object may leave memory while the socket stays open.
    this.ctx.acceptWebSocket(server, [...opened.tags]);
    server.serializeAttachment(opened.attachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    this.#core.socketMessage(socket, message);
  }

  override webSocketClose(socket: WebSocket): void {
    this.#core.socketClosed(socket);
  }

  override webSocketError(socket: WebSocket): void {
    this.#core.socketClosed(socket);
  }
}

function parseJson(text: string | null): unknown {
  try {
    return text === null ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}
