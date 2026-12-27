// Replay, snapshots and WebSocket subscriptions (issue #13; rules H05, H06, H09, H10; stress C05,
// C07, E03, E04, G03, G04).
import { createHmac } from 'node:crypto';

import {
  checkSequence,
  ErrorResponseSchema,
  formatId,
  ReplayResponseSchema,
  SnapshotSchema,
  untrusted,
  type SequenceState,
} from '@consort/protocol';
import { formatCursor, parseCursor } from '@consort/protocol/internal';
import { describe, expect, it } from 'vitest';

import { first } from '../src/db/sql.js';
import type { Principal } from '../src/mutations/principal.js';
import { defineHandler, type Authority } from '../src/mutations/registry.js';
import { enqueueInboxItem } from '../src/outbox/store.js';
import { compactEvents, hmacSha256Hex } from '../src/replay/cursor.js';
import type { ReplayConfig } from '../src/replay/replay.js';
import { handleRequest, type CoordinatorStub, type RouterDeps } from '../src/worker/router.js';
import { IDENTITY_HEADER } from '../src/worker/routes/ws.js';
import { CLOSE_BAD_FRAME, CLOSE_CODES } from '../src/ws/subscriptions.js';

import {
  ALICE,
  alice,
  aliceAgent,
  BLAIR,
  blair,
  commandText,
  NO_READS,
  PROJECT,
  RUN,
  seedRecord,
  setup,
  WEB_ORIGIN,
  NO_PROJECT_CALLS,
} from './support/harness.js';
import { ack, connect, hello, identityOf, SESSION, testHost, type TestSocket } from './support/sockets.js';

const PACKAGE_A = formatId('package', 'packageAAA01');
const PACKAGE_B = formatId('package', 'packageBBB02');
const OTHER_RUN = formatId('run', 'runBBBBBBB02');
const blairAgent: Principal = {
  kind: 'agent_run',
  user_id: BLAIR,
  connection_id: formatId('connection', 'connBBBBBB02'),
  connection_generation: 1,
  run_id: OTHER_RUN,
};

const person = (policy = 1): Authority => ({ role: 'contributor', membership_policy_version: policy });
const agent = (scope: readonly string[] | 'project', run_id = RUN, policy = 1): Authority => ({
  role: 'contributor',
  membership_policy_version: policy,
  scope: scope === 'project' ? scope : new Set(scope),
  run_id,
});

interface Target {
  scope: string | null;
  maxOpenPerRun: number;
}

/** A feature, and unless `scope` is null an inbox item about it for RUN. */
function handler(target: Target) {
  return defineHandler({
    type: 'feature.create',
    apply: (ctx) => {
      const feature = ctx.createRecord('feature', 'feature');
      ctx.emit({ type: 'feature.created', record: { type: 'feature', ...feature } });
      if (target.scope === null) return {};
      enqueueInboxItem(
        ctx.sql,
        {
          run_id: RUN,
          scope: target.scope,
          item: {
            type: 'question.answered',
            source_seq: first(ctx.sql.exec<{ seq: number }>('SELECT max(seq) AS seq FROM events'))!.seq,
            from: { kind: 'human', user_id: ALICE },
            question_id: formatId('question', 'questionAAA1'),
            answer: untrusted(ctx.payload.title),
          },
          causal_request_id: ctx.command.envelope.request_id,
          now: ctx.now,
        },
        { maxOpenPerRun: target.maxOpenPerRun },
      );
      return {};
    },
  });
}

function world(
  options: {
    batchSize?: number;
    maxUnacked?: number;
    agentScope?: readonly string[] | 'project';
    replay?: Partial<ReplayConfig>;
    now?: () => Date;
  } = {},
) {
  const host = testHost();
  const target: Target = { scope: null, maxOpenPerRun: 1000 };
  const fixture = setup({
    sockets: host,
    handlers: [handler(target)],
    replay: { batchSize: options.batchSize ?? 100, maxUnacked: options.maxUnacked ?? 200, ...options.replay },
    ...(options.now === undefined ? {} : { now: options.now }),
    members: [
      [alice, person()],
      [blair, person()],
      [aliceAgent, agent(options.agentScope ?? 'project')],
      [blairAgent, agent('project', OTHER_RUN)],
    ],
  });
  const create = (title = 'Checkout', count = 1) => {
    for (let i = 0; i < count; i++) {
      const result = fixture.core.applyCommand(
        alice,
        commandText('feature.create', { title, goal: 'Ship it' }, { epoch: fixture.epoch }),
      );
      if (!result.ok) throw new Error(result.error.code);
    }
  };
  const snap = (principal: Principal) => {
    const result = fixture.core.snapshot(principal);
    if (!result.ok) throw new Error(result.error.code);
    return result.value;
  };
  const replayFrom = (principal: Principal, cursor: string | null) => {
    const result = fixture.core.replay(principal, cursor);
    if (!result.ok) throw new Error(result.error.code);
    return result.value;
  };
  /** A socket that said hello with a fresh snapshot's cursor, or the given one. */
  const subscribe = (principal: Principal, cursor: string = snap(principal).cursor, credential?: string) => {
    const socket = connect(fixture.core, host, principal, credential);
    hello(fixture.core, socket, cursor);
    return socket;
  };
  /** Changes standing without the harness issuing a window, which an agent may not hold. */
  const stand = (principal: Principal, authority: Authority | undefined) =>
    fixture.authority.set(principal, authority);
  return { ...fixture, host, target, create, snap, replayFrom, subscribe, stand };
}

const seqs = (socket: TestSocket) => socket.events().map((f) => f.event.seq);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const required = (reason: string) => ({ kind: 'snapshot_required', reason });

describe('cursors', () => {
  it('a cursor is rejected for another principal, project or scope (E04)', () => {
    const w = world();
    const mine = w.snap(alice).cursor;
    expect(w.replayFrom(alice, mine)).toMatchObject({ kind: 'batch' });

    // Another person, and the same person's agent: another principal and another kind of view.
    expect(w.replayFrom(blair, mine)).toEqual(required('cursor_invalid'));
    expect(w.replayFrom(aliceAgent, mine)).toEqual(required('cursor_invalid'));
    expect(w.replayFrom(alice, w.snap(aliceAgent).cursor)).toEqual(required('cursor_invalid'));
    expect(w.replayFrom(blairAgent, w.snap(aliceAgent).cursor)).toEqual(required('cursor_invalid'));

    // The same project ID, principal and epoch in an object with its own key.
    const other = world();
    other.storage.db.prepare('UPDATE meta SET recovery_epoch = ?').run(w.epoch);
    expect(other.replayFrom(alice, mine)).toEqual(required('cursor_invalid'));
    // And with the same key, when the claims name another project.
    const { key } = w.storage.db.prepare('SELECT cursor_key AS key FROM replay_state').get() as {
      key: string;
    };
    const resign = (change: object) => {
      const claims = { ...parseCursor(mine)!.claims, ...change };
      const unsigned = formatCursor(claims, 'x'.repeat(64));
      const signed = unsigned.slice(0, unsigned.lastIndexOf('.'));
      return `${signed}.${createHmac('sha256', Buffer.from(key, 'hex')).update(signed).digest('hex')}`;
    };
    expect(resign({})).toBe(mine);
    expect(w.replayFrom(alice, resign({ project_id: formatId('project', 'projectBBBB02') }))).toEqual(
      required('cursor_invalid'),
    );
    expect(w.replayFrom(alice, resign({ scope: 'run-inbox:0000000000000000' }))).toEqual(
      required('cursor_invalid'),
    );
    expect(w.replayFrom(alice, resign({ scope: 'events:0000000000000000' }))).toEqual(
      required('scope_changed'),
    );
    // Beyond the end of the log.
    expect(w.replayFrom(alice, resign({ seq: 999 }))).toEqual(required('cursor_invalid'));
  });

  it('a cursor whose claims were edited, or that is no cursor at all, is rejected', () => {
    const w = world();
    w.create();
    const { cursor } = w.snap(alice);
    const { claims, signature } = parseCursor(cursor)!;
    expect(w.replayFrom(alice, formatCursor({ ...claims, seq: 0 }, signature))).toEqual(
      required('cursor_invalid'),
    );
    for (const bad of [null, '', 'c1.x.y', `${cursor}0`, 'x'.repeat(5000)]) {
      expect(w.replayFrom(alice, bad)).toEqual(required('cursor_invalid'));
    }
  });

  it('the signature is standard HMAC-SHA-256', () => {
    for (const [key, message] of [
      [32, 10],
      [64, 0],
      [100, 200],
    ] as const) {
      const k = new Uint8Array(key).fill(7);
      const m = new Uint8Array(message).fill(9);
      expect(hmacSha256Hex(k, m)).toBe(createHmac('sha256', k).update(m).digest('hex'));
    }
  });

  it('a cursor below the retention floor gets snapshot_required, then snapshot plus later events with no gap (G04)', () => {
    const w = world();
    const old = w.snap(alice).cursor;
    w.create('a', 5); // events 2 to 6
    w.storage.transactionSync(() => compactEvents(w.storage.sql, 4));
    expect(w.replayFrom(alice, old)).toEqual(required('history_compacted'));

    const socket = connect(w.core, w.host, alice);
    hello(w.core, socket, old);
    expect(socket.frames.map((f) => f.kind)).toEqual(['hello', 'snapshot_required']);
    const snapshot = w.snap(alice);
    w.create('after the snapshot', 2); // 7 and 8, not yet seen
    expect(socket.events()).toEqual([]);
    hello(w.core, socket, snapshot.cursor);
    w.create('live');

    expect(snapshot.boundary_seq).toBe(6);
    expect(seqs(socket)).toEqual([7, 8, 9]);
    let state: SequenceState = { recovery_epoch: w.epoch, last_seq: 6, from_snapshot: true };
    for (const { prev_seq, event } of socket.events()) {
      expect(checkSequence(state, { recovery_epoch: w.epoch, prev_seq, seq: event.seq })).toEqual({
        action: 'apply',
      });
      state = { ...state, last_seq: event.seq, from_snapshot: false };
    }
  });

  it('a cursor exactly at the retention floor still replays', () => {
    const w = world();
    w.create('a', 2); // 2, 3
    const { cursor } = w.snap(alice); // at 3
    w.create('b', 2); // 4, 5
    w.storage.transactionSync(() => compactEvents(w.storage.sql, 4));
    expect(w.replayFrom(alice, cursor)).toMatchObject({ kind: 'batch', frames: [{ prev_seq: 3 }, {}] });
    w.storage.transactionSync(() => compactEvents(w.storage.sql, 5));
    expect(w.replayFrom(alice, cursor)).toEqual(required('history_compacted'));
    // Compacting everything keeps the end of the log known.
    w.storage.transactionSync(() => compactEvents(w.storage.sql, 1000));
    expect(w.snap(alice).boundary_seq).toBe(5);
    w.create();
    expect(w.snap(alice).boundary_seq).toBe(6);
  });

  it('a membership-policy change forces snapshot_required on the next replay (H06)', () => {
    const w = world();
    const { cursor } = w.snap(alice);
    const socket = w.subscribe(alice);
    w.stand(alice, person(2));
    expect(w.replayFrom(alice, cursor)).toEqual(required('scope_changed'));
    // An open subscription learns of it with the next commit, and gets no event first.
    w.create();
    expect(socket.frames.map((f) => f.kind)).toEqual(['hello', 'snapshot_required']);
    hello(w.core, socket, w.snap(alice).cursor);
    w.create();
    expect(seqs(socket)).toEqual([3]);
  });

  it('a cursor from an earlier recovery epoch gets snapshot_required (G03)', () => {
    const w = world();
    const cursors = [alice, aliceAgent].map((p) => [p, w.snap(p).cursor] as const);
    w.storage.db
      .prepare('UPDATE meta SET recovery_epoch = ?')
      .run(formatId('recovery_epoch', 'restoredEpoch1'));
    for (const [principal, cursor] of cursors) {
      expect(w.replayFrom(principal, cursor)).toEqual(required('recovery_epoch_changed'));
      expect(w.subscribe(principal, cursor).last()).toEqual(required('recovery_epoch_changed'));
    }
  });
});

describe('snapshots', () => {
  it('a snapshot holds the project at a recorded boundary, and its cursor continues from there', () => {
    const w = world();
    w.create('a', 2);
    const snapshot = w.snap(alice);
    expect(snapshot).toMatchObject({ project_id: PROJECT, recovery_epoch: w.epoch, boundary_seq: 3 });
    expect(snapshot.records.map((r) => r.type).sort()).toEqual(['feature', 'feature', 'member', 'project']);
    expect(w.replayFrom(alice, snapshot.cursor)).toMatchObject({ frames: [], has_more: false });
    w.create();
    expect(w.replayFrom(alice, snapshot.cursor)).toMatchObject({
      frames: [{ prev_seq: 3, event: { seq: 4 } }],
    });
  });

  it('an adapter snapshot contains nothing outside its credential scope', () => {
    const w = world({ agentScope: [PACKAGE_A] });
    for (const id of [PACKAGE_A, PACKAGE_B]) seedRecord(w.storage, 'package', id);
    for (const id of [RUN, OTHER_RUN]) seedRecord(w.storage, 'run', id);
    w.target.scope = PACKAGE_A;
    w.create('mine');
    w.target.scope = PACKAGE_B;
    w.create('not mine');
    w.target.scope = 'project';
    w.create('not mine either');
    // Fill the outbox, so the snapshot has to carry the run's items itself.
    w.target.maxOpenPerRun = 1;
    w.create('dropped');

    const snapshot = w.snap(aliceAgent);
    expect(snapshot.records.map((r) => r.id)).toEqual([PACKAGE_A, RUN].sort());
    expect(snapshot.inbox).toMatchObject([{ answer: { text: 'mine' } }]);
    expect(JSON.stringify(snapshot)).not.toContain('not mine');
    expect(w.snap(blairAgent).inbox).toEqual([]);
  });

  it('a removed member, a stranger and an evidence collector get no snapshot or replay', () => {
    const w = world();
    const { cursor } = w.snap(alice);
    const collector: Principal = {
      kind: 'evidence_collector',
      collector_id: formatId('collector', 'collectorAA1'),
    };
    w.stand(alice, undefined);
    w.stand(collector, person());
    for (const [principal, code] of [
      [alice, 'not_a_member'],
      [collector, 'principal_not_allowed'],
    ] as const) {
      expect(w.core.snapshot(principal)).toMatchObject({ ok: false, error: { code } });
      expect(w.core.replay(principal, cursor)).toMatchObject({ ok: false, error: { code } });
      expect(w.core.openSocket(identityOf(principal, 'c'))).toMatchObject({ ok: false, error: { code } });
    }
  });
});

describe('web subscriptions', () => {
  it('replay is served in bounded batches and resumes as the client acknowledges', () => {
    const w = world({ batchSize: 10, maxUnacked: 20 });
    const { cursor } = w.snap(alice); // at 1
    w.create('a', 45); // 2 to 46
    const socket = w.subscribe(alice, cursor);
    expect(seqs(socket)).toEqual(range(2, 21));
    // A commit does not push past what the client has confirmed.
    w.create();
    expect(seqs(socket)).toHaveLength(20);
    ack(w.core, socket, socket.events()[9]!.cursor);
    expect(seqs(socket)).toEqual(range(2, 31));
    // An old acknowledgement changes nothing.
    ack(w.core, socket, socket.events()[0]!.cursor);
    expect(seqs(socket)).toHaveLength(30);
    ack(w.core, socket, socket.events().at(-1)!.cursor);
    expect(seqs(socket)).toEqual(range(2, 47));

    const pages = [];
    let at: string = cursor;
    for (let more = true; more;) {
      const page = w.replayFrom(alice, at);
      if (page.kind !== 'batch') throw new Error(page.reason);
      pages.push(page.frames.length);
      at = page.cursor;
      more = page.has_more;
    }
    expect(pages).toEqual([10, 10, 10, 10, 6]);
  });

  it('a stored event that no longer parses sends readers to a snapshot instead of a retry loop', () => {
    const w = world();
    const { cursor } = w.snap(alice); // at 1
    w.create('a', 3); // 2 to 4
    w.storage.db.prepare("UPDATE events SET source = 'from_the_future' WHERE seq = 3").run();

    // Over HTTP: the event before it is served, then the reader is told to take a snapshot.
    const first = w.replayFrom(alice, cursor);
    if (first.kind !== 'batch') throw new Error(first.reason);
    expect(first.frames.map((f) => (f.kind === 'event' ? f.event.seq : f.seq))).toEqual([2]);
    expect(first.has_more).toBe(true);
    expect(w.replayFrom(alice, first.cursor)).toEqual(required('gap_unavailable'));

    // Over a socket: the same, with no closing frame.
    const socket = w.subscribe(alice, cursor);
    expect(seqs(socket)).toEqual([2]);
    expect(socket.last()).toEqual(required('gap_unavailable'));
    expect(socket.closed).toBeUndefined();
    // Reported each time a reader reaches it: twice over HTTP, once on the socket.
    expect(w.errors.filter((e) => e.startsWith('event 3 '))).toHaveLength(3);

    // The snapshot lies past the bad event, so the client continues from there.
    const snapshot = w.snap(alice);
    hello(w.core, socket, snapshot.cursor);
    w.create('after');
    expect(seqs(socket)).toEqual([2, 5]);
  });

  it("another tab's later cursor does not let this one be sent more than its own limit", () => {
    const w = world({ batchSize: 10, maxUnacked: 20 });
    const { cursor } = w.snap(alice);
    w.create('a', 80);
    const ahead = w.snap(alice).cursor;
    const socket = w.subscribe(alice, cursor);
    ack(w.core, socket, ahead);
    // Everything it was sent counts as stored, and no more.
    expect(seqs(socket)).toEqual(range(2, 41));
  });

  it('a member removed during replay receives no further batch', () => {
    const w = world({ batchSize: 10, maxUnacked: 1000 });
    const { cursor } = w.snap(alice);
    w.create('a', 45);
    const socket = connect(w.core, w.host, alice);
    // Removed while the first batch is going out.
    socket.onSend = (frame) => {
      if (frame.kind === 'event' && frame.event.seq === 5) w.authority.set(alice, undefined);
    };
    hello(w.core, socket, cursor);
    expect(seqs(socket)).toEqual(range(2, 11));
    expect(socket.last()).toMatchObject({ kind: 'closing', reason: 'revoked', retry: false });
    expect(socket.closed?.code).toBe(CLOSE_CODES.revoked);
    expect(w.core.replay(alice, socket.events().at(-1)!.cursor).ok).toBe(false);
  });

  it('after a crash between commit and broadcast, a reconnecting client receives the event through replay (C03)', () => {
    const w = world();
    const socket = w.subscribe(alice);
    w.create('seen');
    // The object dies after the commit: its sockets are gone before anything is sent.
    w.host.list = [];
    w.create('committed, never broadcast');
    expect(seqs(socket)).toEqual([2]);

    const host = testHost();
    const restarted = setup({
      storage: w.storage,
      init: false,
      sockets: host,
      members: [[alice, person()]],
    });
    const again = connect(restarted.core, host, alice);
    hello(restarted.core, again, socket.events().at(-1)!.cursor);
    expect(again.events()).toMatchObject([{ prev_seq: 2, event: { seq: 3, type: 'feature.created' } }]);
  });

  it('a subscription survives hibernation: a new instance continues from the attachment', () => {
    const w = world();
    const socket = w.subscribe(alice);
    w.create();
    // Committed while the old instance can no longer reach the socket.
    const open = w.host.list;
    w.host.list = [];
    w.create('unsent');
    w.host.list = open;
    const woken = setup({ storage: w.storage, init: false, sockets: w.host, members: [[alice, person()]] });
    ack(woken.core, socket, socket.events().at(-1)!.cursor);
    expect(seqs(socket)).toEqual([2, 3]);
  });

  it('nothing is sent before hello, and acknowledgements before it are ignored', () => {
    const w = world();
    const { cursor } = w.snap(alice);
    const socket = connect(w.core, w.host, alice);
    w.create();
    ack(w.core, socket, cursor);
    expect(socket.frames).toEqual([]);
    hello(w.core, socket, null);
    expect(socket.frames.map((f) => f.kind)).toEqual(['hello', 'snapshot_required']);
  });

  it('a malformed, oversized or binary frame closes the socket; an unsupported version says so', () => {
    const w = world();
    for (const bad of ['{', '{"kind":"event"}', `"${'x'.repeat(9000)}"`, new ArrayBuffer(4)]) {
      const socket = connect(w.core, w.host, alice);
      w.core.socketMessage(socket, bad);
      expect(socket.closed?.code).toBe(CLOSE_BAD_FRAME);
    }
    const socket = connect(w.core, w.host, alice);
    w.core.socketMessage(
      socket,
      JSON.stringify({ kind: 'hello', protocol_version: { major: 0, minor: 99 }, cursor: null, novel: 1 }),
    );
    expect(socket.last()).toMatchObject({ kind: 'closing', reason: 'protocol_unsupported' });
    expect(socket.closed?.code).toBe(CLOSE_CODES.protocol_unsupported);
  });

  it("a person's sockets are capped per session and per user, and the refusal names the limit (H10)", () => {
    const w = world({ replay: { maxSocketsPerCredential: 2, maxSocketsPerUser: 3 } });
    w.subscribe(alice, undefined, 'session-1');
    w.subscribe(alice, undefined, 'session-1');
    expect(w.core.openSocket(identityOf(alice, 'session-1'))).toMatchObject({
      ok: false,
      error: { code: 'limit_exceeded', field: 'sockets_per_session', limit: 2 },
    });
    w.subscribe(alice, undefined, 'session-2');
    expect(w.core.openSocket(identityOf(alice, 'session-3'))).toMatchObject({
      ok: false,
      error: { code: 'limit_exceeded', field: 'sockets_per_user', limit: 3 },
    });
    // Another member is not affected, and a closed socket frees its place.
    expect(w.core.openSocket(identityOf(blair, 'session-9')).ok).toBe(true);
    const first = w.host.list[0]!;
    first.close();
    w.core.socketClosed(first);
    expect(w.core.openSocket(identityOf(alice, 'session-3')).ok).toBe(true);
  });

  it('a socket that never says hello is closed after the timeout and stops counting against the limit', () => {
    let now = Date.parse('2026-12-09T10:00:00Z');
    const w = world({
      now: () => new Date(now),
      replay: { maxSocketsPerCredential: 1, helloTimeoutMs: 30_000 },
    });
    const silent = connect(w.core, w.host, alice, 'session-1');
    now += 20_000;
    w.create();
    expect(silent.closed).toBeUndefined();
    expect(w.core.openSocket(identityOf(alice, 'session-1')).ok).toBe(false);

    now += 20_000;
    // Opening another socket sweeps it, so the new one fits.
    expect(w.core.openSocket(identityOf(alice, 'session-1')).ok).toBe(true);
    expect(silent.closed?.code).toBe(CLOSE_CODES.expired);
    expect(silent.last()).toMatchObject({ kind: 'closing', reason: 'expired', code: 'limit_exceeded' });

    // A commit sweeps too.
    const other = connect(w.core, w.host, blair, 'session-2');
    now += 40_000;
    w.create();
    expect(other.closed?.code).toBe(CLOSE_CODES.expired);
  });

  it('one broken socket does not stop another or the command', () => {
    const w = world();
    const dead = w.subscribe(alice);
    const live = w.subscribe(blair);
    dead.broken = true;
    w.create();
    expect(seqs(live)).toEqual([2]);
    dead.broken = false;
    w.create();
    expect(seqs(dead)).toEqual([]);
  });
});

describe('closing subscriptions', () => {
  it("a removed member's socket gets closing(revoked) and no later frame (E03)", () => {
    const w = world();
    const removed = w.subscribe(blair);
    const stays = w.subscribe(alice);
    expect(w.core.closeSubscriptions({ user_id: BLAIR }, 'revoked')).toBe(1);
    expect(removed.last()).toMatchObject({ kind: 'closing', reason: 'revoked', retry: false });
    expect(removed.closed).toEqual({ code: CLOSE_CODES.revoked, reason: 'revoked' });
    const count = removed.frames.length;
    w.create();
    hello(w.core, removed, null);
    expect(removed.frames).toHaveLength(count);
    expect(seqs(stays)).toEqual([2]);
  });

  it('a member removed without an explicit close is cut off at the next commit', () => {
    const w = world();
    const socket = w.subscribe(blair);
    w.stand(blair, undefined);
    w.create();
    expect(socket.events()).toEqual([]);
    expect(socket.last()).toMatchObject({ kind: 'closing', reason: 'revoked', code: 'not_a_member' });
  });

  it('a generation filter without a run is refused, since every web socket has generation 0', () => {
    const w = world();
    const socket = w.subscribe(alice);
    expect(() => w.core.closeSubscriptions({ max_generation: 5 }, 'revoked')).toThrow(/run_id/);
    expect(socket.closed).toBeUndefined();
  });

  it('sockets are tagged by principal, credential and generation, and a filter closes only its matches', () => {
    const w = world();
    const tab1 = w.subscribe(alice, undefined, 'session-1');
    const tab2 = w.subscribe(alice, undefined, 'session-2');
    const adapter = w.subscribe(aliceAgent, undefined, 'device-1');
    expect(adapter.tags).toEqual([
      `principal:agent_run:${ALICE}:${aliceAgent.connection_id}:${RUN}`,
      'credential:device-1',
      'generation:1',
      `run:${RUN}`,
    ]);
    expect(w.core.closeSubscriptions({ credential: 'session-1' }, 'expired')).toBe(1);
    expect(tab1.last()).toMatchObject({ kind: 'closing', reason: 'expired', retry: true });
    expect(tab2.closed).toBeUndefined();
    expect(w.core.closeSubscriptions({ principal: alice }, 'revoked')).toBe(1);
    expect(adapter.closed).toBeUndefined();
    // Removing the person reaches the agents they paired.
    expect(w.core.closeSubscriptions({ user_id: ALICE }, 'revoked')).toBe(1);
    expect(adapter.closed?.code).toBe(CLOSE_CODES.revoked);
    expect(() => w.core.closeSubscriptions({}, 'revoked')).toThrow(/empty filter/);
  });
});

describe('adapter subscriptions', () => {
  it('a run receives its inbox, never events, and a cursor acknowledgement settles the item', () => {
    const w = world();
    const socket = w.subscribe(aliceAgent);
    const other = w.subscribe(blairAgent);
    w.target.scope = 'project';
    w.create('for the run');
    expect(socket.items()).toMatchObject([
      { seq: 1, prev_seq: 0, item: { answer: { text: 'for the run' } } },
    ]);
    expect(socket.events()).toEqual([]);
    expect(other.items()).toEqual([]);
    expect(w.core.deliveryStatus(RUN)?.pending).toBe(1);
    ack(w.core, socket, socket.items()[0]!.cursor);
    expect(w.core.deliveryStatus(RUN)?.pending).toBe(0);
  });

  it('an item not acknowledged before a disconnect is sent again on reconnect; an acknowledged one is not (C05)', () => {
    const w = world();
    const socket = w.subscribe(aliceAgent);
    w.target.scope = 'project';
    w.create('stored');
    w.create('lost');
    const [stored, lost] = socket.items();
    w.core.socketClosed(socket);
    // The client reconnects with the cursor of what it stored: that is its acknowledgement.
    const again = w.subscribe(aliceAgent, stored!.cursor);
    expect(again.items().map((f) => [f.seq, f.item.item_id])).toEqual([[2, lost!.item.item_id]]);
    expect(again.frames[0]).toMatchObject({ kind: 'hello', connection_generation: 1 });
  });

  it("a run's new socket fences the older one", () => {
    const w = world();
    const old = w.subscribe(aliceAgent);
    const { cursor } = w.snap(aliceAgent);
    const current = w.subscribe(aliceAgent);
    expect(old.last()).toMatchObject({ kind: 'closing', reason: 'fenced', retry: false });
    w.target.scope = 'project';
    w.create();
    expect(current.items()).toHaveLength(1);
    // The fenced connection can neither resubscribe nor acknowledge.
    hello(w.core, old, cursor);
    ack(w.core, old, current.items()[0]!.cursor);
    expect(old.items()).toEqual([]);
    expect(w.core.deliveryStatus(RUN)?.pending).toBe(1);
  });

  it('a revoked agent is closed before its next item, and one whose scope changed takes a snapshot', () => {
    const w = world({ agentScope: [PACKAGE_A] });
    w.target.scope = PACKAGE_A;
    const socket = w.subscribe(aliceAgent);
    w.stand(aliceAgent, agent([PACKAGE_A, PACKAGE_B]));
    w.create('held back');
    expect(socket.last()).toEqual(required('scope_changed'));
    expect(socket.items()).toEqual([]);
    hello(w.core, socket, w.snap(aliceAgent).cursor);
    expect(socket.items()).toMatchObject([{ item: { answer: { text: 'held back' } } }]);
    w.stand(aliceAgent, undefined);
    w.create('never sent');
    expect(socket.items()).toHaveLength(1);
    expect(socket.last()).toMatchObject({ kind: 'closing', reason: 'revoked' });
  });

  it('a run whose outbox filled takes a snapshot, then receives new items again', () => {
    const w = world();
    const socket = w.subscribe(aliceAgent);
    w.target.scope = 'project';
    w.target.maxOpenPerRun = 2;
    w.create('one');
    w.create('two');
    w.create('dropped');
    expect(socket.last()).toEqual(required('gap_unavailable'));
    // Saying hello without a snapshot, or with one taken too early, does not resume delivery.
    const early = w.snap(aliceAgent);
    expect(early.inbox).toMatchObject([{ answer: { text: 'one' } }, { answer: { text: 'two' } }]);
    hello(w.core, socket, socket.items()[0]!.cursor);
    expect(socket.last()).toEqual(required('gap_unavailable'));
    w.create('dropped after that snapshot');
    hello(w.core, socket, early.cursor);
    expect(socket.last()).toEqual(required('gap_unavailable'));

    const snapshot = w.snap(aliceAgent);
    const position = parseCursor(snapshot.cursor)!.claims.seq;
    hello(w.core, socket, snapshot.cursor);
    expect(w.core.deliveryStatus(RUN)).toEqual({ pending: 0, stalled: 0 });
    w.create('back to normal');
    const frame = socket.last();
    if (frame?.kind !== 'inbox') throw new Error('expected an inbox frame');
    expect(frame.item).toMatchObject({ answer: { text: 'back to normal' } });
    expect(
      checkSequence({ recovery_epoch: w.epoch, last_seq: position, from_snapshot: true }, frame),
    ).toEqual({ action: 'apply' });
  });

  it('items a run received through a resync snapshot are settled as acknowledged, the rest as superseded', () => {
    const w = world({ agentScope: [PACKAGE_A] });
    const socket = w.subscribe(aliceAgent);
    w.target.scope = PACKAGE_A;
    w.target.maxOpenPerRun = 3;
    w.create('one');
    w.create('two');
    expect(socket.items()).toHaveLength(2);
    socket.close();
    w.core.socketClosed(socket);
    w.create('offline');
    w.create('dropped');
    // A row its credential no longer covers is not carried, so it is not acknowledged either.
    w.storage.db.prepare('UPDATE outbox SET scope = ? WHERE seq = 3').run(PACKAGE_B);

    const snapshot = w.snap(aliceAgent);
    expect(snapshot.inbox).toMatchObject([{ answer: { text: 'one' } }, { answer: { text: 'two' } }]);
    w.subscribe(aliceAgent, snapshot.cursor);
    expect(w.storage.db.prepare('SELECT seq, state, cancel_reason FROM outbox ORDER BY seq').all()).toEqual([
      { seq: 1, state: 'acked', cancel_reason: null },
      { seq: 2, state: 'acked', cancel_reason: null },
      { seq: 3, state: 'cancelled', cancel_reason: 'superseded' },
    ]);
  });

  it('a gap fetch links across a position cancelled after it was sent, so the client never waits for it (C07)', () => {
    const w = world();
    const socket = w.subscribe(aliceAgent);
    const start = w.snap(aliceAgent).cursor;
    w.target.scope = 'project';
    w.create('one', 3);
    w.storage.db.prepare("UPDATE outbox SET state = 'cancelled' WHERE seq = 2").run();
    expect(socket.items()).toHaveLength(3);
    const gap = w.replayFrom(aliceAgent, start);
    expect(gap).toMatchObject({
      kind: 'batch',
      frames: [
        { seq: 1, prev_seq: 0 },
        { seq: 3, prev_seq: 1 },
      ],
    });
  });

  it('a gap fetch leaves out items not sent yet and items outside the credential scope', () => {
    const w = world({ agentScope: [PACKAGE_A] });
    const { cursor } = w.snap(aliceAgent);
    w.target.scope = PACKAGE_A;
    w.create('offline');
    expect(w.replayFrom(aliceAgent, cursor)).toMatchObject({ frames: [] });
    w.subscribe(aliceAgent, cursor);
    expect(w.replayFrom(aliceAgent, cursor)).toMatchObject({ frames: [{ seq: 1 }] });
    w.storage.db.prepare('UPDATE outbox SET scope = ?').run(PACKAGE_B);
    expect(w.replayFrom(aliceAgent, cursor)).toMatchObject({ frames: [] });
  });

  it('a snapshot of a run with unsettled items leaves them for the stream', () => {
    const w = world();
    w.target.scope = 'project';
    w.create('waiting', 2);
    const snapshot = w.snap(aliceAgent);
    expect(snapshot.inbox).toEqual([]);
    expect(
      w
        .subscribe(aliceAgent, snapshot.cursor)
        .items()
        .map((f) => f.seq),
    ).toEqual([1, 2]);
  });

  it('a send that fails because the socket died costs the item no attempt', () => {
    const w = world();
    const socket = w.subscribe(aliceAgent);
    socket.broken = true;
    w.target.scope = 'project';
    w.create();
    expect(w.storage.db.prepare('SELECT state, attempts FROM outbox').all()).toEqual([
      { state: 'pending', attempts: 0 },
    ]);
    expect(w.subscribe(aliceAgent).items()).toHaveLength(1);
  });
});

describe('read routes', () => {
  const BASE = `https://coordinator.test/v1/projects/${PROJECT}`;

  function routes(principal: Principal | null, credential: string | null = 'session-1') {
    const w = world();
    const upgrades: Request[] = [];
    const stub: CoordinatorStub = {
      applyCommand: () => Promise.reject(new Error('unused')),
      issueCommandWindow: () => Promise.reject(new Error('unused')),
      readReceipt: () => Promise.reject(new Error('unused')),
      replay: (p, cursor) => Promise.resolve(w.core.replay(p, cursor)),
      snapshot: (p) => Promise.resolve(w.core.snapshot(p)),
      ...NO_PROJECT_CALLS,
      fetch: (request) => {
        upgrades.push(request);
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    };
    const deps: RouterDeps = {
      allowedOrigins: [WEB_ORIGIN],
      authenticate: () => Promise.resolve(principal),
      credentialOf: () =>
        Promise.resolve(
          credential === null
            ? null
            : { credential, ...(principal?.kind === 'human' ? { session: SESSION } : {}) },
        ),
      coordinatorFor: () => stub,
    };
    const get = (path: string, headers: Record<string, string> = {}, d = deps) =>
      handleRequest(new Request(`${BASE}/${path}`, { headers }), d);
    return { ...w, upgrades, stub, deps, get };
  }
  const UPGRADE = { upgrade: 'websocket', origin: WEB_ORIGIN };

  it('GET snapshot then GET events catches a client up, and neither is cached', async () => {
    const r = routes(alice);
    const response = await r.get('snapshot');
    expect([response.status, response.headers.get('cache-control')]).toEqual([200, 'no-store']);
    // Every body is what the protocol says it is, so the web client can validate it (#27).
    const { cursor } = SnapshotSchema.parse(await response.json());
    r.create();
    const events = await r.get(`events?cursor=${encodeURIComponent(cursor)}`);
    expect(events.headers.get('cache-control')).toBe('no-store');
    const batch = ReplayResponseSchema.parse(await events.json());
    expect(batch).toMatchObject({ kind: 'batch', frames: [{ event: { seq: 2 } }] });
    const refused = ReplayResponseSchema.parse(await (await r.get('events')).json());
    expect(refused).toEqual(required('cursor_invalid'));
    r.stand(alice, undefined);
    expect(ErrorResponseSchema.parse(await (await r.get('snapshot')).json())).toMatchObject({
      error: { code: 'not_a_member' },
    });
  });

  it('a web socket upgrade from another site, or with no Origin, is refused before authentication', async () => {
    let asked = 0;
    const r = routes(alice);
    const counting = { ...r.deps, authenticate: () => (asked++, Promise.resolve(alice)) };
    for (const origin of ['https://evil.test', undefined]) {
      const headers = origin === undefined ? { upgrade: 'websocket' } : { upgrade: 'websocket', origin };
      expect((await r.get('ws/web', headers, counting)).status).toBe(403);
    }
    expect([asked, r.upgrades.length]).toEqual([0, 0]);
    expect((await r.get('ws/web', UPGRADE, counting)).status).toBe(204);
    // An adapter is not a browser and sends no Origin.
    const agentRoutes = routes(aliceAgent);
    expect((await agentRoutes.get('ws/adapter', { upgrade: 'websocket' })).status).toBe(204);
  });

  it('a non-member gets 403, nobody gets 401, and a failed call is 503', async () => {
    const r = routes(alice);
    r.stand(alice, undefined);
    expect((await r.get('snapshot')).status).toBe(403);
    expect((await r.get('events')).status).toBe(403);
    const anonymous = routes(null);
    for (const path of ['snapshot', 'events', 'ws/web', 'ws/adapter']) {
      expect((await anonymous.get(path, UPGRADE)).status).toBe(401);
    }
    const down = { ...r.deps, coordinatorFor: () => ({ ...r.stub, ...NO_READS }) };
    for (const path of ['snapshot', 'events', 'ws/web']) {
      expect((await r.get(path, UPGRADE, down)).status).toBe(503);
    }
  });

  it('an upgrade carries only the identity the Worker derived, never what the client claimed', async () => {
    const r = routes(alice);
    await r.get('ws/web', {
      ...UPGRADE,
      cookie: 'session=secret',
      [IDENTITY_HEADER]: JSON.stringify({ principal: blair, credential: 'forged' }),
    });
    const [sent] = r.upgrades;
    expect(Object.fromEntries(sent!.headers)).toEqual({
      upgrade: 'websocket',
      [IDENTITY_HEADER]: JSON.stringify(identityOf(alice, 'session-1')),
    });
  });

  it('each endpoint takes only its own kind of principal, with an upgrade and a credential', async () => {
    const person = routes(alice);
    expect((await person.get('ws/adapter', UPGRADE)).status).toBe(403);
    expect((await person.get('ws/web', { origin: WEB_ORIGIN })).status).toBe(426);
    expect((await person.get('ws/other', UPGRADE)).status).toBe(404);
    const run = routes(aliceAgent);
    expect((await run.get('ws/web', UPGRADE)).status).toBe(403);
    expect((await run.get('ws/adapter', UPGRADE)).status).toBe(204);
    const bare = routes(alice, null);
    expect((await bare.get('ws/web', UPGRADE)).status).toBe(401);
    expect(bare.upgrades).toEqual([]);
  });
});
