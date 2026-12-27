// Bearer authentication for credentials issued by pairing (#21).
//
// Devices send `Authorization: Bearer consort_collector_…` (or `consort_adapter_…`). The Worker
// hashes the credential and asks the project named in the path who it belongs to; the object
// sees only the hash. A credential is good for its own project only, so one from another project
// is simply unknown there (stress E01).
//
// Credentials are for devices, not browsers: a request that carries one and an `Origin` header
// is refused. An adapter credential authenticates nothing yet: it acts only through a run that
// connection.open and run.register (#24) bind, so until then it is answered `unauthenticated`.
// An evidence collector acts as itself, bound to the person who confirmed it and to no run.
import { PAIRED_CREDENTIAL, protocolError } from '@consort/protocol';

import type { Logger } from '../log/log.js';
import type { CoordinatorStub, RouterDeps } from '../worker/router.js';

import { sha256Hex } from './crypto.js';

const BEARER = /^Bearer (\S+)$/;

type Authenticate = RouterDeps['authenticate'];

/**
 * Chooses how a request is authenticated. One with an `Authorization` header is a device's, valid
 * or not, and never falls back to `person`: a bad credential sent with a good session cookie is
 * still refused.
 */
export function deviceOrPerson(device: Authenticate, person: Authenticate): Authenticate {
  return (request, target) =>
    request.headers.has('authorization') ? device(request, target) : person(request, target);
}

export function credentialAuthenticator(deps: {
  readonly coordinatorFor: (projectId: string) => CoordinatorStub;
  readonly log: Logger;
}): Authenticate {
  return async (request, target) => {
    if (request.headers.get('origin') !== null) return { refused: protocolError('origin_refused') };
    const token = BEARER.exec(request.headers.get('authorization') ?? '')?.[1];
    if (token === undefined || !PAIRED_CREDENTIAL.test(token)) return null;
    // Paired credentials belong to one project; routes outside a project don't take them.
    if (target.projectId === undefined) return null;
    let result;
    try {
      result = await deps.coordinatorFor(target.projectId).authenticateCredential(await sha256Hex(token));
    } catch {
      deps.log.error('auth.credential_lookup_failed', { project_id: target.projectId });
      return { refused: protocolError('project_unavailable') };
    }
    if (!result.ok) return null;
    if (result.value.kind !== 'evidence_collector') return null;
    return { kind: 'evidence_collector', collector_id: result.value.credential_id };
  };
}
