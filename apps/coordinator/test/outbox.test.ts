// Run outbox delivery (issue #12; rules H05, H06, H10; stress C03, C04, C08, H05).
import { checkSequence, formatId, untrusted, type SequenceState } from '@consort/protocol';
import { describe, expect, it } from 'vitest';

import { first } from '../src/db/sql.js';
import type { Principal } from '../src/mutations/principal.js';
import { defineHandler, type Authority } from '../src/mutations/registry.js';
import { DEFAULT_OUTBOX_CONFIG, retryDelay, type OutboxConfig } from '../src/outbox/config.js';
import type { AlarmPort, OutboxDelivery, RunTransport } from '../src/outbox/ports.js';
import { enqueueInboxItem } from '../src/outbox/store.js';

import {
  ALICE,
  agentMember,
  alice,
  aliceAgent,
  BLAIR,
  commandText,
  member,
  RUN,
  setup,
} from './support/harness.js';
import { memoryStorage, snapshot, type TestStorage } from './support/sqlite.js';

const QUESTION = formatId('question', 'questionAAA1');
const PACKAGE_A = formatId('package', 'packageAAA01');
const PACKAGE_B = formatId('package', 'packageBBB02');
const OTHER_RUN = formatId('run', 'runBBBBBBB02');
/** Blair's agent, on a run of its own. */
const blairAgent: Principal = {
  kind: 'agent_run',
  user_id: BLAIR,
  connection_id: formatId('connection', 'connBBBBBB02'),
  connection_generation: 1,
  run_id: OTHER_RUN,
};
const START = Date.parse('2026-11-28T10:00:00.000Z');

/** A run's adapter sockets, as #13 will provide them. */
function fakeTransport(): RunTransport & {
  readonly online: Map<string, Principal>;
  readonly sent: OutboxDelivery[];
} {
  const online = new Map<string, Principal>();
  const sent: OutboxDelivery[] = [];
  return {
    online,
    sent,
    connectedRuns: () => [...online.keys()],
    connection: (runId) => online.get(runId),
    send: (delivery) => {
      if (!online.has(delivery.run_id)) throw new Error('socket closed');
      sent.push(delivery);
    },
  };
}

function fakeAlarm(): AlarmPort & { at: number | undefined; sets: number } {
  const alarm = {
    at: undefined as number | undefined,
    sets: 0,
    set(atMs: number) {
      alarm.at = atMs;
      alarm.sets += 1;
    },
    clear() {
      alarm.at = undefined;
    },
  };
  return alarm;
}

function clock() {
  let t = START;
  return {
    now: () => new Date(t),
    set: (ms: number) => {
      t = ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
    get ms() {
      return t;
    },
  };
}

interface Target {
  scope: string;
  /** The run the item is addressed to. Defaults to RUN. */
  run?: string;
  maxOpenPerRun?: number;
}

/**
 * Creates a feature and queues an inbox item about it for the target run, in the same
 * transaction. Stands in for the inbox routing #35 adds; the item type is one the protocol
 * already defines.
 */
function queueingHandler(target: Target) {
  return defineHandler({
    type: 'feature.create',
    apply: (ctx) => {
      const feature = ctx.createRecord('feature', 'feature');
      ctx.emit({ type: 'feature.created', record: { type: 'feature', ...feature } });
      const source = first(ctx.sql.exec<{ seq: number }>('SELECT max(seq) AS seq FROM events'))!.seq;
      const queued = enqueueInboxItem(
        ctx.sql,
        {
          run_id: target.run ?? RUN,
          scope: target.scope,
          item: {
            type: 'question.answered',
            source_seq: source,
            from: { kind: 'human', user_id: ALICE },
            question_id: QUESTION,
            answer: untrusted(ctx.payload.title),
          },
          causal_request_id: ctx.command.envelope.request_id,
          now: ctx.now,
        },
        { maxOpenPerRun: target.maxOpenPerRun ?? DEFAULT_OUTBOX_CONFIG.maxOpenPerRun },
      );
      return {
        result: { feature_id: feature.id, item_id: queued.queued ? queued.item_id : null },
      };
    },
  });
}

interface World {
  readonly time: ReturnType<typeof clock>;
  readonly transport: ReturnType<typeof fakeTransport>;
  readonly alarm: ReturnType<typeof fakeAlarm>;
  readonly target: Target;
  readonly storage: TestStorage;
}

function world(): World {
  return {
    time: clock(),
    transport: fakeTransport(),
    alarm: fakeAlarm(),
    target: { scope: 'project' },
    storage: memoryStorage(),
  };
}

function coordinator(
  w: World,
  options: {
    init?: boolean;
    outbox?: Partial<OutboxConfig>;
    random?: () => number;
    agent?: Authority;
    transport?: RunTransport;
    broadcast?: (events: readonly { type: string }[]) => void;
  } = {},
) {
  return setup({
    storage: w.storage,
    init: options.init ?? true,
    now: w.time.now,
    transport: options.transport ?? w.transport,
    alarm: w.alarm,
    random: options.random ?? (() => 0),
    outbox: { ackTimeoutMs: 10_000, maxDelayMs: 80_000, maxAttempts: 3, ...options.outbox },
    handlers: [queueingHandler(w.target)],
    members: [
      [alice, member('contributor')],
      [aliceAgent, options.agent ?? agentMember('project')],
      [blairAgent, member('contributor', { scope: 'project', run_id: OTHER_RUN })],
    ],
    ...(options.broadcast === undefined ? {} : { broadcast: options.broadcast }),
  });
}

function rows(storage: TestStorage) {
  return storage.db.prepare('SELECT seq, state, attempts, cancel_reason FROM outbox ORDER BY seq').all() as {
    seq: number;
    state: string;
    attempts: number;
    cancel_reason: string | null;
  }[];
}

function create(fixture: ReturnType<typeof coordinator>, title = 'Checkout') {
  return fixture.core.applyCommand(
    alice,
    commandText('feature.create', { title, goal: 'Ship it' }, { epoch: fixture.epoch }),
  );
}

describe('run outbox delivery', () => {
  it('after commit the item goes to the run; socket send alone leaves the row sent, not acked (H05)', () => {
    const w = world();
    w.transport.online.set(RUN, aliceAgent);
    const fixture = coordinator(w);
    expect(create(fixture).ok).toBe(true);

    expect(w.transport.sent).toHaveLength(1);
    const [delivery] = w.transport.sent;
    expect(delivery).toMatchObject({ run_id: RUN, seq: 1, prev_seq: 0, recovery_epoch: fixture.epoch });
    expect(delivery!.item).toMatchObject({
      type: 'question.answered',
      run_id: RUN,
      answer: { trust: 'untrusted', text: 'Checkout' },
    });
    expect(rows(w.storage)).toEqual([{ seq: 1, state: 'sent', attempts: 1, cancel_reason: null }]);
    expect(fixture.core.deliveryStatus(RUN)).toMatchObject({ pending: 1, stalled: 0 });

    // Only the run's cursor acknowledgement settles it.
    expect(fixture.core.acknowledgeDelivery(RUN, 1)).toEqual({ ok: true, acked: 1 });
    expect(rows(w.storage)).toEqual([{ seq: 1, state: 'acked', attempts: 1, cancel_reason: null }]);
    expect(fixture.core.deliveryStatus(RUN)).toEqual({ pending: 0, stalled: 0 });
    expect(w.alarm.at).toBeUndefined();
  });

  it('an acknowledgement settles every earlier row, refuses positions never sent, and never goes back', () => {
    const w = world();
    w.transport.online.set(RUN, aliceAgent);
    const fixture = coordinator(w);
    for (const title of ['One', 'Two', 'Three']) expect(create(fixture, title).ok).toBe(true);
    expect(w.transport.sent.map((d) => [d.seq, d.prev_seq])).toEqual([
      [1, 0],
      [2, 1],
      [3, 2],
    ]);

    expect(fixture.core.acknowledgeDelivery(RUN, 4)).toEqual({ ok: false, reason: 'beyond_sent_position' });
    expect(fixture.core.acknowledgeDelivery(OTHER_RUN, 1)).toEqual({
      ok: false,
      reason: 'beyond_sent_position',
    });
    expect(fixture.core.acknowledgeDelivery(RUN, 0)).toBeUndefined();
    expect(fixture.core.acknowledgeDelivery(RUN, 1.5)).toBeUndefined();
    expect(fixture.core.acknowledgeDelivery('not-a-run', 1)).toBeUndefined();

    expect(fixture.core.acknowledgeDelivery(RUN, 2)).toEqual({ ok: true, acked: 2 });
    expect(fixture.core.acknowledgeDelivery(RUN, 1)).toEqual({ ok: true, acked: 0 });
    expect(rows(w.storage).map((r) => r.state)).toEqual(['acked', 'acked', 'sent']);
  });

  it('object evicted after commit and before send delivers the row after restart (C03)', () => {
    const w = world();
    const before = coordinator(w);
    // The commit lands, then the object is evicted before anything is sent.
    expect(create(before).ok).toBe(true);
    expect(w.transport.sent).toEqual([]);
    expect(rows(w.storage)).toEqual([{ seq: 1, state: 'pending', attempts: 0, cancel_reason: null }]);

    // The adapter's socket survives the eviction (#13 hibernates it); a new object starts.
    w.transport.online.set(RUN, aliceAgent);
    w.alarm.clear();
    const after = coordinator(w, { init: false });
    expect(w.alarm.at).toBe(w.time.ms + DEFAULT_OUTBOX_CONFIG.minAlarmDelayMs);

    w.time.set(w.alarm.at!);
    after.core.deliver();
    expect(w.transport.sent.map((d) => d.seq)).toEqual([1]);
    expect(rows(w.storage)).toEqual([{ seq: 1, state: 'sent', attempts: 1, cancel_reason: null }]);
  });

  it('the retry schedule survives object restart (H10)', () => {
    const w = world();
    w.transport.online.set(RUN, aliceAgent);
    expect(create(coordinator(w)).ok).toBe(true);
    const scheduled = Date.parse(
      (w.storage.db.prepare('SELECT next_attempt_at AS at FROM outbox').get() as { at: string }).at,
    );
    expect(scheduled).toBe(START + 5_000);
    expect(w.alarm.at).toBe(scheduled);

    w.alarm.clear();
    const restarted = coordinator(w, { init: false });
    expect(w.alarm.at).toBe(scheduled);

    // Before the stored time nothing is resent; at it, the second attempt goes out.
    restarted.core.deliver();
    expect(w.transport.sent).toHaveLength(1);
    w.time.set(scheduled);
    restarted.core.deliver();
    expect(w.transport.sent).toHaveLength(2);
    expect(rows(w.storage)).toEqual([{ seq: 1, state: 'sent', attempts: 2, cancel_reason: null }]);
  });

  it('backs off with jitter and, after the attempt limit, stalls the row with an event and keeps it (stress H05)', () => {
    const w = world();
    w.transport.online.set(RUN, aliceAgent);
    const published: string[] = [];
    const fixture = coordinator(w, {
      random: () => 0.5,
      broadcast: (events) => published.push(...events.map((e) => e.type)),
    });
    expect(create(fixture).ok).toBe(true);

    // Waits after each send at this jitter: 75% of 10s, 20s and 40s.
    const sentAt = [w.time.ms];
    for (let i = 0; i < 2; i++) {
      w.time.set(w.alarm.at!);
      fixture.core.deliver();
      sentAt.push(w.time.ms);
    }
    expect(sentAt.slice(1).map((t, i) => t - sentAt[i]!)).toEqual([7_500, 15_000]);
    expect(w.transport.sent).toHaveLength(3);
    expect(w.alarm.at! - sentAt[2]!).toBe(30_000);

    // The third send also went unacknowledged: the row stalls instead of a fourth send.
    w.time.set(w.alarm.at!);
    fixture.core.deliver();
    expect(w.transport.sent).toHaveLength(3);
    expect(rows(w.storage)).toEqual([{ seq: 1, state: 'stalled', attempts: 3, cancel_reason: null }]);
    expect(w.alarm.at).toBeUndefined();
    expect(published).toContain('delivery.stalled');
    const stalled = w.storage.db
      .prepare(
        "SELECT record_type, record_version, actor, source, payload FROM events WHERE type = 'delivery.stalled'",
      )
      .get() as Record<string, string | number>;
    expect(stalled).toMatchObject({
      record_type: 'delivery',
      record_version: 2,
      actor: JSON.stringify({ kind: 'system' }),
      source: 'coordinator',
    });
    expect(JSON.parse(stalled['payload'] as string)).toMatchObject({ run_id: RUN, seq: 1, attempts: 3 });
    expect(fixture.core.deliveryStatus(RUN)).toMatchObject({ pending: 1, stalled: 1 });

    // A stalled row is never retried or deleted, and a late acknowledgement still settles it.
    w.time.advance(3_600_000);
    fixture.core.deliver();
    expect(w.transport.sent).toHaveLength(3);
    expect(fixture.core.acknowledgeDelivery(RUN, 1)).toEqual({ ok: true, acked: 1 });
    expect(rows(w.storage)).toEqual([{ seq: 1, state: 'acked', attempts: 3, cancel_reason: null }]);
  });

  it('retry delays double up to the cap and stay between half and all of the full delay', () => {
    const config = { ...DEFAULT_OUTBOX_CONFIG, ackTimeoutMs: 1_000, maxDelayMs: 6_000 };
    expect([1, 2, 3, 4, 5].map((n) => retryDelay(config, n, () => 0.999999))).toEqual([
      1_000, 2_000, 4_000, 6_000, 6_000,
    ]);
    expect([1, 2, 3, 4].map((n) => retryDelay(config, n, () => 0))).toEqual([500, 1_000, 2_000, 3_000]);
    // A broken jitter source cannot push a delay outside those bounds.
    expect(retryDelay(config, 1, () => 7)).toBe(1_000);
    expect(retryDelay(config, 1, () => -3)).toBe(500);
  });

  it('an offline adapter causes no retry storm; its rows wait without consuming attempts (C08)', () => {
    const w = world();
    const fixture = coordinator(w);
    for (const title of ['One', 'Two', 'Three']) expect(create(fixture, title).ok).toBe(true);
    for (let i = 0; i < 20; i++) {
      w.time.advance(600_000);
      fixture.core.deliver();
    }
    expect(w.transport.sent).toEqual([]);
    expect(w.alarm.sets).toBe(0);
    expect(w.alarm.at).toBeUndefined();
    expect(rows(w.storage).map((r) => [r.state, r.attempts])).toEqual([
      ['pending', 0],
      ['pending', 0],
      ['pending', 0],
    ]);
    expect(fixture.core.deliveryStatus(RUN)).toEqual({
      pending: 3,
      stalled: 0,
      oldest_pending_at: new Date(START).toISOString(),
      oldest_pending_age_ms: 20 * 600_000,
    });

    // When the adapter connects, everything it has not acknowledged goes out, in order.
    w.transport.online.set(RUN, aliceAgent);
    fixture.core.runConnected(RUN);
    expect(w.transport.sent.map((d) => d.seq)).toEqual([1, 2, 3]);
    expect(rows(w.storage).map((r) => r.attempts)).toEqual([1, 1, 1]);
  });

  it('a reconnecting adapter is sent what it has not acknowledged, at once and with the same positions', () => {
    const w = world();
    w.transport.online.set(RUN, aliceAgent);
    const fixture = coordinator(w);
    for (const title of ['One', 'Two']) expect(create(fixture, title).ok).toBe(true);
    expect(fixture.core.acknowledgeDelivery(RUN, 1)).toEqual({ ok: true, acked: 1 });
    const second = w.transport.sent[1]!;

    w.transport.online.delete(RUN);
    w.time.advance(1_000);
    w.transport.online.set(RUN, aliceAgent);
    fixture.core.runConnected(RUN);
    expect(w.transport.sent).toHaveLength(3);
    expect(w.transport.sent[2]).toEqual(second);
  });

  it('rows for a revoked credential are cancelled, not sent (H06)', () => {
    const w = world();
    w.transport.online.set(RUN, aliceAgent);
    const fixture = coordinator(w);
    expect(create(fixture, 'Before').ok).toBe(true);
    expect(w.transport.sent).toHaveLength(1);

    fixture.authority.set(aliceAgent, undefined);
    expect(create(fixture, 'After').ok).toBe(true);
    w.time.set(START + 3_600_000);
    fixture.core.deliver();
    expect(w.transport.sent).toHaveLength(1);
    expect(rows(w.storage).map((r) => [r.state, r.cancel_reason])).toEqual([
      ['cancelled', 'revoked'],
      ['cancelled', 'revoked'],
    ]);
    expect(fixture.core.deliveryStatus(RUN)).toEqual({ pending: 0, stalled: 0 });
    expect(w.alarm.at).toBeUndefined();
  });

  it('rows outside the run’s current scope are cancelled, not sent, while rows inside it go out (H06)', () => {
    const w = world();
    w.transport.online.set(RUN, aliceAgent);
    const fixture = coordinator(w, { agent: agentMember([PACKAGE_A]) });

    w.target.scope = PACKAGE_A;
    expect(create(fixture, 'In scope').ok).toBe(true);
    w.target.scope = PACKAGE_B;
    expect(create(fixture, 'Other package').ok).toBe(true);
    w.target.scope = 'project';
    expect(create(fixture, 'Whole project').ok).toBe(true);

    expect(w.transport.sent.map((d) => d.seq)).toEqual([1]);
    expect(rows(w.storage).map((r) => [r.state, r.cancel_reason])).toEqual([
      ['sent', null],
      ['cancelled', 'out_of_scope'],
      ['cancelled', 'out_of_scope'],
    ]);

    // A row sent while in scope is cancelled at its retry once the scope no longer covers it.
    fixture.authority.set(aliceAgent, agentMember([PACKAGE_B]));
    w.time.set(w.alarm.at!);
    fixture.core.deliver();
    expect(w.transport.sent).toHaveLength(1);
    expect(rows(w.storage)[0]).toMatchObject({ state: 'cancelled', cancel_reason: 'out_of_scope' });
  });

  it('a revocation can also cancel a run’s rows directly, whether or not it is connected (#22)', () => {
    const w = world();
    const fixture = coordinator(w);
    for (const title of ['One', 'Two']) expect(create(fixture, title).ok).toBe(true);
    expect(fixture.core.cancelDeliveries(RUN, 'revoked')).toBe(2);
    expect(fixture.core.cancelDeliveries(RUN, 'revoked')).toBe(0);
    w.transport.online.set(RUN, aliceAgent);
    fixture.core.runConnected(RUN);
    expect(w.transport.sent).toEqual([]);
  });

  it('a row from an earlier recovery epoch is cancelled rather than replayed (H09)', () => {
    const w = world();
    const fixture = coordinator(w);
    expect(create(fixture).ok).toBe(true);
    w.storage.db.prepare("UPDATE outbox SET recovery_epoch = 'ep_restoredFromBackup01'").run();
    w.transport.online.set(RUN, aliceAgent);
    fixture.core.runConnected(RUN);
    expect(w.transport.sent).toEqual([]);
    expect(rows(w.storage)[0]).toMatchObject({ state: 'cancelled', cancel_reason: 'epoch_changed' });
  });

  it('a duplicate send after a lost sent-marker carries the same inbox item ID and sequence (C04)', () => {
    const w = world();
    const fixture = coordinator(w);
    expect(create(fixture).ok).toBe(true);
    const unsent = w.storage.db
      .prepare('SELECT id, state, attempts, last_sent_at, next_attempt_at FROM outbox')
      .get() as { id: number; state: string; attempts: number; last_sent_at: null; next_attempt_at: string };

    w.transport.online.set(RUN, aliceAgent);
    fixture.core.runConnected(RUN);
    expect(w.transport.sent).toHaveLength(1);

    // The frame left, but the write that recorded it was lost: the row is as it was before.
    w.storage.db
      .prepare(
        'UPDATE outbox SET state = ?, attempts = ?, last_sent_at = ?, next_attempt_at = ? WHERE id = ?',
      )
      .run(unsent.state, unsent.attempts, unsent.last_sent_at, unsent.next_attempt_at, unsent.id);
    const restarted = coordinator(w, { init: false });
    restarted.core.runConnected(RUN);

    expect(w.transport.sent).toHaveLength(2);
    expect(w.transport.sent[1]).toEqual(w.transport.sent[0]);
    // The adapter deduplicates by item ID and position, and one acknowledgement settles it.
    expect(restarted.core.acknowledgeDelivery(RUN, 1)).toEqual({ ok: true, acked: 1 });
  });

  it('a pass sends at most one batch per run, and the alarm picks up the rest without a tight loop', () => {
    const w = world();
    const fixture = coordinator(w, { outbox: { batchSize: 2 } });
    for (const title of ['One', 'Two', 'Three']) expect(create(fixture, title).ok).toBe(true);
    w.transport.online.set(RUN, aliceAgent);
    fixture.core.runConnected(RUN);
    expect(w.transport.sent.map((d) => d.seq)).toEqual([1, 2]);
    expect(w.alarm.at).toBe(w.time.ms + DEFAULT_OUTBOX_CONFIG.minAlarmDelayMs);
    w.time.set(w.alarm.at!);
    fixture.core.deliver();
    expect(w.transport.sent.map((d) => d.seq)).toEqual([1, 2, 3]);
  });

  it('a run whose pass fails is not served, cancels nothing, and is retried after the longest delay', () => {
    const w = world();
    const fixture = coordinator(w, {
      agent: member('contributor', { scope: 'project', run_id: OTHER_RUN }),
    });
    expect(create(fixture).ok).toBe(true);
    w.transport.online.set(RUN, aliceAgent);
    fixture.core.runConnected(RUN);
    expect(w.transport.sent).toEqual([]);
    expect(rows(w.storage)).toEqual([{ seq: 1, state: 'pending', attempts: 0, cancel_reason: null }]);
    expect(fixture.errors.some((m) => m.includes('not bound to the run'))).toBe(true);
    // Neither a tight loop nor a forgotten run: the next try is one maximum delay away.
    expect(w.alarm.at).toBe(w.time.ms + 80_000);

    // Once the fault clears, the alarm's pass delivers.
    fixture.authority.set(aliceAgent, agentMember('project'));
    w.time.set(w.alarm.at!);
    fixture.core.deliver();
    expect(w.transport.sent.map((d) => d.seq)).toEqual([1]);
  });

  it('a socket that closes mid-batch gives the unsent rows back their attempts, and a reconnect sends them', () => {
    const w = world();
    expect(create(coordinator(w), 'One').ok).toBe(true);
    let sends = 0;
    let open = true;
    const flaky: RunTransport = {
      connectedRuns: () => (open ? [RUN] : []),
      connection: () => (open ? aliceAgent : undefined),
      send: (delivery) => {
        sends += 1;
        if (sends === 2) {
          open = false;
          throw new Error('socket closed');
        }
        w.transport.sent.push(delivery);
      },
    };
    const fixture = coordinator(w, { init: false, transport: flaky });
    // A second item, committed while the object was down, so both are due together.
    w.storage.db
      .prepare(
        `INSERT INTO outbox (run_id, seq, item_id, scope, item, recovery_epoch, causal_request_id, state,
           attempts, next_attempt_at, created_at)
         SELECT run_id, 2, 'inb_secondItemAAAAAAAAAAAAA', scope,
                json_set(item, '$.item_id', 'inb_secondItemAAAAAAAAAAAAA'), recovery_epoch,
                causal_request_id, 'pending', 0, next_attempt_at, created_at
           FROM outbox WHERE seq = 1`,
      )
      .run();
    w.storage.db.prepare('UPDATE outbox_positions SET last_seq = 2').run();
    fixture.core.deliver();
    expect(w.transport.sent.map((d) => d.seq)).toEqual([1]);
    // Item 2 never left, so it keeps its unsent state and costs no attempt.
    expect(rows(w.storage).map((r) => [r.state, r.attempts])).toEqual([
      ['sent', 1],
      ['pending', 0],
    ]);
    // The connection is gone, so the run does not wake the object.
    expect(w.alarm.at).toBeUndefined();

    open = true;
    fixture.core.runConnected(RUN);
    expect(w.transport.sent.map((d) => d.seq)).toEqual([1, 1, 2]);
    expect(rows(w.storage).map((r) => [r.state, r.attempts])).toEqual([
      ['sent', 2],
      ['sent', 1],
    ]);
  });

  it('a full outbox marks its run for a resync instead of refusing anyone’s command (H10)', () => {
    const w = world();
    w.target.maxOpenPerRun = 2;
    const fixture = coordinator(w);
    expect(create(fixture, 'One').ok).toBe(true);
    expect(create(fixture, 'Two').ok).toBe(true);

    // The run is offline and full. Alice's next command still commits; the item is not queued.
    const third = create(fixture, 'Three');
    expect(third).toMatchObject({ ok: true, result: { item_id: null } });
    expect(rows(w.storage)).toHaveLength(2);
    expect(fixture.core.deliveryStatus(RUN)).toMatchObject({
      pending: 2,
      resync: { since: new Date(START).toISOString(), dropped: 1 },
    });

    // Freeing room does not resume queuing: the run has missed an item and needs a snapshot.
    w.transport.online.set(RUN, aliceAgent);
    fixture.core.runConnected(RUN);
    expect(fixture.core.acknowledgeDelivery(RUN, 2)).toEqual({ ok: true, acked: 2 });
    expect(create(fixture, 'Four')).toMatchObject({ ok: true, result: { item_id: null } });
    expect(fixture.core.deliveryStatus(RUN)).toMatchObject({ resync: { dropped: 2 } });

    // Items Three and Four came from events 4 and 5. A snapshot as of event 4 misses Four.
    expect(fixture.core.resyncCompleted(RUN, 4)).toEqual({ ok: false, reason: 'snapshot_too_old' });
    expect(fixture.core.deliveryStatus(RUN)).toHaveProperty('resync');
    // After a snapshot as of event 5 (#13), items are queued and sent again, at the next position.
    expect(fixture.core.resyncCompleted(RUN, 5)).toEqual({ ok: true, acked: 0, superseded: 0 });
    expect(fixture.core.resyncCompleted(RUN, 5)).toEqual({ ok: false, reason: 'not_resyncing' });
    expect(fixture.core.resyncCompleted(RUN, -1)).toBeUndefined();
    expect(fixture.core.deliveryStatus(RUN)).not.toHaveProperty('resync');
    expect(create(fixture, 'Five').ok).toBe(true);
    expect(w.transport.sent.map((d) => [d.seq, d.prev_seq])).toEqual([
      [1, 0],
      [2, 1],
      [3, 2],
    ]);
  });

  it('a completed resync settles the backlog its snapshot covers, so the next item queues', () => {
    const w = world();
    w.target.maxOpenPerRun = 2;
    const fixture = coordinator(w);
    // Events 2 and 3 queue items; event 4's item is not queued, and the run awaits a resync.
    for (const title of ['One', 'Two', 'Three']) expect(create(fixture, title).ok).toBe(true);
    // It reconnects: the backlog is resent but not yet acknowledged when the snapshot lands.
    w.transport.online.set(RUN, aliceAgent);
    fixture.core.runConnected(RUN);
    expect(rows(w.storage).map((r) => r.state)).toEqual(['sent', 'sent']);

    expect(fixture.core.resyncCompleted(RUN, 4)).toEqual({ ok: true, acked: 0, superseded: 2 });
    expect(rows(w.storage).map((r) => [r.state, r.cancel_reason])).toEqual([
      ['cancelled', 'superseded'],
      ['cancelled', 'superseded'],
    ]);
    // No sooner resync: the next item is queued and sent, after the superseded positions.
    const next = create(fixture, 'Four');
    expect(next).toMatchObject({ ok: true, result: { item_id: expect.stringMatching(/^inb_/) } });
    expect(fixture.core.deliveryStatus(RUN)).toEqual(
      expect.not.objectContaining({ resync: expect.anything() }),
    );
    expect(w.transport.sent.at(-1)).toMatchObject({ seq: 3, prev_seq: 2 });
  });

  it('an item that cannot be sent on a live connection stalls visibly instead of blocking the run silently', () => {
    const w = world();
    const fixture = coordinator(w);
    for (const title of ['One', 'Two']) expect(create(fixture, title).ok).toBe(true);
    const live: RunTransport = {
      connectedRuns: () => [RUN],
      connection: () => aliceAgent,
      send: (delivery) => {
        // Say, a frame too large for the socket: this one item always fails; the socket stays up.
        if (delivery.seq === 1) throw new Error('frame too large');
        w.transport.sent.push(delivery);
      },
    };
    const restarted = coordinator(w, { init: false, transport: live });
    restarted.core.deliver();
    expect(rows(w.storage).map((r) => [r.state, r.attempts])).toEqual([
      ['sent', 1],
      ['pending', 0],
    ]);
    // The run stays on the alarm, so item 2 goes out on the next pass and item 1 keeps retrying.
    for (let i = 0; i < 10 && w.alarm.at !== undefined; i++) {
      w.time.set(w.alarm.at);
      restarted.core.deliver();
    }
    // Item 2 went out (and, unacknowledged, was retried); item 1 never reached the socket.
    expect(w.transport.sent.length).toBeGreaterThan(0);
    expect(new Set(w.transport.sent.map((d) => d.seq))).toEqual(new Set([2]));
    expect(rows(w.storage)[0]).toMatchObject({ state: 'stalled', attempts: 3 });
    // Its stall is visible. (Item 2, never acknowledged, stalls in its own right too.)
    expect(
      w.storage.db
        .prepare(
          "SELECT count(*) AS n FROM events WHERE type = 'delivery.stalled' AND json_extract(payload, '$.seq') = 1",
        )
        .get(),
    ).toEqual({ n: 1 });
    expect(restarted.errors.filter((m) => m === 'frame too large')).toHaveLength(3);
  });

  it('a row that stalls again after reconnects is reported once (H10)', () => {
    const w = world();
    w.transport.online.set(RUN, aliceAgent);
    const fixture = coordinator(w);
    expect(create(fixture).ok).toBe(true);
    for (let cycle = 0; cycle < 4; cycle++) {
      for (let i = 0; i < 3; i++) {
        w.time.set(w.alarm.at!);
        fixture.core.deliver();
      }
      expect(rows(w.storage)[0]).toMatchObject({ state: 'stalled' });
      fixture.core.runConnected(RUN);
    }
    expect(
      w.storage.db.prepare("SELECT count(*) AS n FROM events WHERE type = 'delivery.stalled'").get(),
    ).toEqual({ n: 1 });
  });

  it('frames skip cancelled positions, so a conforming client applies every one in order (gap.ts)', () => {
    const w = world();
    w.transport.online.set(RUN, aliceAgent);
    const fixture = coordinator(w, { agent: agentMember([PACKAGE_A]) });
    for (const scope of [PACKAGE_A, PACKAGE_B, PACKAGE_A, PACKAGE_B, PACKAGE_A]) {
      w.target.scope = scope;
      expect(create(fixture).ok).toBe(true);
    }
    expect(w.transport.sent.map((d) => [d.seq, d.prev_seq])).toEqual([
      [1, 0],
      [3, 1],
      [5, 3],
    ]);
    let state: SequenceState = { recovery_epoch: fixture.epoch, last_seq: 0, from_snapshot: false };
    for (const frame of w.transport.sent) {
      expect(checkSequence(state, frame)).toEqual({ action: 'apply' });
      state = { ...state, last_seq: frame.seq };
    }
    // A resend of the newest is recognised as a duplicate, not a gap.
    w.time.set(w.alarm.at!);
    fixture.core.deliver();
    expect(checkSequence(state, w.transport.sent.at(-1)!)).toEqual({ action: 'duplicate' });
  });

  it('a stalled row is sent again on a new connection, with fresh attempts', () => {
    const w = world();
    w.transport.online.set(RUN, aliceAgent);
    const fixture = coordinator(w);
    expect(create(fixture, 'One').ok).toBe(true);
    for (let i = 0; i < 3; i++) {
      w.time.set(w.alarm.at!);
      fixture.core.deliver();
    }
    expect(rows(w.storage)[0]).toMatchObject({ state: 'stalled', attempts: 3 });
    expect(create(fixture, 'Two').ok).toBe(true);
    // The stalled position stays in the stream, so item 2 follows it.
    expect(w.transport.sent.at(-1)).toMatchObject({ seq: 2, prev_seq: 1 });

    w.transport.online.delete(RUN);
    w.transport.online.set(RUN, aliceAgent);
    const before = w.transport.sent.length;
    fixture.core.runConnected(RUN);
    expect(w.transport.sent.slice(before).map((d) => d.seq)).toEqual([1, 2]);
    expect(rows(w.storage)[0]).toMatchObject({ state: 'sent', attempts: 1 });
    // Its stall stays on record.
    expect(
      w.storage.db.prepare("SELECT count(*) AS n FROM events WHERE type = 'delivery.stalled'").get(),
    ).toEqual({ n: 1 });
  });

  it('an unreadable stored item is cancelled with an event and does not hold up the rest', () => {
    const w = world();
    const fixture = coordinator(w);
    const events: string[] = [];
    for (const title of ['One', 'Two']) expect(create(fixture, title).ok).toBe(true);
    // As after a schema change that no longer accepts the stored shape.
    w.storage.db.prepare("UPDATE outbox SET item = json_set(item, '$.extra', 1) WHERE seq = 1").run();
    const restarted = coordinator(w, {
      init: false,
      broadcast: (published) => events.push(...published.map((e) => e.type)),
    });
    w.transport.online.set(RUN, aliceAgent);
    restarted.core.runConnected(RUN);
    expect(w.transport.sent.map((d) => [d.seq, d.prev_seq])).toEqual([[2, 0]]);
    expect(rows(w.storage).map((r) => [r.state, r.cancel_reason])).toEqual([
      ['cancelled', 'malformed'],
      ['sent', null],
    ]);
    expect(events).toEqual(['delivery.cancelled']);
    expect(restarted.errors).toEqual([]);
  });

  it('an offline run never sets the alarm while another run is connected (C08)', () => {
    const w = world();
    const fixture = coordinator(w);
    // RUN is offline with an item due now; Blair's run is connected with a retry 5s away.
    expect(create(fixture, 'For Alice').ok).toBe(true);
    w.target.run = OTHER_RUN;
    w.transport.online.set(OTHER_RUN, blairAgent);
    expect(create(fixture, 'For Blair').ok).toBe(true);
    expect(w.transport.sent.map((d) => d.run_id)).toEqual([OTHER_RUN]);
    expect(w.alarm.at).toBe(START + 5_000);

    // Once Blair's run settles, nothing connected is due, and the offline run stays quiet.
    expect(fixture.core.acknowledgeDelivery(OTHER_RUN, 1)).toEqual({ ok: true, acked: 1 });
    expect(w.alarm.at).toBeUndefined();
    expect(rows(w.storage).find((r) => r.state === 'pending')).toMatchObject({ attempts: 0 });
  });

  it('an acknowledgement of a position that was queued but never sent is refused', () => {
    const w = world();
    const fixture = coordinator(w, { outbox: { batchSize: 1 } });
    for (const title of ['One', 'Two']) expect(create(fixture, title).ok).toBe(true);
    w.transport.online.set(RUN, aliceAgent);
    fixture.core.runConnected(RUN);
    expect(w.transport.sent.map((d) => d.seq)).toEqual([1]);
    expect(fixture.core.acknowledgeDelivery(RUN, 2)).toEqual({ ok: false, reason: 'beyond_sent_position' });
    expect(rows(w.storage).map((r) => r.state)).toEqual(['sent', 'pending']);
    expect(fixture.core.acknowledgeDelivery(RUN, 1)).toEqual({ ok: true, acked: 1 });
  });

  it('the alarm is written only when its time changes', () => {
    const w = world();
    w.transport.online.set(RUN, aliceAgent);
    const fixture = coordinator(w);
    expect(create(fixture, 'One').ok).toBe(true);
    const sets = w.alarm.sets;
    // A commit that queues nothing for anyone leaves the alarm where it was.
    w.target.run = formatId('run', 'runNobody0003');
    expect(create(fixture, 'Two').ok).toBe(true);
    expect(w.alarm.sets).toBe(sets);
  });

  it('a queued item gets a delivery record, and a malformed item writes nothing', () => {
    const w = world();
    const fixture = coordinator(w);
    const created = create(fixture);
    if (!created.ok) throw new Error('expected the command to commit');
    const itemId = created.result['item_id'] as string;
    expect(itemId).toMatch(/^inb_/);
    expect(w.storage.db.prepare('SELECT type, version FROM records WHERE id = ?').get(itemId)).toEqual({
      type: 'delivery',
      version: 1,
    });

    const before = snapshot(w.storage.db);
    expect(() =>
      w.storage.transactionSync(() =>
        enqueueInboxItem(w.storage.sql, {
          run_id: RUN,
          scope: 'project',
          item: {
            type: 'question.answered',
            source_seq: 1,
            from: { kind: 'human', user_id: ALICE },
            question_id: 'not-a-question',
            answer: untrusted('x'),
          },
          causal_request_id: formatId('request', 'requestZZZZ99'),
          now: new Date(START).toISOString(),
        }),
      ),
    ).toThrow();
    expect(snapshot(w.storage.db)).toEqual(before);
  });

  it('an empty object delivers nothing, answers no delivery call and arms no alarm', () => {
    const w = world();
    const empty = coordinator(w, { init: false });
    w.transport.online.set(RUN, aliceAgent);
    empty.core.deliver();
    empty.core.runConnected(RUN);
    expect(empty.core.deliveryStatus(RUN)).toBeUndefined();
    expect(empty.core.acknowledgeDelivery(RUN, 1)).toBeUndefined();
    expect(empty.core.cancelDeliveries(RUN, 'revoked')).toBeUndefined();
    expect(w.alarm.sets).toBe(0);
    expect(snapshot(w.storage.db)).toEqual({});
  });
});
