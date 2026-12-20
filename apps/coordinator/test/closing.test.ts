// Closing a web session's sockets (#19, ADR 0002 "Closing sockets" and "Session epoch"), with a real
// Directory, real project cores and the Worker's own routes. Only the runtime and GitHub are faked.
import { formatId } from '@consort/protocol';
import { describe, expect, it } from 'vitest';

import { CLIENT_HEADER, sessionAuthenticator } from '../src/auth/authenticator.js';
import { SESSION_COOKIE } from '../src/auth/cookies.js';
import { deriveUserId, newSession } from '../src/auth/crypto.js';
import { handleAuth } from '../src/auth/routes.js';
import { MAX_CALLS, MAX_CONCURRENT_CALLS, runDirectoryAlarm } from '../src/directory/closer.js';
import { SESSION_LIFETIME_MS } from '../src/directory/core.js';
import { CoordinatorCore, type CoordinatorOptions } from '../src/do/core.js';
import { SharedAlarm } from '../src/do/alarms.js';
import { createLogger } from '../src/log/log.js';
import type { Principal } from '../src/mutations/principal.js';
import { createRegistry } from '../src/mutations/registry.js';
import { IDENTITY_HEADER } from '../src/worker/routes/ws.js';
import { handleRequest, type CoordinatorStub } from '../src/worker/router.js';
import type { WebClosure } from '../src/ws/sessions.js';
import type { SocketIdentity } from '../src/ws/sockets.js';
import { CLOSE_CODES } from '../src/ws/subscriptions.js';

import { authDeps, clock, CONFIG, directory, T0, WORKER } from './support/directory.js';
import { ALICE, member, NO_READS, requestId, tableAuthority, WEB_ORIGIN } from './support/harness.js';
import { accept, hello, testHost, type TestSocket } from './support/sockets.js';
import { memoryStorage, snapshot } from './support/sqlite.js';

const HOUR = 60 * 60 * 1000;
const projectId = (n: number) => formatId('project', `project${String(n).padStart(6, '0')}`);

function fakeAlarm() {
  const alarm = {
    at: undefined as number | undefined,
    set: (at: number) => void (alarm.at = at),
    clear: () => void (alarm.at = undefined),
  };
  return alarm;
}

interface Person {
  readonly token: string;
  readonly hash: string;
  readonly session_id: string;
  readonly principal: Principal & { readonly kind: 'human' };
}

/** A Directory, projects and a Worker sharing one clock. */
function world() {
  const time = clock();
  const dir = directory({ now: time.now });
  const projects = new Map<string, ReturnType<typeof makeProject>>();
  const authority = tableAuthority([]);
  const lines: string[] = [];
  const log = createLogger((level, line) => void lines.push(`${level} ${line}`));
  const calls: Array<{ project: string; closure: WebClosure }> = [];
  const down = new Set<string>();
  let epoch = 1;
  let inFlight = 0;
  let mostInFlight = 0;

  function makeProject(id: string, init: boolean) {
    const storage = memoryStorage();
    const host = testHost();
    const alarm = fakeAlarm();
    const options: CoordinatorOptions = {
      registry: createRegistry({ authority, handlers: [] }),
      now: () => new Date(time.now()),
      sockets: host,
      alarm,
      reportError: (error) => lines.push(`project ${String(error)}`),
    };
    const core = new CoordinatorCore(storage, options);
    core.start();
    if (init) core.init({ project_id: id, created_by: ALICE, request_id: requestId() });
    return { id, storage, host, alarm, core, options };
  }

  /** Creates a project. `listed` is whether the Directory's `projects` table has it (#20). */
  function project(n: number, { init = true, listed = true } = {}) {
    const made = makeProject(projectId(n), init);
    projects.set(made.id, made);
    if (listed) {
      dir.storage.db
        .prepare(
          `INSERT INTO projects (project_id, state, request_key, request_id, content_hash, created_at, updated_at)
           VALUES (?, 'active', ?, 'r', 'h', 0, 0)`,
        )
        .run(made.id, made.id);
    }
    return made;
  }

  async function signIn(githubId = 1001): Promise<Person> {
    const session = await newSession();
    const user_id = await deriveUserId(CONFIG.userIdKey, githubId);
    const signed = dir.core.signIn({
      epoch,
      user_id,
      github_id: githubId,
      login: `user${githubId}`,
      session_hash: session.hash,
      session_id: session.session_id,
    });
    expect(signed.ok).toBe(true);
    const principal = { kind: 'human', user_id } as const;
    authority.set(principal, member('contributor'));
    return { ...session, principal };
  }

  const deps = () => authDeps({ directory: dir.stub, now: time.now, log, config: { ...CONFIG, epoch } });

  /**
   * Sends an upgrade through the Worker, which authenticates it. It reaches the project only when
   * `arrive` is called, so a test can put a logout or an epoch raise in between.
   */
  async function upgrade(person: Person, target: ReturnType<typeof makeProject>) {
    let identity: string | null = null;
    const stub: CoordinatorStub = {
      applyCommand: () => Promise.reject(new Error('unused')),
      issueCommandWindow: () => Promise.reject(new Error('unused')),
      readReceipt: () => Promise.reject(new Error('unused')),
      ...NO_READS,
      fetch: (request) => {
        identity = request.headers.get(IDENTITY_HEADER);
        return Promise.resolve(new Response(null));
      },
    };
    const response = await handleRequest(
      new Request(`${WORKER}/v1/projects/${target.id}/ws/web`, {
        headers: { cookie: `${SESSION_COOKIE}=${person.token}`, origin: WEB_ORIGIN, upgrade: 'websocket' },
      }),
      { ...sessionAuthenticator(deps()), allowedOrigins: [WEB_ORIGIN], coordinatorFor: () => stub },
    );
    return {
      status: response.status,
      /** The project receives the upgrade. */
      arrive: () => {
        if (identity === null) throw new Error('the Worker refused the upgrade');
        return target.core.openSocket(JSON.parse(identity) as SocketIdentity);
      },
    };
  }

  async function open(person: Person, target: ReturnType<typeof makeProject>): Promise<TestSocket> {
    const opened = (await upgrade(person, target)).arrive();
    if (!opened.ok) throw new Error(`refused: ${opened.error.code}`);
    const socket = accept(target.host, opened, person.principal);
    hello(target.core, socket, null);
    return socket;
  }

  const send = (path: string, person: Person) =>
    handleAuth(
      new Request(`${WORKER}${path}`, {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE}=${person.token}`, origin: WEB_ORIGIN, [CLIENT_HEADER]: 'web' },
      }),
      deps(),
    );

  const alarmAt = () => dir.alarms.at(-1) ?? undefined;

  /** Runs the Directory's alarm once, whenever it is set for. */
  const runAlarm = () =>
    runDirectoryAlarm(
      dir.core,
      async (id, closure) => {
        calls.push({ project: id, closure });
        inFlight += 1;
        mostInFlight = Math.max(mostInFlight, inFlight);
        await Promise.resolve();
        inFlight -= 1;
        if (down.has(id)) throw new Error('project is down');
        return (projects.get(id) ?? makeProject(id, false)).core.endWebSessions(closure);
      },
      log,
      time.now,
    );

  /** Fires the alarm at each time it is set for, up to `until`. Returns how many runs it took. */
  async function runAlarms(until = time.now()): Promise<number> {
    let runs = 0;
    for (let at = alarmAt(); at !== undefined && at <= until; at = alarmAt()) {
      if (at > time.now()) time.set(at);
      await runAlarm();
      runs += 1;
      if (runs > 2_000) throw new Error('the alarm is spinning');
    }
    return runs;
  }

  return {
    time,
    dir,
    project,
    signIn,
    upgrade,
    open,
    send,
    runAlarm,
    runAlarms,
    alarmAt,
    calls,
    down,
    lines,
    count: (table: string) => snapshot(dir.storage.db)[table],
    raiseEpoch: async (to: number) => {
      epoch = to;
      // Any request from the new Worker carries its epoch.
      await handleAuth(
        new Request(`${WORKER}/v1/me`, {
          headers: { cookie: `${SESSION_COOKIE}=consort_web_${'x'.repeat(43)}` },
        }),
        deps(),
      );
    },
    mostInFlight: () => mostInFlight,
  };
}

const revoked = { kind: 'closing', reason: 'revoked', retry: false, code: 'unauthenticated' };

describe('logging out', () => {
  it("closes that session's sockets in every project it opened one on, including a project missing from the index", async () => {
    const w = world();
    const [a, b] = [w.project(1), w.project(2, { listed: false })];
    const [laptop, phone] = [await w.signIn(), await w.signIn()];
    const mine = [await w.open(laptop, a), await w.open(laptop, b)];
    const other = await w.open(phone, a);
    expect(w.count('project_index')).toBe(0);

    expect((await w.send('/auth/logout', laptop)).status).toBe(204);
    await w.runAlarms();
    for (const socket of mine) {
      expect(socket.last()).toEqual(revoked);
      expect(socket.closed?.code).toBe(CLOSE_CODES.revoked);
    }
    // The same person's other session is untouched, and nothing is left to deliver.
    expect(other.closed).toBeUndefined();
    expect(w.count('socket_closes')).toBe(0);
    expect(w.calls).toHaveLength(2);
    expect((await w.upgrade(phone, a)).status).toBe(200);
    expect((await w.upgrade(laptop, a)).status).toBe(401);
  });

  it('a socket upgrade authenticated before logout and opened after its closure ran is refused', async () => {
    const w = world();
    const project = w.project(1);
    const person = await w.signIn();
    const late = await w.upgrade(person, project);
    expect(late.status).toBe(200);
    await w.send('/auth/logout', person);
    await w.runAlarms();
    expect(late.arrive()).toMatchObject({ ok: false, error: { code: 'unauthenticated' } });
    // The user's other session is not affected.
    expect((await w.upgrade(await w.signIn(), project)).arrive().ok).toBe(true);
  });

  it("sign out everywhere closes every session's sockets", async () => {
    const w = world();
    const [a, b] = [w.project(1), w.project(2)];
    const [laptop, phone, blair] = [await w.signIn(), await w.signIn(), await w.signIn(2002)];
    const mine = [await w.open(laptop, a), await w.open(phone, a), await w.open(phone, b)];
    const theirs = await w.open(blair, a);
    expect((await w.send('/auth/sign-out-everywhere', laptop)).status).toBe(204);
    await w.runAlarms();
    expect(mine.map((s) => s.closed?.code)).toEqual(mine.map(() => CLOSE_CODES.revoked));
    expect(theirs.closed).toBeUndefined();
  });

  it('of a session with more projects than one alarm run allows closes them all over several runs', async () => {
    const w = world();
    const person = await w.signIn();
    const sockets = [];
    for (let n = 0; n < 2 * MAX_CALLS + 10; n += 1) sockets.push(await w.open(person, w.project(n)));
    await w.send('/auth/logout', person);
    await w.runAlarm();
    expect(w.calls).toHaveLength(MAX_CALLS);
    // The rest are due at once, not after a delay.
    expect(w.alarmAt()).toBeLessThanOrEqual(w.time.now());
    expect(await w.runAlarms()).toBe(2);
    expect(sockets.every((s) => s.closed?.code === CLOSE_CODES.revoked)).toBe(true);
    expect(w.calls).toHaveLength(sockets.length);
    expect(w.mostInFlight()).toBe(MAX_CONCURRENT_CALLS);
  });

  it("a socket closure that fails is retried until the session's expiry, then dropped, and is reported if still failing after an hour", async () => {
    const w = world();
    const [broken, fine] = [w.project(1), w.project(2)];
    const person = await w.signIn();
    await w.open(person, broken);
    const socket = await w.open(person, fine);
    w.down.add(broken.id);
    await w.send('/auth/logout', person);
    await w.runAlarm();
    // One project that is down does not hold up another.
    expect(socket.closed?.code).toBe(CLOSE_CODES.revoked);
    expect(w.count('socket_closes')).toBe(1);
    expect(w.alarmAt()).toBeGreaterThan(w.time.now());

    await w.runAlarms(T0 + HOUR - 1);
    expect(w.lines).toEqual([]);
    const early = w.calls.length;
    expect(early).toBeGreaterThan(3);
    await w.runAlarms(T0 + 2 * HOUR);
    const reports = w.lines.filter((line) => line.includes('directory.socket_close_failing'));
    expect(reports.length).toBeGreaterThan(0);
    expect(reports[0]).toMatch(/^error /);
    expect(reports[0]).toContain(broken.id);
    expect(reports[0]).toMatch(/"attempt":\d+/);
    expect(w.lines.join()).not.toContain(person.session_id);

    await w.runAlarms(T0 + SESSION_LIFETIME_MS);
    expect(w.count('socket_closes')).toBe(0);
    expect(w.alarmAt()).toBeUndefined();
    // Backed off, rather than hammering a project that is down for a week.
    expect(w.calls.length).toBeLessThan(800);
  });

  it('a closure that fails at first is delivered once the project is back', async () => {
    const w = world();
    const project = w.project(1);
    const person = await w.signIn();
    const socket = await w.open(person, project);
    w.down.add(project.id);
    await w.send('/auth/logout', person);
    await w.runAlarm();
    expect(socket.closed).toBeUndefined();
    w.down.clear();
    await w.runAlarms(T0 + HOUR);
    expect(socket.closed?.code).toBe(CLOSE_CODES.revoked);
    expect(w.count('socket_closes')).toBe(0);
  });

  it('a run that dies after claiming its closures leaves them, and an alarm, to try again', async () => {
    const w = world();
    const project = w.project(1);
    const person = await w.signIn();
    const socket = await w.open(person, project);
    await w.send('/auth/logout', person);
    expect(w.dir.core.claimCloses(MAX_CALLS)).toHaveLength(1);
    expect(w.alarmAt()).toBeGreaterThan(w.time.now());
    await w.runAlarms(T0 + HOUR);
    expect(socket.closed?.code).toBe(CLOSE_CODES.revoked);
  });

  it('a logout for a project ID that holds no project creates nothing there (H11)', async () => {
    const w = world();
    const empty = w.project(1, { init: false, listed: false });
    const person = await w.signIn();
    expect((await w.upgrade(person, empty)).arrive()).toMatchObject({
      error: { code: 'project_not_found' },
    });
    await w.send('/auth/logout', person);
    await w.runAlarms();
    expect(snapshot(empty.storage.db)).toEqual({});
    expect(w.count('socket_closes')).toBe(0);
  });
});

describe('raising the session epoch', () => {
  it('closes every web socket in every project', async () => {
    const w = world();
    const person = await w.signIn();
    const sockets = [];
    for (let n = 0; n < MAX_CALLS + 5; n += 1) sockets.push(await w.open(person, w.project(n)));
    await w.raiseEpoch(2);
    expect(await w.runAlarms()).toBeGreaterThan(1);
    expect(sockets.every((s) => s.closed?.code === CLOSE_CODES.revoked)).toBe(true);
    expect(sockets[0]!.last()).toEqual(revoked);
    expect([w.count('epoch_closes'), w.count('project_epoch_closes')]).toEqual([0, 0]);
    // Each project was asked once.
    expect(w.calls).toHaveLength(sockets.length);
    // Someone who signs in again under the new epoch is let in, and stays.
    const socket = await w.open(await w.signIn(), w.project(999));
    await w.runAlarms();
    expect(socket.closed).toBeUndefined();
  });

  it('closes them without any project being in the `projects` table, over several runs', async () => {
    const w = world();
    const [alice, blair] = [await w.signIn(), await w.signIn(2002)];
    const sockets = [];
    for (let n = 0; n < MAX_CALLS + 5; n += 1) {
      const project = w.project(n, { listed: false });
      sockets.push(await w.open(alice, project), await w.open(blair, project));
    }
    expect(w.count('projects')).toBe(0);
    await w.raiseEpoch(2);
    expect(await w.runAlarms()).toBeGreaterThan(1);
    expect(sockets.every((s) => s.closed?.code === CLOSE_CODES.revoked)).toBe(true);
    // Once per project, however many sessions used it.
    expect(w.calls).toHaveLength(MAX_CALLS + 5);
    expect([w.count('epoch_closes'), w.count('project_epoch_closes')]).toEqual([0, 0]);
  });

  it('closes them in a project whose session record is missing, as after a restore', async () => {
    const w = world();
    const person = await w.signIn();
    const recorded = await w.open(person, w.project(1, { listed: false }));
    const lost = w.project(2);
    const unrecorded = await w.open(person, lost);
    w.dir.storage.db.prepare('DELETE FROM session_projects WHERE project_id = ?').run(lost.id);
    await w.raiseEpoch(2);
    await w.runAlarms();
    expect([recorded, unrecorded].map((s) => s.closed?.code)).toEqual([
      CLOSE_CODES.revoked,
      CLOSE_CODES.revoked,
    ]);
  });

  it('a web upgrade authenticated before an epoch raise and opened after its closure ran is refused', async () => {
    const w = world();
    const project = w.project(1);
    const late = await w.upgrade(await w.signIn(), project);
    expect(late.status).toBe(200);
    await w.raiseEpoch(2);
    await w.runAlarms();
    expect(late.arrive()).toMatchObject({ ok: false, error: { code: 'unauthenticated' } });
  });

  it('a project that is down does not stop the walk, and is closed when it is back', async () => {
    const w = world();
    const person = await w.signIn();
    const projects = [1, 2, 3].map((n) => w.project(n));
    const sockets = [];
    for (const project of projects) sockets.push(await w.open(person, project));
    w.down.add(projects[0]!.id);
    await w.raiseEpoch(2);
    await w.runAlarms();
    expect(sockets.map((s) => s.closed !== undefined)).toEqual([false, true, true]);
    await w.runAlarms(T0 + 2 * HOUR);
    expect(w.lines.join()).toContain('directory.socket_close_failing');
    w.down.clear();
    await w.runAlarms(T0 + 3 * HOUR);
    expect(sockets[0]!.closed?.code).toBe(CLOSE_CODES.revoked);
    expect(w.count('project_epoch_closes')).toBe(0);
  });

  it('a second raise replaces an unfinished one, and a late closure from the first lowers nothing', async () => {
    const w = world();
    const project = w.project(1);
    const person = await w.signIn();
    w.down.add(project.id);
    await w.raiseEpoch(2);
    await w.runAlarms();
    const [stale] = w.calls;
    const second = await w.upgrade(await w.signIn(), project);
    await w.raiseEpoch(3);
    w.down.clear();
    await w.runAlarms();
    expect(w.calls.at(-1)?.closure).toEqual({ kind: 'web', below_epoch: 3 });
    expect(project.core.endWebSessions(stale!.closure)).toEqual({ ok: true, closed: 0 });
    expect(second.arrive()).toMatchObject({ error: { code: 'unauthenticated' } });
    expect((await w.upgrade(person, project)).status).toBe(401);
  });
});

describe("a socket past its session's expiry", () => {
  it('is closed without any message from it', async () => {
    const w = world();
    const project = w.project(1);
    const socket = await w.open(await w.signIn(), project);
    expect(project.alarm.at).toBe(T0 + SESSION_LIFETIME_MS);
    w.time.set(project.alarm.at!);
    project.core.deliver();
    expect(socket.last()).toEqual({ ...revoked, reason: 'expired', retry: true });
    expect(socket.closed?.code).toBe(CLOSE_CODES.expired);
    expect(project.alarm.at).toBeUndefined();
  });

  it('is closed on its next message, which is not answered', async () => {
    const w = world();
    const project = w.project(1);
    const socket = await w.open(await w.signIn(), project);
    const sent = socket.frames.length;
    w.time.advance(SESSION_LIFETIME_MS);
    hello(project.core, socket, null);
    expect(socket.frames.slice(sent)).toEqual([{ ...revoked, reason: 'expired', retry: true }]);
  });

  it('leaves later sessions open, with the alarm set for the next one', async () => {
    const w = world();
    const project = w.project(1);
    const first = await w.open(await w.signIn(), project);
    w.time.advance(HOUR);
    const second = await w.open(await w.signIn(2002), project);
    w.time.set(project.alarm.at!);
    project.core.deliver();
    expect([first.closed === undefined, second.closed === undefined]).toEqual([false, true]);
    expect(project.alarm.at).toBe(T0 + HOUR + SESSION_LIFETIME_MS);
  });

  it('still closes on time after the object restarts with the socket open', async () => {
    const w = world();
    const project = w.project(1);
    const socket = await w.open(await w.signIn(), project);
    const alarm = fakeAlarm();
    const restarted = new CoordinatorCore(project.storage, { ...project.options, alarm });
    restarted.start();
    expect(alarm.at).toBe(T0 + SESSION_LIFETIME_MS);
    w.time.set(alarm.at!);
    restarted.deliver();
    expect(socket.closed?.code).toBe(CLOSE_CODES.expired);
  });
});

describe('what a project remembers', () => {
  it('a revoked session is forgotten once it would have expired', async () => {
    const w = world();
    const project = w.project(1);
    const person = await w.signIn();
    const late = await w.upgrade(person, project);
    await w.send('/auth/logout', person);
    await w.runAlarms();
    const kept = () => snapshot(project.storage.db)['revoked_credentials'];
    expect(kept()).toBe(1);
    expect(project.alarm.at).toBe(T0 + SESSION_LIFETIME_MS);
    w.time.set(project.alarm.at!);
    project.core.deliver();
    expect(kept()).toBe(0);
    // Forgetting it lets nothing in: the session has expired.
    expect(late.arrive()).toMatchObject({ ok: false, error: { code: 'unauthenticated' } });
  });

  it("a person's upgrade without its session, or a malformed closure, is refused", async () => {
    const w = world();
    const project = w.project(1);
    const { principal } = await w.signIn();
    expect(project.core.openSocket({ principal, credential: 'x' }).ok).toBe(false);
    for (const closure of [
      null,
      {},
      { credential: 'has space', until: T0 },
      { credential: 'x' },
      { kind: 'web' },
      { kind: 'web', below_epoch: 0 },
      { kind: 'all', below_epoch: 2 },
      { kind: 'web', below_epoch: 2, credential: 'x' },
    ]) {
      expect(project.core.endWebSessions(closure), JSON.stringify(closure)).toEqual({ ok: false });
    }
  });
});

describe('the shared alarm', () => {
  it('is set to the earliest slot, and written only when that changes', () => {
    const writes: Array<number | null> = [];
    const alarm = new SharedAlarm({ set: (at) => writes.push(at), clear: () => writes.push(null) });
    const [a, b] = [alarm.slot('a'), alarm.slot('b')];
    a.set(50);
    b.set(90);
    b.set(20);
    b.clear();
    a.clear();
    expect(writes).toEqual([50, 20, 50, null]);
    // After it fires or a write fails, the same time is written again.
    a.set(50);
    alarm.fired();
    a.set(50);
    alarm.forget();
    b.set(90);
    expect(writes.slice(4)).toEqual([50, 50, 50]);
    alarm.batch(() => {
      a.clear();
      b.set(10);
      b.set(70);
    });
    expect(writes.slice(7)).toEqual([70]);
  });
});
