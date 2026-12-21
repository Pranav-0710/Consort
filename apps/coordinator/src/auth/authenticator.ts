// The session-cookie authenticator for project routes (#19, ADR 0002 "Cookies and Origin").
//
// Browsers send cookies on cross-site requests, WebSocket upgrades included, so a valid cookie
// alone doesn't prove the request came from Consort's web app. The router already refuses any
// request whose `Origin` names another site. This adds what only the authenticator can check,
// because only it knows a cookie was used:
//   - a request that can change state needs `Origin` set to the web app, and the custom header
//     `X-Consort-Client: web`, which a cross-site form can't send;
//   - a WebSocket upgrade needs `Origin` set to the web app (browsers can't add headers to one).
// Reads may omit `Origin`, because browsers leave it off same-origin GETs.
//
// A socket upgrade asks the Directory to record the session against the project before the
// socket opens, so a logout either refuses it or finds the record.
import { protocolError } from '@consort/protocol';

import type { Logger } from '../log/log.js';
import type { DirectoryRefusal } from '../directory/core.js';
import type { Principal } from '../mutations/principal.js';
import type { RouterDeps, SocketCredential } from '../worker/router.js';

import { readCookie, SESSION_COOKIE } from './cookies.js';
import { sha256Hex } from './crypto.js';
import type { AuthConfig, DirectoryStub } from './session.js';

/** Sent by the web client on every request that can change state. */
export const CLIENT_HEADER = 'x-consort-client';
export const CLIENT_HEADER_VALUE = 'web';

/** The only form of session cookie the Worker issues: `consort_web_` and 32 random bytes. */
const SESSION_TOKEN = /^consort_web_[A-Za-z0-9_-]{43}$/;

const SAFE_METHODS = new Set(['GET', 'HEAD']);

/** Whether a cookie-carrying request came from the web app, by the rules above. */
export function fromWebApp(request: Request, webOrigin: string, socket: boolean): boolean {
  const origin = request.headers.get('origin');
  if (socket) return origin === webOrigin;
  if (SAFE_METHODS.has(request.method)) return origin === null || origin === webOrigin;
  return origin === webOrigin && request.headers.get(CLIENT_HEADER) === CLIENT_HEADER_VALUE;
}

/** The session cookie's value, if it has the form the Worker issues. */
export function sessionToken(request: Request): string | undefined {
  const token = readCookie(request, SESSION_COOKIE);
  return token !== undefined && SESSION_TOKEN.test(token) ? token : undefined;
}

export function sessionAuthenticator(deps: {
  readonly config: AuthConfig;
  readonly directory: DirectoryStub;
  readonly log: Logger;
}): Pick<RouterDeps, 'authenticate' | 'credentialOf'> {
  // The session behind each authenticated request, for the socket's tag, expiry and epoch.
  const sessions = new WeakMap<Request, SocketCredential>();
  return {
    authenticate: async (request, target) => {
      const token = sessionToken(request);
      if (token === undefined) return null;
      if (!fromWebApp(request, deps.config.webOrigin, target.socket !== undefined)) {
        return { refused: protocolError('origin_refused') };
      }
      let result;
      try {
        result = await deps.directory.authenticate({
          epoch: deps.config.epoch,
          session_hash: await sha256Hex(token),
          ...(target.socket === undefined || target.projectId === undefined
            ? {}
            : { project_id: target.projectId }),
        });
      } catch {
        deps.log.error('auth.directory_failed', { project_id: target.projectId });
        return { refused: protocolError('sign_in_unavailable') };
      }
      if (!result.ok) return refusal(result.code, deps.log);
      const { session_id, expires_at, epoch } = result.session;
      sessions.set(request, { credential: session_id, session: { expires_at, epoch } });
      const principal: Principal = { kind: 'human', user_id: result.session.user_id };
      return principal;
    },
    credentialOf: (request) => Promise.resolve(sessions.get(request) ?? null),
  };
}

/** How a Directory refusal is answered: null is `unauthenticated`. */
export function refusal(
  code: DirectoryRefusal,
  log: Logger,
): { refused: ReturnType<typeof protocolError> } | null {
  switch (code) {
    case 'unauthenticated':
      return null;
    case 'limit_exceeded':
      return { refused: protocolError('limit_exceeded') };
    case 'account_deleting':
      return { refused: protocolError('account_deleting') };
    case 'state_reused':
      return null;
    case 'request_id_conflict':
      return { refused: protocolError('request_id_conflict', { field: 'request_id' }) };
    case 'project_closed':
      return { refused: protocolError('project_not_found') };
    case 'epoch_behind':
    case 'invalid_input':
    case 'unavailable':
      // An operator must act: a rollback past an epoch raise, a bug, or a failed migration.
      log.error('auth.directory_refused', { error_code: code });
      return { refused: protocolError('sign_in_unavailable') };
  }
}
