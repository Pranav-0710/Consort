// The Directory Durable Object (ADR 0002, issue #19): one instance, named `directory`.
//
// A thin wrapper, like ProjectCoordinator: all logic is in DirectoryCore. Migrations run in
// blockConcurrencyWhile, so nothing is served before the schema is current. It sets no timers
// and holds no sockets, so it can hibernate between requests (ADR 0002, "Plan terms").
import { DurableObject } from 'cloudflare:workers';

import { alarmPort, storagePort, type ProjectCoordinator } from '../do/project-coordinator.js';
import { createLogger } from '../log/log.js';

import { runDirectoryAlarm } from './closer.js';
import { finishCreations } from './creation.js';
import { DIRECTORY_NAME } from './name.js';
import {
  DirectoryCore,
  type IndexUpdateInput,
  type InitAnswer,
  type ProjectState,
  type ReserveInput,
  type DirectoryResult,
  type DirectoryUser,
  type SessionInfo,
  type SessionInput,
  type SignInInput,
} from './core.js';

export { DIRECTORY_NAME };

/** The Directory reaches projects to end web sessions in them and to finish their creation. */
export interface DirectoryEnv {
  readonly PROJECT_COORDINATOR: DurableObjectNamespace<ProjectCoordinator>;
}

export class Directory extends DurableObject<DirectoryEnv> {
  readonly #core: DirectoryCore;

  constructor(ctx: DurableObjectState, env: DirectoryEnv) {
    super(ctx, env);
    this.#core = new DirectoryCore(storagePort(ctx.storage), {
      alarm: alarmPort(ctx.storage, () => this.#core.alarmWriteFailed()),
    });
    void ctx.blockConcurrencyWhile(async () => {
      const state = this.#core.start();
      if (state.status === 'failed') console.error('directory schema failed', state.version);
    });
  }

  /** Forgets what can no longer matter, then ends revoked sessions in the projects they used. */
  override async alarm(): Promise<void> {
    const projects = this.env.PROJECT_COORDINATOR;
    const log = createLogger();
    await runDirectoryAlarm(
      this.#core,
      async (projectId, closure) => projects.get(projects.idFromName(projectId)).closeSubscriptions(closure),
      log,
    );
    await finishCreations(
      this.#core,
      async (job) =>
        projects.get(projects.idFromName(job.project_id)).init({
          project_id: job.project_id,
          created_by: job.created_by,
          request_id: job.request_id,
          ...job.payload,
        }),
      log,
    );
  }

  reserveProject(input: ReserveInput): DirectoryResult<{ project_id: string; state: 'creating' | 'active' }> {
    return this.#core.reserveProject(input);
  }

  finishCreation(input: {
    epoch: number;
    project_id: string;
    answer: InitAnswer;
  }): DirectoryResult<{ state: ProjectState }> {
    return this.#core.finishCreation(input);
  }

  listProjects(input: {
    epoch: number;
    user_id: string;
  }): DirectoryResult<{ projects: readonly { readonly project_id: string }[] }> {
    return this.#core.listProjects(input);
  }

  logins(input: { epoch: number; user_ids: readonly string[] }): DirectoryResult<{
    logins: Readonly<Record<string, string>>;
  }> {
    return this.#core.logins(input);
  }

  /** Called only by project coordinators, from their index-update outbox. */
  applyIndexUpdates(input: IndexUpdateInput): DirectoryResult {
    return this.#core.applyIndexUpdates(input);
  }

  consumeOAuthState(input: { epoch: number; state_hash: string }): DirectoryResult {
    return this.#core.consumeOAuthState(input);
  }

  signIn(input: SignInInput): DirectoryResult<{ user: DirectoryUser }> {
    return this.#core.signIn(input);
  }

  authenticate(input: SessionInput & { project_id?: string }): DirectoryResult<{ session: SessionInfo }> {
    return this.#core.authenticate(input);
  }

  logout(input: SessionInput): DirectoryResult<{ revoked: boolean }> {
    return this.#core.logout(input);
  }

  signOutEverywhere(input: SessionInput): DirectoryResult<{ revoked: number }> {
    return this.#core.signOutEverywhere(input);
  }

  me(input: SessionInput): DirectoryResult<{
    user: DirectoryUser;
    session: SessionInfo;
    projects: readonly { readonly project_id: string }[];
  }> {
    return this.#core.me(input);
  }
}
