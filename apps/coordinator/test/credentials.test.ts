// Revoking paired credentials (#22; AC01; rules H06, H11 and H12; invariant 10; stress E02, E03,
// E04), through the Worker's routes and the production registry.
//
// Plans arrive with #33, so "keeps its acknowledgements and plans" is tested on what a run has today:
// its record, checkouts, receipts and events here, and its acknowledgements in context.test.ts (#25).
import { PROTOCOL_VERSION, type CommandType, type ExpectedVersions } from '@consort/protocol';
import { describe, expect, it } from 'vitest';

import {
  A,
  connectionsOf,
  events,
  OPEN,
  outboxOf,
  pair,
  queueFor,
  running,
  setup,
  update,
  value,
  type Run,
  type World,
} from './support/adapters.js';
import { requestId } from './support/harness.js';
import { ANA, BEN, CAL, type Human, type Project } from './support/projects.js';
import { ack } from './support/sockets.js';

const REVOKED = { status: 401, body: { error: { code: 'credential_revoked' } } };

/** Sends a command from a person over HTTP. */
async function send(
  w: World,
  p: Project,
  who: Human,
  type: CommandType,
  payload: object,
  expected: ExpectedVersions = {},
) {
  const window = p.core.issueCommandWindow(who);
  if (!window.ok) throw new Error(window.error.code);
  return w.http(who, 'POST', `/v1/projects/${p.id}/commands`, {
    protocol_version: PROTOCOL_VERSION,
    project_id: p.id,
    request_id: requestId(),
    command_window_id: window.window.command_window_id,
    recovery_epoch: p.epoch,
    type,
    payload,
    expected_versions: expected,
  });
}

const revoke = (w: World, p: Project, who: Human, credential_id: string) =>
  send(w, p, who, 'credential.revoke', { credential_id, reason: 'Laptop lost.' });

const credentials = (p: Project) =>
  p.storage.db
    .prepare('SELECT credential_id, state, revoked_reason FROM credentials ORDER BY rowid')
    .all() as { credential_id: string; state: string; revoked_reason: string | null }[];

describe('revoking a credential', () => {
  it('credential.revoke marks it revoked and detaches its active runs, with the events in the same change', async () => {
    const { w, p, adapter, connection, run, payments } = await running();
    const second = value<Run>(await adapter.register(connection, payments));
    const before = events(p).length;
    expect(value(await revoke(w, p, BEN, adapter.credential_id))).toEqual({
      credential_id: adapter.credential_id,
      changed: true,
    });
    expect(credentials(p)).toEqual([
      { credential_id: adapter.credential_id, state: 'revoked', revoked_reason: 'Laptop lost.' },
    ]);
    const written = events(p).slice(before);
    expect(written.map((e) => e.type)).toEqual(['credential.revoked', 'run.detached', 'run.detached']);
    expect(written[0]).toMatchObject({
      record_id: adapter.credential_id,
      source: 'human_action',
      actor: { kind: 'human', user_id: BEN.user_id },
    });
    expect(written.slice(1).map((e) => e.record_id)).toEqual([run.run_id, second.run_id].sort());
    // One command, so one transaction and one receipt.
    const causes = p.storage.db
      .prepare('SELECT DISTINCT causal_request_id FROM events WHERE seq > ?')
      .all(before);
    expect(causes).toHaveLength(1);
  });

  it('the person it acts for or an admin may revoke it, and nobody else may', async () => {
    const { w, p, adapter } = await running();
    expect(await revoke(w, p, CAL, adapter.credential_id)).toMatchObject({
      status: 403,
      body: { error: { code: 'not_authorized' } },
    });
    expect(credentials(p)[0]?.state).toBe('active');
    expect((await revoke(w, p, ANA, adapter.credential_id)).status).toBe(200);
  });

  it('someone demoted to reader may still revoke what acts for them', async () => {
    const { w, p, adapter } = await running();
    expect(w.send(p, ANA, 'member.set_role', { user_id: BEN.user_id, role: 'reader' }).ok).toBe(true);
    expect((await revoke(w, p, BEN, adapter.credential_id)).status).toBe(200);
  });

  it('revoking it again changes nothing, and an unknown one is an unknown reference', async () => {
    const { w, p, adapter } = await running();
    await revoke(w, p, BEN, adapter.credential_id);
    const before = events(p).length;
    expect(value(await revoke(w, p, ANA, adapter.credential_id))).toMatchObject({ changed: false });
    expect(events(p)).toHaveLength(before);
    expect(credentials(p)[0]?.revoked_reason).toBe('Laptop lost.');
    expect((await revoke(w, p, ANA, 'cred_nobody000001')).body.error?.code).toBe('unknown_reference');
  });

  it("revoking one credential leaves the person's others working", async () => {
    const { w, p, adapter, payments } = await running();
    const other = await pair(w, p, BEN, [payments]);
    const connection = await other.open();
    const run = value<Run>(await other.register(connection, payments));
    await revoke(w, p, BEN, adapter.credential_id);
    expect((await other.send('run.update_checkout', update(), run, connection)).status).toBe(200);
  });

  it('credential.revoke_self lets an adapter or a collector end its own credential, and no other', async () => {
    const { w, p, adapter, connection, run, payments } = await running();
    const collector = await pair(w, p, BEN, [payments], 'evidence_collector');
    // Neither may name a credential, its own or another's.
    for (const device of [adapter, collector]) {
      const payload = { credential_id: adapter.credential_id, reason: 'x' };
      expect((await device.send('credential.revoke', payload)).body.error?.code).toBe(
        'principal_not_allowed',
      );
    }
    // A run is not its credential: the adapter sends this as itself.
    expect(
      (await adapter.send('credential.revoke_self', { reason: 'x' }, run, connection)).body.error?.code,
    ).toBe('principal_not_allowed');
    expect(value(await collector.send('credential.revoke_self', { reason: 'Done.' }))).toEqual({
      credential_id: collector.credential_id,
      changed: true,
    });
    expect(credentials(p).map((c) => c.state)).toEqual(['active', 'revoked']);
    expect(value(await adapter.send('credential.revoke_self', { reason: 'Unpaired.' }))).toMatchObject({
      credential_id: adapter.credential_id,
    });
    expect(credentials(p).map((c) => c.state)).toEqual(['revoked', 'revoked']);
    expect(events(p, 'run.detached')).toMatchObject([
      {
        record_id: run.run_id,
        actor: { kind: 'adapter', credential_id: adapter.credential_id },
        payload: { reason: 'credential_revoked' },
      },
    ]);
    for (const gone of [adapter, collector]) {
      expect(await gone.send('credential.revoke_self', { reason: 'Again.' })).toMatchObject(REVOKED);
    }
  });

  it.each(['is demoted to reader', 'loses a package'])(
    'once its person %s, a credential can still revoke itself, and do nothing else',
    async (change) => {
      const { w, p, adapter, connection, run, payments } = await running();
      const collector = await pair(w, p, BEN, [payments], 'evidence_collector');
      const get = (path: string, headers: Record<string, string>, method = 'GET') =>
        w.http(null, method, `/v1/projects/${A}/${path}`, undefined, headers);
      const asRun = adapter.as(run, connection);
      const { cursor } = (await get('snapshot', asRun)).body as unknown as { cursor: string };
      const role = (to: string) =>
        expect(w.send(p, ANA, 'member.set_role', { user_id: BEN.user_id, role: to }).ok).toBe(true);
      // No command moves a package to a new owner yet, so this stands in for one.
      const own = (who: Human) =>
        p.storage.db
          .prepare('UPDATE packages SET owner_user_id = ? WHERE package_id = ?')
          .run(who.user_id, payments);
      if (change === 'loses a package') own(CAL);
      else role('reader');

      const refused = { status: 403, body: { error: { code: 'not_a_member' } } };
      expect(await adapter.send('connection.open', OPEN)).toMatchObject(refused);
      expect(await adapter.register(connection, payments)).toMatchObject(refused);
      expect(await adapter.send('run.update_checkout', update(), run, connection)).toMatchObject(refused);
      // Its run gets no window either: only the credential itself can revoke itself.
      expect(await get('command-windows', asRun, 'POST')).toMatchObject(refused);
      for (const path of [
        'snapshot',
        `events?cursor=${encodeURIComponent(cursor)}`,
        `commands/${requestId()}`,
      ]) {
        expect(await get(path, asRun), path).toMatchObject(refused);
        expect(await get(path, collector.bearer), path).toMatchObject(refused);
      }
      const socket = { principal: adapter.principal(run, connection), credential: connection.connection_id };
      expect(p.core.openSocket(socket)).toMatchObject({ ok: false, error: { code: 'not_a_member' } });

      for (const device of [adapter, collector]) {
        expect(value(await device.send('credential.revoke_self', { reason: 'Unpaired.' }))).toEqual({
          credential_id: device.credential_id,
          changed: true,
        });
      }
      expect(credentials(p).map((c) => c.state)).toEqual(['revoked', 'revoked']);
      if (change === 'loses a package') own(BEN);
      else role('contributor');
      expect(await adapter.send('connection.open', OPEN)).toMatchObject(REVOKED);
      expect(await collector.send('credential.revoke_self', { reason: 'Again.' })).toMatchObject(REVOKED);
    },
  );
});

describe('what a revoked credential can still do', () => {
  it("the revoked credential's socket receives closing(revoked) and no later frame", async () => {
    const { w, p, adapter, connection, run, backend, payments } = await running();
    const second = value<Run>(await adapter.register(connection, payments));
    const sockets = [adapter.socket(run, connection), adapter.socket(second, connection)];
    await revoke(w, p, BEN, adapter.credential_id);
    const seen = sockets.map((socket) => {
      expect(socket.last()).toEqual({
        kind: 'closing',
        reason: 'revoked',
        retry: false,
        code: 'credential_revoked',
      });
      expect(socket.closed?.code).toBe(4401);
      return socket.frames.length;
    });
    // More work for the run, more commits, an alarm and a late frame from the client.
    queueFor(w, p, run.run_id, backend);
    w.send(p, ANA, 'feature.create', { title: 'Another', goal: 'Commit something' });
    p.core.deliver();
    ack(p.core, sockets[0]!, 'late');
    expect(sockets.map((socket) => socket.frames.length)).toEqual(seen);
  });

  it('pending outbox rows for the revoked credential become cancelled and are never sent', async () => {
    const { w, p, adapter, connection, run, backend } = await running();
    queueFor(w, p, run.run_id, backend);
    queueFor(w, p, run.run_id, backend);
    const socket = adapter.socket(run, connection);
    const sent = socket.items().length;
    queueFor(w, p, run.run_id, backend);
    await revoke(w, p, BEN, adapter.credential_id);
    expect(outboxOf(p, run.run_id)).toEqual(Array(3).fill({ state: 'cancelled' }));
    expect(p.storage.db.prepare('SELECT DISTINCT cancel_reason FROM outbox').all()).toEqual([
      { cancel_reason: 'revoked' },
    ]);
    w.time.advance(3_600_000);
    p.core.deliver();
    expect(socket.items()).toHaveLength(sent);
  });

  it('a revoked credential retrying an earlier request_id gets credential_revoked, not the cached outcome', async () => {
    const { w, p, adapter, connection, run } = await running();
    const retry = { request: requestId(), window: await adapter.windowFor(run, connection) };
    const report = update({ branch: 'feat/other' });
    expect((await adapter.send('run.update_checkout', report, run, connection, retry)).status).toBe(200);
    expect((await adapter.send('run.update_checkout', report, run, connection, retry)).status).toBe(200);
    await revoke(w, p, BEN, adapter.credential_id);
    expect(await adapter.send('run.update_checkout', report, run, connection, retry)).toMatchObject(REVOKED);
    expect(
      await w.http(
        null,
        'GET',
        `/v1/projects/${A}/commands/${retry.request}`,
        undefined,
        adapter.as(run, connection),
      ),
    ).toMatchObject(REVOKED);
    // Also for a request the Worker had authenticated just before the revocation.
    const late = adapter.principal(run, connection);
    expect(p.core.readReceipt(late, retry.request)).toMatchObject({
      ok: false,
      error: { code: 'credential_revoked' },
    });
  });

  it("a revoked credential's cursor and snapshot requests are rejected", async () => {
    const { w, p, adapter, connection, run } = await running();
    const headers = adapter.as(run, connection);
    const late = adapter.principal(run, connection);
    const base = `/v1/projects/${A}`;
    const snapshot = await w.http(null, 'GET', `${base}/snapshot`, undefined, headers);
    expect(snapshot.status).toBe(200);
    const cursor = snapshot.body['cursor'] as string;
    await revoke(w, p, BEN, adapter.credential_id);
    for (const path of ['snapshot', `events?cursor=${encodeURIComponent(cursor)}`]) {
      expect(await w.http(null, 'GET', `${base}/${path}`, undefined, headers), path).toMatchObject(REVOKED);
    }
    expect(await w.http(null, 'POST', `${base}/command-windows`, undefined, headers)).toMatchObject(REVOKED);
    const refused = { ok: false, error: { code: 'credential_revoked' } };
    expect(p.core.snapshot(late)).toMatchObject(refused);
    expect(p.core.replay(late, cursor)).toMatchObject(refused);
    expect(p.core.openSocket({ principal: late, credential: connection.connection_id })).toMatchObject(
      refused,
    );
  });

  it('only the holder of a revoked credential is told so', async () => {
    const { w, p, adapter } = await running();
    await revoke(w, p, BEN, adapter.credential_id);
    const guess = `Bearer consort_adapter_${'A'.repeat(43)}`;
    const response = await w.http(null, 'POST', `/v1/projects/${A}/command-windows`, undefined, {
      authorization: guess,
    });
    expect(response).toMatchObject({ status: 401, body: { error: { code: 'unauthenticated' } } });
  });
});

describe('what stays after revocation', () => {
  it('a detached run keeps its acknowledgements and plans as history, and shows disconnected with reason revoked', async () => {
    const { w, p, adapter, connection, run } = await running();
    value(await adapter.send('run.update_checkout', update({ branch: 'feat/other' }), run, connection));
    const count = (table: string) =>
      (p.storage.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    const [checkouts, receipts, past] = [count('checkouts'), count('command_receipts'), events(p)];
    const seen = new Date(w.time.now()).toISOString();
    await revoke(w, p, BEN, adapter.credential_id);
    expect(p.storage.db.prepare('SELECT run_id, state, ended_reason FROM runs').all()).toEqual([
      { run_id: run.run_id, state: 'detached', ended_reason: 'credential_revoked' },
    ]);
    expect(count('checkouts')).toBe(checkouts);
    expect(count('command_receipts')).toBe(receipts + 1);
    expect(events(p).slice(0, past.length)).toEqual(past);
    expect(await connectionsOf(w)).toMatchObject([
      {
        state: 'revoked',
        status: { state: 'disconnected', reason: 'revoked', last_observed_at: seen },
        connection: { connection_id: connection.connection_id },
        runs: [],
      },
    ]);
  });

  it('an adapter that only went quiet shows no reason', async () => {
    const { w } = await running();
    w.time.advance(3_600_000);
    const [view] = await connectionsOf(w);
    expect(view?.status.state).toBe('disconnected');
    expect(view?.status).not.toHaveProperty('reason');
  });

  it('the revocation event has no field implying the local process was stopped', async () => {
    const { w, p, adapter } = await running();
    await revoke(w, p, BEN, adapter.credential_id);
    const [revoked] = events(p, 'credential.revoked');
    expect(revoked?.payload).toEqual({ kind: 'adapter', user_id: BEN.user_id, reason: 'Laptop lost.' });
    for (const event of [revoked!, ...events(p, 'run.detached')]) {
      expect(JSON.stringify([event.type, Object.keys(event.payload)])).not.toMatch(
        /stop|kill|terminat|process|halt|exit|shut/i,
      );
    }
  });

  it('removing a member revokes all of their credentials in the same transaction, and only theirs', async () => {
    const { w, p, adapter, connection, run, payments, search } = await running();
    const collector = await pair(w, p, BEN, [payments], 'evidence_collector');
    const other = await pair(w, p, CAL, [search]);
    const socket = adapter.socket(run, connection);
    const before = events(p).length;
    const removed = w.send(p, ANA, 'member.remove', { user_id: BEN.user_id, reason: 'Left.' });
    expect(removed.ok).toBe(true);
    expect(credentials(p)).toEqual([
      { credential_id: adapter.credential_id, state: 'revoked', revoked_reason: 'member_removed' },
      { credential_id: collector.credential_id, state: 'revoked', revoked_reason: 'member_removed' },
      { credential_id: other.credential_id, state: 'active', revoked_reason: null },
    ]);
    const written = events(p).slice(before);
    expect(
      written
        .filter((e) => e.type === 'credential.revoked')
        .map((e) => e.record_id)
        .sort(),
    ).toEqual([adapter.credential_id, collector.credential_id].sort());
    const causes = p.storage.db
      .prepare('SELECT DISTINCT causal_request_id FROM events WHERE seq > ?')
      .all(before);
    expect(causes).toHaveLength(1);
    expect(socket.last()).toMatchObject({ kind: 'closing', reason: 'revoked' });
    for (const gone of [adapter, collector]) {
      expect(await gone.send('credential.revoke_self', { reason: 'x' })).toMatchObject(REVOKED);
    }
  });

  it('a removal that is refused revokes nothing', async () => {
    const { w, p, frontend } = setup();
    const mine = await pair(w, p, ANA, [frontend]);
    // Ana is the only admin.
    expect(w.send(p, ANA, 'member.remove', { user_id: ANA.user_id, reason: 'Leaving.' })).toMatchObject({
      ok: false,
      error: { code: 'last_admin' },
    });
    expect(credentials(p)).toMatchObject([{ credential_id: mine.credential_id, state: 'active' }]);
    expect(events(p, 'credential.revoked')).toEqual([]);
  });
});
