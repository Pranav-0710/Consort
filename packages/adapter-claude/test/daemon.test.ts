// The daemon's durable inbox and outbox (issue #14; rules H04, H05, H10; stress C04, C05, H02).
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { COMMAND_PAYLOADS, formatId } from '@consort/protocol';
import { afterAll, describe, expect, it } from 'vitest';

import { Daemon } from '../src/daemon/daemon.js';
import { checkPrivate, dataDir, parseAllowTrustees } from '../src/store/paths.js';
import { LocalStore, StoreLockedError } from '../src/store/store.js';

import {
  cleanupTempDirs,
  cursorAt,
  fakeLink,
  inboxFrame,
  PROJECT,
  RUN,
  SUBSCRIPTION,
  tempDir,
} from './support.js';

afterAll(cleanupTempDirs);

const request = (n: number) => formatId('request', `request${String(n).padStart(8, '0')}`);

describe('the local store', () => {
  it('store files are not readable by another local account', () => {
    const dir = join(tempDir(), 'data');
    const store = LocalStore.open(dir);
    store.close();
    expect(checkPrivate(dir)).toEqual({ private: true });
    expect(checkPrivate(join(dir, 'store.db'))).toEqual({ private: true });

    // The check itself can fail: an ordinary folder is readable by other principals.
    const ordinary = join(tempDir(), 'ordinary');
    mkdirSync(ordinary, { mode: 0o755 });
    writeFileSync(join(ordinary, 'file'), 'x', { mode: 0o644 });
    expect(checkPrivate(join(ordinary, 'file'))).toMatchObject({ private: false });
  });

  it('a reused folder that already grants others access is made private before use', () => {
    const dir = join(tempDir(), 'reused folder');
    mkdirSync(dir);
    // An explicit grant to every local user, as a shared or hand-made folder might carry.
    if (process.platform === 'win32') {
      execFileSync(join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'icacls.exe'), [
        dir,
        '/grant',
        '*S-1-5-32-545:(OI)(CI)R',
      ]);
    } else {
      chmodSync(dir, 0o755);
    }
    expect(checkPrivate(dir)).toMatchObject({ private: false });
    LocalStore.open(dir).close();
    expect(checkPrivate(dir)).toEqual({ private: true });
    expect(checkPrivate(join(dir, 'store.db'))).toEqual({ private: true });
  });

  it.runIf(process.platform === 'win32')(
    'a grant to a machine-relative account (SDDL alias LG) is recognised and removed',
    () => {
      // SDDL writes this machine's built-in accounts as aliases (LA, LG) rather than SIDs. GitHub's
      // Windows runners run as the built-in Administrator, so the user's own entry reads as LA.
      const dir = join(tempDir(), 'guest folder');
      mkdirSync(dir);
      execFileSync(join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'icacls.exe'), [
        dir,
        '/grant',
        '*LG:(OI)(CI)R',
      ]);
      expect(checkPrivate(dir)).toMatchObject({ private: false, reason: expect.stringContaining('LG') });
      LocalStore.open(dir).close();
      expect(checkPrivate(dir)).toEqual({ private: true });
    },
  );

  it('reads a Windows access list as allowing everyone when it is missing or NULL', () => {
    expect(parseAllowTrustees('O:BAG:SYD:PAI(A;OICI;FA;;;S-1-5-21-1-2-3-1001)')).toEqual([
      'S-1-5-21-1-2-3-1001',
    ]);
    // Deny entries don't grant; callback allow entries do; the audit list is not read.
    expect(
      parseAllowTrustees('D:P(D;;FA;;;BU)(XA;;FR;;;AU;(WIN://SYSAPPID Contains "x"))S:(AU;SA;FA;;;WD)'),
    ).toEqual(['AU']);
    expect(parseAllowTrustees('O:BAG:SY')).toEqual(['WD']);
    expect(parseAllowTrustees('D:NO_ACCESS_CONTROL')).toEqual(['WD']);
  });

  it('only one store can hold a folder at a time', () => {
    const dir = tempDir();
    const first = LocalStore.open(dir);
    expect(() => LocalStore.open(dir)).toThrow(StoreLockedError);
    first.close();
    LocalStore.open(dir).close();
  });

  it('holds credentials by file reference only', () => {
    const store = LocalStore.open(tempDir());
    store.setCredentialRef(PROJECT, 'C:/keys/project.cred');
    expect(store.credentialRef(PROJECT)).toBe('C:/keys/project.cred');
    store.close();
  });

  it('refuses a store written by a newer build', () => {
    const dir = tempDir();
    LocalStore.open(dir).close();
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(join(dir, 'store.db'));
    db.exec('PRAGMA user_version = 99');
    db.close();
    expect(() => LocalStore.open(dir)).toThrow(/schema 99/);
  });

  it('ignores an empty or relative data-home variable rather than using the current folder', () => {
    const linuxDefault = join(homedir(), '.local', 'share', 'consort');
    expect(dataDir({ XDG_DATA_HOME: '' }, 'linux')).toBe(linuxDefault);
    expect(dataDir({ XDG_DATA_HOME: 'relative/data' }, 'linux')).toBe(linuxDefault);
    expect(dataDir({ XDG_DATA_HOME: '/srv/data' }, 'linux')).toBe(join('/srv/data', 'consort'));

    const windowsDefault = join(homedir(), 'AppData', 'Local', 'Consort');
    expect(dataDir({ LOCALAPPDATA: '' }, 'win32')).toBe(windowsDefault);
    expect(dataDir({ LOCALAPPDATA: 'AppData' }, 'win32')).toBe(windowsDefault);
    expect(dataDir({ LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'win32')).toBe(
      join('C:\\Users\\a\\AppData\\Local', 'Consort'),
    );
  });
});

describe('receiving inbox items', () => {
  it('an inbox item is persisted before the cursor is acknowledged', () => {
    const store = LocalStore.open(tempDir());
    const link = fakeLink(() => {
      // At the moment of acknowledgement the transaction has committed: nothing is pending, and
      // the item and the cursor are there.
      expect(store.inTransaction).toBe(false);
      expect(store.inboxItems(PROJECT, RUN).map((i) => i.seq)).toEqual([1]);
      expect(store.cursor(PROJECT, RUN)).toMatchObject({ last_seq: 1, cursor: cursorAt(1) });
    });
    const daemon = new Daemon(store, { link });
    expect(daemon.receive(SUBSCRIPTION, inboxFrame(1))).toEqual({ action: 'stored', duplicate: false });
    expect(link.acks).toEqual([cursorAt(1)]);
    store.close();
  });

  it('a crash partway through storing a frame leaves neither the item nor the cursor, so it is sent again (C05)', () => {
    const dir = tempDir();
    const store = LocalStore.open(dir);
    const frame = inboxFrame(1);
    const stored = {
      project_id: PROJECT,
      run_id: RUN,
      recovery_epoch: frame.recovery_epoch,
      seq: frame.seq,
      cursor: frame.cursor,
      item: { item_id: frame.item.item_id, type: frame.item.type },
    };
    // The receipt is built after the item row is written and before the cursor moves, so failing
    // there is a failure halfway through the write.
    let reached = false;
    expect(() =>
      store.persistFrame(stored, frame.item, new Date().toISOString(), () => {
        reached = store.hasItem(frame.item.item_id) && store.cursor(PROJECT, RUN) === undefined;
        throw new Error('died mid-write');
      }),
    ).toThrow('died mid-write');
    expect(reached).toBe(true);
    store.close();

    // After restart nothing of the half-done write is there: no item, no cursor, no report.
    const restarted = LocalStore.open(dir);
    expect(restarted.inboxItems(PROJECT, RUN)).toEqual([]);
    expect(restarted.cursor(PROJECT, RUN)).toBeUndefined();
    expect(restarted.outbox()).toEqual([]);
    // The coordinator never got an acknowledgement, resends, and the item is stored as new.
    const link = fakeLink();
    expect(new Daemon(restarted, { link }).receive(SUBSCRIPTION, frame)).toEqual({
      action: 'stored',
      duplicate: false,
    });
    expect(link.acks).toEqual([cursorAt(1)]);
    restarted.close();
  });

  it('a write that fails before anything is stored re-delivers the item (C05)', () => {
    const dir = tempDir();
    const first = LocalStore.open(dir);
    const firstLink = fakeLink();
    // The write fails before the transaction commits: nothing it wrote is on disk.
    first.simulateWriteFailure();
    expect(new Daemon(first, { link: firstLink }).receive(SUBSCRIPTION, inboxFrame(1))).toEqual({
      action: 'recovery_needed',
    });
    expect(firstLink.acks).toEqual([]);
    first.close();

    // After restart the cursor never moved, so the coordinator sends the item again.
    const restarted = LocalStore.open(dir);
    expect(restarted.cursor(PROJECT, RUN)).toBeUndefined();
    expect(restarted.inboxItems(PROJECT, RUN)).toEqual([]);
    const link = fakeLink();
    expect(new Daemon(restarted, { link }).receive(SUBSCRIPTION, inboxFrame(1))).toEqual({
      action: 'stored',
      duplicate: false,
    });
    expect(link.acks).toEqual([cursorAt(1)]);
    restarted.close();
  });

  it('the same inbox item ID received twice is stored once (C04)', () => {
    const store = LocalStore.open(tempDir());
    const link = fakeLink();
    const daemon = new Daemon(store, { link });
    expect(daemon.receive(SUBSCRIPTION, inboxFrame(1))).toEqual({ action: 'stored', duplicate: false });
    // A resend of the same frame is a duplicate by position; it is acknowledged again.
    expect(daemon.receive(SUBSCRIPTION, inboxFrame(1))).toEqual({ action: 'stored', duplicate: true });
    // The same item at a new position (say, after a resync) is still stored once.
    const sameItem = inboxFrame(2, { itemId: inboxFrame(1).item.item_id });
    expect(daemon.receive(SUBSCRIPTION, sameItem)).toEqual({ action: 'stored', duplicate: true });
    expect(store.inboxItems(PROJECT, RUN)).toHaveLength(1);
    expect(store.cursor(PROJECT, RUN)).toMatchObject({ last_seq: 2 });
    expect(link.acks).toEqual([cursorAt(1), cursorAt(1), cursorAt(2)]);
    // Only the first receipt is reported to the coordinator.
    expect(store.outbox().filter((e) => e.kind === 'report')).toHaveLength(1);
    store.close();
  });

  it('a resent earlier frame is acknowledged at the current position, never an older one', () => {
    const store = LocalStore.open(tempDir());
    const link = fakeLink();
    const daemon = new Daemon(store, { link });
    daemon.receive(SUBSCRIPTION, inboxFrame(1));
    daemon.receive(SUBSCRIPTION, inboxFrame(2));
    expect(daemon.receive(SUBSCRIPTION, inboxFrame(1))).toEqual({ action: 'stored', duplicate: true });
    expect(link.acks).toEqual([cursorAt(1), cursorAt(2), cursorAt(2)]);
    store.close();
  });

  it('a stored position that arrives with an item never stored asks for a resync and stores nothing', () => {
    const store = LocalStore.open(tempDir());
    const link = fakeLink();
    const daemon = new Daemon(store, { link });
    daemon.receive(SUBSCRIPTION, inboxFrame(1));
    daemon.receive(SUBSCRIPTION, inboxFrame(2));
    const conflicting = inboxFrame(2, { itemId: formatId('inbox_item', 'differentItem01') });
    expect(daemon.receive(SUBSCRIPTION, conflicting)).toEqual({ action: 'resync' });
    expect(store.inboxItems(PROJECT, RUN).map((i) => i.seq)).toEqual([1, 2]);
    expect(link.acks).toEqual([cursorAt(1), cursorAt(2)]);
    store.close();
  });

  it('a stored item queues one adapter_received report for it, in the protocol’s own shape', () => {
    const store = LocalStore.open(tempDir());
    store.upsertRun({ run_id: RUN, project_id: PROJECT, context_generation: 3 }, new Date().toISOString());
    new Daemon(store).receive(SUBSCRIPTION, inboxFrame(1));
    const [entry] = store.outbox();
    expect(entry).toMatchObject({
      kind: 'report',
      project_id: PROJECT,
      payload: {
        type: 'delivery.observe',
        agent: { run_id: RUN, context_generation: 3 },
        payload: { item_id: inboxFrame(1).item.item_id, observation: 'adapter_received' },
      },
    });
    // The command payload is exactly what the coordinator will validate.
    const { type, payload } = entry!.payload as { type: 'delivery.observe'; payload: unknown };
    expect(COMMAND_PAYLOADS[type].safeParse(payload).success).toBe(true);
    store.close();
  });

  it('a receipt queued later still names the context generation the item arrived under', () => {
    const dir = tempDir();
    // Room for one report only.
    const store = LocalStore.open(dir, { maxOutbox: 3, reservedForCommands: 2 });
    const daemon = new Daemon(store);
    store.upsertRun({ run_id: RUN, project_id: PROJECT, context_generation: 1 }, new Date().toISOString());
    daemon.receive(SUBSCRIPTION, inboxFrame(1));
    // Item 2 arrives under generation 1, but its receipt has to wait for room.
    daemon.receive(SUBSCRIPTION, inboxFrame(2));
    expect(daemon.status().queues.receipts_waiting).toBe(1);
    // The run moves on to generation 2 before the receipt is queued.
    store.upsertRun({ run_id: RUN, project_id: PROJECT, context_generation: 2 }, new Date().toISOString());
    store.close();

    const roomier = LocalStore.open(dir, { maxOutbox: 10, reservedForCommands: 2 });
    new Daemon(roomier).sweepReceipts();
    const generations = roomier
      .outbox()
      .map((e) => e.payload as { agent: { context_generation: number }; payload: { item_id: string } })
      .map((p) => [p.payload.item_id, p.agent.context_generation]);
    expect(generations).toEqual([
      [inboxFrame(1).item.item_id, 1],
      [inboxFrame(2).item.item_id, 1],
    ]);
    roomier.close();
  });

  it('a gap is reported for fetching and nothing is stored or acknowledged', () => {
    const store = LocalStore.open(tempDir());
    const link = fakeLink();
    const daemon = new Daemon(store, { link });
    expect(daemon.receive(SUBSCRIPTION, inboxFrame(3, { prev: 2 }))).toEqual({
      action: 'fetch_gap',
      after_seq: 0,
      before_seq: 3,
    });
    expect(store.inboxItems(PROJECT, RUN)).toEqual([]);
    expect(link.acks).toEqual([]);
    store.close();
  });

  it('a frame from another epoch asks for a resync, and a malformed or misdirected frame is refused', () => {
    const store = LocalStore.open(tempDir());
    const link = fakeLink();
    const daemon = new Daemon(store, { link });
    daemon.receive(SUBSCRIPTION, inboxFrame(1));
    const restored = inboxFrame(2, { epoch: formatId('recovery_epoch', 'epochBBBBB02') });
    expect(daemon.receive(SUBSCRIPTION, restored)).toEqual({ action: 'resync' });
    expect(daemon.receive(SUBSCRIPTION, { kind: 'inbox', seq: 'x' })).toEqual({
      action: 'refused',
      reason: 'malformed',
    });
    const otherRun = { ...SUBSCRIPTION, run_id: formatId('run', 'runBBBBBBB02') };
    expect(daemon.receive(otherRun, inboxFrame(2))).toEqual({
      action: 'refused',
      reason: 'wrong_subscription',
    });
    expect(link.acks).toEqual([cursorAt(1)]);
    store.close();
  });

  it('a full inbox refuses the item without acknowledging it, and blocks only its own run', () => {
    const store = LocalStore.open(tempDir(), { maxInbox: 1 });
    const link = fakeLink();
    const daemon = new Daemon(store, { link });
    daemon.receive(SUBSCRIPTION, inboxFrame(1));
    expect(daemon.receive(SUBSCRIPTION, inboxFrame(2))).toEqual({ action: 'refused', reason: 'inbox_full' });
    expect(store.cursor(PROJECT, RUN)).toMatchObject({ last_seq: 1 });
    expect(link.acks).toEqual([cursorAt(1)]);

    // Another run's inbox has its own room, so one abandoned run cannot block the rest.
    const other = formatId('run', 'runBBBBBBB02');
    const otherFrame = inboxFrame(1, { run: other, itemId: formatId('inbox_item', 'otherItem0001') });
    expect(daemon.receive({ project_id: PROJECT, run_id: other }, otherFrame)).toEqual({
      action: 'stored',
      duplicate: false,
    });
    store.close();
  });

  it('when the store cannot write, the daemon stops reporting adapter_received and reports recovery_needed (H02)', () => {
    const store = LocalStore.open(tempDir());
    const link = fakeLink();
    const daemon = new Daemon(store, { link });
    daemon.receive(SUBSCRIPTION, inboxFrame(1));
    store.simulateWriteFailure();

    expect(daemon.receive(SUBSCRIPTION, inboxFrame(2))).toEqual({ action: 'recovery_needed' });
    expect(daemon.health).toBe('recovery_needed');
    expect(daemon.status()).toMatchObject({
      health: 'recovery_needed',
      last_error: expect.stringMatching(/^store_write_failed/),
    });
    // No acknowledgement and no receipt report for anything after the failure.
    expect(link.acks).toEqual([cursorAt(1)]);
    expect(store.outbox().filter((e) => e.kind === 'report')).toHaveLength(1);
    // It stays that way: later frames and queued work are refused, not half-handled.
    expect(daemon.receive(SUBSCRIPTION, inboxFrame(2))).toEqual({ action: 'recovery_needed' });
    expect(daemon.queueCommand(PROJECT, request(1), { x: 1 })).toEqual({
      ok: false,
      reason: 'recovery_needed',
    });
    store.close();
  });
});

describe('the outbox', () => {
  it('an outbox entry keeps its request_id and payload across restarts (H04)', () => {
    const dir = tempDir();
    const store = LocalStore.open(dir);
    const payload = { type: 'plan.publish', payload: { steps: [{ id: 's1', text: 'Build it' }] } };
    expect(new Daemon(store).queueCommand(PROJECT, request(1), payload)).toEqual({
      ok: true,
      request_id: request(1),
      queued: true,
    });
    store.close();

    const restarted = LocalStore.open(dir);
    expect(restarted.outbox()).toEqual([
      expect.objectContaining({ request_id: request(1), kind: 'command', payload, attempts: 0 }),
    ]);
    // Queuing the same request again keeps the one entry.
    expect(new Daemon(restarted).queueCommand(PROJECT, request(1), payload)).toMatchObject({
      ok: true,
      queued: false,
    });
    expect(restarted.outbox()).toHaveLength(1);
    restarted.close();
  });

  it('when the outbox is full, a new optional report is refused visibly and no queued command is dropped', () => {
    const store = LocalStore.open(tempDir(), { maxOutbox: 5, reservedForCommands: 2 });
    const daemon = new Daemon(store);
    expect(daemon.queueCommand(PROJECT, request(1), { n: 1 }).ok).toBe(true);
    expect(daemon.queueReport(PROJECT, { n: 2 }).ok).toBe(true);
    expect(daemon.queueReport(PROJECT, { n: 3 }).ok).toBe(true);
    // Reports have used all the room that is not reserved for commands.
    expect(daemon.queueReport(PROJECT, { n: 4 })).toEqual({ ok: false, reason: 'outbox_full' });
    // Commands still fit in the reserve, up to the total.
    expect(daemon.queueCommand(PROJECT, request(5), { n: 5 }).ok).toBe(true);
    expect(daemon.queueCommand(PROJECT, request(6), { n: 6 }).ok).toBe(true);
    expect(daemon.queueCommand(PROJECT, request(7), { n: 7 })).toEqual({ ok: false, reason: 'outbox_full' });
    expect(store.outbox().map((e) => [e.kind, e.payload])).toEqual([
      ['command', { n: 1 }],
      ['report', { n: 2 }],
      ['report', { n: 3 }],
      ['command', { n: 5 }],
      ['command', { n: 6 }],
    ]);
    store.close();
  });

  it('a receipt report that does not fit waits on its item, visibly, and is queued once there is room', () => {
    const dir = tempDir();
    // Room for one report only.
    const store = LocalStore.open(dir, { maxOutbox: 3, reservedForCommands: 2 });
    const link = fakeLink();
    const daemon = new Daemon(store, { link });
    daemon.receive(SUBSCRIPTION, inboxFrame(1));
    expect(daemon.receive(SUBSCRIPTION, inboxFrame(2))).toEqual({ action: 'stored', duplicate: false });
    // The item is stored and acknowledged; its report waits instead of being dropped.
    expect(link.acks).toEqual([cursorAt(1), cursorAt(2)]);
    expect(store.outbox()).toHaveLength(1);
    expect(daemon.status().queues).toMatchObject({ outbox_reports: 1, receipts_waiting: 1 });
    store.close();

    // The wait survives a restart, and the report is queued as soon as room exists.
    const roomier = LocalStore.open(dir, { maxOutbox: 10, reservedForCommands: 2 });
    const restarted = new Daemon(roomier);
    restarted.sweepReceipts();
    const reports = roomier.outbox().filter((e) => e.kind === 'report');
    expect(reports.map((e) => (e.payload as { payload: { item_id: string } }).payload.item_id)).toEqual([
      inboxFrame(1).item.item_id,
      inboxFrame(2).item.item_id,
    ]);
    expect(restarted.status().queues.receipts_waiting).toBe(0);
    roomier.close();
  });

  it('the same request ID with a different payload is refused, not silently kept', () => {
    const store = LocalStore.open(tempDir());
    const daemon = new Daemon(store);
    expect(daemon.queueCommand(PROJECT, request(1), { a: 1, b: 2 }).ok).toBe(true);
    // Key order does not make a payload different.
    expect(daemon.queueCommand(PROJECT, request(1), { b: 2, a: 1 })).toMatchObject({
      ok: true,
      queued: false,
    });
    expect(daemon.queueCommand(PROJECT, request(1), { a: 2 })).toEqual({
      ok: false,
      reason: 'request_id_conflict',
    });
    expect(store.outbox().map((e) => e.payload)).toEqual([{ a: 1, b: 2 }]);
    store.close();
  });

  it('a payload that is not plain JSON is the caller’s mistake, not a store failure', () => {
    const store = LocalStore.open(tempDir());
    const daemon = new Daemon(store);
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    expect(daemon.queueCommand(PROJECT, request(1), circular)).toEqual({
      ok: false,
      reason: 'invalid_request',
    });
    expect(daemon.queueCommand(PROJECT, request(2), { n: 10n })).toEqual({
      ok: false,
      reason: 'invalid_request',
    });
    expect(daemon.health).toBe('ok');
    store.close();
  });

  it('a connection error is stored only as a short code', () => {
    const store = LocalStore.open(tempDir());
    const now = new Date().toISOString();
    store.setConnection(PROJECT, 'disconnected', now, { error: 'https://example.test/?token=abc' });
    expect(store.connections()[0]).toMatchObject({ last_error: 'error' });
    store.setConnection(PROJECT, 'disconnected', now, { error: 'network_unreachable' });
    expect(store.connections()[0]).toMatchObject({ last_error: 'network_unreachable' });
    store.close();
  });

  it('refuses entries with malformed project or request IDs', () => {
    const store = LocalStore.open(tempDir());
    const daemon = new Daemon(store);
    expect(daemon.queueCommand('not-a-project', request(1), {})).toEqual({
      ok: false,
      reason: 'invalid_request',
    });
    expect(daemon.queueCommand(PROJECT, 'not-a-request', {})).toEqual({
      ok: false,
      reason: 'invalid_request',
    });
    store.close();
  });

  it('keeps only the newest hook metrics', () => {
    const dir = tempDir();
    const store = LocalStore.open(dir, { maxHookMetrics: 3 });
    for (let i = 0; i < 5; i++)
      store.recordHookMetric('SessionStart', i * 10, 'ok', new Date().toISOString());
    store.close();
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(join(dir, 'store.db'));
    expect(db.prepare('SELECT duration_ms FROM hook_metrics ORDER BY id').all()).toEqual([
      { duration_ms: 20 },
      { duration_ms: 30 },
      { duration_ms: 40 },
    ]);
    db.close();
  });
});
