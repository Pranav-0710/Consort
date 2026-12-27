// The live data source: the coordinator, through @consort/client, with the browser's session
// cookie. Every answer is parsed with the protocol's schema before a screen sees it.
//
// What the coordinator does not record yet is left out, never filled in: other people's names
// (only IDs are readable), agent names and run status on the overview (only run IDs), the text of
// the last report (only its time) and evidence. Their issues add them.
//
// A 401 from any request means the session ended, so the session moves to signed out (expired)
// and every screen behind sign-in sends the person back to it.
import {
  CoordinatorClient,
  fetchTransport,
  OutcomeUnknownError,
  type CommandOutcome,
  type FetchLike,
  type Intent,
  type Transport,
  type TransportRequest,
  type TransportResponse,
} from '@consort/client';
import {
  ErrorResponseSchema,
  INVITATION_TOKEN,
  InvitationPreviewSchema,
  isId,
  OverviewSchema,
  ProjectSummarySchema,
  ROLES,
  SnapshotSchema,
  type ErrorCode,
  type Overview,
  type ProjectSummary,
  type ProtocolError,
  type Role,
} from '@consort/protocol';

import type {
  AcceptAnswer,
  Account,
  CreateInvitationAnswer,
  DataSource,
  InvitationAnswer,
  Listener,
  Session,
  SignedInUser,
  Unsubscribe,
} from './source';
import { once } from './source';
import type { FeatureSummary, Person, ProjectList, ProjectOverview } from './types';

export interface CoordinatorSourceOptions {
  /** The coordinator's origin, such as `https://api.consort.example`. */
  readonly baseUrl: string;
  /** Defaults to the global `fetch`. */
  readonly fetch?: FetchLike;
  readonly now?: () => number;
  /** How long to wait for an invitation answer before calling it unknown. Default 15 seconds. */
  readonly timeoutMs?: number;
  /**
   * Waits between reads of the project list when an overview loads but its project isn't
   * listed yet, as right after accepting an invitation. Default about 7 seconds in all.
   */
  readonly listRetryMs?: readonly number[];
}

/** A read the coordinator refused or answered in a form this build can't check. */
export class CoordinatorReadError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode | undefined,
  ) {
    super(`The coordinator answered ${status}${code === undefined ? '' : ` ${code}`}.`);
    this.name = 'CoordinatorReadError';
  }
}

// `/v1/me`, the project list and an accepted invitation have no protocol schema, so their
// shapes are checked here, and each project summary with the protocol's.
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const isRole = (value: unknown): value is Role => ROLES.includes(value as Role);

function readMe(body: unknown): { user: SignedInUser; expires_at: string } | undefined {
  const user = record(record(body)?.['user']);
  const expires = record(record(body)?.['session'])?.['expires_at'];
  const userId = user?.['user_id'];
  const login = user?.['login'];
  if (!isId('user', userId) || typeof login !== 'string' || login === '') return undefined;
  if (typeof expires !== 'string' || Number.isNaN(Date.parse(expires))) return undefined;
  return { user: { user_id: userId, login }, expires_at: expires };
}

function readProjectList(body: unknown): ProjectList | undefined {
  const value = record(body);
  const list = value?.['projects'];
  if (!Array.isArray(list)) return undefined;
  const projects: ProjectSummary[] = [];
  for (const item of list) {
    const parsed = ProjectSummarySchema.safeParse(item);
    if (!parsed.success) return undefined;
    projects.push(parsed.data);
  }
  return { projects, incomplete: value?.['incomplete'] === true };
}

function readAccepted(body: unknown): { project_id: string; role: Role } | undefined {
  const value = record(body);
  const projectId = value?.['project_id'];
  const role = value?.['role'];
  return isId('project', projectId) && isRole(role) ? { project_id: projectId, role } : undefined;
}

/** Codes that mean the viewer may not see the project at all. */
const NO_ACCESS: ReadonlySet<ErrorCode> = new Set(['not_a_member', 'project_not_found']);
/** Codes that mean the invitation link can't be used. The coordinator doesn't say why. */
const UNUSABLE: ReadonlySet<ErrorCode> = new Set(['invitation_invalid', 'project_not_found']);

/** The longest delay `setTimeout` keeps exactly. */
const MAX_TIMER_MS = 2 ** 31 - 1;

function errorOf(response: TransportResponse): ProtocolError | undefined {
  const parsed = ErrorResponseSchema.safeParse(response.body);
  // The schema's optional fields admit `undefined`; a parsed body never holds one.
  return parsed.success ? (parsed.data.error as ProtocolError) : undefined;
}

/** The session as the coordinator last said, shared by every screen. */
class SessionStore {
  readonly #transport: Transport;
  readonly #now: () => number;
  readonly #listeners = new Set<(session: Session) => void>();
  #state: Session = { state: 'loading' };
  #loading = false;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(transport: Transport, now: () => number) {
    this.#transport = transport;
    this.#now = now;
  }

  get current(): Session {
    return this.#state;
  }

  subscribe(listener: (session: Session) => void): Unsubscribe {
    this.#listeners.add(listener);
    listener(this.#state);
    if (!this.#loading && this.#state.state === 'loading') {
      this.#loading = true;
      void this.#load();
    }
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** A request was refused as unauthenticated. */
  ended(): void {
    if (this.#state.state === 'signed_in') this.#set({ state: 'signed_out', expired: true });
  }

  signedOut(): void {
    this.#set({ state: 'signed_out', expired: false });
  }

  async #load(): Promise<void> {
    let response: TransportResponse;
    try {
      response = await this.#transport.send({ method: 'GET', path: '/v1/me' });
    } catch (error: unknown) {
      this.#set({ state: 'unavailable', error });
      return;
    } finally {
      this.#loading = false;
    }
    if (response.status === 401) {
      this.#set({ state: 'signed_out', expired: false });
      return;
    }
    const me = response.status === 200 ? readMe(response.body) : undefined;
    if (me === undefined) {
      const error = new CoordinatorReadError(response.status, errorOf(response)?.code);
      this.#set({ state: 'unavailable', error });
      return;
    }
    this.#set({ state: 'signed_in', user: me.user, expires_at: me.expires_at });
  }

  #set(state: Session): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#state = state;
    if (state.state === 'signed_in') this.#expireAt(Date.parse(state.expires_at));
    // `#expireAt` may already have ended a session past its expiry: send what is stored now.
    const current = this.#state;
    for (const listener of [...this.#listeners]) listener(current);
  }

  /** Sessions are never extended, so one ends at its expiry even if nothing else happens. */
  #expireAt(at: number): void {
    const delay = at - this.#now();
    if (delay <= 0) {
      this.#state = { state: 'signed_out', expired: true };
      return;
    }
    this.#timer = setTimeout(
      () => {
        if (this.#now() >= at) this.ended();
        else this.#expireAt(at);
      },
      Math.min(delay, MAX_TIMER_MS),
    );
  }
}

/** A person as the overview can name them: the viewer by login, anyone else by a short ID. */
function personFor(userId: string, viewer: SignedInUser): Person {
  if (userId === viewer.user_id) return { user_id: userId, name: `${viewer.login} (you)` };
  return { user_id: userId, name: `Member ${userId.slice(0, 12)}…` };
}

function featureFrom(room: Overview['rooms'][number], viewer: SignedInUser): FeatureSummary {
  const ids = [room.responsible_owner_id, ...room.packages.map((p) => p.owner_id)];
  return {
    feature_id: room.feature_id,
    title: room.title,
    goal: room.goal,
    people: [...new Set(ids)].map((id) => personFor(id, viewer)),
    agents: room.participating_run_ids.map((run_id) => ({ run_id, agent: `Agent ${run_id}` })),
    ...(room.last_report_at === null ? {} : { last_report: { at: room.last_report_at } }),
    open_obligations: room.unresolved.reconciliations,
    open_questions: room.unresolved.questions,
    open_change_requests: room.unresolved.change_requests,
    evidence: [],
  };
}

function answerOf(outcome: CommandOutcome): CreateInvitationAnswer {
  switch (outcome.status) {
    case 'committed': {
      const { token, role, expires_at } = outcome.result;
      if (
        typeof token === 'string' &&
        INVITATION_TOKEN.test(token) &&
        typeof expires_at === 'string' &&
        isRole(role)
      ) {
        return { state: 'created', token, role, expires_at };
      }
      return { state: 'created_link_lost' };
    }
    case 'outcome_unknown':
      return { state: 'unknown' };
    case 'rejected':
    case 'conflict':
      return { state: 'refused', message: outcome.error.message };
    case 'reconcile_required':
      return {
        state: 'refused',
        message: 'The project changed before this could be sent, so nothing was created. Try again.',
      };
    case 'not_sent':
      return { state: 'refused', message: outcome.error?.message ?? 'Nothing was sent. Try again.' };
  }
}

export function createCoordinatorSource(options: CoordinatorSourceOptions): DataSource {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const listRetryMs = options.listRetryMs ?? [250, 500, 1_000, 2_000, 3_000];
  const base = options.baseUrl.replace(/\/+$/, '');
  const raw = fetchTransport({
    baseUrl: base,
    credentials: { kind: 'session' },
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  // The session reads `/v1/me` itself, so its own 401 means signed out, never expired.
  const sessions = new SessionStore(raw, now);
  /** Every other request, the command client's included, so any 401 ends the session. */
  const transport: Transport = {
    async send(request: TransportRequest) {
      const response = await raw.send(request);
      if (response.status === 401) sessions.ended();
      return response;
    },
  };
  const clients = new Map<string, CoordinatorClient>();

  const clientFor = (projectId: string) => {
    let client = clients.get(projectId);
    if (client === undefined) {
      client = new CoordinatorClient({ transport, projectId, principal: 'human', now });
      clients.set(projectId, client);
    }
    return client;
  };

  const post = (path: string, body: unknown) =>
    transport.send({ method: 'POST', path, body: JSON.stringify(body) });

  /** Rejects after `timeoutMs`, so a lost answer becomes unknown instead of hanging. */
  const timed = <T>(promise: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out')), timeoutMs);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });

  const readProjects = async (): Promise<ProjectList> => {
    const response = await transport.send({ method: 'GET', path: '/v1/me/projects' });
    const list = response.status === 200 ? readProjectList(response.body) : undefined;
    if (list === undefined) throw new CoordinatorReadError(response.status, errorOf(response)?.code);
    return list;
  };

  const account: Account = {
    session: (listener) => sessions.subscribe(listener),
    signInUrl: `${base}/auth/github/start`,

    async signOut() {
      try {
        const response = await transport.send({ method: 'POST', path: '/auth/logout' });
        if (response.status !== 204) return false;
      } catch {
        return false;
      }
      sessions.signedOut();
      return true;
    },

    async previewInvitation(projectId, token): Promise<InvitationAnswer> {
      if (!isId('project', projectId) || !INVITATION_TOKEN.test(token)) return { state: 'unusable' };
      let response: TransportResponse;
      try {
        response = await post(`/v1/projects/${projectId}/invitations/preview`, { token });
      } catch (error: unknown) {
        return { state: 'unavailable', error };
      }
      if (response.status === 401) return { state: 'signed_out' };
      const preview = InvitationPreviewSchema.safeParse(response.body);
      if (response.status === 200 && preview.success) return { state: 'ready', preview: preview.data };
      const code = errorOf(response)?.code;
      if (code !== undefined && UNUSABLE.has(code)) return { state: 'unusable' };
      return { state: 'unavailable', error: new CoordinatorReadError(response.status, code) };
    },

    async acceptInvitation(projectId, token, requestId): Promise<AcceptAnswer> {
      if (!isId('project', projectId) || !INVITATION_TOKEN.test(token)) return { state: 'unusable' };
      let response: TransportResponse;
      try {
        response = await timed(
          post(`/v1/projects/${projectId}/invitations/accept`, { request_id: requestId, token }),
        );
      } catch {
        // It may have reached the coordinator: only the same request ID can find out.
        return { state: 'unknown' };
      }
      if (response.status === 401) return { state: 'signed_out' };
      const accepted = response.status === 200 ? readAccepted(response.body) : undefined;
      if (accepted !== undefined) return { state: 'accepted', ...accepted };
      const error = errorOf(response);
      if (error === undefined) return { state: 'unknown' };
      if (error.code === 'already_a_member') return { state: 'already_a_member' };
      if (UNUSABLE.has(error.code)) return { state: 'unusable' };
      if (error.code === 'outcome_unknown' || error.code === 'internal_error') return { state: 'unknown' };
      return { state: 'refused', error };
    },

    inviteMember(projectId, role) {
      let intent: Intent | undefined;
      return {
        async send() {
          const client = clientFor(projectId);
          try {
            if (intent === undefined) {
              // The command names the membership version it was decided against (rule H03).
              const response = await transport.send({
                method: 'GET',
                path: `/v1/projects/${projectId}/snapshot`,
              });
              const snapshot = response.status === 200 ? SnapshotSchema.safeParse(response.body) : undefined;
              if (snapshot?.success !== true) {
                return {
                  state: 'refused',
                  message:
                    errorOf(response)?.message ??
                    'The project’s current membership could not be read, so nothing was sent.',
                };
              }
              intent = client.prepare(
                'invitation.create',
                { role },
                { membership_policy_version: snapshot.data.membership_policy_version },
              );
            }
            return answerOf(await client.send(intent));
          } catch (error: unknown) {
            if (error instanceof OutcomeUnknownError) {
              return {
                state: 'refused',
                message: 'An earlier change’s outcome is still unknown. Reload, then try again.',
              };
            }
            return { state: 'refused', message: 'Nothing could be sent. Try again.' };
          }
        },
      };
    },
  };

  return {
    kind: 'coordinator',
    now,
    account,
    projects: once(readProjects),

    overview(projectId: string, listener: Listener<ProjectOverview>): Unsubscribe {
      if (!isId('project', projectId)) {
        listener({ state: 'no_access' });
        return () => undefined;
      }
      let active = true;
      listener({ state: 'loading' });
      const read = async (): Promise<ProjectOverview | 'no_access'> => {
        const response = await transport.send({ method: 'GET', path: `/v1/projects/${projectId}/overview` });
        const code = errorOf(response)?.code;
        // Checked first, and nothing else is read: a non-member sees no name, not even from the list.
        if (code !== undefined && NO_ACCESS.has(code)) return 'no_access';
        const overview = response.status === 200 ? OverviewSchema.safeParse(response.body) : undefined;
        if (overview?.success !== true || overview.data.project_id !== projectId) {
          throw new CoordinatorReadError(response.status, code);
        }
        const current = sessions.current;
        if (current.state !== 'signed_in') throw new CoordinatorReadError(401, 'unauthenticated');
        // The overview answered, so the viewer is a member. The project list is an index the
        // project updates shortly after a change, so a project joined a moment ago can be
        // missing from it for a while: read it again before giving up.
        let summary: ProjectSummary | undefined;
        for (let attempt = 0; ; attempt++) {
          summary = (await readProjects()).projects.find((p) => p.project_id === projectId);
          const wait = listRetryMs[attempt];
          if (summary !== undefined || wait === undefined || !active) break;
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
        if (summary === undefined) throw new CoordinatorReadError(200, undefined);
        return {
          project: { project_id: projectId, name: summary.name },
          viewer: { ...personFor(current.user.user_id, current.user), role: summary.role },
          // Needs your attention is worked out by #42. Until then, saying nothing needs the
          // viewer would be a claim this source can't back.
          attention: 'unavailable',
          features: overview.data.rooms.map((room) => featureFrom(room, current.user)),
        };
      };
      read().then(
        (value) => {
          if (!active) return;
          listener(value === 'no_access' ? { state: 'no_access' } : { state: 'ready', value });
        },
        (error: unknown) => active && listener({ state: 'unavailable', error }),
      );
      return () => {
        active = false;
      };
    },

    featureRoom: (_featureId, listener) => unavailableRead(listener),
    connections: (listener) => unavailableRead(listener),
  };
}

/** Rooms (#32) and connections (#31) are not read from the coordinator yet. */
function unavailableRead<T>(listener: Listener<T>): Unsubscribe {
  listener({ state: 'unavailable', error: new CoordinatorReadError(0, undefined) });
  return () => undefined;
}
