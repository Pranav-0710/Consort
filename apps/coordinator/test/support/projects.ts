// Projects with real membership (#20): production authority and membership handlers, a shared
// clock, a real Directory, and a Worker wired to both. Only the runtime and GitHub are faked.
import { formatId, type CommandType, type Role } from '@consort/protocol';

import { newSession } from '../../src/auth/crypto.js';
import { credentialAuthenticator, deviceOrPerson } from '../../src/auth/credentials.js';
import { CoordinatorCore, type IndexBatch } from '../../src/do/core.js';
import { createLogger } from '../../src/log/log.js';
import { invitationTokenHash, policyVersion } from '../../src/membership/store.js';
import { PRODUCTION_HANDLERS, PROJECT_AUTHORITY } from '../../src/mutations/production.js';
import type { Principal } from '../../src/mutations/principal.js';
import { createRegistry } from '../../src/mutations/registry.js';
import { handleRequest, type CoordinatorStub, type RouterDeps } from '../../src/worker/router.js';
import type { ProjectDirectory } from '../../src/worker/routes/projects.js';

import { clock, directory, T0, WORKER } from './directory.js';
import { commandText, requestId } from './harness.js';
import { testHost } from './sockets.js';
import { memoryStorage, type TestStorage } from './sqlite.js';

/** A route's JSON answer, with the fields tests read. */
export interface HttpBody {
  readonly project_id?: string;
  readonly projects?: readonly unknown[];
  readonly error?: { readonly code: string; readonly field?: string };
  readonly [key: string]: unknown;
}

export type Human = Principal & { readonly kind: 'human' };

/** People with Directory-shaped user IDs. */
export const person = (n: number): Human => ({
  kind: 'human',
  user_id: formatId('user', n.toString(16).padStart(32, '0')),
});

export const ANA = person(1);
export const BEN = person(2);
export const CAL = person(3);
export const LOGINS: Record<string, string> = {
  [ANA.user_id]: 'ana',
  [BEN.user_id]: 'ben',
  [CAL.user_id]: 'cal',
};

export const projectId = (n: number) => formatId('project', `project${String(n).padStart(6, '0')}`);

export interface Project {
  readonly id: string;
  readonly core: CoordinatorCore;
  readonly storage: TestStorage;
  readonly host: ReturnType<typeof testHost>;
  readonly errors: unknown[];
  epoch: string;
  /** Calls to `init`, as the object would receive them. */
  readonly inits: number[];
}

/** A Directory, projects and a Worker, all on one clock. */
export function world() {
  const time = clock();
  const dir = directory({ now: time.now });
  const projects = new Map<string, Project>();
  const down = new Set<string>();

  const project = (id: string): Project => {
    let found = projects.get(id);
    if (found === undefined) {
      const storage = memoryStorage();
      const host = testHost();
      const errors: unknown[] = [];
      const core = new CoordinatorCore(storage, {
        registry: createRegistry({ authority: PROJECT_AUTHORITY, handlers: PRODUCTION_HANDLERS }),
        sockets: host,
        now: () => new Date(time.now()),
        reportError: (error) => errors.push(error),
      });
      core.start();
      found = { id, core, storage, host, errors, epoch: '', inits: [] };
      projects.set(id, found);
    }
    return found;
  };

  /** Creates a project directly in its object, bypassing the Directory, for core-level tests. */
  const create = (id: string, creator: Human, name = 'Checkout'): Project => {
    const p = project(id);
    const created = p.core.init({
      project_id: id,
      created_by: creator.user_id,
      request_id: requestId(),
      name,
      repository_remote: 'acme/checkout',
    });
    if (!created.ok) throw new Error(`init failed: ${created.reason}`);
    p.epoch = created.recovery_epoch;
    return p;
  };

  /** A command from `who`, with a fresh window and the current membership-policy version. */
  const command = (
    p: Project,
    who: Principal,
    type: CommandType,
    payload: unknown,
    request = requestId(),
  ) => {
    const window = p.core.issueCommandWindow(who);
    const versioned = type !== 'invitation.revoke' && type !== 'feature.create';
    return commandText(type, payload, {
      epoch: p.epoch,
      project: p.id,
      request,
      as: who,
      window: window.ok ? window.window.command_window_id : 'cw_none0000000000000',
      expected: versioned ? { membership_policy_version: policyVersion(p.storage.sql) } : {},
    });
  };

  /** Sends a command from `who` straight to the project's core. */
  const send = (p: Project, who: Principal, type: CommandType, payload: unknown, request = requestId()) =>
    p.core.applyCommand(who, command(p, who, type, payload, request));

  /** Invites someone with `role`, returning the token shown to the inviter. */
  const invite = (p: Project, by: Principal, role: Role = 'contributor'): string => {
    const result = send(p, by, 'invitation.create', { role });
    if (!result.ok) throw new Error(`invite failed: ${result.error.code}`);
    return (result.result as { token: string }).token;
  };

  const accept = (p: Project, who: Principal, token: string, request = requestId()) =>
    p.core.acceptInvitation(who, { request_id: request, token_hash: invitationTokenHash(token) });

  /** Makes `who` a member with `role`, through an invitation from `by`. */
  const join = (p: Project, by: Principal, who: Principal, role: Role = 'contributor') => {
    const accepted = accept(p, who, invite(p, by, role));
    if (!accepted.ok) throw new Error(`accept failed: ${accepted.error.code}`);
  };

  /** Runs one index delivery from a project, as its alarm would. */
  const deliver = (p: Project, fail = false): IndexBatch | undefined => {
    const batch = p.core.claimIndexUpdates();
    if (batch === undefined) return undefined;
    if (fail) {
      p.core.indexDelivered(batch, new Error('directory down'));
      return batch;
    }
    const applied = dir.core.applyIndexUpdates(batch);
    p.core.indexDelivered(batch, applied.ok ? undefined : new Error(applied.code));
    return batch;
  };

  /** Signs a person in to the Directory, so it knows them. */
  const signIn = async (who: Human) => {
    const session = await newSession();
    const result = dir.core.signIn({
      epoch: 1,
      user_id: who.user_id,
      github_id: Number.parseInt(who.user_id.slice(-8), 16),
      login: LOGINS[who.user_id] ?? 'someone',
      session_hash: session.hash,
      session_id: session.session_id,
    });
    if (!result.ok) throw new Error(`sign-in failed: ${result.code}`);
  };

  const stubFor = (id: string): CoordinatorStub => {
    const p = project(id);
    const guard = <T>(fn: () => T): Promise<T> =>
      down.has(id) ? Promise.reject(new Error('object unavailable')) : Promise.resolve(fn());
    return {
      applyCommand: (who, text) => guard(() => p.core.applyCommand(who, text)),
      issueCommandWindow: (who) => guard(() => p.core.issueCommandWindow(who)),
      readReceipt: (who, request) => guard(() => p.core.readReceipt(who, request)),
      replay: (who, cursor) => guard(() => p.core.replay(who, cursor)),
      snapshot: (who) => guard(() => p.core.snapshot(who)),
      init: (input) =>
        guard(() => {
          p.inits.push(time.now());
          const result = p.core.init(input);
          if (result.ok) p.epoch = result.recovery_epoch;
          return result;
        }),
      summary: (who) => guard(() => p.core.summary(who)),
      room: (who, feature) => guard(() => p.core.room(who, feature)),
      overview: (who) => guard(() => p.core.overview(who)),
      connections: (who) => guard(() => p.core.connections(who)),
      runStatus: (who, run) => guard(() => p.core.runStatus(who, run)),
      runContext: (who, run) => guard(() => p.core.runContext(who, run)),
      startPairing: (input, client) => guard(() => p.core.startPairing(input, client)),
      reviewPairing: (who, hash) => guard(() => p.core.reviewPairing(who, hash)),
      pollPairing: (hash) => guard(() => p.core.pollPairing(hash)),
      authenticateCredential: (hash) => guard(() => p.core.authenticateCredential(hash)),
      previewInvitation: (hash) => guard(() => p.core.previewInvitation(hash)),
      acceptInvitation: (who, input) => guard(() => p.core.acceptInvitation(who, input)),
      fetch: () => Promise.reject(new Error('unused')),
    };
  };

  const projectsPort: ProjectDirectory = {
    reserve: (input) => Promise.resolve(dir.core.reserveProject({ epoch: 1, ...input })),
    finish: (project_id, answer) =>
      Promise.resolve(dir.core.finishCreation({ epoch: 1, project_id, answer })),
    list: (user_id) => Promise.resolve(dir.core.listProjects({ epoch: 1, user_id })),
    logins: (user_ids) => Promise.resolve(dir.core.logins({ epoch: 1, user_ids })),
  };

  /** Requests each client may still make on the pairing routes; unlimited when unset (#21). */
  const rateBudget = new Map<string, number>();

  /**
   * The Worker, choosing between a device's credential and a person as the deployed Worker does,
   * but with a person named in `x-test-user` instead of signed in.
   */
  const router: RouterDeps = {
    authenticate: deviceOrPerson(
      credentialAuthenticator({ coordinatorFor: stubFor, log: createLogger(() => undefined) }),
      (request) => {
        const id = request.headers.get('x-test-user');
        return Promise.resolve(id === null ? null : { kind: 'human', user_id: id });
      },
    ),
    allowedOrigins: [],
    coordinatorFor: stubFor,
    projects: projectsPort,
    rateLimit: (key) => {
      const left = rateBudget.get(key);
      if (left === undefined) return Promise.resolve(true);
      rateBudget.set(key, left - 1);
      return Promise.resolve(left > 0);
    },
  };

  const http = async (
    who: Human | null,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const response = await handleRequest(
      new Request(`${WORKER}${path}`, {
        method,
        headers: { ...(who === null ? {} : { 'x-test-user': who.user_id }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      router,
    );
    const text = await response.text();
    return {
      status: response.status,
      body: (text === '' ? {} : JSON.parse(text)) as HttpBody,
    };
  };

  return {
    time,
    dir,
    projects,
    project,
    create,
    command,
    send,
    invite,
    accept,
    join,
    deliver,
    signIn,
    router,
    http,
    rateBudget,
    down,
    T0,
  };
}
