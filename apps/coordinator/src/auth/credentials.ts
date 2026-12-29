// Bearer authentication for credentials issued by pairing (#21).
//
// Devices send `Authorization: Bearer consort_collector_…` (or `consort_adapter_…`). The Worker
// hashes the credential and asks the project named in the path who it belongs to; the object
// sees only the hash. A credential is good for its own project only, so one from another project
// is simply unknown there (stress E01).
//
// Credentials are for devices, not browsers: a request that carries one and an `Origin` header
// is refused. An adapter acts for itself, or as one of its runs when it names one in the run and
// connection-generation headers (#24). The headers grant nothing: the object checks the run and
// generation against the credential on every request. An evidence collector acts as itself, bound
// to the person who confirmed it and to no run.
import {
  CONNECTION_GENERATION_HEADER,
  isId,
  PAIRED_CREDENTIAL,
  protocolError,
  RUN_HEADER,
} from '@consort/protocol';

import type { Logger } from '../log/log.js';
import type { CoordinatorStub, RouterDeps } from '../worker/router.js';

import { sha256Hex } from './crypto.js';

const BEARER = /^Bearer (\S+)$/;
const GENERATION = /^[1-9][0-9]{0,14}$/;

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
    if (!result.ok) return result.error.code === 'credential_revoked' ? { refused: result.error } : null;
    const { kind, credential_id, user_id, connection_id } = result.value;
    if (kind === 'evidence_collector') return { kind, collector_id: credential_id };
    const run_id = request.headers.get(RUN_HEADER);
    const generation = request.headers.get(CONNECTION_GENERATION_HEADER);
    if (run_id === null && generation === null) return { kind, credential_id, user_id };
    if (!isId('run', run_id)) {
      return { refused: protocolError('identity_mismatch', { field: RUN_HEADER }) };
    }
    if (connection_id === null || generation === null || !GENERATION.test(generation)) {
      return { refused: protocolError('identity_mismatch', { field: CONNECTION_GENERATION_HEADER }) };
    }
    return {
      kind: 'agent_run',
      user_id,
      connection_id,
      connection_generation: Number(generation),
      run_id,
    };
  };
}

/**
 * What a socket remembers about how it signed in: a run's connection, which stands for its
 * credential one to one, or a person's session from `person`.
 */
export function socketCredential(person: NonNullable<RouterDeps['credentialOf']>): typeof person {
  return (request, principal) =>
    principal.kind === 'agent_run'
      ? Promise.resolve({ credential: principal.connection_id })
      : person(request, principal);
}
