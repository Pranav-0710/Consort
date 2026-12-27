import { afterEach, describe, expect, it, vi } from 'vitest';

import { WEB_CLIENT_HEADER } from '@consort/client';

import { createCoordinatorSource } from '../src/data/coordinator';
import type { Session, Snapshot } from '../src/data/source';
import type { ProjectOverview } from '../src/data/types';
import {
  BASE,
  fakeFetch,
  me,
  OTHER,
  overviewBody,
  PROJECT,
  projectList,
  refuse,
  room,
  USER,
} from './fake-fetch';

const TOKEN = `consort_invite_${'A'.repeat(43)}`;
const REQUEST = `req_${'R'.repeat(26)}`;

function sessions(source: ReturnType<typeof createCoordinatorSource>) {
  const seen: Session[] = [];
  source.account.session((s) => seen.push(s));
  return seen;
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

function readOverview(source: ReturnType<typeof createCoordinatorSource>, projectId = PROJECT) {
  return new Promise<Snapshot<ProjectOverview>>((resolve) => {
    source.overview(projectId, (snapshot) => snapshot.state !== 'loading' && resolve(snapshot));
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('live coordinator source', () => {
  it('no session at load is signed out; a 401 later ends the session as expired', async () => {
    const signedOut = createCoordinatorSource({
      baseUrl: BASE,
      fetch: fakeFetch({ 'GET /v1/me': refuse(401, 'unauthenticated') }).fetch,
    });
    const first = sessions(signedOut);
    await settled();
    expect(first.at(-1)).toEqual({ state: 'signed_out', expired: false });

    const ended = createCoordinatorSource({
      baseUrl: BASE,
      fetch: fakeFetch({ 'GET /v1/me': me(), 'GET /v1/me/projects': refuse(401, 'unauthenticated') }).fetch,
    });
    const seen = sessions(ended);
    await settled();
    expect(seen.at(-1)?.state).toBe('signed_in');
    ended.projects(() => undefined);
    await settled();
    expect(seen.at(-1)).toEqual({ state: 'signed_out', expired: true });
  });

  it('a session ends by itself when it expires, since sessions are never extended', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    vi.setSystemTime(Date.parse('2026-12-01T00:00:00Z'));
    const source = createCoordinatorSource({
      baseUrl: BASE,
      fetch: fakeFetch({ 'GET /v1/me': me('2026-12-01T01:00:00Z') }).fetch,
    });
    const seen = sessions(source);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.at(-1)?.state).toBe('signed_in');
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(seen.at(-1)).toEqual({ state: 'signed_out', expired: true });
  });

  it('a session already past its expiry by this clock is reported as ended, not signed in', async () => {
    const source = createCoordinatorSource({
      baseUrl: BASE,
      now: () => Date.parse('2026-12-02T00:00:00Z'),
      fetch: fakeFetch({ 'GET /v1/me': me('2026-12-01T00:00:00Z') }).fetch,
    });
    const seen = sessions(source);
    await settled();
    expect(seen.at(-1)).toEqual({ state: 'signed_out', expired: true });
    expect(seen.some((s) => s.state === 'signed_in')).toBe(false);
  });

  it('signing out is confirmed only by the coordinator, and carries the web-client header', async () => {
    const coordinator = fakeFetch({ 'GET /v1/me': me(), 'POST /auth/logout': { status: 204 } });
    const source = createCoordinatorSource({ baseUrl: BASE, fetch: coordinator.fetch });
    const seen = sessions(source);
    await settled();
    expect(await source.account.signOut()).toBe(true);
    expect(seen.at(-1)).toEqual({ state: 'signed_out', expired: false });
    expect(coordinator.sent.at(-1)?.headers[WEB_CLIENT_HEADER]).toBe('web');

    const down = createCoordinatorSource({
      baseUrl: BASE,
      fetch: fakeFetch({ 'GET /v1/me': me(), 'POST /auth/logout': 'network' }).fetch,
    });
    const still = sessions(down);
    await settled();
    expect(await down.account.signOut()).toBe(false);
    expect(still.at(-1)?.state).toBe('signed_in');
  });

  it('the invitation token goes in the request body, never in a URL', async () => {
    const coordinator = fakeFetch({
      [`POST /v1/projects/${PROJECT}/invitations/preview`]: {
        status: 200,
        body: {
          project_name: 'Checkout',
          role: 'contributor',
          inviter: { user_id: USER.user_id, login: 'alex' },
        },
      },
      [`POST /v1/projects/${PROJECT}/invitations/accept`]: {
        status: 200,
        body: { project_id: PROJECT, role: 'contributor' },
      },
    });
    const source = createCoordinatorSource({ baseUrl: BASE, fetch: coordinator.fetch });
    expect((await source.account.previewInvitation(PROJECT, TOKEN)).state).toBe('ready');
    expect(await source.account.acceptInvitation(PROJECT, TOKEN, REQUEST)).toEqual({
      state: 'accepted',
      project_id: PROJECT,
      role: 'contributor',
    });
    for (const sent of coordinator.sent) expect(sent.path).not.toContain(TOKEN);
    expect(coordinator.sent.map((s) => s.body)).toEqual([
      { token: TOKEN },
      { request_id: REQUEST, token: TOKEN },
    ]);
  });

  it('every refused link reads as one unusable state, and a malformed one is never sent', async () => {
    const coordinator = fakeFetch({
      [`POST /v1/projects/${PROJECT}/invitations/preview`]: refuse(403, 'invitation_invalid'),
      [`POST /v1/projects/${PROJECT}/invitations/accept`]: refuse(404, 'project_not_found'),
    });
    const source = createCoordinatorSource({ baseUrl: BASE, fetch: coordinator.fetch });
    expect(await source.account.previewInvitation(PROJECT, TOKEN)).toEqual({ state: 'unusable' });
    expect(await source.account.acceptInvitation(PROJECT, TOKEN, REQUEST)).toEqual({ state: 'unusable' });
    expect(await source.account.previewInvitation(PROJECT, 'not-a-token')).toEqual({ state: 'unusable' });
    expect(await source.account.previewInvitation('../me', TOKEN)).toEqual({ state: 'unusable' });
    expect(coordinator.sent).toHaveLength(2);
  });

  it('an accept whose answer is lost is unknown, not refused', async () => {
    for (const answer of ['network', refuse(500, 'outcome_unknown'), { status: 502 }] as const) {
      const source = createCoordinatorSource({
        baseUrl: BASE,
        fetch: fakeFetch({ [`POST /v1/projects/${PROJECT}/invitations/accept`]: answer }).fetch,
      });
      expect(await source.account.acceptInvitation(PROJECT, TOKEN, REQUEST)).toEqual({ state: 'unknown' });
    }
  });

  it('the overview names only the viewer and invents no report text, agent status or evidence', async () => {
    const source = createCoordinatorSource({
      baseUrl: BASE,
      fetch: fakeFetch({
        'GET /v1/me': me(),
        'GET /v1/me/projects': projectList,
        [`GET /v1/projects/${PROJECT}/overview`]: overviewBody([room]),
      }).fetch,
    });
    sessions(source);
    await settled();
    const snapshot = await readOverview(source);
    if (snapshot.state !== 'ready') throw new Error(`expected ready, got ${snapshot.state}`);
    const [summary] = snapshot.value.features;
    expect(snapshot.value.project).toEqual({ project_id: PROJECT, name: 'Checkout' });
    expect(snapshot.value.viewer.role).toBe('admin');
    expect(summary?.people.map((p) => p.name)).toEqual(['alex (you)', `Member ${OTHER.slice(0, 12)}…`]);
    expect(summary?.agents).toEqual([{ run_id: 'run_alexrun000001', agent: 'Agent run_alexrun000001' }]);
    expect(summary?.last_report).toEqual({ at: room.last_report_at });
    expect(summary?.evidence).toEqual([]);
    expect([summary?.open_questions, summary?.open_change_requests, summary?.open_obligations]).toEqual([
      1, 0, 2,
    ]);
  });

  it('an overview this build cannot check is a failed read, never shown', async () => {
    const source = createCoordinatorSource({
      baseUrl: BASE,
      fetch: fakeFetch({
        'GET /v1/me': me(),
        'GET /v1/me/projects': projectList,
        [`GET /v1/projects/${PROJECT}/overview`]: overviewBody([{ ...room, progress_percent: 80 }]),
      }).fetch,
    });
    sessions(source);
    await settled();
    expect((await readOverview(source)).state).toBe('unavailable');
    expect((await readOverview(source, 'not-a-project')).state).toBe('no_access');
  });

  it('a project joined a moment ago is read again until the project list includes it', async () => {
    let listReads = 0;
    const coordinator = fakeFetch({
      'GET /v1/me': me(),
      'GET /v1/me/projects': () => (++listReads < 3 ? { status: 200, body: { projects: [] } } : projectList),
      [`GET /v1/projects/${PROJECT}/overview`]: overviewBody([room]),
    });
    const source = createCoordinatorSource({
      baseUrl: BASE,
      fetch: coordinator.fetch,
      listRetryMs: [1, 1, 1],
    });
    sessions(source);
    await settled();
    const snapshot = await readOverview(source);
    expect(snapshot).toMatchObject({ state: 'ready', value: { project: { name: 'Checkout' } } });
    expect(listReads).toBe(3);
  });

  it('a project the list never includes is unavailable once the reads run out, not no access', async () => {
    const coordinator = fakeFetch({
      'GET /v1/me': me(),
      'GET /v1/me/projects': { status: 200, body: { projects: [] } },
      [`GET /v1/projects/${PROJECT}/overview`]: overviewBody([room]),
    });
    const source = createCoordinatorSource({ baseUrl: BASE, fetch: coordinator.fetch, listRetryMs: [1, 1] });
    sessions(source);
    await settled();
    expect((await readOverview(source)).state).toBe('unavailable');
    expect(coordinator.paths().filter((p) => p === 'GET /v1/me/projects')).toHaveLength(3);
  });
});
