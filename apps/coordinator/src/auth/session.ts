// What sign-in needs from its surroundings (#19): the Directory, GitHub, a rate limiter and the
// Worker's secrets. Production builds these in index.ts; tests pass in-memory fakes.
import type { Logger } from '../log/log.js';
import type {
  DirectoryResult,
  InitAnswer,
  ProjectState,
  ReserveInput,
  DirectoryUser,
  SessionInfo,
  SessionInput,
  SignInInput,
} from '../directory/core.js';

import type { GitHubPort } from './github.js';

/** The Directory's RPC methods, as the Worker calls them. */
export interface DirectoryStub {
  consumeOAuthState(input: { epoch: number; state_hash: string }): Promise<DirectoryResult>;
  signIn(input: SignInInput): Promise<DirectoryResult<{ user: DirectoryUser }>>;
  authenticate(
    input: SessionInput & { project_id?: string },
  ): Promise<DirectoryResult<{ session: SessionInfo }>>;
  logout(input: SessionInput): Promise<DirectoryResult<{ revoked: boolean }>>;
  signOutEverywhere(input: SessionInput): Promise<DirectoryResult<{ revoked: number }>>;
  reserveProject(
    input: ReserveInput,
  ): Promise<DirectoryResult<{ project_id: string; state: 'creating' | 'active' }>>;
  finishCreation(input: {
    epoch: number;
    project_id: string;
    answer: InitAnswer;
  }): Promise<DirectoryResult<{ state: ProjectState }>>;
  listProjects(input: {
    epoch: number;
    user_id: string;
  }): Promise<DirectoryResult<{ projects: readonly { readonly project_id: string }[] }>>;
  logins(input: {
    epoch: number;
    user_ids: readonly string[];
  }): Promise<DirectoryResult<{ logins: Readonly<Record<string, string>> }>>;
  me(input: SessionInput): Promise<
    DirectoryResult<{
      user: DirectoryUser;
      session: SessionInfo;
      projects: readonly { readonly project_id: string }[];
    }>
  >;
}

export interface AuthConfig {
  /** `SESSION_EPOCH`: a positive integer that only ever increases (ADR 0002, "Session epoch"). */
  readonly epoch: number;
  /** `USER_ID_KEY`: set once, never rotated. */
  readonly userIdKey: string;
  /** `OAUTH_STATE_KEY`: signs the OAuth state cookie. Rotating it only fails sign-ins in flight. */
  readonly stateKey: string;
  /** The web app's origin, such as `https://consort.example`. Signed-in browsers return here. */
  readonly webOrigin: string;
}

export interface AuthDeps {
  readonly config: AuthConfig;
  readonly directory: DirectoryStub;
  readonly github: GitHubPort;
  /** True when this client may make another sign-in request now. */
  readonly rateLimit: (key: string) => Promise<boolean>;
  readonly log: Logger;
  readonly now?: () => number;
}

/** Worker secrets and variables, as Wrangler provides them. Every one is required. */
export interface AuthEnv {
  readonly SESSION_EPOCH?: string | undefined;
  readonly USER_ID_KEY?: string | undefined;
  readonly OAUTH_STATE_KEY?: string | undefined;
  readonly WEB_ORIGIN?: string | undefined;
}

/** Keys shorter than this are refused, so a placeholder can't be deployed by mistake. */
const MIN_KEY_LENGTH = 32;

/**
 * Reads the configuration, or undefined if anything is missing or malformed. The Worker then
 * authenticates nobody and answers sign-in with 503, rather than run with a weak or absent key.
 */
export function authConfig(env: AuthEnv): AuthConfig | undefined {
  const epoch = Number(env.SESSION_EPOCH);
  const { USER_ID_KEY: userIdKey, OAUTH_STATE_KEY: stateKey, WEB_ORIGIN: webOrigin } = env;
  if (!/^[1-9][0-9]{0,14}$/.test(env.SESSION_EPOCH ?? '') || !Number.isSafeInteger(epoch)) return undefined;
  if (userIdKey === undefined || userIdKey.length < MIN_KEY_LENGTH) return undefined;
  if (stateKey === undefined || stateKey.length < MIN_KEY_LENGTH) return undefined;
  if (webOrigin === undefined || !isWebOrigin(webOrigin)) return undefined;
  return { epoch, userIdKey, stateKey, webOrigin };
}

/** An https origin, or `http://localhost` for local development. `deploy.sh` accepts only https. */
function isWebOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    const local = url.protocol === 'http:' && url.hostname === 'localhost';
    return (url.protocol === 'https:' || local) && url.origin === value;
  } catch {
    return false;
  }
}
