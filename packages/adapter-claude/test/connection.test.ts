// The coordinator connection (#28; rules H04-H07, H10; stress C01, C05, C07, C08, D06, E03, G03,
// G04; protocol scenario 1), against a fake coordinator.
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { formatId } from '@consort/protocol';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { startDaemon, type RunningDaemon } from '../src/cli/daemon.js';
import { runPair } from '../src/cli/pair.js';
import { formatStatus } from '../src/cli/status.js';
import { runUnpair } from '../src/cli/unpair.js';
import { parseProjectUrl, reserveCredential } from '../src/connection/credentials.js';
import { callDaemon } from '../src/ipc/client.js';
import { LocalStore, type StoreLimits } from '../src/store/store.js';

import { FakeCoordinator, NEXT_CHECKOUT } from './fake-coordinator.js';
import { cleanupTempDirs, cursorAt, inboxFrame, PROJECT, RUN, SUBSCRIPTION, tempDir } from './support.js';

const ORIGIN = 'https://consort.example';
const SECRET = `consort_adapter_${'s'.repeat(43)}`;
const DEVICE = `consort_device_${'d'.repeat(43)}`;
const CHECKOUT = formatId('checkout', 'checkoutAAA1');
const OTHER_RUN = formatId('run', 'runBBBBBBB02');
const NOW = '2026-12-28T10:00:00Z';

const running: RunningDaemon[] = [];
const logged: string[] = [];
vi.spyOn(process.stderr, 'write').mockImplementation((line) => logged.push(String(line)) > 0);

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(running.splice(0).map((d) => d.stop()));
});
afterAll(cleanupTempDirs);

const until = (check: () => void) => vi.waitFor(check, { timeout: 15_000 });

function savePairing(dir: string, id = 'credentialA1'): void {
  reserveCredential(dir).save(formatId('credential', id), {
    project_id: PROJECT,
    origin: ORIGIN,
    credential: SECRET,
  });
}

/** A folder that is paired and has registered runs, as #29 will leave it. */
function pairedDir(runs: readonly string[] = [RUN]): string {
  const dir = tempDir();
  savePairing(dir);
  const store = LocalStore.open(dir);
  store.setCredentialRef(
    PROJECT,
    join(
      dir,
      readdirSync(dir).find((f) => f.startsWith('credential.'))!,
    ),
  );
  for (const run_id of runs) {
    store.upsertRun({ run_id, project_id: PROJECT, context_generation: 1, checkout_id: CHECKOUT }, NOW);
  }
  store.close();
  return dir;
}

async function start(
  coordinator: FakeCoordinator,
  dir = pairedDir(),
  link: { maxAttempts?: number; retryDelayMs?: () => number } = {},
  limits: Partial<StoreLimits> = {},
): Promise<RunningDaemon> {
  const daemon = await startDaemon({
    dataDir: dir,
    limits,
    link: { transport: coordinator.transport, retryDelayMs: () => 1, ...link },
  });
  running.push(daemon);
  return daemon;
}

const connection = (d: RunningDaemon) => d.daemon.status().connections[0];
const state = (d: RunningDaemon) => connection(d)?.state;
const items = (d: RunningDaemon) => d.store.inboxItems(PROJECT, RUN).map((i) => i.item_id);
const itemIds = (...seqs: number[]) => seqs.map((seq) => inboxFrame(seq).item.item_id);
const connected = (d: RunningDaemon) => until(() => expect(state(d)).toBe('connected'));
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe('connecting', () => {
  it('opens the connection, then a socket on the new generation, then says hello with the stored cursor', async () => {
    const coordinator = new FakeCoordinator();
    const dir = pairedDir();
    const store = LocalStore.open(dir);
    store.persistFrame(
      { ...SUBSCRIPTION, ...inboxFrame(1), item: inboxFrame(1).item },
      inboxFrame(1).item,
      NOW,
      () => ({
        request_id: formatId('request', 'receipt00001'),
        project_id: PROJECT,
        kind: 'report',
        payload: {},
      }),
    );
    store.close();
    coordinator.head = 1;
    const d = await start(coordinator, dir);
    await connected(d);
    const calls = coordinator.requests.map((r) => r.call);
    expect(calls.slice(0, 2)).toEqual(['POST /command-windows', 'POST /commands']);
    expect(coordinator.commands[0]).toMatchObject({ type: 'connection.open' });
    expect(calls.indexOf('WS adapter')).toBeGreaterThan(1);
    expect(coordinator.socket).toMatchObject({ run: RUN, generation: 1 });
    expect(coordinator.socket.received[0]).toMatchObject({ kind: 'hello', cursor: cursorAt(1) });
    expect(connection(d)).toMatchObject({ connection_generation: 1, last_error: null });
  });

  it('a second daemon with the same credential fences the first, which reports needs-attention (D06)', async () => {
    const coordinator = new FakeCoordinator();
    const first = await start(coordinator);
    await connected(first);
    const second = await start(coordinator);
    await connected(second);
    await until(() =>
      expect(connection(first)).toMatchObject({ state: 'needs_attention', last_error: 'connection_fenced' }),
    );
    // It does not take the connection back.
    await settle();
    expect(coordinator.generation).toBe(2);
    expect(state(second)).toBe('connected');
    expect(formatStatus(first.daemon.status())).toContain('Restart the daemon to connect again.');
  });

  it('with no run to follow it never claims to be connected, so a takeover leaves no false state (D06)', async () => {
    const coordinator = new FakeCoordinator();
    const first = await start(coordinator, pairedDir([]));
    await until(() => expect(state(first)).toBe('idle'));
    const second = await start(coordinator, pairedDir([]));
    await until(() => expect(state(second)).toBe('idle'));
    expect(coordinator.generation).toBe(2);
    expect(coordinator.sockets).toEqual([]);
    expect(connection(first)).toMatchObject({ state: 'idle', connection_generation: null });
    expect(formatStatus(first.daemon.status())).toContain('the connection is not being checked');
  });

  it('goes idle when its last run ends', async () => {
    const coordinator = new FakeCoordinator();
    const d = await start(coordinator);
    await connected(d);
    coordinator.endedRuns.add(RUN);
    coordinator.socket.closing('fenced', 'run_not_active');
    await until(() => expect(state(d)).toBe('idle'));
  });

  it.each(['not_authorized', 'credential_revoked'] as const)(
    '%s on connection.open asks for a new pairing',
    async (code) => {
      const coordinator = new FakeCoordinator();
      coordinator.refuse.set('connection.open', { code });
      const d = await start(coordinator);
      await until(() => expect(connection(d)).toMatchObject({ state: 'pairing_required', last_error: code }));
    },
  );

  it('a takeover first noticed while sending also stops it, and the report stays queued (D06)', async () => {
    const coordinator = new FakeCoordinator();
    const d = await start(coordinator);
    await connected(d);
    coordinator.refuse.set('delivery.observe', { code: 'connection_fenced' });
    coordinator.commit();
    await until(() =>
      expect(connection(d)).toMatchObject({ state: 'needs_attention', last_error: 'connection_fenced' }),
    );
    expect(coordinator.generation).toBe(1);
    expect(d.daemon.status().queues.outbox_reports).toBe(1);
  });

  it('reconnects stop after the limit with a visible error (C08)', async () => {
    const coordinator = new FakeCoordinator();
    coordinator.offline = true;
    const d = await start(coordinator, undefined, { maxAttempts: 3 });
    await until(() =>
      expect(connection(d)).toMatchObject({ state: 'needs_attention', last_error: 'reconnect_limit' }),
    );
    const tried = coordinator.requests.length;
    await settle();
    expect(coordinator.requests).toHaveLength(tried);
    expect(tried).toBe(3);
  });

  it('after a reconnect on a new generation, each local run is marked context_refresh_needed', async () => {
    const coordinator = new FakeCoordinator();
    const d = await start(coordinator);
    await connected(d);
    // The next hook starts a new context generation and clears the mark (#29).
    d.store.upsertRun(
      { run_id: RUN, project_id: PROJECT, context_generation: 2, checkout_id: CHECKOUT },
      NOW,
    );
    expect(d.store.runs(PROJECT)).toMatchObject([{ context_refresh_needed: false }]);
    coordinator.commit(1, { lost: true });
    coordinator.drop();
    await until(() => expect(coordinator.generation).toBe(2));
    await connected(d);
    expect(d.store.runs(PROJECT)).toMatchObject([{ context_refresh_needed: true }]);
    // What was missed while disconnected arrived.
    expect(items(d)).toEqual(itemIds(1));
  });

  it('a lost answer to connection.open is settled under its own request ID', async () => {
    const coordinator = new FakeCoordinator();
    coordinator.lose = { type: 'connection.open', when: 'after' };
    const d = await start(coordinator);
    await connected(d);
    expect(connection(d)).toMatchObject({ connection_generation: 1 });
    expect(coordinator.commands).toHaveLength(1);
  });
});

describe('receiving', () => {
  it('an item is persisted before its cursor is acknowledged (C05)', async () => {
    const coordinator = new FakeCoordinator();
    const d = await start(coordinator);
    await connected(d);
    const send = coordinator.socket.send.bind(coordinator.socket);
    const atAck: unknown[] = [];
    coordinator.socket.send = (text) => {
      if (text.includes('cursor_ack')) atAck.push([d.store.inTransaction, items(d)]);
      send(text);
    };
    coordinator.commit();
    await until(() => expect(coordinator.socket.acks).toEqual([cursorAt(1)]));
    expect(atAck).toEqual([[false, itemIds(1)]]);
  });

  it('a prev_seq mismatch triggers a replay fetch before local state changes (C07)', async () => {
    const coordinator = new FakeCoordinator();
    const d = await start(coordinator);
    await connected(d);
    coordinator.commit();
    await until(() => expect(items(d)).toEqual(itemIds(1)));
    const atReplay: string[][] = [];
    coordinator.beforeReplay = () => atReplay.push(items(d));
    coordinator.commit(1, { lost: true });
    coordinator.commit();
    await until(() => expect(items(d)).toEqual(itemIds(1, 2, 3)));
    expect(atReplay[0]).toEqual(itemIds(1));
  });

  it('snapshot_required replaces local run state, then later events apply (G03, G04)', async () => {
    const coordinator = new FakeCoordinator();
    const d = await start(coordinator);
    await connected(d);
    coordinator.commit();
    await until(() => expect(items(d)).toEqual(itemIds(1)));
    // Items 2 to 9 are gone from history. The snapshot carries the one still unsettled.
    coordinator.head = 9;
    coordinator.floor = 9;
    coordinator.carried = [inboxFrame(9).item];
    coordinator.socket.push({ kind: 'snapshot_required', reason: 'history_compacted' });
    await until(() => expect(items(d)).toEqual(itemIds(1, 9)));
    expect(d.store.cursor(PROJECT, RUN)).toMatchObject({ cursor: cursorAt(9), from_snapshot: true });
    coordinator.commit();
    await until(() => expect(items(d)).toEqual(itemIds(1, 9, 10)));
    expect(d.store.cursor(PROJECT, RUN)).toMatchObject({ last_seq: 10, from_snapshot: false });
  });

  it('a run the coordinator ended is dropped, and the others stay connected', async () => {
    const coordinator = new FakeCoordinator();
    const d = await start(coordinator, pairedDir([RUN, OTHER_RUN]));
    await connected(d);
    coordinator.endedRuns.add(OTHER_RUN);
    coordinator.sockets.find((s) => s.run === OTHER_RUN)!.closing('fenced', 'run_not_active');
    await until(() => expect(d.store.runs(PROJECT).map((r) => r.run_id)).toEqual([RUN]));
    expect(state(d)).toBe('connected');
    expect(coordinator.generation).toBe(1);
  });

  it('an ended run found while connecting does not use up the attempts', async () => {
    const coordinator = new FakeCoordinator();
    coordinator.endedRuns.add(OTHER_RUN);
    const d = await start(coordinator, pairedDir([RUN, OTHER_RUN]), { maxAttempts: 1 });
    await connected(d);
    expect(d.store.runs(PROJECT).map((r) => r.run_id)).toEqual([RUN]);
  });

  it('a run whose inbox is full shows as an error on the connection', async () => {
    const coordinator = new FakeCoordinator();
    const d = await start(coordinator, undefined, {}, { maxInbox: 1 });
    await connected(d);
    coordinator.commit(2);
    // It was the only run, so nothing is followed any more.
    await until(() => expect(connection(d)).toMatchObject({ state: 'idle', last_error: 'inbox_full' }));
    expect(items(d)).toEqual(itemIds(1));
    expect(coordinator.socket.acks).not.toContain(cursorAt(2));
  });

  it('on closing(revoked) it stops reconnecting and asks for a new pairing (E03)', async () => {
    const coordinator = new FakeCoordinator();
    const d = await start(coordinator);
    await connected(d);
    coordinator.socket.closing('revoked');
    await until(() =>
      expect(connection(d)).toMatchObject({ state: 'pairing_required', last_error: 'revoked' }),
    );
    await settle();
    expect(coordinator.generation).toBe(1);
    expect(formatStatus(d.daemon.status())).toContain('Pair again with: consort pair');
  });

  it('when the project was restored it discards the cursor and the credential, and asks for a new pairing (G03)', async () => {
    const coordinator = new FakeCoordinator();
    const dir = pairedDir();
    const d = await start(coordinator, dir);
    await connected(d);
    coordinator.commit();
    await until(() => expect(items(d)).toHaveLength(1));
    coordinator.refuse.set('delivery.observe', { code: 'command_unavailable' });
    coordinator.epoch = formatId('recovery_epoch', 'epochBBBBB02');
    coordinator.socket.push({ kind: 'snapshot_required', reason: 'recovery_epoch_changed' });
    await until(() =>
      expect(connection(d)).toMatchObject({ state: 'pairing_required', last_error: 'epoch_mismatch' }),
    );
    expect(d.store.cursor(PROJECT, RUN)).toBeUndefined();
    expect(d.store.runs(PROJECT)).toEqual([]);
    expect(readdirSync(dir).filter((f) => f.startsWith('credential.'))).toEqual([]);
    // What was delivered stays.
    expect(items(d)).toEqual(itemIds(1));
  });
});

describe('sending the outbox', () => {
  const reports = (c: FakeCoordinator) => c.commands.filter((x) => x.type === 'delivery.observe');
  const queues = (d: RunningDaemon) => d.daemon.status().queues;

  it('sends a receipt once, under the context generation it was queued with', async () => {
    const coordinator = new FakeCoordinator();
    const d = await start(coordinator);
    await connected(d);
    coordinator.commit();
    await until(() => expect(reports(coordinator)).toHaveLength(1));
    expect(reports(coordinator)[0]!.agent).toMatchObject({
      connection_generation: 1,
      context_generation: 1,
      checkout_id: CHECKOUT,
    });
    await until(() => expect(queues(d)).toMatchObject({ outbox_reports: 0, outbox_held: 0 }));
  });

  it('a lost response is resolved by query, never sent as a new request (C01)', async () => {
    const coordinator = new FakeCoordinator();
    coordinator.lose = { type: 'delivery.observe', when: 'after' };
    const d = await start(coordinator);
    await connected(d);
    coordinator.commit();
    await until(() => expect(coordinator.generation).toBe(2));
    await until(() => expect(queues(d).outbox_reports).toBe(0));
    const [sent, ...more] = reports(coordinator);
    expect(more).toEqual([]);
    expect(coordinator.requests).toContainEqual({ call: `GET /commands/${sent!.request_id}`, run: RUN });
  });

  it('a request that never arrived is sent again with the same ID and window, even after a restart (C01)', async () => {
    const coordinator = new FakeCoordinator();
    coordinator.lose = { type: 'delivery.observe', when: 'before' };
    const dir = pairedDir();
    const d = await start(coordinator, dir, { maxAttempts: 1 });
    await connected(d);
    coordinator.commit();
    await until(() => expect(state(d)).toBe('needs_attention'));
    await running.pop()!.stop();
    const again = await start(coordinator, dir);
    await until(() => expect(reports(coordinator)).toHaveLength(2));
    const [first, second] = reports(coordinator);
    expect(second!.request_id).toBe(first!.request_id);
    expect(second!.command_window_id).toBe(first!.command_window_id);
    expect(second!.agent!.connection_generation).toBe(2);
    await until(() => expect(queues(again).outbox_reports).toBe(0));
  });

  it('an entry whose window has expired becomes needs_reconciliation and is never replayed (H04)', async () => {
    const coordinator = new FakeCoordinator();
    coordinator.lose = { type: 'delivery.observe', when: 'before' };
    const dir = pairedDir();
    const d = await start(coordinator, dir, { maxAttempts: 1 });
    await connected(d);
    coordinator.commit();
    await until(() => expect(state(d)).toBe('needs_attention'));
    await running.pop()!.stop();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 16 * 60_000 });
    const again = await start(coordinator, dir);
    await until(() => expect(queues(again)).toMatchObject({ outbox_reports: 0, outbox_held: 1 }));
    expect(reports(coordinator)).toHaveLength(1);
  });

  it('a run that ends while another run is sending does not start a second sender', async () => {
    const coordinator = new FakeCoordinator();
    const d = await start(coordinator, pairedDir([RUN, OTHER_RUN]));
    await connected(d);
    let release = () => {};
    coordinator.beforeCommand = () => new Promise((resolve) => (release = resolve));
    coordinator.head = 1;
    coordinator.sockets.find((s) => s.run === RUN)!.push(inboxFrame(1));
    await until(() => expect(coordinator.requests).toContainEqual({ call: 'POST /commands', run: RUN }));
    coordinator.sockets.find((s) => s.run === OTHER_RUN)!.closing('fenced', 'run_not_active');
    await until(() => expect(d.store.runs(PROJECT)).toHaveLength(1));
    await settle();
    coordinator.beforeCommand = async () => {};
    release();
    await until(() => expect(queues(d).outbox_reports).toBe(0));
    expect(reports(coordinator)).toHaveLength(1);
    expect(coordinator.windows.filter((run) => run === RUN)).toHaveLength(1);
    expect(coordinator.requests.filter((r) => r.call.startsWith('GET /commands/'))).toEqual([]);
  });

  it('receipts that waited for room are sent without another frame', async () => {
    const coordinator = new FakeCoordinator();
    const d = await start(coordinator);
    await connected(d);
    coordinator.head = 120;
    coordinator.floor = 120;
    coordinator.carried = Array.from({ length: 120 }, (_, i) => inboxFrame(i + 1).item);
    coordinator.socket.push({ kind: 'snapshot_required', reason: 'history_compacted' });
    await until(() => expect(reports(coordinator)).toHaveLength(120));
    await until(() => expect(queues(d)).toMatchObject({ outbox_reports: 0, receipts_waiting: 0 }));
  });

  it.each([undefined, 'after'] as const)(
    'after a checkout change the run speaks from its new checkout (answer lost: %s)',
    async (when) => {
      const coordinator = new FakeCoordinator();
      const d = await start(coordinator);
      await connected(d);
      if (when !== undefined) coordinator.lose = { type: 'run.update_checkout', when };
      const agent = { run_id: RUN, context_generation: 1 };
      const queue = (id: string, type: string, payload: object) =>
        d.daemon.queueCommand(PROJECT, formatId('request', id), { type, agent, payload });
      queue('command00001', 'run.update_checkout', { branch: 'b2' });
      queue('command00002', 'run.detach', { run_id: RUN, reason: 'done' });
      await until(() => expect(queues(d).outbox_commands).toBe(0));
      expect(coordinator.commands.at(-1)).toMatchObject({
        type: 'run.detach',
        agent: { checkout_id: NEXT_CHECKOUT },
      });
      expect(coordinator.applied.has(formatId('request', 'command00002'))).toBe(true);
    },
  );

  it.each([
    ['stale_context_generation', 'agent.context_generation'],
    ['identity_mismatch', 'agent.context_generation'],
    ['stale_version', 'payload.bundle_digest'],
  ] as const)(
    'a report from an earlier context or bundle (%s) is kept for #59, not sent again or dropped',
    async (code, field) => {
      const coordinator = new FakeCoordinator();
      coordinator.refuse.set('delivery.observe', { code, field });
      const d = await start(coordinator);
      await connected(d);
      coordinator.commit();
      await until(() => expect(queues(d)).toMatchObject({ outbox_reports: 0, outbox_held: 1 }));
    },
  );

  it('one command refused as not_authorized is dropped, and the connection stays', async () => {
    const coordinator = new FakeCoordinator();
    coordinator.refuse.set('run.detach', { code: 'not_authorized', field: 'payload.run_id' });
    const d = await start(coordinator);
    await connected(d);
    d.daemon.queueCommand(PROJECT, formatId('request', 'command00001'), {
      type: 'run.detach',
      agent: { run_id: RUN, context_generation: 1 },
      payload: { run_id: OTHER_RUN, reason: 'done' },
    });
    await until(() => expect(queues(d).outbox_commands).toBe(0));
    expect(queues(d).outbox_held).toBe(0);
    expect(state(d)).toBe('connected');
    expect(coordinator.generation).toBe(1);
  });

  it('a revoked credential first noticed while sending asks for a new pairing, and the command stays queued', async () => {
    const coordinator = new FakeCoordinator();
    coordinator.refuse.set('run.detach', { code: 'credential_revoked' });
    const d = await start(coordinator);
    await connected(d);
    d.daemon.queueCommand(PROJECT, formatId('request', 'command00001'), {
      type: 'run.detach',
      agent: { run_id: RUN, context_generation: 1 },
      payload: { run_id: RUN, reason: 'done' },
    });
    await until(() =>
      expect(connection(d)).toMatchObject({ state: 'pairing_required', last_error: 'credential_revoked' }),
    );
    expect(queues(d)).toMatchObject({ outbox_commands: 1, outbox_held: 0 });
    expect(coordinator.generation).toBe(1);
  });

  it('a command the coordinator does not accept yet stays queued and does not block the rest', async () => {
    const coordinator = new FakeCoordinator();
    coordinator.refuse.set('delivery.observe', { code: 'command_unavailable' });
    const d = await start(coordinator);
    await connected(d);
    coordinator.commit(2);
    await until(() => expect(queues(d).outbox_reports).toBe(2));
    d.daemon.queueCommand(PROJECT, formatId('request', 'command00001'), {
      type: 'run.detach',
      agent: { run_id: RUN, context_generation: 1 },
      payload: { run_id: RUN, reason: 'done' },
    });
    await until(() => expect(coordinator.commands.at(-1)?.type).toBe('run.detach'));
    await until(() => expect(queues(d).outbox_commands).toBe(0));
    expect(reports(coordinator)).toHaveLength(1);
    // The next connection tries again.
    coordinator.refuse.clear();
    coordinator.drop();
    await until(() => expect(queues(d).outbox_reports).toBe(0));
  });
});

describe('pairing', () => {
  const URL_ = `${ORIGIN}/projects/${PROJECT}`;
  const issued = {
    status: 'issued',
    project_id: PROJECT,
    kind: 'adapter',
    credential_id: formatId('credential', 'credentialB2'),
    credential: SECRET,
    package_ids: [formatId('package', 'packageAAAA1')],
  };
  const pending = () => ({
    status: 'pending',
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    interval_seconds: 7,
  });

  async function pair(dir: string, polls: unknown[]) {
    const waits: number[] = [];
    const printed: string[] = [];
    const print = (line: string) => void printed.push(line);
    const spies = [
      vi.spyOn(console, 'log').mockImplementation(print),
      vi.spyOn(console, 'error').mockImplementation(print),
    ];
    const code = await runPair(URL_, {
      dataDir: dir,
      sleep: async (ms) => waits.push(ms),
      fetch: async (url) => {
        if (!String(url).endsWith('/poll')) {
          return Response.json({
            pairing_id: formatId('pairing', 'pairingAAAA1'),
            device_code: DEVICE,
            user_code: 'BCDF-GHJK',
            expires_at: pending().expires_at,
            interval_seconds: 5,
          });
        }
        const next = polls.shift();
        if (next === undefined) throw new Error('network down');
        return Response.json(next);
      },
    });
    for (const spy of spies) spy.mockRestore();
    return { code, waits, output: printed.join('\n') };
  }

  it('the credential is never printed or logged', async () => {
    const coordinator = new FakeCoordinator();
    const dir = tempDir();
    const d = await start(coordinator, dir);
    const { code, waits, output } = await pair(dir, [pending(), issued]);
    expect(code).toBe(0);
    expect(output).toContain('BCDF-GHJK');
    expect(output).toContain(`${ORIGIN}/connection`);
    // It waits as long as the coordinator asks, each time.
    expect(waits).toEqual([5000, 7000]);
    // The running daemon picks the credential up, without it crossing IPC.
    await until(() => expect(state(d)).toBe('idle'));
    const seen = [output, logged.join(''), formatStatus(d.daemon.status())].join('\n');
    expect(logged.length).toBeGreaterThan(0);
    for (const secret of [SECRET, DEVICE]) expect(seen).not.toContain(secret);
  });

  it('a denied request saves nothing, and leaves an earlier pairing alone', async () => {
    const dir = tempDir();
    savePairing(dir);
    const before = readdirSync(dir);
    const { code, output } = await pair(dir, [{ status: 'denied' }]);
    expect(code).toBe(1);
    expect(output).toContain('denied');
    expect(readdirSync(dir)).toEqual(before);
  });

  it('pairing again replaces the credential and forgets the old one’s runs', async () => {
    const coordinator = new FakeCoordinator();
    const dir = pairedDir();
    const d = await start(coordinator, dir);
    await connected(d);
    expect((await pair(dir, [issued])).code).toBe(0);
    await until(() => expect(coordinator.generation).toBe(2));
    expect(d.store.runs(PROJECT)).toEqual([]);
    expect(readdirSync(dir).filter((f) => f.startsWith('credential.'))).toHaveLength(1);
  });

  it('unpair deletes the credential, disconnects, and says the coordinator accepts it until it is revoked there', async () => {
    const coordinator = new FakeCoordinator();
    const dir = pairedDir();
    const d = await start(coordinator, dir);
    await connected(d);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runUnpair(URL_, { dataDir: dir })).toBe(0);
    expect(log.mock.calls.join('\n')).toContain('still accepts it until you or an admin revokes it');
    log.mockRestore();
    expect(state(d)).toBe('not_paired');
    expect(readdirSync(dir).filter((f) => f.startsWith('credential.'))).toEqual([]);
  });

  it('a failed reload does not block the next one or the stop', async () => {
    const coordinator = new FakeCoordinator();
    const dir = pairedDir();
    const d = await start(coordinator, dir);
    await connected(d);
    vi.spyOn(d.store, 'connections').mockImplementationOnce(() => {
      throw new Error('disk');
    });
    const reload = () => callDaemon('reload', null, { dataDir: dir, deadlineMs: 10_000 });
    expect((await reload()).ok).toBe(false);
    expect((await reload()).ok).toBe(true);
    await connected(d);
  });

  it('accepts only a project address over https, or http on this computer', () => {
    expect(parseProjectUrl(`${URL_}/anything`)).toEqual({ origin: ORIGIN, projectId: PROJECT });
    expect(parseProjectUrl(`http://localhost:8787/projects/${PROJECT}`)?.origin).toBe(
      'http://localhost:8787',
    );
    for (const bad of [`http://consort.example/projects/${PROJECT}`, ORIGIN, `${ORIGIN}/projects/x`, 'x']) {
      expect(parseProjectUrl(bad)).toBeUndefined();
    }
  });

  it('a damaged credential file is not used', async () => {
    const dir = pairedDir();
    const file = readdirSync(dir).find((f) => f.startsWith('credential.'))!;
    writeFileSync(join(dir, file), '{"origin":"http://evil.example"');
    const coordinator = new FakeCoordinator();
    const d = await start(coordinator, dir);
    expect(connection(d)).toMatchObject({ state: 'pairing_required', last_error: 'credential_unreadable' });
    expect(coordinator.requests).toEqual([]);
  });
});
