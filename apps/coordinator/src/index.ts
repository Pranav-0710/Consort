// The coordinator Worker: sign-in, ingress for every project, the per-project Durable Object
// class and the Directory (ADR 0002).
//
// No project route is reachable without authentication, except starting and polling a pairing,
// which are rate-limited instead (#21). Browsers authenticate with the session cookie from GitHub
// sign-in (#19), and paired devices with a bearer credential (#21). If any sign-in secret is
// missing or malformed, no browser is authenticated and sign-in answers 503. Projects are created
// only through `POST /v1/projects` (#20), which calls `init`.
import { sessionAuthenticator } from './auth/authenticator.js';
import { credentialAuthenticator, hasBearer } from './auth/credentials.js';
import { githubOAuth } from './auth/github.js';
import { handleAuth, isAuthPath } from './auth/routes.js';
import { authConfig, type AuthDeps, type AuthEnv, type DirectoryStub } from './auth/session.js';
import { DIRECTORY_NAME, Directory } from './directory/directory.js';
import { ProjectCoordinator } from './do/project-coordinator.js';
import { createLogger } from './log/log.js';
import { handleRequest, type CoordinatorStub } from './worker/router.js';
import type { ProjectDirectory } from './worker/routes/projects.js';

export { Directory, ProjectCoordinator };

// The RPC stub is cast to CoordinatorStub below; this fails to compile if any of the object's
// methods stops matching what the routes call.
type StubMatches = {
  [K in keyof CoordinatorStub]: ProjectCoordinator[K] extends (
    ...args: Parameters<CoordinatorStub[K]>
  ) => Awaited<ReturnType<CoordinatorStub[K]>>
    ? true
    : never;
};
const stubMatches: StubMatches = {
  applyCommand: true,
  issueCommandWindow: true,
  readReceipt: true,
  replay: true,
  snapshot: true,
  init: true,
  summary: true,
  room: true,
  overview: true,
  startPairing: true,
  reviewPairing: true,
  pollPairing: true,
  authenticateCredential: true,
  previewInvitation: true,
  acceptInvitation: true,
  fetch: true,
};
void stubMatches;

// The same check for the Directory's methods.
type DirectoryMatches = {
  [K in keyof DirectoryStub]: Directory[K] extends (
    ...args: Parameters<DirectoryStub[K]>
  ) => Awaited<ReturnType<DirectoryStub[K]>>
    ? true
    : never;
};
const directoryMatches: DirectoryMatches = {
  consumeOAuthState: true,
  signIn: true,
  authenticate: true,
  logout: true,
  signOutEverywhere: true,
  reserveProject: true,
  finishCreation: true,
  listProjects: true,
  logins: true,
  me: true,
};
void directoryMatches;

interface Env extends AuthEnv {
  readonly PROJECT_COORDINATOR: DurableObjectNamespace<ProjectCoordinator>;
  readonly DIRECTORY: DurableObjectNamespace<Directory>;
  readonly AUTH_RATE_LIMITER: RateLimit;
  readonly PAIRING_RATE_LIMITER: RateLimit;
  readonly GITHUB_CLIENT_ID?: string;
  readonly GITHUB_CLIENT_SECRET?: string;
}

const log = createLogger();

function authDeps(env: Env): AuthDeps | undefined {
  const config = authConfig(env);
  if (config === undefined || !env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) return undefined;
  return {
    config,
    directory: env.DIRECTORY.get(env.DIRECTORY.idFromName(DIRECTORY_NAME)) as unknown as DirectoryStub,
    github: githubOAuth({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET }),
    rateLimit: async (key) => (await env.AUTH_RATE_LIMITER.limit({ key })).success,
    log,
  };
}

/** The Directory's project methods, with the Worker's session epoch applied (#20). */
function projectDirectory(auth: AuthDeps): ProjectDirectory {
  const { directory, config } = auth;
  const epoch = config.epoch;
  return {
    reserve: (input) => directory.reserveProject({ epoch, ...input }),
    finish: (project_id, answer) => directory.finishCreation({ epoch, project_id, answer }),
    list: (user_id) => directory.listProjects({ epoch, user_id }),
    logins: (user_ids) => directory.logins({ epoch, user_ids }),
  };
}

export default {
  fetch(request, env): Promise<Response> {
    const auth = authDeps(env);
    if (isAuthPath(new URL(request.url).pathname)) return handleAuth(request, auth);
    const coordinatorFor = (projectId: string) =>
      env.PROJECT_COORDINATOR.get(
        env.PROJECT_COORDINATOR.idFromName(projectId),
      ) as unknown as CoordinatorStub;
    const session = auth === undefined ? undefined : sessionAuthenticator(auth);
    const bearer = credentialAuthenticator({ coordinatorFor, log });
    return handleRequest(request, {
      // A request with an Authorization header is a device's, and never falls back to a cookie.
      authenticate: (req, target) =>
        hasBearer(req) ? bearer(req, target) : (session?.authenticate(req, target) ?? Promise.resolve(null)),
      ...(session === undefined ? {} : { credentialOf: session.credentialOf }),
      // Without configuration no browser is allowed in.
      allowedOrigins: auth === undefined ? [] : [auth.config.webOrigin],
      ...(auth === undefined ? {} : { projects: projectDirectory(auth) }),
      coordinatorFor,
      rateLimit: async (key) => (await env.PAIRING_RATE_LIMITER.limit({ key })).success,
    });
  },
} satisfies ExportedHandler<Env>;
