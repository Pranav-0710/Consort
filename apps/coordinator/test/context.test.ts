// Context generations, delivery observations, acknowledgements and run status (#25; AC06, AC07;
// rule H07; invariants 6 to 8; stress C04, D01, D02, D04, H06; findings F08, F09), through the
// Worker's routes and the production registry.
//
// The issue's `ack.record` is the protocol's `acknowledgement.record`. Its `acknowledged_older` is
// the status `outdated` within a generation, and `pending` with `earlier` across generations.
import { readdirSync, readFileSync } from 'node:fs';

import {
  formatId,
  OverviewSchema,
  RoomViewSchema,
  RunContextSchema,
  RunStatusSchema,
} from '@consort/protocol';
import { describe, expect, it } from 'vitest';

import { OBSERVATION_PERIOD_MS } from '../src/runs/store.js';

import {
  A,
  connectionsOf,
  events,
  pair,
  queueFor,
  running,
  update,
  value,
  type Connection,
  type Run,
} from './support/adapters.js';
import { requestId } from './support/harness.js';
import { ANA, BEN, CAL } from './support/projects.js';
import { ack } from './support/sockets.js';

type Started = Awaited<ReturnType<typeof running>>;
interface Begun {
  readonly context_generation: number;
  readonly bundle_digest: string;
}

/** Begins a context and returns the run as the adapter then knows it. */
async function begin(s: Started, run: Run = s.run, payload: object = { reason: 'startup' }) {
  const begun = value<Begun>(await s.adapter.send('context.begin', payload, run, s.connection));
  return { ...begun, run: { ...run, context_generation: begun.context_generation } };
}

const acknowledge = (s: Started, run: Run, bundle_digest: string, extra: object = {}) =>
  s.adapter.send(
    'acknowledgement.record',
    { context_generation: run.context_generation, bundle_digest, ...extra },
    run,
    s.connection,
  );

const supply = (s: Started, run: Run, bundle_digest: string) =>
  s.adapter.send(
    'delivery.observe',
    { observation: 'context_supplied', bundle_digest, checkpoint: 'SessionStart' },
    run,
    s.connection,
  );

async function statusOf(s: Started, run_id = s.run.run_id) {
  const response = await s.w.http(ANA, 'GET', `/v1/projects/${A}/runs/${run_id}/status`);
  expect(response.status).toBe(200);
  return RunStatusSchema.parse(response.body);
}

const readContext = (s: Started, run: Run, connection: Connection = s.connection, path = run.run_id) =>
  s.w.http(null, 'GET', `/v1/projects/${A}/runs/${path}/context`, undefined, s.adapter.as(run, connection));

/** Ben revises Backend's agreement to revision `from + 1`. */
function revise(s: Started, from = 1, goal = 'Idempotent charges and refunds') {
  const window = s.p.core.issueCommandWindow(BEN);
  if (!window.ok) throw new Error(window.error.code);
  const command = JSON.parse(
    s.w.command(s.p, BEN, 'agreement.revise', {
      package_id: s.backend,
      goal,
      requirements: [{ id: 'R1', text: 'Retries carry a request ID.' }],
      acceptance_criteria: [{ id: 'AC1', text: 'No double charge.' }],
      reason: 'Refunds too.',
    }),
  ) as { expected_versions: object };
  command.expected_versions = { ...command.expected_versions, agreement_version: from, owner_version: 1 };
  const done = s.p.core.applyCommand(BEN, JSON.stringify(command));
  if (!done.ok) throw new Error(done.error.code);
}

const rows = (s: Started, table: string) => s.p.storage.db.prepare(`SELECT * FROM ${table}`).all();

describe('context generations', () => {
  it('after two context.begin calls, commands carrying the older generation get stale_context_generation', async () => {
    const s = await running();
    const first = await begin(s);
    const second = await begin(s, first.run, { reason: 'compact' });
    expect([first.context_generation, second.context_generation]).toEqual([1, 2]);
    const before = events(s.p).length;
    for (const response of [
      await s.adapter.send('run.update_checkout', update({ branch: 'x' }), first.run, s.connection),
      await supply(s, first.run, first.bundle_digest),
      await acknowledge(s, first.run, first.bundle_digest),
    ]) {
      expect(response).toMatchObject({
        status: 409,
        body: { error: { code: 'stale_context_generation', field: 'agent.context_generation' } },
      });
    }
    expect(events(s.p)).toHaveLength(before);
    expect((await supply(s, second.run, second.bundle_digest)).status).toBe(200);
  });

  it('a context.begin whose answer was lost can be retried, and begun again from the generation it knew', async () => {
    const s = await running();
    const options = { request: requestId(), window: await s.adapter.windowFor(s.run, s.connection) };
    const send = () => s.adapter.send('context.begin', { reason: 'startup' }, s.run, s.connection, options);
    const first = value<Begun>(await send());
    const retried = await send();
    expect(retried.body['replayed']).toBe(true);
    expect(value<Begun>(retried)).toEqual(first);
    expect((await begin(s)).context_generation).toBe(2);
    // A generation the run never reached is still not its own.
    const ahead = { ...s.run, context_generation: 9 };
    expect(
      (await s.adapter.send('context.begin', { reason: 'resume' }, ahead, s.connection)).body,
    ).toMatchObject({ error: { code: 'identity_mismatch', field: 'agent.context_generation' } });
  });

  it('a resume without a confirmed session reports continuity unconfirmed', async () => {
    const s = await running();
    const continuity = async (run: Run, payload: object) => {
      const begun = await begin(s, run, payload);
      return [begun.run, (await statusOf(s)).context.continuity] as const;
    };
    expect((await statusOf(s)).context).toEqual({ generation: 0, continuity: 'unconfirmed' });
    let [run, seen] = await continuity(s.run, { reason: 'startup', client_session: 'one' });
    expect(seen).toBe('confirmed');
    for (const [payload, expected] of [
      [{ reason: 'resume' }, 'unconfirmed'],
      [{ reason: 'resume', client_session: 'two' }, 'unconfirmed'],
      // Naming the same wrong session again does not make it the one the run started in.
      [{ reason: 'compact', client_session: 'two' }, 'unconfirmed'],
      [{ reason: 'reconnect' }, 'unconfirmed'],
      [{ reason: 'resume', client_session: 'one' }, 'confirmed'],
      [{ reason: 'clear', client_session: 'three' }, 'confirmed'],
      [{ reason: 'compact', client_session: 'three' }, 'confirmed'],
      [{ reason: 'resume', client_session: 'one' }, 'unconfirmed'],
      // A cleared session nobody named cannot be confirmed later.
      [{ reason: 'clear' }, 'confirmed'],
      [{ reason: 'resume', client_session: 'three' }, 'unconfirmed'],
    ] as const) {
      [run, seen] = await continuity(run, payload);
      expect(seen, JSON.stringify(payload)).toBe(expected);
    }
  });

  it('the session a run registered with confirms no resume until the run starts or clears in it', async () => {
    const s = await running();
    let run = value<Run>(await s.adapter.register(s.connection, s.payments, { client_session: 'one' }));
    for (const [reason, expected] of [
      ['resume', 'unconfirmed'],
      ['resume', 'unconfirmed'],
      ['startup', 'confirmed'],
      ['resume', 'confirmed'],
    ] as const) {
      ({ run } = await begin(s, run, { reason, client_session: 'one' }));
      expect((await statusOf(s, run.run_id)).context.continuity).toBe(expected);
    }
  });
});

describe('the context bundle', () => {
  it('holds the current agreement, pins and targets, and its digest changes only when they do', async () => {
    const s = await running();
    // Nothing was begun, so there is no generation to read for.
    expect(await readContext(s, s.run)).toMatchObject({
      status: 409,
      body: { error: { code: 'stale_context_generation' } },
    });
    const { run, bundle_digest } = await begin(s);
    const read = async () => RunContextSchema.parse((await readContext(s, run)).body);
    expect(await read()).toMatchObject({
      run_id: run.run_id,
      context_generation: 1,
      package_id: s.backend,
      agreement: { revision: 1, goal: 'Idempotent charges', contract_versions: {} },
      contract_targets: {},
      bundle_digest,
    });
    // A new generation of the same agreement is the same bundle.
    const again = await begin(s, run, { reason: 'compact' });
    expect(again.bundle_digest).toBe(bundle_digest);

    revise(s);
    const contract = formatId('contract', 'contractAAA1');
    s.p.storage.db.exec(
      `INSERT INTO records (id, type, version, created_at, updated_at) VALUES ('${contract}', 'contract', 1, '', '')`,
    );
    s.p.storage.db.exec(
      `UPDATE agreement_revisions SET contract_versions = '{"${contract}":1}' WHERE revision = 2`,
    );
    const at = async () => RunContextSchema.parse((await readContext(s, again.run)).body);
    const pinned = await at();
    expect(pinned).toMatchObject({ agreement: { revision: 2 }, contract_targets: { [contract]: 1 } });
    expect(pinned.bundle_digest).not.toBe(bundle_digest);
    // The accepted contract moves on and the pin stays.
    s.p.storage.db.exec(`UPDATE records SET version = 2 WHERE id = '${contract}'`);
    const moved = await at();
    expect(moved).toMatchObject({
      agreement: { contract_versions: { [contract]: 1 } },
      contract_targets: { [contract]: 2 },
    });
    expect(moved.bundle_digest).not.toBe(pinned.bundle_digest);
  });

  it("an adapter cannot read another run's context", async () => {
    const s = await running();
    const { run } = await begin(s);
    const other = await pair(s.w, s.p, CAL, [s.search]);
    const theirs = await other.open();
    const theirRun = value<Run>(await other.register(theirs, s.search));
    const mismatch = { status: 403, body: { error: { code: 'identity_mismatch' } } };
    expect(await readContext(s, run, s.connection, theirRun.run_id)).toMatchObject(mismatch);
    // Another run of the same adapter, one of another credential in the headers, and one nobody has.
    const own = value<Run>(await s.adapter.register(s.connection, s.payments));
    expect(await readContext(s, own, s.connection, run.run_id)).toMatchObject(mismatch);
    expect(await readContext(s, theirRun)).toMatchObject(mismatch);
    expect(await readContext(s, run, s.connection, formatId('run', 'runNobody0001'))).toMatchObject(mismatch);
    // The adapter itself and a person are not runs.
    const path = `/v1/projects/${A}/runs/${run.run_id}/context`;
    for (const [who, headers] of [
      [null, s.adapter.bearer],
      [BEN, {}],
    ] as const) {
      expect((await s.w.http(who, 'GET', path, undefined, headers)).body.error?.code).toBe(
        'principal_not_allowed',
      );
    }
    expect((await readContext(s, run)).status).toBe(200);
  });

  it('an older connection generation cannot read the context', async () => {
    const s = await running();
    const { run } = await begin(s);
    await s.adapter.open();
    expect((await readContext(s, run)).body.error?.code).toBe('connection_fenced');
  });
});

describe('delivery observations', () => {
  it('context_supplied is stored once per subject, run, generation and kind', async () => {
    const s = await running();
    const { run, bundle_digest } = await begin(s);
    expect(value(await supply(s, run, bundle_digest))).toEqual({ recorded: true });
    expect(value(await supply(s, run, bundle_digest))).toEqual({ recorded: false });
    expect(rows(s, 'delivery_observations')).toHaveLength(1);
    expect(events(s.p, 'run.context_supplied')).toMatchObject([
      { source: 'adapter_observation', payload: { context_generation: 1, checkpoint: 'SessionStart' } },
    ]);
    // A new generation was given it again, which is a new fact.
    const next = await begin(s, run, { reason: 'compact' });
    expect((await statusOf(s)).context.supplied_at).toBeUndefined();
    expect(value(await supply(s, next.run, bundle_digest))).toEqual({ recorded: true });
    expect(rows(s, 'delivery_observations')).toHaveLength(2);
  });

  it('a supplied bundle the coordinator does not currently offer is refused and stores nothing', async () => {
    const s = await running();
    expect((await supply(s, s.run, 'a'.repeat(64))).body.error?.code).toBe('stale_context_generation');
    const { run, bundle_digest } = await begin(s);
    revise(s);
    expect((await supply(s, run, bundle_digest)).body.error).toMatchObject({
      code: 'stale_version',
      field: 'payload.bundle_digest',
    });
    expect(rows(s, 'delivery_observations')).toEqual([]);
  });

  it("an item's steps are counted apart from the context, and only for the run it was sent to", async () => {
    const s = await running();
    const { run } = await begin(s);
    queueFor(s.w, s.p, run.run_id, s.backend);
    const { item_id } = rows(s, 'outbox')[0] as { item_id: string };
    const observe = (payload: object, as = run) =>
      s.adapter.send('delivery.observe', { item_id, ...payload }, as, s.connection);
    expect((await statusOf(s)).delivery).toEqual({ queued: 1, adapter_received: 0, context_supplied: 0 });
    for (const recorded of [true, false]) {
      expect(value(await observe({ observation: 'adapter_received' }))).toEqual({ recorded });
    }
    expect((await statusOf(s)).delivery).toEqual({ queued: 1, adapter_received: 1, context_supplied: 0 });
    value(await observe({ observation: 'context_supplied', checkpoint: 'PostToolUse' }));
    const status = await statusOf(s);
    expect(status.delivery).toEqual({ queued: 1, adapter_received: 1, context_supplied: 1 });
    expect(status.context.supplied_at).toBeUndefined();
    expect(status.acknowledgement).toEqual({ state: 'pending' });
    expect(status.inbox.pending).toBe(1);
    expect(events(s.p, 'delivery.observed')).toHaveLength(2);

    const other = value<Run>(await s.adapter.register(s.connection, s.payments));
    expect((await observe({ observation: 'adapter_received' }, other)).body.error).toMatchObject({
      code: 'unknown_reference',
      field: 'payload.item_id',
    });
  });
});

describe('acknowledgements', () => {
  it('an acknowledgement naming a non-current generation or a different digest records nothing', async () => {
    const s = await running();
    // Before any context, there is nothing to acknowledge.
    expect((await acknowledge(s, s.run, 'a'.repeat(64))).body.error?.code).toBe('stale_context_generation');
    const first = await begin(s);
    const { run, bundle_digest } = await begin(s, first.run, { reason: 'compact' });
    const before = events(s.p).length;
    // The adapter is up to date, but the agent names what it was shown before the compaction.
    for (const context_generation of [1, 3]) {
      expect(await acknowledge(s, run, bundle_digest, { context_generation })).toMatchObject({
        status: 409,
        body: { error: { code: 'stale_context_generation', field: 'payload.context_generation' } },
      });
    }
    expect(await acknowledge(s, run, 'b'.repeat(64))).toMatchObject({
      status: 409,
      body: { error: { code: 'stale_version', field: 'payload.bundle_digest' } },
    });
    expect(rows(s, 'acknowledgements')).toEqual([]);
    expect(events(s.p)).toHaveLength(before);
    expect((await statusOf(s)).acknowledgement).toEqual({ state: 'pending' });
  });

  it('an acknowledgement is attributed to the run, and members see it on the stream', async () => {
    const s = await running();
    const { run, bundle_digest } = await begin(s);
    const before = s.p.core.snapshot(ANA);
    if (!before.ok) throw new Error(before.error.code);
    value(await acknowledge(s, run, bundle_digest, { concerns: 'AC1 does not cover refunds.' }));
    const stream = await s.w.http(
      ANA,
      'GET',
      `/v1/projects/${A}/events?cursor=${encodeURIComponent(before.value.cursor)}`,
    );
    expect(stream.body['frames']).toMatchObject([
      {
        kind: 'event',
        event: {
          type: 'run.acknowledged',
          record: { type: 'run', id: run.run_id },
          actor: { kind: 'agent_run', run_id: run.run_id, user_id: BEN.user_id },
          source: 'agent_report',
          payload: {
            context_generation: 1,
            agreement_version: 1,
            contract_versions: {},
            bundle_digest,
            concerns: 'AC1 does not cover refunds.',
          },
        },
      },
    ]);
    expect((await statusOf(s)).acknowledgement).toEqual({
      state: 'acknowledged',
      agreement_version: 1,
      contract_versions: {},
      concerns: 'AC1 does not cover refunds.',
    });
    const overview = OverviewSchema.parse((await s.w.http(ANA, 'GET', `/v1/projects/${A}/overview`)).body);
    expect(overview.rooms[0]?.last_report_at).toBe(new Date(s.w.time.now()).toISOString());
  });

  it('a credential in the concerns is refused and not stored', async () => {
    const s = await running();
    const { run, bundle_digest } = await begin(s);
    const concerns = `Use ghp_${'A1b2C3d4E5f6'.repeat(3)}`;
    expect((await acknowledge(s, run, bundle_digest, { concerns })).body.error?.code).toBe('secret_detected');
    expect(rows(s, 'acknowledgements')).toEqual([]);
  });

  it('context_supplied without an acknowledgement leaves acknowledgement pending', async () => {
    const s = await running();
    const { run, bundle_digest } = await begin(s);
    value(await supply(s, run, bundle_digest));
    const status = await statusOf(s);
    expect(status.context.supplied_at).toBe(new Date(s.w.time.now()).toISOString());
    expect(status.acknowledgement).toEqual({ state: 'pending' });
  });

  it('no code path creates an acknowledgement from a delivery observation or heartbeat', async () => {
    const s = await running();
    const { run, bundle_digest } = await begin(s);
    queueFor(s.w, s.p, run.run_id, s.backend);
    const { item_id } = rows(s, 'outbox')[0] as { item_id: string };
    const socket = s.adapter.socket(run, s.connection);
    const { cursor } = socket.items().at(-1)!;
    for (let beat = 0; beat < 3; beat++) {
      s.w.time.advance(20_000);
      ack(s.p.core, socket, cursor);
    }
    value(await supply(s, run, bundle_digest));
    for (const payload of [
      { observation: 'adapter_received' },
      { observation: 'context_supplied', checkpoint: 'PostToolUse' },
    ]) {
      value(await s.adapter.send('delivery.observe', { item_id, ...payload }, run, s.connection));
    }
    expect((await readContext(s, run)).status).toBe(200);
    expect(await statusOf(s)).toMatchObject({
      connection: { state: 'connected' },
      transport: { state: 'synchronized' },
      acknowledgement: { state: 'pending' },
    });
    expect(rows(s, 'acknowledgements')).toEqual([]);
    expect(events(s.p, 'run.acknowledged')).toEqual([]);

    // And only one file in the coordinator writes that table at all.
    const src = new URL('../src/', import.meta.url);
    const writers = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .filter((file) =>
        /(INSERT[^`'"]*INTO|UPDATE) acknowledgements\b/.test(
          readFileSync(new URL(file.replaceAll('\\', '/'), src), 'utf8'),
        ),
      );
    expect(writers.map((file) => file.replaceAll('\\', '/'))).toEqual(['commands/acks.ts']);
  });

  it('after compaction, the earlier acknowledgement reports acknowledged_older and the new generation is pending', async () => {
    const s = await running();
    const { run, bundle_digest } = await begin(s);
    value(await acknowledge(s, run, bundle_digest));
    const next = await begin(s, run, { reason: 'compact' });
    const status = await statusOf(s);
    expect(status.context.generation).toBe(2);
    expect(status.acknowledgement).toEqual({
      state: 'pending',
      earlier: { agreement_version: 1, contract_versions: {}, context_generation: 1 },
    });
    value(await acknowledge(s, next.run, bundle_digest));
    expect((await statusOf(s)).acknowledgement.state).toBe('acknowledged');
  });

  it('a disconnected run keeps its last acknowledgement and reports it as older once the agreement is revised', async () => {
    const s = await running();
    const { run, bundle_digest } = await begin(s);
    value(await acknowledge(s, run, bundle_digest));
    s.w.time.advance(OBSERVATION_PERIOD_MS);
    expect(await statusOf(s)).toMatchObject({
      connection: { state: 'disconnected' },
      transport: { state: 'unknown' },
      checkout: { freshness: 'unknown', checkout_id: run.checkout_id },
      acknowledgement: { state: 'acknowledged', agreement_version: 1 },
    });
    revise(s);
    expect(await statusOf(s)).toMatchObject({
      connection: { state: 'disconnected' },
      acknowledgement: { state: 'outdated', agreement_version: 1 },
    });
    // It reads the new revision in the same generation and acknowledges that one.
    const now = RunContextSchema.parse((await readContext(s, run)).body);
    value(await acknowledge(s, run, now.bundle_digest));
    expect((await statusOf(s)).acknowledgement).toMatchObject({
      state: 'acknowledged',
      agreement_version: 2,
    });
    expect(rows(s, 'acknowledgements')).toMatchObject([{ agreement_version: 1 }, { agreement_version: 2 }]);
  });

  it('a branch change after acknowledging shows until the run acknowledges again, and each keeps its checkout', async () => {
    const s = await running();
    const { run, bundle_digest } = await begin(s);
    value(await acknowledge(s, run, bundle_digest));
    const moved = value<{ checkout_id: string }>(
      await s.adapter.send('run.update_checkout', update({ branch: 'feat/other' }), run, s.connection),
    );
    expect((await statusOf(s)).checkout).toEqual({ freshness: 'changed', checkout_id: moved.checkout_id });
    value(await acknowledge(s, { ...run, checkout_id: moved.checkout_id }, bundle_digest));
    expect((await statusOf(s)).checkout.freshness).toBe('current');
    expect((await connectionsOf(s.w))[0]?.runs[0]?.changed_since_ack).toBe(false);
    expect(rows(s, 'acknowledgements')).toMatchObject([
      { checkout_id: run.checkout_id },
      { checkout_id: moved.checkout_id },
    ]);
  });

  it('a replacing run inherits no acknowledgement, and the replaced one keeps its own', async () => {
    const s = await running();
    const { run, bundle_digest } = await begin(s);
    value(await acknowledge(s, run, bundle_digest));
    const next = value<Run>(await s.adapter.register(s.connection, s.backend));
    expect((await statusOf(s, next.run_id)).acknowledgement).toEqual({ state: 'none' });
    expect(await statusOf(s)).toMatchObject({
      connection: { state: 'disconnected' },
      acknowledgement: { state: 'acknowledged' },
    });
    expect((await acknowledge(s, run, bundle_digest)).body.error?.code).toBe('run_not_active');
  });
});

describe('run status', () => {
  it('a connected run that never acknowledged has no field implying it is current', async () => {
    const s = await running();
    const { run } = await begin(s);
    const status = await statusOf(s);
    expect(status).toEqual({
      run_id: run.run_id,
      as_of: new Date(s.w.time.now()).toISOString(),
      connection: expect.objectContaining({ state: 'connected', connection_generation: 1 }) as unknown,
      transport: { state: 'synchronized', last_seq: 0 },
      context: { generation: 1, continuity: 'confirmed' },
      acknowledgement: { state: 'pending' },
      checkout: { freshness: 'current', checkout_id: run.checkout_id },
      delivery: { queued: 0, adapter_received: 0, context_supplied: 0 },
      plan: { state: 'none' },
      inbox: { pending: 0 },
      reconciliation: { open_obligations: 0 },
      uncertain_effects: { count: 0 },
    });
    // The room shows the same separate facts for the package's active run.
    const room = RoomViewSchema.parse(
      (await s.w.http(ANA, 'GET', `/v1/projects/${A}/rooms/${s.feature}`)).body,
    );
    for (const pkg of room.packages) {
      expect(pkg.runs, pkg.title).toEqual(pkg.package_id === s.backend ? [status] : []);
    }
  });

  it('transport follows what the adapter stored, not what it was sent', async () => {
    const s = await running();
    const { run } = await begin(s);
    queueFor(s.w, s.p, run.run_id, s.backend);
    expect((await statusOf(s)).transport).toEqual({ state: 'catching_up', last_seq: 0 });
    s.p.storage.db.exec("UPDATE outbox SET state = 'acked'");
    expect((await statusOf(s)).transport).toEqual({ state: 'synchronized', last_seq: 1 });
    s.p.storage.db.exec("UPDATE outbox_positions SET resync_since = '2026-01-01T00:00:00.000Z', dropped = 1");
    expect((await statusOf(s)).transport.state).toBe('snapshot_required');
  });

  it('a revoked run shows disconnected with its reason and keeps its acknowledgement', async () => {
    const s = await running();
    const { run, bundle_digest } = await begin(s);
    value(await acknowledge(s, run, bundle_digest));
    value(await s.adapter.send('credential.revoke_self', { reason: 'Unpaired.' }));
    expect(await statusOf(s)).toMatchObject({
      connection: { state: 'disconnected', reason: 'revoked' },
      acknowledgement: { state: 'acknowledged', agreement_version: 1 },
    });
  });

  it('only members read a status, and only of a run in their project', async () => {
    const s = await running();
    const path = (run: string, part = 'status') => `/v1/projects/${A}/runs/${run}/${part}`;
    expect(
      await s.w.http(null, 'GET', path(s.run.run_id), undefined, s.adapter.as(s.run, s.connection)),
    ).toMatchObject({ status: 403, body: { error: { code: 'principal_not_allowed' } } });
    expect((await s.w.http(ANA, 'GET', path(formatId('run', 'runNobody0001')))).body.error?.code).toBe(
      'unknown_reference',
    );
    expect((await s.w.http(ANA, 'POST', path(s.run.run_id))).status).toBe(405);
    for (const wrong of [
      path(s.run.run_id, 'other'),
      path('nope'),
      `/v1/projects/${A}/rooms/${s.feature}/x`,
    ]) {
      expect((await s.w.http(ANA, 'GET', wrong)).status, wrong).toBe(404);
    }
  });
});
