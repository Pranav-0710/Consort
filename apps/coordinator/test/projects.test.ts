// Project creation, the project index and the project list (#20, ADR 0002 "Project states" and
// "The project index is a hint"), through the Directory and the Worker's own routes.
import { canonicalPayloadHash, formatId } from '@consort/protocol';
import { describe, expect, it } from 'vitest';

import { CREATION_FINISH_AFTER_MS, CREATION_RETRY_MS } from '../src/directory/core.js';
import { finishCreations } from '../src/directory/creation.js';
import { createLogger } from '../src/log/log.js';
import { handleRequest } from '../src/worker/router.js';

import { requestId } from './support/harness.js';
import { WORKER } from './support/directory.js';
import { ANA, BEN, CAL, world } from './support/projects.js';

const BODY = { name: 'Checkout', repository_remote: 'acme/checkout' };
const create = (w: ReturnType<typeof world>, who = ANA, request = requestId(), body: object = BODY) =>
  w.http(who, 'POST', '/v1/projects', { request_id: request, ...body });

async function signedIn() {
  const w = world();
  for (const who of [ANA, BEN, CAL]) await w.signIn(who);
  return w;
}

const rows = (w: ReturnType<typeof world>) =>
  w.dir.storage.db.prepare('SELECT project_id, state, created_by FROM projects').all() as {
    project_id: string;
    state: string;
    created_by: string | null;
  }[];

const setState = (w: ReturnType<typeof world>, projectId: string, state: string) =>
  w.dir.storage.db.prepare('UPDATE projects SET state = ? WHERE project_id = ?').run(state, projectId);

describe('POST /v1/projects', () => {
  it('creates the project with its creator as admin, and lists it for them', async () => {
    const w = await signedIn();
    const created = await create(w);
    expect(created.status).toBe(201);
    expect(created.body).toEqual({ project_id: expect.any(String), ...BODY, role: 'admin' });
    const id = created.body.project_id as string;
    expect(rows(w)).toEqual([{ project_id: id, state: 'active', created_by: ANA.user_id }]);
    expect(await w.http(ANA, 'GET', '/v1/me/projects')).toEqual({
      status: 200,
      body: { projects: [{ project_id: id, ...BODY, role: 'admin' }] },
    });
    expect(await w.http(BEN, 'GET', '/v1/me/projects')).toEqual({ status: 200, body: { projects: [] } });
  });

  it('a retry returns the same ID and creates one project', async () => {
    const w = await signedIn();
    const request = requestId();
    const first = await create(w, ANA, request);
    const again = await create(w, ANA, request);
    expect(again).toEqual(first);
    expect(rows(w)).toHaveLength(1);
    expect(w.projects.get(first.body.project_id as string)!.inits).toHaveLength(1);
  });

  it('a different body with the same request ID gets request_id_conflict and init is not called', async () => {
    const w = await signedIn();
    const request = requestId();
    const first = await create(w, ANA, request);
    const other = await create(w, ANA, request, { ...BODY, name: 'Billing' });
    expect(other).toMatchObject({
      status: 409,
      body: { error: { code: 'request_id_conflict', field: 'request_id' } },
    });
    expect(w.projects.get(first.body.project_id as string)!.inits).toHaveLength(1);
    expect(w.projects.size).toBe(1);
  });

  it('the same request ID from another person is a separate request', async () => {
    const w = await signedIn();
    const request = requestId();
    const a = await create(w, ANA, request);
    const b = await create(w, BEN, request);
    expect(b.status).toBe(201);
    expect(b.body.project_id).not.toBe(a.body.project_id);
  });

  it('a new project is in its creator\u2019s index even if creation stops after the reservation, and a retry finishes it', async () => {
    const w = await signedIn();
    const request = requestId();
    const reserved = w.dir.core.reserveProject({
      epoch: 1,
      user_id: ANA.user_id,
      request_id: request,
      payload: BODY,
    });
    if (!reserved.ok) throw new Error(reserved.code);
    expect(w.dir.core.listProjects({ epoch: 1, user_id: ANA.user_id })).toEqual({
      ok: true,
      projects: [{ project_id: reserved.project_id }],
    });
    // Until the project exists, the list asks it and shows nothing.
    expect(await w.http(ANA, 'GET', '/v1/me/projects')).toEqual({ status: 200, body: { projects: [] } });
    const retried = await create(w, ANA, request);
    expect(retried).toMatchObject({ status: 201, body: { project_id: reserved.project_id, role: 'admin' } });
  });

  it('an unavailable project leaves the reservation for a retry or the alarm', async () => {
    const w = await signedIn();
    const request = requestId();
    const reserved = w.dir.core.reserveProject({
      epoch: 1,
      user_id: ANA.user_id,
      request_id: request,
      payload: BODY,
    });
    if (!reserved.ok) throw new Error(reserved.code);
    w.down.add(reserved.project_id);
    expect(await create(w, ANA, request)).toMatchObject({
      status: 503,
      body: { error: { code: 'project_unavailable' } },
    });
    expect(rows(w)).toMatchObject([{ state: 'creating' }]);
    w.down.delete(reserved.project_id);
    expect(await create(w, ANA, request)).toMatchObject({ status: 201 });
  });

  it.each(['disabled', 'deleted', 'quarantined', 'superseded'])(
    'a retry for a %s project is refused and does not call init',
    async (state) => {
      const w = await signedIn();
      const request = requestId();
      const reserved = w.dir.core.reserveProject({
        epoch: 1,
        user_id: ANA.user_id,
        request_id: request,
        payload: BODY,
      });
      if (!reserved.ok) throw new Error(reserved.code);
      setState(w, reserved.project_id, state);
      expect(await create(w, ANA, request)).toMatchObject({
        status: 404,
        body: { error: { code: 'project_not_found' } },
      });
      expect(w.projects.get(reserved.project_id)?.inits ?? []).toEqual([]);
    },
  );

  it('a retry after the project and its creator\u2019s account were deleted is refused', async () => {
    const w = await signedIn();
    const request = requestId();
    const created = await create(w, ANA, request);
    setState(w, created.body.project_id as string, 'deleted');
    w.dir.storage.db.prepare("UPDATE users SET state = 'deleting' WHERE user_id = ?").run(ANA.user_id);
    expect(await create(w, ANA, request)).toMatchObject({
      status: 403,
      body: { error: { code: 'account_deleting' } },
    });
    expect(rows(w)).toMatchObject([{ state: 'deleted' }]);
  });

  it('a name holding a credential is refused before anything is reserved', async () => {
    const w = await signedIn();
    const leaked = await create(w, ANA, requestId(), { ...BODY, name: `ghp_${'a'.repeat(36)}` });
    expect(leaked).toMatchObject({
      status: 400,
      body: { error: { code: 'secret_detected', field: 'body.name' } },
    });
    const bad = await create(w, ANA, requestId(), { ...BODY, repository_remote: 'not a remote' });
    expect(bad).toMatchObject({
      status: 400,
      body: { error: { code: 'invalid_payload', field: 'body.repository_remote' } },
    });
    expect(rows(w)).toEqual([]);
  });

  it('requires a signed-in person', async () => {
    const w = await signedIn();
    expect(await create(w, null as never)).toMatchObject({ status: 401 });
    expect((await w.http(null, 'GET', '/v1/me/projects')).status).toBe(401);
    expect((await w.http(ANA, 'GET', '/v1/projects')).status).toBe(405);
  });
});

describe('finishing creation', () => {
  function reserve(w: ReturnType<typeof world>, who = ANA) {
    const request = requestId();
    const reserved = w.dir.core.reserveProject({
      epoch: 1,
      user_id: who.user_id,
      request_id: request,
      payload: BODY,
    });
    if (!reserved.ok) throw new Error(reserved.code);
    return { id: reserved.project_id, request };
  }
  const finish = (
    w: ReturnType<typeof world>,
    id: string,
    answer: Parameters<typeof w.dir.core.finishCreation>[0]['answer'],
  ) => w.dir.core.finishCreation({ epoch: 1, project_id: id, answer });

  it('exists with this creator and request ID counts as success, and any other is refused', async () => {
    const w = await signedIn();
    const mine = reserve(w);
    expect(finish(w, mine.id, { kind: 'exists', created_by: ANA.user_id, request_id: mine.request })).toEqual(
      {
        ok: true,
        state: 'active',
      },
    );
    const theirs = reserve(w);
    expect(
      finish(w, theirs.id, { kind: 'exists', created_by: BEN.user_id, request_id: theirs.request }),
    ).toEqual({
      ok: false,
      code: 'project_closed',
    });
    expect(
      finish(w, theirs.id, { kind: 'exists', created_by: ANA.user_id, request_id: requestId() }),
    ).toEqual({
      ok: false,
      code: 'project_closed',
    });
    expect(finish(w, theirs.id, { kind: 'exists', created_by: ANA.user_id, request_id: null })).toEqual({
      ok: false,
      code: 'project_closed',
    });
    expect(rows(w).find((r) => r.project_id === theirs.id)?.state).toBe('creating');
  });

  it('exists after created_by was cleared is still checked against request_key', async () => {
    const w = await signedIn();
    const r = reserve(w);
    w.dir.storage.db.prepare('UPDATE projects SET created_by = NULL WHERE project_id = ?').run(r.id);
    expect(finish(w, r.id, { kind: 'exists', created_by: BEN.user_id, request_id: r.request })).toMatchObject(
      { ok: false },
    );
    expect(finish(w, r.id, { kind: 'exists', created_by: ANA.user_id, request_id: r.request })).toEqual({
      ok: true,
      state: 'active',
    });
    const key = w.dir.storage.db.prepare('SELECT request_key FROM projects WHERE project_id = ?').get(r.id);
    expect(key).toEqual({ request_key: canonicalPayloadHash([ANA.user_id, r.request]) });
  });

  it('a creation that stops before marking active and whose project is then deleted stays deleted', async () => {
    const w = await signedIn();
    const r = reserve(w);
    expect(finish(w, r.id, { kind: 'deleted' })).toEqual({ ok: true, state: 'deleted' });
    expect(finish(w, r.id, { kind: 'created' })).toEqual({ ok: true, state: 'deleted' });
    expect(finish(w, r.id, { kind: 'exists', created_by: ANA.user_id, request_id: r.request })).toEqual({
      ok: true,
      state: 'deleted',
    });
  });

  it.each(['disabled', 'deleted'])(
    'marking active after the project was %s changes nothing',
    async (state) => {
      const w = await signedIn();
      const r = reserve(w);
      setState(w, r.id, state);
      expect(finish(w, r.id, { kind: 'created' })).toEqual({ ok: true, state });
    },
  );

  it('the alarm finishes a creating project using the row\u2019s own request ID and payload', async () => {
    const w = await signedIn();
    const r = reserve(w);
    const seen: unknown[] = [];
    const init = async (job: Parameters<Parameters<typeof finishCreations>[1]>[0]) => {
      seen.push(job);
      return w.project(job.project_id).core.init({
        project_id: job.project_id,
        created_by: job.created_by,
        request_id: job.request_id,
        ...job.payload,
      });
    };
    const log = createLogger(() => undefined);
    // Not yet: a creation is given an hour.
    await finishCreations(w.dir.core, init, log);
    expect(seen).toEqual([]);
    expect(w.dir.alarms.at(-1)).toBe(w.T0 + CREATION_FINISH_AFTER_MS);
    w.time.advance(CREATION_FINISH_AFTER_MS);
    await finishCreations(w.dir.core, init, log);
    expect(seen).toEqual([
      { project_id: r.id, created_by: ANA.user_id, request_id: r.request, payload: BODY },
    ]);
    expect(rows(w)).toMatchObject([{ project_id: r.id, state: 'active' }]);
    expect(w.project(r.id).core.summary(ANA)).toMatchObject({
      ok: true,
      value: { name: 'Checkout', role: 'admin' },
    });
    // The payload is dropped once it is no longer needed.
    expect(w.dir.storage.db.prepare('SELECT creation_payload FROM projects').get()).toEqual({
      creation_payload: null,
    });
  });

  it('a failed alarm attempt is retried later', async () => {
    const w = await signedIn();
    const r = reserve(w);
    w.time.advance(CREATION_FINISH_AFTER_MS);
    const lines: string[] = [];
    const log = createLogger((_level, line) => void lines.push(line));
    await finishCreations(w.dir.core, () => Promise.reject(new Error('down')), log);
    expect(rows(w)).toMatchObject([{ state: 'creating' }]);
    expect(lines.join('\n')).toContain('directory.creation_unfinished');
    w.time.advance(CREATION_RETRY_MS);
    await finishCreations(
      w.dir.core,
      async (job) =>
        w.project(job.project_id).core.init({ ...job, ...job.payload, payload: undefined } as never),
      log,
    );
    expect(rows(w)).toMatchObject([{ project_id: r.id, state: 'active' }]);
  });

  it('an unknown project ID creates nothing', async () => {
    const w = await signedIn();
    const unknown = formatId('project', 'nosuchproj01');
    expect(finish(w, unknown, { kind: 'created' })).toEqual({ ok: false, code: 'invalid_input' });
    expect(rows(w)).toEqual([]);
    expect(
      w.dir.core.applyIndexUpdates({
        project_id: unknown,
        updates: [{ user_id: BEN.user_id, membership_version: 1, listed: true }],
      }),
    ).toEqual({ ok: true });
    // The hint lists it, but the project answers not found and the list shows nothing of it.
    expect(await w.http(BEN, 'GET', '/v1/me/projects')).toEqual({ status: 200, body: { projects: [] } });
  });
});

describe('the project index is a hint', () => {
  it('an older index update is ignored', async () => {
    const w = await signedIn();
    const created = await create(w);
    const id = created.body.project_id as string;
    const apply = (membership_version: number, listed: boolean) =>
      w.dir.core.applyIndexUpdates({
        project_id: id,
        updates: [{ user_id: BEN.user_id, membership_version, listed }],
      });
    apply(3, false);
    apply(2, true);
    apply(3, true);
    expect(
      w.dir.storage.db
        .prepare('SELECT membership_version, listed FROM project_index WHERE user_id = ?')
        .all(BEN.user_id),
    ).toEqual([{ membership_version: 3, listed: 0 }]);
  });

  it('a stale index entry for a removed member grants no access and shows no name', async () => {
    const w = await signedIn();
    const created = await create(w);
    const p = w.projects.get(created.body.project_id as string)!;
    w.join(p, ANA, BEN, 'reader');
    w.deliver(p);
    expect((await w.http(BEN, 'GET', '/v1/me/projects')).body.projects).toHaveLength(1);
    expect(w.send(p, ANA, 'member.remove', { user_id: BEN.user_id, reason: 'x' })).toMatchObject({
      ok: true,
    });
    // The update fails, so the Directory still lists the project for Ben.
    w.deliver(p, true);
    expect(w.dir.core.listProjects({ epoch: 1, user_id: BEN.user_id })).toMatchObject({
      projects: [{ project_id: p.id }],
    });
    expect(await w.http(BEN, 'GET', '/v1/me/projects')).toEqual({ status: 200, body: { projects: [] } });
    const refused = { status: 403, body: { error: { code: 'not_a_member' } } };
    expect(await w.http(BEN, 'POST', `/v1/projects/${p.id}/command-windows`)).toMatchObject(refused);
    expect(await w.http(BEN, 'GET', `/v1/projects/${p.id}/snapshot`)).toMatchObject(refused);
    expect(await w.http(BEN, 'GET', `/v1/projects/${p.id}/events`)).toMatchObject(refused);
    expect(await w.http(BEN, 'GET', `/v1/projects/${p.id}/commands/${requestId()}`)).toMatchObject(refused);
    // Delivered later, the entry is unlisted.
    w.time.advance(60_000);
    w.deliver(p);
    expect(w.dir.core.listProjects({ epoch: 1, user_id: BEN.user_id })).toEqual({ ok: true, projects: [] });
  });

  it('an unreachable project is left out and the list says it is incomplete', async () => {
    const w = await signedIn();
    const a = await create(w);
    const b = await create(w, ANA, requestId(), { ...BODY, name: 'Billing' });
    w.down.add(b.body.project_id as string);
    expect(await w.http(ANA, 'GET', '/v1/me/projects')).toEqual({
      status: 200,
      body: { projects: [a.body], incomplete: true },
    });
  });
});

describe('invitation routes', () => {
  async function invited(role: 'reader' | 'contributor' = 'reader') {
    const w = await signedIn();
    const created = await create(w);
    const p = w.projects.get(created.body.project_id as string)!;
    return { w, p, token: w.invite(p, ANA, role) };
  }

  it('the command response that shows an invitation token is never cached', async () => {
    const w = await signedIn();
    const created = await create(w);
    const p = w.projects.get(created.body.project_id as string)!;
    const response = await handleRequest(
      new Request(`${WORKER}/v1/projects/${p.id}/commands`, {
        method: 'POST',
        headers: { 'x-test-user': ANA.user_id },
        body: w.command(p, ANA, 'invitation.create', { role: 'reader' }),
      }),
      w.router,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(((await response.json()) as { result: { token: string } }).result.token).toMatch(
      /^consort_invite_/,
    );
  });

  it('a preview shows only the project name, the role and the inviter, and changes nothing', async () => {
    const { w, p, token } = await invited();
    const preview = await w.http(BEN, 'POST', `/v1/projects/${p.id}/invitations/preview`, { token });
    expect(preview).toEqual({
      status: 200,
      body: { project_name: 'Checkout', role: 'reader', inviter: { user_id: ANA.user_id, login: 'ana' } },
    });
    expect(p.core.summary(BEN)).toMatchObject({ ok: false });
  });

  it('accepting through the Worker makes the person a member, listed once the index update arrives', async () => {
    const { w, p, token } = await invited('contributor');
    const request = requestId();
    const accepted = await w.http(BEN, 'POST', `/v1/projects/${p.id}/invitations/accept`, {
      request_id: request,
      token,
    });
    expect(accepted).toEqual({ status: 200, body: { project_id: p.id, role: 'contributor' } });
    expect(
      await w.http(BEN, 'POST', `/v1/projects/${p.id}/invitations/accept`, { request_id: request, token }),
    ).toEqual({
      status: 200,
      body: { project_id: p.id, role: 'contributor', replayed: true },
    });
    expect(
      await w.http(CAL, 'POST', `/v1/projects/${p.id}/invitations/accept`, {
        request_id: requestId(),
        token,
      }),
    ).toMatchObject({ status: 404, body: { error: { code: 'invitation_invalid' } } });
    w.deliver(p);
    expect(await w.http(BEN, 'GET', '/v1/me/projects')).toEqual({
      status: 200,
      body: { projects: [{ project_id: p.id, ...BODY, role: 'contributor' }] },
    });
  });

  it('a token for one project fails on another, and a malformed token is refused', async () => {
    const { w, token } = await invited();
    const other = await create(w, CAL);
    expect(
      await w.http(BEN, 'POST', `/v1/projects/${other.body.project_id}/invitations/accept`, {
        request_id: requestId(),
        token,
      }),
    ).toMatchObject({ status: 404, body: { error: { code: 'invitation_invalid' } } });
    expect(
      await w.http(BEN, 'POST', `/v1/projects/${other.body.project_id}/invitations/preview`, {
        token: 'consort_invite_short',
      }),
    ).toMatchObject({ status: 400, body: { error: { code: 'invalid_payload', field: 'body.token' } } });
  });
});
