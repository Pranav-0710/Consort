// The Directory Durable Object (ADR 0002, issue #19): one instance, named `directory`.
//
// A thin wrapper, like ProjectCoordinator: all logic is in DirectoryCore. Migrations run in
// blockConcurrencyWhile, so nothing is served before the schema is current. It sets no timers
// and holds no sockets, so it can hibernate between requests (ADR 0002, "Plan terms").
import { DurableObject } from 'cloudflare:workers';

import { alarmPort, storagePort, type ProjectCoordinator } from '../do/project-coordinator.js';
import { createLogger } from '../log/log.js';

import { runDirectoryAlarm } from './closer.js';
import {
  DirectoryCore,
  type DirectoryResult,
  type DirectoryUser,
  type SessionInfo,
  type SessionInput,
  type SignInInput,
} from './core.js';

/** The only instance's name. */
export const DIRECTORY_NAME = 'directory';

/** The Directory reaches projects only to end web sessions in them. */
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
    await runDirectoryAlarm(
      this.#core,
      async (projectId, closure) => projects.get(projects.idFromName(projectId)).closeSubscriptions(closure),
      createLogger(),
    );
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
