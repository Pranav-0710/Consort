// The daemon's durable inbox and outbox (issue #14; rules H04, H05, H10; stress C04, C05, H02).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { formatId } from '@consort/protocol';
import { afterAll, describe, expect, it } from 'vitest';

import { Daemon } from '../src/daemon/daemon.js';
import { checkPrivate } from '../src/store/paths.js';
import { LocalStore } from '../src/store/store.js';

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
});

describe('receiving inbox items', () => {
  it('an inbox item is persisted before the cursor is acknowledged', () => {
    const store = LocalStore.open(tempDir());
    const link = fakeLink(() => {
      // At the moment of acknowledgement the item and the cursor are already on disk.
      expect(store.inboxItems(PROJECT, RUN).map((i) => i.seq)).toEqual([1]);
      expect(store.cursor(PROJECT, RUN)).toMatchObject({ last_seq: 1, cursor: cursorAt(1) });
    });
    const daemon = new Daemon(store, { link });
    expect(daemon.receive(SUBSCRIPTION, inboxFrame(1))).toEqual({ action: 'stored', duplicate: false });
    expect(link.acks).toEqual([cursorAt(1)]);
    store.close();
  });

  it('killing the process between receive and persist re-delivers it (C05)', () => {
    const dir = tempDir();
    const first = LocalStore.open(dir);
    const firstLink = fakeLink();
    // The process dies before the transaction commits: nothing it wrote is on disk.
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

  it('a stored item queues one adapter_received report for it', () => {
    const store = LocalStore.open(tempDir());
    store.upsertRun({ run_id: RUN, project_id: PROJECT, context_generation: 3 }, new Date().toISOString());
    new Daemon(store).receive(SUBSCRIPTION, inboxFrame(1));
    expect(store.outbox()).toEqual([
      expect.objectContaining({
        kind: 'report',
        project_id: PROJECT,
        payload: {
          type: 'delivery.observe',
          observation: expect.objectContaining({
            kind: 'adapter_received',
            observed_by: 'adapter',
            item_id: inboxFrame(1).item.item_id,
            run_id: RUN,
            context_generation: 3,
          }),
        },
      }),
    ]);
    store.close();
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

  it('a full inbox refuses the item without acknowledging it', () => {
    const store = LocalStore.open(tempDir(), { maxInbox: 1 });
    const link = fakeLink();
    const daemon = new Daemon(store, { link });
    daemon.receive(SUBSCRIPTION, inboxFrame(1));
    expect(daemon.receive(SUBSCRIPTION, inboxFrame(2))).toEqual({ action: 'refused', reason: 'inbox_full' });
    expect(store.cursor(PROJECT, RUN)).toMatchObject({ last_seq: 1 });
    expect(link.acks).toEqual([cursorAt(1)]);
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

  it('a receipt report that does not fit is left out, and the item is still stored and acknowledged', () => {
    const store = LocalStore.open(tempDir(), { maxOutbox: 1, reservedForCommands: 1 });
    const link = fakeLink();
    expect(new Daemon(store, { link }).receive(SUBSCRIPTION, inboxFrame(1))).toEqual({
      action: 'stored',
      duplicate: false,
    });
    expect(store.outbox()).toEqual([]);
    expect(link.acks).toEqual([cursorAt(1)]);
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
