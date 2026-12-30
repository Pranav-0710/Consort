import { ClientFrameSchema, type Snapshot } from '@consort/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  EventStream,
  MemoryStore,
  type StreamFrame,
  type StreamOptions,
  type StreamPosition,
  type StreamStatus,
} from '../src/index.js';
import { FakeStream, PROJECT, RUN, USER } from './fake-stream.js';

/** Records what was stored, in order, and what the store held when each status was published. */
class RecordingStore extends MemoryStore {
  readonly log: string[] = [];
  readonly seqs: number[] = [];
  override replace(snapshot: Snapshot, position: StreamPosition): void {
    super.replace(snapshot, position);
    this.log.push('snapshot');
  }
  override append(frames: readonly StreamFrame[], position: StreamPosition): void {
    super.append(frames, position);
    for (const frame of frames) this.seqs.push(frame.kind === 'event' ? frame.event.seq : frame.seq);
    this.log.push(`append:${frames.length}`);
  }
  override clear(): void {
    super.clear();
    this.log.push('clear');
  }
}

const open: EventStream[] = [];
afterEach(() => {
  for (const stream of open.splice(0)) stream.close();
});

function follow(server: FakeStream, options: Partial<StreamOptions> & { store?: RecordingStore } = {}) {
  const store = options.store ?? new RecordingStore();
  const statuses: StreamStatus[] = [];
  const stream = new EventStream({
    transport: server,
    projectId: PROJECT,
    principal: { kind: 'human', id: USER },
    timeoutMs: 200,
    retryDelayMs: () => 5,
    ...options,
    store,
    onStatus: (status) => {
      statuses.push(status);
      store.log.push(status.state === 'stale' ? `stale:${status.reason}` : status.state);
    },
  });
  open.push(stream);
  const done = stream.start();
  const until = (state: StreamStatus['state']) =>
    vi.waitFor(() => expect(stream.status.state).toBe(state), { interval: 2 });
  return { stream, store, statuses, done, until };
}

const versions = (store: MemoryStore) => store.records().map((r) => r.version);
const stored = (store: RecordingStore, last: number) =>
  vi.waitFor(() => expect(versions(store)).toEqual([last]), { interval: 2 });

describe('event stream', () => {
  it('starts from a snapshot, then follows events and acknowledges what it stored', async () => {
    const server = new FakeStream();
    server.commit(3);
    const { store, until } = follow(server);
    await until('current');
    expect(server.socket.path).toBe(`/v1/projects/${PROJECT}/ws/web`);
    expect(versions(store)).toEqual([3]);

    server.commit(2);
    await stored(store, 5);
    expect(store.seqs).toEqual([4, 5]);
    await vi.waitFor(() => expect(server.socket.acks.at(-1)).toBe(server.cursor(5)));
    for (const frame of server.socket.received) {
      expect(ClientFrameSchema.safeParse(frame).error).toBeUndefined();
    }
  });

  it('resumes from its opaque cursor after a dropped connection, without another snapshot', async () => {
    const server = new FakeStream();
    server.commit(3);
    const { store, statuses, until } = follow(server);
    await until('current');

    const first = server.socket;
    first.live = false;
    first.handlers.closed(1006);
    server.commit(250);
    await vi.waitFor(() => expect(server.sockets).toHaveLength(2));
    await until('current');

    expect(server.snapshots).toBe(1);
    expect(store.seqs).toEqual(Array.from({ length: 250 }, (_, i) => i + 4));
    // What was held stayed, and was marked as possibly behind until the new events were in.
    expect(statuses).toContainEqual({ state: 'stale', reason: 'disconnected' });
    expect(store.log.lastIndexOf('append:50')).toBeLessThan(store.log.lastIndexOf('current'));
  });

  it('a later stream resumes from the stored cursor', async () => {
    const server = new FakeStream();
    server.commit(3);
    const store = new RecordingStore();
    const earlier = follow(server, { store });
    await earlier.until('current');
    earlier.stream.close();
    expect(await earlier.done).toEqual({ state: 'stopped', reason: 'closed' });

    server.commit(2);
    const later = follow(server, { store });
    await later.until('current');
    expect(server.snapshots).toBe(1);
    expect(store.seqs).toEqual([4, 5]);
  });

  it('a sequence gap triggers a snapshot before any status is published as current', async () => {
    const server = new FakeStream();
    server.commit(3);
    const { store, until } = follow(server);
    await until('current');
    store.log.length = 0;

    // Events 4 and 5 never arrive, and are compacted before the client can ask for them.
    server.commit(2, { lose: true });
    server.floor = 6;
    server.commit();
    await stored(store, 6);
    await until('current');

    expect(store.log).toEqual([
      'stale:gap',
      'stale:snapshot_required',
      'snapshot',
      'stale:catching_up',
      'current',
    ]);
    expect(server.snapshots).toBe(2);
    // The frame that revealed the gap was never applied over it.
    expect(store.seqs).toEqual([]);
  });

  it('fills a gap from replay when the missing events are still kept', async () => {
    const server = new FakeStream();
    server.commit(3);
    const { store, until } = follow(server);
    await until('current');
    store.log.length = 0;

    server.commit(2, { lose: true });
    server.commit();
    await stored(store, 6);
    await until('current');
    expect(store.log).toEqual(['stale:gap', 'append:3', 'current']);
    expect(store.seqs).toEqual([4, 5, 6]);
    expect(server.snapshots).toBe(1);
  });

  it('events committed while subscribing are applied once, before the state is current', async () => {
    const server = new FakeStream();
    server.commit(3);
    // One more event lands before each read is answered.
    let reads = 0;
    server.beforeRead = () => {
      if (++reads <= 3) server.commit();
    };
    const { store, until } = follow(server);
    await until('current');
    await vi.waitFor(() => expect(versions(store)[0]).toBeGreaterThanOrEqual(5));
    expect(store.seqs).toEqual([...new Set(store.seqs)].sort((a, b) => a - b));
  });

  it('a restored project is read again from a snapshot, never merged with the old state', async () => {
    const server = new FakeStream();
    server.commit(9);
    const { store, until } = follow(server);
    await until('current');

    server.restore(2);
    server.socket.push({ kind: 'snapshot_required', reason: 'recovery_epoch_changed' });
    await stored(store, 2);
    await until('current');
    expect(server.socket.received.filter((f) => f.kind === 'hello')).toHaveLength(2);
    expect(server.sockets).toHaveLength(1);
  });

  it('a server-closed subscription for revoked access emits access-removed and clears cached protected state', async () => {
    const server = new FakeStream();
    server.commit(3);
    const { store, statuses, done, until } = follow(server);
    await until('current');
    expect(store.records()).not.toEqual([]);
    store.log.length = 0;

    // An event queued just before the closing frame must not be stored after it.
    server.commit();
    server.socket.push({ kind: 'closing', reason: 'revoked', code: 'not_a_member', retry: false });

    expect(await done).toEqual({
      state: 'access_removed',
      reason: 'revoked',
      code: 'not_a_member',
      cleared: true,
    });
    expect(store.records()).toEqual([]);
    expect(store.load()).toBeUndefined();
    // Cleared first, then announced, and nothing after.
    expect(store.log).toEqual(['clear', 'access_removed']);
    expect(statuses.at(-1)?.state).toBe('access_removed');
    expect(server.sockets).toHaveLength(1);
  });

  it('losing access takes effect at once, even while a read is unanswered', async () => {
    const server = new FakeStream();
    server.commit(3);
    const { store, done, until } = follow(server, { timeoutMs: 60_000 });
    await until('current');
    server.silent = true;
    server.commit(1, { lose: true });
    server.commit();
    await until('stale');

    server.socket.push({ kind: 'closing', reason: 'revoked', code: 'not_a_member', retry: false });
    expect(await done).toMatchObject({ state: 'access_removed' });
    expect(store.records()).toEqual([]);
  });

  it('access lost while offline is found on reconnect and clears the state', async () => {
    const server = new FakeStream();
    server.commit(3);
    const { store, done, until } = follow(server);
    await until('current');
    server.refusal = 'not_a_member';
    server.socket.handlers.closed(1006);
    expect(await done).toMatchObject({ state: 'access_removed', reason: 'revoked', cleared: true });
    expect(store.records()).toEqual([]);
  });

  it('a revoked credential stops the client for good instead of retrying', async () => {
    const server = new FakeStream();
    server.commit(3);
    const { store, done, until } = follow(server);
    await until('current');
    server.refusal = 'credential_revoked';
    server.socket.handlers.closed(1006);
    expect(await done).toMatchObject({
      state: 'access_removed',
      reason: 'revoked',
      code: 'credential_revoked',
      cleared: true,
    });
    expect(store.records()).toEqual([]);
  });

  it('an ended session clears the state and asks for sign-in, not for access', async () => {
    const server = new FakeStream();
    const { store, done, until } = follow(server);
    await until('current');
    server.refusal = 'unauthenticated';
    server.socket.push({ kind: 'closing', reason: 'expired', code: 'unauthenticated', retry: true });
    expect(await done).toMatchObject({ state: 'access_removed', reason: 'session_ended' });
    expect(store.records()).toEqual([]);
  });

  it('says so when the store could not be cleared', async () => {
    const server = new FakeStream();
    const store = new RecordingStore();
    store.clear = () => {
      throw new Error('disk error');
    };
    const { done, until } = follow(server, { store });
    await until('current');
    server.socket.handlers.closed(4401);
    expect(await done).toMatchObject({ state: 'access_removed', cleared: false });
  });

  it('never uses or shows a position saved for another person or project', async () => {
    for (const owner of [
      { project_id: PROJECT, principal_id: 'usr_someoneelse001' },
      { project_id: 'prj_anotherproject1', principal_id: USER },
    ]) {
      const server = new FakeStream();
      server.commit(3);
      const foreign = server.cursor(1);
      const store = new RecordingStore();
      const records = [{ type: 'feature', id: 'feat_foreignrecord1', version: 7 }];
      store.replace({ records, inbox: [] } as unknown as Snapshot, {
        owner,
        recovery_epoch: server.epoch,
        cursor: foreign,
        last_seq: 1,
        from_snapshot: false,
      });
      store.log.length = 0;
      const { until, stream } = follow(server, { store });
      await until('current');
      expect(store.log[0]).toBe('clear');
      expect(versions(store)).toEqual([3]);
      const sent = [...server.requests.map((r) => r.path), ...server.socket.received.map((f) => f.cursor)];
      expect(sent.some((text) => text?.includes(foreign))).toBe(false);
      stream.close();
    }
  });

  it('acknowledges nothing it could not store', async () => {
    const server = new FakeStream();
    const store = new RecordingStore();
    const { done, until } = follow(server, { store });
    await until('current');
    store.append = () => {
      throw new Error('disk full');
    };
    server.commit();
    expect(await done).toEqual({ state: 'stopped', reason: 'storage_failed' });
    expect(server.socket.acks).toEqual([]);
    expect(server.socket.closed).toBe(true);
  });

  it('acknowledges often enough during a long burst', async () => {
    const server = new FakeStream();
    const { store, until } = follow(server);
    await until('current');
    server.commit(230);
    await stored(store, 230);
    await vi.waitFor(() => expect(server.socket.acks.at(-1)).toBe(server.cursor(230)));
    expect(server.socket.acks.length).toBeGreaterThanOrEqual(5);
  });

  it('holds its acknowledgements while asked to wait, then sends them', async () => {
    const server = new FakeStream();
    const { store, until } = follow(server);
    await until('current');
    server.socket.push({ kind: 'backpressure', retry_after_ms: 60 });
    server.commit();
    await stored(store, 1);
    expect(server.socket.acks).toEqual([]);
    await vi.waitFor(() => expect(server.socket.acks).toEqual([server.cursor(1)]));
  });

  it('a quiet connection is checked, and a dead one is not shown as current', async () => {
    const server = new FakeStream();
    server.commit(3);
    const { statuses, until } = follow(server, { idleCheckMs: 20 });
    await until('current');
    // The socket stays open but nothing gets through, and neither does HTTP.
    server.offline = true;
    await until('stale');
    expect(statuses.at(-1)).toEqual({ state: 'stale', reason: 'disconnected' });

    server.offline = false;
    await until('current');
  });

  it('a newer connection of the same run stops this one for good', async () => {
    const server = new FakeStream(true);
    const { done, until, store } = follow(server, { principal: { kind: 'agent_run', id: RUN } });
    await until('current');
    server.socket.push({ kind: 'closing', reason: 'fenced', retry: false });
    expect(await done).toEqual({ state: 'stopped', reason: 'fenced' });
    // The run still has access: its state is not deleted.
    expect(store.log).not.toContain('clear');
    expect(server.sockets).toHaveLength(1);
  });

  it('a run follows its inbox by its own positions, not the project event its snapshot names', async () => {
    const server = new FakeStream(true);
    server.commit(3);
    const { store, until } = follow(server, { principal: { kind: 'agent_run', id: RUN } });
    await until('current');
    expect(server.socket.path).toBe(`/v1/projects/${PROJECT}/ws/adapter`);
    server.commit(3);
    await vi.waitFor(() => expect(store.seqs).toEqual([4, 5, 6]));
    expect(store.inbox()).toHaveLength(3);
    expect(server.snapshots).toBe(1);
    // Every item is acknowledged, duplicates from replay included.
    await vi.waitFor(() => expect(server.socket.acks.at(-1)).toBe(server.cursor(6)));
  });

  it('a garbled frame ends the connection instead of being skipped', async () => {
    const server = new FakeStream();
    server.commit(3);
    const { store, until } = follow(server);
    await until('current');
    server.commit(1, { lose: true });
    server.socket.handlers.message('not a frame');
    await vi.waitFor(() => expect(server.sockets).toHaveLength(2));
    await until('current');
    expect(store.seqs).toEqual([4]);
  });

  it('a frame from a newer coordinator stops the stream and asks for a reload, not a reconnect loop', async () => {
    const server = new FakeStream();
    server.commit(3);
    const { store, done, until } = follow(server);
    await until('current');
    server.socket.handlers.message('{"kind":"event","from":"a newer protocol"}');
    expect(await done).toEqual({ state: 'stopped', reason: 'client_outdated' });
    expect(server.sockets).toHaveLength(1);
    // Still the person's own data: kept, never shown as current.
    expect(versions(store)).toEqual([3]);
  });

  it('a replay this client cannot read stops the stream instead of reconnecting forever', async () => {
    const server = new FakeStream();
    server.commit(3);
    const { done, until } = follow(server);
    await until('current');
    // A newer coordinator adds a record type this client does not know.
    server.newerReplay = true;
    server.socket.handlers.closed(1006);
    expect(await done).toEqual({ state: 'stopped', reason: 'client_outdated' });
    expect(server.sockets).toHaveLength(1);
  });

  it('an error thrown by onChange stops the stream, and the status says so', async () => {
    const server = new FakeStream();
    const failure = new Error('render failed');
    let fail = false;
    const { stream, statuses, done, until } = follow(server, {
      onChange: () => {
        if (fail) throw failure;
      },
    });
    await until('current');
    fail = true;
    server.commit();
    expect(await done).toEqual({ state: 'stopped', reason: 'callback_failed', error: failure });
    expect(stream.status).toEqual({ state: 'stopped', reason: 'callback_failed', error: failure });
    expect(statuses.at(-1)?.state).toBe('stopped');
    expect(server.socket.closed).toBe(true);
  });

  it('an error thrown by onStatus stops the stream too', async () => {
    const server = new FakeStream();
    const store = new RecordingStore();
    let calls = 0;
    const stream = new EventStream({
      transport: server,
      projectId: PROJECT,
      principal: { kind: 'human', id: USER },
      store,
      retryDelayMs: () => 5,
      onStatus: () => {
        if (++calls === 1) throw new Error('render failed');
      },
    });
    open.push(stream);
    expect(await stream.start()).toMatchObject({ state: 'stopped', reason: 'callback_failed' });
    expect(stream.status.state).toBe('stopped');
  });
});
