// Paired adapters and their runs, through the Worker's routes and the production registry (#24).
// An adapter pairs, opens its connection, registers a run and acts as it, naming the run and
// generation in headers.
import {
  CAPABILITY_FLAGS,
  CONNECTION_GENERATION_HEADER,
  ConnectionsSchema,
  formatId,
  PollPairingResponseSchema,
  PROTOCOL_VERSION,
  RUN_HEADER,
  StartPairingResponseSchema,
  untrusted,
  type CommandType,
  type ConnectionView,
  type PairingKind,
} from '@consort/protocol';
import { expect } from 'vitest';

import type { Principal } from '../../src/mutations/principal.js';
import { enqueueInboxItem } from '../../src/outbox/store.js';

import { requestId } from './harness.js';
import { ANA, BEN, CAL, projectId, world, type Human, type HttpBody, type Project } from './projects.js';
import { connect, hello } from './sockets.js';

export type World = ReturnType<typeof world>;

export const A = projectId(1);
export const B = projectId(2);
export const CHECKOUT = {
  repository: 'acme/checkout',
  worktree: 'checkout-backend',
  branch: 'feat/retries',
  commit: 'c'.repeat(40),
  dirty: false,
};
export const CLIENT = { name: 'claude-code', version: '2.3.0' };
export const disabled = { state: 'disabled', reason: 'Not tested yet.' };
export const NONE = Object.fromEntries(CAPABILITY_FLAGS.map((flag) => [flag, disabled]));
export const OPEN = {
  client: CLIENT,
  adapter_version: '0.1.0',
  session_origin: 'developer_session',
  capabilities: NONE,
};
export const AGREEMENT = {
  goal: 'Idempotent charges',
  requirements: [{ id: 'R1', text: 'Retries carry a request ID.' }],
  acceptance_criteria: [{ id: 'AC1', text: 'No double charge.' }],
};

export function value<T>(response: { status: number; body: HttpBody }): T {
  if (response.status !== 200) throw new Error(`${response.status} ${JSON.stringify(response.body)}`);
  return (response.body as unknown as { result: T }).result;
}

export function events(p: Project, prefix = '') {
  const rows = p.storage.db
    .prepare('SELECT type, record_id, payload, actor, source FROM events ORDER BY seq')
    .all() as { type: string; record_id: string; payload: string; actor: string; source: string }[];
  return rows
    .filter((row) => row.type.startsWith(prefix))
    .map((row) => ({
      ...row,
      payload: JSON.parse(row.payload) as Record<string, unknown>,
      actor: JSON.parse(row.actor) as Record<string, unknown>,
    }));
}

/** Ana's project, where Ben owns Backend and Payments, Cal owns Search, and Ana owns Frontend. */
export function setup(w: World = world(), id = A) {
  const p = w.create(id, ANA);
  w.join(p, ANA, BEN);
  w.join(p, ANA, CAL);
  const create = (type: CommandType, payload: object) => {
    const done = w.send(p, ANA, type, payload);
    if (!done.ok) throw new Error(done.error.code);
    return done.result as Record<string, string>;
  };
  const feature = create('feature.create', { title: 'Checkout', goal: 'Pay once' })['feature_id']!;
  const pkg = (owner: Human, title: string) =>
    create('package.create', {
      feature_id: feature,
      title,
      owner_id: owner.user_id,
      agreement: AGREEMENT,
    })['package_id']!;
  return {
    w,
    p,
    feature,
    backend: pkg(BEN, 'Backend'),
    payments: pkg(BEN, 'Payments'),
    search: pkg(CAL, 'Search'),
    frontend: pkg(ANA, 'Frontend'),
  };
}

export interface Run {
  readonly run_id: string;
  readonly checkout_id: string;
  readonly record_version: number;
  readonly context_generation: number;
}
export interface Connection {
  readonly connection_id: string;
  readonly connection_generation: number;
}

/** A paired adapter, or evidence collector, as `who` confirmed it for `packages`. */
export async function pair(
  w: World,
  p: Project,
  who: Human,
  packages: readonly string[],
  kind: PairingKind = 'adapter',
) {
  const ip = { 'cf-connecting-ip': '203.0.113.7' };
  const base = `/v1/projects/${p.id}`;
  const started = await w.http(
    null,
    'POST',
    `${base}/pairings`,
    {
      kind,
      machine_label: 'laptop',
      os: 'macOS 27.0',
      client: CLIENT,
      adapter_version: '0.1.0',
      protocol_version: PROTOCOL_VERSION,
      checkout: CHECKOUT,
    },
    ip,
  );
  const codes = StartPairingResponseSchema.parse(started.body);
  const seen = (await w.http(who, 'POST', `${base}/pairings/review`, { user_code: codes.user_code }))
    .body as unknown as { pairing_id: string; record_version: number };
  const window = p.core.issueCommandWindow(who);
  if (!window.ok) throw new Error(window.error.code);
  value(
    await w.http(who, 'POST', `${base}/commands`, {
      protocol_version: PROTOCOL_VERSION,
      project_id: p.id,
      request_id: requestId(),
      command_window_id: window.window.command_window_id,
      recovery_epoch: p.epoch,
      type: 'pairing.confirm',
      payload: { pairing_id: seen.pairing_id, package_ids: packages },
      expected_versions: { record_version: seen.record_version },
    }),
  );
  const polled = await w.http(null, 'POST', `${base}/pairings/poll`, { device_code: codes.device_code }, ip);
  const issued = PollPairingResponseSchema.parse(polled.body);
  if (issued.status !== 'issued') throw new Error(issued.status);
  const bearer = { authorization: `Bearer ${issued.credential}` };

  const as = (run?: Run, connection?: Connection): Record<string, string> =>
    run === undefined || connection === undefined
      ? bearer
      : {
          ...bearer,
          [RUN_HEADER]: run.run_id,
          [CONNECTION_GENERATION_HEADER]: String(connection.connection_generation),
        };
  /** A command window, or one nobody holds when it is refused, so the command says why. */
  const windowFor = async (run?: Run, connection?: Connection): Promise<string> => {
    const headers = as(run, connection);
    const { body } = await w.http(null, 'POST', `${base}/command-windows`, undefined, headers);
    return (body['command_window_id'] as string | undefined) ?? 'cw_none0000000000000';
  };
  /** Sends a command over HTTP: as the adapter itself, or as `run` on `connection`. */
  const send = async (
    type: CommandType,
    payload: object,
    run?: Run,
    connection?: Connection,
    options: { request?: string; window?: string; agent?: object; expected?: object } = {},
  ) => {
    const headers = as(run, connection);
    const window = options.window ?? (await windowFor(run, connection));
    return w.http(
      null,
      'POST',
      `${base}/commands`,
      {
        protocol_version: PROTOCOL_VERSION,
        project_id: p.id,
        request_id: options.request ?? requestId(),
        command_window_id: window,
        recovery_epoch: p.epoch,
        type,
        payload,
        expected_versions: options.expected ?? {},
        ...(run === undefined || connection === undefined
          ? {}
          : {
              agent: {
                connection_id: connection.connection_id,
                connection_generation: connection.connection_generation,
                run_id: run.run_id,
                context_generation: run.context_generation,
                checkout_id: run.checkout_id,
                ...options.agent,
              },
            }),
      },
      headers,
    );
  };
  const open = async (payload: object = OPEN) =>
    value<Connection & { observation_period_seconds: number }>(await send('connection.open', payload));
  const register = (connection: Connection, package_id: string, extra: object = {}) =>
    send('run.register', {
      connection_id: connection.connection_id,
      connection_generation: connection.connection_generation,
      package_id,
      checkout: CHECKOUT,
      ...extra,
    });
  const principal = (run: Run, connection: Connection): Principal & { kind: 'agent_run' } => ({
    kind: 'agent_run',
    user_id: who.user_id,
    connection_id: connection.connection_id,
    connection_generation: connection.connection_generation,
    run_id: run.run_id,
  });
  /** A live socket of `run`, opened as the Worker's upgrade route opens it. */
  const socket = (run: Run, connection: Connection) => {
    const who = principal(run, connection);
    const opened = connect(p.core, p.host, who, connection.connection_id);
    const snapshot = p.core.snapshot(who);
    if (!snapshot.ok) throw new Error(snapshot.error.code);
    hello(p.core, opened, snapshot.value.cursor);
    return opened;
  };
  return {
    credential_id: issued.credential_id,
    bearer,
    as,
    windowFor,
    send,
    open,
    register,
    principal,
    socket,
  };
}

/** Ben's adapter covering Backend and Payments, connected and running on Backend. */
export async function running(s = setup()) {
  const adapter = await pair(s.w, s.p, BEN, [s.backend, s.payments]);
  const connection = await adapter.open();
  const run = value<Run>(await adapter.register(connection, s.backend));
  return { ...s, adapter, connection, run };
}

export async function connectionsOf(w: World, who: Human = ANA, id = A): Promise<ConnectionView[]> {
  const response = await w.http(who, 'GET', `/v1/projects/${id}/connections`);
  expect(response.status).toBe(200);
  return ConnectionsSchema.parse(response.body).connections;
}

/** Queues an answer for a run, standing in for the handlers that will (#29, #32). */
export function queueFor(w: World, p: Project, run_id: string, scope: string): void {
  p.storage.transactionSync(() =>
    enqueueInboxItem(p.storage.sql, {
      run_id,
      scope,
      item: {
        type: 'question.answered',
        source_seq: 1,
        from: { kind: 'human', user_id: ANA.user_id },
        question_id: formatId('question', 'questionAAA1'),
        answer: untrusted('Use the request ID.'),
      },
      causal_request_id: requestId(),
      now: new Date(w.time.now()).toISOString(),
    }),
  );
}

export const outboxOf = (p: Project, run_id: string) =>
  p.storage.db.prepare('SELECT state FROM outbox WHERE run_id = ?').all(run_id);

export const update = (over: object = {}) => ({ ...CHECKOUT, ...over });
