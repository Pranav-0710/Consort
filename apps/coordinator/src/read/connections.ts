// Every credential the project has issued, what its adapter last reported, and its active runs
// (#24, AC10). Built from stored records at read time: whether an adapter is connected is worked
// out from when it was last heard from, so silence shows as disconnected without anything having
// to notice it (invariant 8).
import type {
  Capabilities,
  ConnectedRun,
  Connections,
  ConnectionStatus,
  ConnectionView,
  PairingKind,
  SessionOrigin,
} from '@consort/protocol';

import type { SqlPort } from '../db/sql.js';
import { OBSERVATION_PERIOD_MS } from '../runs/store.js';

type Row = {
  readonly credential_id: string;
  readonly kind: PairingKind;
  readonly user_id: string;
  readonly package_ids: string;
  readonly state: ConnectionView['state'];
  readonly created_at: string;
  // From here on, null together when the credential never opened a connection.
  readonly connection_id: string | null;
  readonly generation: number;
  readonly client_name: string;
  readonly client_version: string;
  readonly adapter_version: string;
  readonly protocol_major: number;
  readonly protocol_minor: number;
  readonly session_origin: SessionOrigin;
  readonly capabilities: string;
  readonly opened_at: string;
  readonly last_seen_at: string;
};

type ActiveRun = {
  readonly credential_id: string;
  readonly run_id: string;
  readonly version: number;
  readonly package_id: string;
  readonly registered_at: string;
  readonly changed_since_ack: number;
  readonly checkout_id: string;
  readonly repository: string;
  readonly worktree: string;
  readonly branch: string;
  readonly commit_sha: string;
  readonly dirty: number;
  readonly reported_at: string;
};

/** What a credential's connection status is worked out from. */
export type Observed = Pick<Row, 'state' | 'generation' | 'last_seen_at'> & {
  readonly connection_id: string | null;
};

export function connectionStatus(row: Observed, now: Date): ConnectionStatus {
  if (row.connection_id === null) return { state: 'not_connected' };
  const expires = Date.parse(row.last_seen_at) + OBSERVATION_PERIOD_MS;
  // A revoked credential can do nothing more, however recently it was heard from.
  if (row.state === 'revoked') {
    return { state: 'disconnected', last_observed_at: row.last_seen_at, reason: 'revoked' };
  }
  if (expires <= now.getTime()) {
    return { state: 'disconnected', last_observed_at: row.last_seen_at };
  }
  return {
    state: 'connected',
    connection_generation: row.generation,
    last_observed_at: row.last_seen_at,
    observation_expires_at: new Date(expires).toISOString(),
  };
}

function runView(run: ActiveRun): ConnectedRun {
  return {
    run_id: run.run_id,
    record_version: run.version,
    package_id: run.package_id,
    registered_at: run.registered_at,
    checkout: {
      checkout_id: run.checkout_id,
      repository: run.repository,
      worktree: run.worktree,
      branch: run.branch,
      commit: run.commit_sha,
      dirty: run.dirty === 1,
      reported_at: run.reported_at,
    },
    changed_since_ack: run.changed_since_ack === 1,
  };
}

export function connections(sql: SqlPort, projectId: string, now: Date): Connections {
  const runs = new Map<string, ConnectedRun[]>();
  for (const run of sql
    .exec<ActiveRun>(
      `SELECT r.credential_id, r.run_id, v.version, r.package_id, r.registered_at, r.changed_since_ack,
       c.checkout_id, c.repository, c.worktree, c.branch, c.commit_sha, c.dirty, c.reported_at
     FROM runs r JOIN checkouts c ON c.checkout_id = r.checkout_id JOIN records v ON v.id = r.run_id
     WHERE r.state = 'active' ORDER BY r.registered_at, r.run_id`,
    )
    .toArray()) {
    const own = runs.get(run.credential_id) ?? [];
    own.push(runView(run));
    runs.set(run.credential_id, own);
  }
  const rows = sql
    .exec<Row>(
      `SELECT k.credential_id, k.kind, k.user_id, k.package_ids, k.state, k.created_at,
         c.connection_id, c.generation, c.client_name, c.client_version, c.adapter_version,
         c.protocol_major, c.protocol_minor, c.session_origin, c.capabilities, c.opened_at, c.last_seen_at
       FROM credentials k LEFT JOIN connections c ON c.credential_id = k.credential_id
       ORDER BY k.created_at DESC, k.credential_id`,
    )
    .toArray();
  return {
    project_id: projectId,
    connections: rows.map((row) => ({
      credential_id: row.credential_id,
      kind: row.kind,
      user_id: row.user_id,
      package_ids: JSON.parse(row.package_ids) as string[],
      state: row.state,
      issued_at: row.created_at,
      status: connectionStatus(row, now),
      connection:
        row.connection_id === null
          ? null
          : {
              connection_id: row.connection_id,
              connection_generation: row.generation,
              opened_at: row.opened_at,
              client: { name: row.client_name, version: row.client_version },
              adapter_version: row.adapter_version,
              protocol_version: { major: row.protocol_major, minor: row.protocol_minor },
              session_origin: row.session_origin,
              capabilities: JSON.parse(row.capabilities) as Capabilities,
            },
      runs: runs.get(row.credential_id) ?? [],
    })),
  };
}
