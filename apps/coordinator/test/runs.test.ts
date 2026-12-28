// Connections, runs and checkouts (#24; AC01, AC10; rules H07 and H11; invariant 8; stress D03,
// D05, D06, E01), through the Worker's routes and the production registry. An adapter pairs, opens
// its connection, registers a run and acts as it, naming the run and generation in headers.
//
// The issue's `stale_connection_generation` is the protocol's `connection_fenced`, and its
// "superseded" is the protocol's closing reason `fenced`.
import {
  CAPABILITY_FLAGS,
  CONNECTION_GENERATION_HEADER,
  ConnectionsSchema,
  formatId,
  OverviewSchema,
  PollPairingResponseSchema,
  PROTOCOL_VERSION,
  RUN_HEADER,
  StartPairingResponseSchema,
  untrusted,
  type CommandType,
  type ConnectionView,
} from '@consort/protocol';
import { describe, expect, it } from 'vitest';

import { socketCredential } from '../src/auth/credentials.js';
import type { Principal } from '../src/mutations/principal.js';
import { PROJECT_AUTHORITY } from '../src/mutations/production.js';
import { enqueueInboxItem } from '../src/outbox/store.js';
import { OBSERVATION_PERIOD_MS } from '../src/runs/store.js';

import { requestId } from './support/harness.js';
import {
  ANA,
  BEN,
  CAL,
  projectId,
  world,
  type Human,
  type HttpBody,
  type Project,
} from './support/projects.js';
import { ack, connect, hello } from './support/sockets.js';

type World = ReturnType<typeof world>;

const A = projectId(1);
const B = projectId(2);
const CHECKOUT = {
  repository: 'acme/checkout',
  worktree: 'checkout-backend',
  branch: 'feat/retries',
  commit: 'c'.repeat(40),
  dirty: false,
};
const CLIENT = { name: 'claude-code', version: '2.3.0' };
const disabled = { state: 'disabled', reason: 'Not tested yet.' };
const NONE = Object.fromEntries(CAPABILITY_FLAGS.map((flag) => [flag, disabled]));
const OPEN = {
  client: CLIENT,
  adapter_version: '0.1.0',
  session_origin: 'developer_session',
  capabilities: NONE,
};
const AGREEMENT = {
  goal: 'Idempotent charges',
  requirements: [{ id: 'R1', text: 'Retries carry a request ID.' }],
  acceptance_criteria: [{ id: 'AC1', text: 'No double charge.' }],
};

function value<T>(response: { status: number; body: HttpBody }): T {
  if (response.status !== 200) throw new Error(`${response.status} ${JSON.stringify(response.body)}`);
  return (response.body as unknown as { result: T }).result;
}

function events(p: Project, prefix = '') {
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
function setup(w: World = world(), id = A) {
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

interface Run {
  readonly run_id: string;
  readonly checkout_id: string;
  readonly record_version: number;
  readonly context_generation: number;
}
interface Connection {
  readonly connection_id: string;
  readonly connection_generation: number;
}

/** A paired adapter, as `who` confirmed it for `packages`. */
async function pair(w: World, p: Project, who: Human, packages: readonly string[]) {
  const ip = { 'cf-connecting-ip': '203.0.113.7' };
  const base = `/v1/projects/${p.id}`;
  const started = await w.http(
    null,
    'POST',
    `${base}/pairings`,
    {
      kind: 'adapter',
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
async function running(s = setup()) {
  const adapter = await pair(s.w, s.p, BEN, [s.backend, s.payments]);
  const connection = await adapter.open();
  const run = value<Run>(await adapter.register(connection, s.backend));
  return { ...s, adapter, connection, run };
}

async function connectionsOf(w: World, who: Human = ANA, id = A): Promise<ConnectionView[]> {
  const response = await w.http(who, 'GET', `/v1/projects/${id}/connections`);
  expect(response.status).toBe(200);
  return ConnectionsSchema.parse(response.body).connections;
}

/** Queues an answer for a run, standing in for the handlers that will (#29, #32). */
function queueFor(w: World, p: Project, run_id: string, scope: string): void {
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

const outboxOf = (p: Project, run_id: string) =>
  p.storage.db.prepare('SELECT state FROM outbox WHERE run_id = ?').all(run_id);

const update = (over: object = {}) => ({ ...CHECKOUT, ...over });

describe('opening a connection', () => {
  it('connection.open stores versions, session origin and capabilities, and each open raises the generation', async () => {
    const { w, p, backend } = setup();
    const adapter = await pair(w, p, BEN, [backend]);
    const first = await adapter.open();
    expect(first).toMatchObject({ connection_generation: 1, observation_period_seconds: 90 });
    const second = await adapter.open({
      ...OPEN,
      client: { name: 'claude-code', version: '2.4.0' },
      session_origin: 'platform_managed',
    });
    expect(second).toMatchObject({ connection_id: first.connection_id, connection_generation: 2 });
    expect((await connectionsOf(w))[0]?.connection).toMatchObject({
      connection_generation: 2,
      client: { version: '2.4.0' },
      adapter_version: '0.1.0',
      protocol_version: PROTOCOL_VERSION,
      session_origin: 'platform_managed',
      capabilities: NONE,
    });
    expect(events(p, 'connection.')).toMatchObject([
      {
        record_id: first.connection_id,
        source: 'adapter_observation',
        actor: { kind: 'adapter', credential_id: adapter.credential_id, user_id: BEN.user_id },
        payload: { connection_generation: 1 },
      },
      { payload: { connection_generation: 2, session_origin: 'platform_managed' } },
    ]);
  });

  it('after a second connection.open, writes and sockets on the earlier generation get stale_connection_generation, and the older socket is closed as superseded', async () => {
    const { p, adapter, connection, run, payments } = await running();
    const old = adapter.socket(run, connection);
    const next = await adapter.open();
    expect(old.last()).toMatchObject({ kind: 'closing', reason: 'fenced', code: 'connection_fenced' });
    expect(old.closed?.code).toBe(4409);

    const fenced = { status: 409, body: { error: { code: 'connection_fenced' } } };
    expect(await adapter.send('run.update_checkout', update(), run, connection)).toMatchObject(fenced);
    expect(await adapter.register(connection, payments)).toMatchObject(fenced);
    expect(
      p.core.openSocket({
        principal: adapter.principal(run, connection),
        credential: connection.connection_id,
      }),
    ).toMatchObject({ ok: false, error: { code: 'connection_fenced' } });
    // A command that got its headers right but still names the old generation inside is refused too.
    expect(
      await adapter.send('run.update_checkout', update(), run, next, {
        agent: { connection_generation: connection.connection_generation },
      }),
    ).toMatchObject(fenced);
    // The same run carries on under the new generation.
    expect((await adapter.send('run.update_checkout', update(), run, next)).status).toBe(200);
    expect(adapter.socket(run, next).closed).toBeUndefined();
  });

  it('a generation that was never opened is refused, and changes nothing', async () => {
    const { p, adapter, connection, run, payments } = await running();
    const before = events(p).length;
    const ahead = { ...connection, connection_generation: 9 };
    const mismatch = { status: 403, body: { error: { code: 'identity_mismatch' } } };
    expect(await adapter.send('run.update_checkout', update(), run, ahead)).toMatchObject(mismatch);
    expect(await adapter.register(ahead, payments)).toMatchObject(mismatch);
    expect(events(p)).toHaveLength(before);
  });

  it('a connection claiming managed turn start enables no extra operation', async () => {
    const s = setup();
    const plain = await pair(s.w, s.p, BEN, [s.backend]);
    const claims = await pair(s.w, s.p, CAL, [s.search]);
    const available = {
      state: 'detected',
      client_version: '2.3.0',
      detected_at: '2026-12-18T08:00:00.000Z',
    };
    const all = Object.fromEntries(CAPABILITY_FLAGS.map((flag) => [flag, available]));
    const one = await plain.open();
    const two = await claims.open({ ...OPEN, session_origin: 'platform_managed', capabilities: all });
    const runOne = value<Run>(await plain.register(one, s.backend));
    const runTwo = value<Run>(await claims.register(two, s.search));
    expect(CAPABILITY_FLAGS).toContain('managed_turn_start');
    const standing = (who: Principal) => {
      const result = PROJECT_AUTHORITY.resolve(s.p.storage.sql, who);
      if (!result.ok) throw new Error(result.error.code);
      return { role: result.authority.role, scope: [...(result.authority.scope as Set<string>)] };
    };
    expect(standing(plain.principal(runOne, one))).toEqual({ role: 'contributor', scope: [s.backend] });
    expect(standing(claims.principal(runTwo, two))).toEqual({ role: 'contributor', scope: [s.search] });
    // Neither may do what only people may, nor reach a package outside its credential.
    for (const [adapter, connection, run] of [
      [plain, one, runOne],
      [claims, two, runTwo],
    ] as const) {
      expect(
        (await adapter.send('feature.create', { title: 'x', goal: 'y' }, run, connection)).body.error?.code,
      ).toBe('principal_not_allowed');
      expect((await adapter.register(connection, s.frontend)).body.error?.code).toBe('scope_violation');
    }
  });
});

describe('registering a run', () => {
  it('run.register binds the run to its credential, person and package', async () => {
    const { p, adapter, connection, run, backend } = await running();
    expect(p.storage.db.prepare('SELECT * FROM runs').all()).toMatchObject([
      {
        run_id: run.run_id,
        credential_id: adapter.credential_id,
        user_id: BEN.user_id,
        package_id: backend,
        checkout_id: run.checkout_id,
        context_generation: 0,
        state: 'active',
      },
    ]);
    expect(events(p, 'run.')).toMatchObject([
      {
        type: 'run.registered',
        record_id: run.run_id,
        payload: { package_id: backend, connection_id: connection.connection_id, user_id: BEN.user_id },
      },
    ]);
  });

  it('registering a package outside scope gets scope_violation', async () => {
    const { p, adapter, connection, frontend, search } = await running();
    const before = events(p).length;
    for (const outside of [frontend, search]) {
      expect(await adapter.register(connection, outside)).toMatchObject({
        status: 403,
        body: { error: { code: 'scope_violation' } },
      });
    }
    expect(events(p)).toHaveLength(before);
  });

  it("substituting another participant's run_id gets identity_mismatch", async () => {
    const { w, p, adapter, connection, run, search } = await running();
    const other = await pair(w, p, CAL, [search]);
    const theirs = await other.open();
    const theirRun = value<Run>(await other.register(theirs, search));
    const mismatch = { status: 403, body: { error: { code: 'identity_mismatch' } } };
    // In the header, in the command's agent block, and in both.
    expect(
      await adapter.send('run.update_checkout', update(), run, connection, {
        agent: { run_id: theirRun.run_id },
      }),
    ).toMatchObject(mismatch);
    expect(
      await adapter.send('run.update_checkout', update(), theirRun, connection, {
        agent: { run_id: run.run_id, checkout_id: run.checkout_id },
      }),
    ).toMatchObject(mismatch);
    expect(await adapter.send('run.update_checkout', update(), theirRun, connection)).toMatchObject(mismatch);
    // An unknown run is answered the same way, so an ID cannot be probed.
    const unknown = { ...run, run_id: formatId('run', 'runNobody0001') };
    expect(await adapter.send('run.update_checkout', update(), unknown, connection)).toMatchObject(mismatch);
    // Nor can the other run be read or detached.
    expect(
      await w.http(null, 'GET', `/v1/projects/${A}/snapshot`, undefined, adapter.as(theirRun, connection)),
    ).toMatchObject(mismatch);
    expect(
      (
        await adapter.send('run.detach', { run_id: theirRun.run_id, reason: 'x' }, run, connection, {
          expected: { record_version: 1 },
        })
      ).body.error?.code,
    ).toBe('identity_mismatch');
    expect(p.storage.db.prepare('SELECT DISTINCT state FROM runs').all()).toEqual([{ state: 'active' }]);
  });

  it('a command naming a context generation the run does not have gets identity_mismatch', async () => {
    const { p, adapter, connection, run } = await running();
    const before = events(p).length;
    expect(
      await adapter.send('run.update_checkout', update({ branch: 'feat/other' }), run, connection, {
        agent: { context_generation: 1 },
      }),
    ).toMatchObject({
      status: 403,
      body: { error: { code: 'identity_mismatch', field: 'agent.context_generation' } },
    });
    expect(events(p)).toHaveLength(before);
  });

  it("registering on another credential's connection gets identity_mismatch", async () => {
    const { w, p, adapter, search, backend } = await running();
    const other = await pair(w, p, CAL, [search]);
    const theirs = await other.open();
    expect(await adapter.register(theirs, backend)).toMatchObject({
      status: 403,
      body: { error: { code: 'identity_mismatch', field: 'payload.connection_id' } },
    });
  });

  it('a credential scoped to P1 cannot register a P2 run or read P2 context', async () => {
    const w = world();
    const one = await running(setup(w, A));
    const two = await running(setup(w, B));
    const headers = one.adapter.as(one.run, one.connection);
    for (const [method, path] of [
      ['POST', 'command-windows'],
      ['GET', 'snapshot'],
      ['GET', 'events'],
      ['GET', 'connections'],
      ['GET', 'overview'],
      ['GET', `rooms/${two.feature}`],
    ] as const) {
      expect((await w.http(null, method, `/v1/projects/${B}/${path}`, undefined, headers)).status, path).toBe(
        401,
      );
    }
    // Naming P2's package or run inside P1 reaches nothing either.
    expect((await one.adapter.register(one.connection, two.backend)).status).not.toBe(200);
    expect(
      (await one.adapter.send('run.update_checkout', update(), two.run, one.connection)).body.error?.code,
    ).toBe('identity_mismatch');
    expect(two.p.storage.db.prepare('SELECT count(*) AS n FROM runs').get()).toEqual({ n: 1 });
  });

  it('startup marks the previous run on that package replaced', async () => {
    const { w, p, adapter, connection, run, backend } = await running();
    const socket = adapter.socket(run, connection);
    queueFor(w, p, run.run_id, backend);
    const next = value<Run>(await adapter.register(connection, backend));
    expect(next.run_id).not.toBe(run.run_id);
    expect(
      p.storage.db.prepare('SELECT run_id, state, replaced_by FROM runs ORDER BY registered_at, rowid').all(),
    ).toEqual([
      { run_id: run.run_id, state: 'replaced', replaced_by: next.run_id },
      { run_id: next.run_id, state: 'active', replaced_by: null },
    ]);
    // What waited for the replaced run is cancelled, never moved to the new one (§6).
    expect(outboxOf(p, run.run_id)).toEqual([{ state: 'cancelled' }]);
    expect(outboxOf(p, next.run_id)).toEqual([]);
    // Its socket ends as fenced, not revoked: the credential still works.
    expect(socket.last()).toMatchObject({ kind: 'closing', reason: 'fenced', code: 'run_not_active' });
    expect(await adapter.send('run.update_checkout', update(), run, connection)).toMatchObject({
      status: 409,
      body: { error: { code: 'run_not_active' } },
    });
    expect(events(p, 'run.').map((e) => [e.type, e.record_id])).toEqual([
      ['run.registered', run.run_id],
      ['run.replaced', run.run_id],
      ['run.registered', next.run_id],
    ]);
  });

  it('runs on different packages do not replace each other', async () => {
    const { w, p, adapter, connection, run, payments, feature } = await running();
    const second = value<Run>(await adapter.register(connection, payments));
    expect(p.storage.db.prepare('SELECT DISTINCT state FROM runs').all()).toEqual([{ state: 'active' }]);
    const overview = OverviewSchema.parse((await w.http(ANA, 'GET', `/v1/projects/${A}/overview`)).body);
    const room = overview.rooms.find((r) => r.feature_id === feature);
    expect([...(room?.participating_run_ids ?? [])].sort()).toEqual([run.run_id, second.run_id].sort());
  });

  it('a run acts on its own package only, though its credential covers more', async () => {
    const { p, adapter, connection, run, backend } = await running();
    const standing = PROJECT_AUTHORITY.resolve(p.storage.sql, adapter.principal(run, connection));
    expect(standing).toMatchObject({ ok: true });
    if (standing.ok) expect(standing.authority.scope).toEqual(new Set([backend]));
  });

  it('a retried run.register returns the first run and creates no second one', async () => {
    const { p, adapter, connection, payments } = await running();
    // A retry sends the same command again, window included.
    const same = { request: requestId(), window: await adapter.windowFor() };
    const payload = { ...connectionRef(connection), package_id: payments, checkout: CHECKOUT };
    const first = value<Run>(await adapter.send('run.register', payload, undefined, undefined, same));
    const again = value<Run>(await adapter.send('run.register', payload, undefined, undefined, same));
    expect(again.run_id).toBe(first.run_id);
    expect(p.storage.db.prepare('SELECT count(*) AS n FROM runs').get()).toEqual({ n: 2 });
  });

  it("a member who loses the package can no longer act through the credential's run", async () => {
    const { w, p, adapter, connection, run } = await running();
    const socket = adapter.socket(run, connection);
    const removed = w.send(p, ANA, 'member.remove', { user_id: BEN.user_id, reason: 'Left.' });
    expect(removed.ok).toBe(true);
    expect(socket.closed).toBeDefined();
    expect((await adapter.send('run.update_checkout', update(), run, connection)).status).toBe(401);
  });

  it('removing a member ends their runs in the same change', async () => {
    const { w, p, feature, adapter, connection, run, backend, payments, search } = await running();
    const second = value<Run>(await adapter.register(connection, payments));
    const other = await pair(w, p, CAL, [search]);
    const theirs = value<Run>(await other.register(await other.open(), search));
    queueFor(w, p, run.run_id, backend);
    const removed = w.send(p, ANA, 'member.remove', { user_id: BEN.user_id, reason: 'Left.' });
    expect(removed.ok).toBe(true);
    // Heard from a moment ago, but a revoked credential is never shown as connected.
    const views = await connectionsOf(w);
    expect(views.find((v) => v.credential_id === adapter.credential_id)).toMatchObject({
      state: 'revoked',
      status: { state: 'disconnected' },
      runs: [],
    });
    expect(views.find((v) => v.credential_id === other.credential_id)?.runs).toHaveLength(1);
    const overview = OverviewSchema.parse((await w.http(ANA, 'GET', `/v1/projects/${A}/overview`)).body);
    expect(overview.rooms.find((r) => r.feature_id === feature)?.participating_run_ids).toEqual([
      theirs.run_id,
    ]);
    expect(outboxOf(p, run.run_id)).toEqual([{ state: 'cancelled' }]);
    const ended = events(p, 'run.detached');
    expect(ended.map((e) => e.record_id).sort()).toEqual([run.run_id, second.run_id].sort());
    for (const event of ended) {
      expect(event).toMatchObject({ actor: { user_id: ANA.user_id }, payload: { reason: 'member_removed' } });
    }
  });

  it('demoting a member to reader ends their runs, and promoted again they register a new one', async () => {
    const { w, p, adapter, connection, backend } = await running();
    const role = (to: string) =>
      expect(w.send(p, ANA, 'member.set_role', { user_id: BEN.user_id, role: to }).ok).toBe(true);
    role('admin');
    expect((await connectionsOf(w))[0]?.runs).toHaveLength(1);
    role('reader');
    expect((await connectionsOf(w))[0]).toMatchObject({ state: 'active', runs: [] });
    expect(events(p, 'run.detached')).toMatchObject([{ payload: { reason: 'member_demoted' } }]);
    role('contributor');
    expect((await adapter.register(connection, backend)).status).toBe(200);
  });

  it('an adapter that names no run, or half of one, cannot act as one', async () => {
    const { w, adapter, connection, run } = await running();
    // As itself it may only connect and register.
    expect((await adapter.send('run.update_checkout', update())).body.error?.code).toBe(
      'principal_not_allowed',
    );
    expect(
      (await w.http(null, 'GET', `/v1/projects/${A}/snapshot`, undefined, adapter.bearer)).body.error?.code,
    ).toBe('principal_not_allowed');
    const generation = String(connection.connection_generation);
    for (const headers of [
      { [RUN_HEADER]: run.run_id },
      { [CONNECTION_GENERATION_HEADER]: generation },
      { [RUN_HEADER]: 'not-a-run', [CONNECTION_GENERATION_HEADER]: generation },
      { [RUN_HEADER]: run.run_id, [CONNECTION_GENERATION_HEADER]: '1e0' },
      { [RUN_HEADER]: run.run_id, [CONNECTION_GENERATION_HEADER]: '0' },
    ]) {
      const response = await w.http(null, 'GET', `/v1/projects/${A}/snapshot`, undefined, {
        ...adapter.bearer,
        ...headers,
      });
      expect(response, JSON.stringify(headers)).toMatchObject({
        status: 403,
        body: { error: { code: 'identity_mismatch' } },
      });
    }
  });

  it("run headers never change who a person's request comes from", async () => {
    const { w, connection, run } = await running();
    const headers = {
      [RUN_HEADER]: run.run_id,
      [CONNECTION_GENERATION_HEADER]: String(connection.connection_generation),
    };
    expect((await w.http(null, 'GET', `/v1/projects/${A}/snapshot`, undefined, headers)).status).toBe(401);
    expect((await w.http(CAL, 'GET', `/v1/projects/${A}/connections`, undefined, headers)).status).toBe(200);
  });
});

const connectionRef = (c: Connection) => ({
  connection_id: c.connection_id,
  connection_generation: c.connection_generation,
});

describe('checkouts', () => {
  it('a remote not matching the project repository gets checkout_mismatch', async () => {
    const { p, adapter, connection, run, payments } = await running();
    const before = events(p).length;
    const mismatch = { status: 409, body: { error: { code: 'checkout_mismatch' } } };
    const elsewhere = update({ repository: 'acme/website' });
    expect(await adapter.register(connection, payments, { checkout: elsewhere })).toMatchObject(mismatch);
    expect(await adapter.send('run.update_checkout', elsewhere, run, connection)).toMatchObject(mismatch);
    expect(events(p)).toHaveLength(before);
    // GitHub names are the same in any case, with or without `.git`.
    expect(
      (await adapter.register(connection, payments, { checkout: update({ repository: 'Acme/Checkout' }) }))
        .status,
    ).toBe(200);
  });

  it("a checkout is stored and listed under the project's own name for the repository", async () => {
    const { w, adapter, connection, payments } = await running();
    const checkout = update({ repository: 'Acme/Checkout.git' });
    const run = value<Run>(await adapter.register(connection, payments, { checkout }));
    const listed = async () =>
      (await connectionsOf(w))[0]?.runs.find((r) => r.run_id === run.run_id)?.checkout.repository;
    expect(await listed()).toBe('acme/checkout');
    const moved = { ...checkout, branch: 'feat/other' };
    value(await adapter.send('run.update_checkout', moved, run, connection));
    expect(await listed()).toBe('acme/checkout');
  });

  it('a project with no repository recorded accepts no checkout', async () => {
    const { p, adapter, connection, payments } = await running();
    p.storage.db.exec('UPDATE meta SET repository_remote = NULL');
    expect((await adapter.register(connection, payments)).body.error?.code).toBe('checkout_mismatch');
  });

  // Earlier acknowledgements themselves arrive with #25. What this issue owes them is that the
  // checkout they name is kept as it was, and that the run is marked.
  it('a branch or worktree change sets changed_since_ack and keeps earlier acknowledgements as history', async () => {
    const { w, p, adapter, connection, run } = await running();
    expect((await connectionsOf(w))[0]?.runs[0]?.changed_since_ack).toBe(false);
    const moved = value<{ checkout_id: string; changed: boolean }>(
      await adapter.send('run.update_checkout', update({ branch: 'feat/other' }), run, connection),
    );
    expect(moved.changed).toBe(true);
    expect((await connectionsOf(w))[0]?.runs[0]).toMatchObject({
      changed_since_ack: true,
      checkout: { checkout_id: moved.checkout_id, branch: 'feat/other' },
    });
    const now = { ...run, checkout_id: moved.checkout_id };
    const again = value<{ checkout_id: string }>(
      await adapter.send(
        'run.update_checkout',
        update({ branch: 'feat/other', worktree: 'second' }),
        now,
        connection,
      ),
    );
    expect(
      p.storage.db
        .prepare('SELECT checkout_id, run_id, branch, worktree FROM checkouts ORDER BY rowid')
        .all(),
    ).toEqual([
      {
        checkout_id: run.checkout_id,
        run_id: run.run_id,
        branch: 'feat/retries',
        worktree: 'checkout-backend',
      },
      {
        checkout_id: moved.checkout_id,
        run_id: run.run_id,
        branch: 'feat/other',
        worktree: 'checkout-backend',
      },
      { checkout_id: again.checkout_id, run_id: run.run_id, branch: 'feat/other', worktree: 'second' },
    ]);
    expect(events(p, 'run.checkout_changed')).toMatchObject([
      { source: 'adapter_observation', payload: { previous_checkout_id: run.checkout_id } },
      { payload: { previous_checkout_id: moved.checkout_id } },
    ]);
  });

  it('a new commit or dirty flag updates the same checkout, and an unchanged report writes no event', async () => {
    const { w, p, adapter, connection, run } = await running();
    const commit = 'd'.repeat(40);
    const same = value<{ checkout_id: string; changed: boolean }>(
      await adapter.send('run.update_checkout', update({ commit, dirty: true }), run, connection),
    );
    expect(same).toEqual({ checkout_id: run.checkout_id, changed: false });
    const [view] = await connectionsOf(w);
    expect(view?.runs[0]).toMatchObject({ changed_since_ack: false, checkout: { commit, dirty: true } });
    const before = events(p).length;
    value(await adapter.send('run.update_checkout', update({ commit, dirty: true }), run, connection));
    expect(events(p)).toHaveLength(before);
  });

  it('a retry that still names the earlier checkout succeeds; any other command must name the current one', async () => {
    const { adapter, connection, run } = await running();
    const same = { request: requestId(), window: await adapter.windowFor(run, connection) };
    const report = update({ branch: 'feat/other' });
    const first = value<{ checkout_id: string }>(
      await adapter.send('run.update_checkout', report, run, connection, same),
    );
    const again = value<{ checkout_id: string }>(
      await adapter.send('run.update_checkout', report, run, connection, same),
    );
    expect(again.checkout_id).toBe(first.checkout_id);
    const detach = { run_id: run.run_id, reason: 'done' };
    expect(
      (await adapter.send('run.detach', detach, run, connection, { expected: { record_version: 2 } })).body
        .error,
    ).toMatchObject({ code: 'identity_mismatch', field: 'agent.checkout_id' });
  });
});

describe('detaching a run', () => {
  it('run.detach stops future delivery and keeps history', async () => {
    const { w, p, adapter, connection, run, backend } = await running();
    const socket = adapter.socket(run, connection);
    queueFor(w, p, run.run_id, backend);
    const past = events(p).length;
    value(
      await adapter.send('run.detach', { run_id: run.run_id, reason: 'Session ended.' }, run, connection, {
        expected: { record_version: run.record_version },
      }),
    );
    expect(outboxOf(p, run.run_id)).toEqual([{ state: 'cancelled' }]);
    const sent = socket.items().length;
    queueFor(w, p, run.run_id, backend);
    expect(socket.last()).toMatchObject({ kind: 'closing', reason: 'fenced' });
    p.core.deliver();
    expect(socket.items()).toHaveLength(sent);
    expect(p.storage.db.prepare('SELECT state, ended_reason FROM runs').all()).toEqual([
      { state: 'detached', ended_reason: 'Session ended.' },
    ]);
    expect(p.storage.db.prepare('SELECT count(*) AS n FROM checkouts').get()).toEqual({ n: 1 });
    expect(events(p)).toHaveLength(past + 1);
    expect(events(p, 'run.detached')).toMatchObject([
      { record_id: run.run_id, payload: { reason: 'Session ended.' } },
    ]);
    expect((await connectionsOf(w))[0]?.runs).toEqual([]);
    // The run's own retry is told the run has ended, which is what it asked for.
    expect(
      (
        await adapter.send('run.detach', { run_id: run.run_id, reason: 'Session ended.' }, run, connection, {
          expected: { record_version: run.record_version },
        })
      ).body.error?.code,
    ).toBe('run_not_active');
    // The credential is unaffected: it can register again.
    expect((await adapter.register(connection, backend)).status).toBe(200);
  });

  it('the person a run acts for may detach it, and nobody else may', async () => {
    const { w, p, run } = await running();
    const detach = async (who: Human) => {
      const window = p.core.issueCommandWindow(who);
      if (!window.ok) throw new Error(window.error.code);
      return w.http(who, 'POST', `/v1/projects/${A}/commands`, {
        protocol_version: PROTOCOL_VERSION,
        project_id: A,
        request_id: requestId(),
        command_window_id: window.window.command_window_id,
        recovery_epoch: p.epoch,
        type: 'run.detach',
        payload: { run_id: run.run_id, reason: 'Stopping here.' },
        expected_versions: { record_version: 1 },
      });
    };
    expect((await detach(CAL)).body.error?.code).toBe('not_authorized');
    expect((await detach(BEN)).status).toBe(200);
  });
});

describe('the connections list', () => {
  it('lists credentials, scope, generation, versions, session origin, capability states with reasons, and last seen', async () => {
    const { w, adapter, connection, run, backend, payments } = await running();
    const seen = new Date(w.time.now()).toISOString();
    const [view, ...rest] = await connectionsOf(w, CAL);
    expect(rest).toEqual([]);
    expect(view).toMatchObject({
      credential_id: adapter.credential_id,
      kind: 'adapter',
      user_id: BEN.user_id,
      state: 'active',
      status: { state: 'connected', connection_generation: 1, last_observed_at: seen },
      connection: {
        connection_id: connection.connection_id,
        connection_generation: 1,
        client: CLIENT,
        adapter_version: '0.1.0',
        protocol_version: PROTOCOL_VERSION,
        session_origin: 'developer_session',
        capabilities: { ...NONE, managed_turn_start: disabled },
      },
      runs: [{ run_id: run.run_id, record_version: 1, package_id: backend, checkout: CHECKOUT }],
    });
    expect([...(view?.package_ids ?? [])].sort()).toEqual([backend, payments].sort());
  });

  it('a credential that never connected is listed as not connected', async () => {
    const { w, p, backend } = setup();
    await pair(w, p, BEN, [backend]);
    expect(await connectionsOf(w)).toMatchObject([
      { status: { state: 'not_connected' }, connection: null, runs: [] },
    ]);
  });

  it('only people read it', async () => {
    const { w, adapter, connection, run } = await running();
    for (const headers of [adapter.bearer, adapter.as(run, connection)]) {
      expect(await w.http(null, 'GET', `/v1/projects/${A}/connections`, undefined, headers)).toMatchObject({
        status: 403,
        body: { error: { code: 'principal_not_allowed' } },
      });
    }
    expect((await w.http(null, 'GET', `/v1/projects/${A}/connections`)).status).toBe(401);
  });

  it('never shows a credential, its hash or the machine label', async () => {
    const { w, adapter } = await running();
    const text = JSON.stringify((await w.http(ANA, 'GET', `/v1/projects/${A}/connections`)).body);
    expect(text).not.toContain(adapter.bearer.authorization.slice('Bearer '.length));
    expect(text).not.toMatch(/hash|laptop/);
  });
});

describe('last seen', () => {
  it('an adapter silent past the provisional period shows disconnected and never current', async () => {
    const { w, adapter, connection, run } = await running();
    const seen = new Date(w.time.now()).toISOString();
    w.time.advance(OBSERVATION_PERIOD_MS - 1);
    expect((await connectionsOf(w))[0]?.status.state).toBe('connected');
    w.time.advance(1);
    expect((await connectionsOf(w))[0]).toMatchObject({
      status: { state: 'disconnected', last_observed_at: seen },
      connection: { connection_generation: 1 },
    });
    // Heard from again, it is connected again.
    value(await adapter.send('run.update_checkout', update(), run, connection));
    expect((await connectionsOf(w))[0]?.status.state).toBe('connected');
  });

  it('what the coordinator sends never counts as hearing from the adapter; an acknowledgement does', async () => {
    const { w, p, adapter, connection, run, backend } = await running();
    const socket = adapter.socket(run, connection);
    w.time.advance(OBSERVATION_PERIOD_MS);
    queueFor(w, p, run.run_id, backend);
    p.core.deliver();
    w.send(p, ANA, 'feature.create', { title: 'Another', goal: 'Commit something' });
    expect((await connectionsOf(w))[0]?.status.state).toBe('disconnected');
    const snapshot = p.storage.db.prepare('SELECT count(*) AS n FROM events').get();
    const cursor = socket.items().at(-1)?.cursor;
    expect(cursor).toBeDefined();
    ack(p.core, socket, cursor!);
    expect((await connectionsOf(w))[0]?.status.state).toBe('connected');
    expect(p.storage.db.prepare('SELECT count(*) AS n FROM events').get()).toEqual(snapshot);
  });

  it('a fenced generation still sending does not make the connection look alive', async () => {
    const { w, adapter, connection, run } = await running();
    await adapter.open();
    w.time.advance(OBSERVATION_PERIOD_MS);
    await adapter.send('run.update_checkout', update(), run, connection);
    expect((await connectionsOf(w))[0]?.status.state).toBe('disconnected');
  });
});

describe("what a run's socket remembers", () => {
  it('its connection for an adapter, and the session for a person', async () => {
    const { adapter, connection, run } = await running();
    const of = socketCredential(() => Promise.resolve({ credential: 'session-1' }));
    const request = new Request('https://worker.test/');
    expect(await of(request, adapter.principal(run, connection))).toEqual({
      credential: connection.connection_id,
    });
    expect(await of(request, BEN)).toEqual({ credential: 'session-1' });
  });
});
