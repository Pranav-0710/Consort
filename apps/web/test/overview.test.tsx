import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { createCoordinatorSource } from '../src/data/coordinator';
import { once, type CreateInvitationAnswer, type DataSource } from '../src/data/source';
import type { FeatureSummary, ProjectOverview } from '../src/data/types';
import { createFixtureSource, walkthrough } from '../src/fixtures/walkthrough';
import { filterFeatures } from '../src/routes/overview/filter';
import { controlledSource, PROJECT_ID, renderAt, TOKEN } from './account';
import { BASE, fakeFetch, me, overviewBody, PROJECT, projectList, refuse, room } from './fake-fetch';
import { NOW, runStatus } from './support';

const VIEWER = walkthrough.overview.viewer;

function feature(patch: Partial<FeatureSummary>): FeatureSummary {
  return {
    feature_id: 'feat_testfeature0001',
    title: 'Test feature',
    goal: 'Test goal',
    people: [VIEWER],
    agents: [],
    last_report: {
      by: 'Alex’s Claude Code',
      text: 'Published the retry contract.',
      at: '2026-11-12T10:20:00Z',
    },
    open_obligations: 1,
    open_questions: 2,
    open_change_requests: 0,
    evidence: [],
    ...patch,
  };
}

/** The fixture, with this overview and this clock. */
function withOverview(value: ProjectOverview, now = () => NOW): DataSource {
  return controlledSource(undefined, {
    ...createFixtureSource(now),
    overview: (_id, listener) => once(() => Promise.resolve(value))(listener),
  }).source;
}

const overviewWith = (features: FeatureSummary[], role = VIEWER.role): ProjectOverview => ({
  ...walkthrough.overview,
  viewer: { ...VIEWER, role },
  attention: [],
  features,
});

describe('project overview', () => {
  it("a project the user is not a member of renders 'no access' and shows no project data", async () => {
    const coordinator = fakeFetch({
      'GET /v1/me': me(),
      'GET /v1/me/projects': projectList,
      [`GET /v1/projects/${PROJECT}/overview`]: refuse(403, 'not_a_member'),
    });
    const source = createCoordinatorSource({ baseUrl: BASE, fetch: coordinator.fetch });
    renderAt(source, `/projects/${PROJECT}`);

    const notice = (await screen.findByText('No access')).closest('[role="status"]');
    expect(notice?.textContent).toMatch(/not a current member/);
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
    expect(screen.queryByText('Checkout')).toBeNull();
    expect(screen.queryByText(/Active features/)).toBeNull();
    // Nothing else about the project is even read once its coordinator says no.
    expect(coordinator.paths()).not.toContain('GET /v1/me/projects');
  });

  it('overview never derives progress from presence or elapsed time', async () => {
    const online = runStatus();
    const offline = runStatus({
      connection: { state: 'disconnected', last_observed_at: '2026-11-12T10:29:50Z' },
    });
    const shown = async (status: typeof online, now: number) => {
      const view = renderAt(
        withOverview(
          overviewWith([
            feature({ agents: [{ run_id: status.run_id, agent: 'Alex’s Claude Code', status }] }),
          ]),
          () => now,
        ),
        `/projects/${PROJECT_ID}`,
      );
      await screen.findByRole('heading', { level: 3, name: 'Test feature' });
      const reported = screen.getByTestId('reported').textContent;
      const presence = screen.getByTestId('presence').textContent;
      view.unmount();
      return { reported, presence };
    };

    const live = await shown(online, NOW);
    const gone = await shown(offline, NOW);
    const monthLater = await shown(online, NOW + 30 * 24 * 60 * 60 * 1000);

    // Presence changes with the connection and the clock...
    expect(live.presence).toMatch(/Connected/);
    expect(gone.presence).not.toBe(live.presence);
    expect(monthLater.presence).not.toBe(live.presence);
    // ...and what was reported does not move at all.
    expect(gone.reported).toBe(live.reported);
    expect(monthLater.reported).toBe(live.reported);
    expect(live.reported).not.toMatch(/%|progress|on track|stalled|behind|idle|inactive|done|complete|ago/i);
  });

  it('the owned filter lists only features the viewer owns, and changes nothing else', async () => {
    const user = userEvent.setup();
    const mine = feature({ feature_id: 'feat_minefeature0001', title: 'Mine' });
    const theirs = feature({
      feature_id: 'feat_theirfeature001',
      title: 'Theirs',
      people: [{ user_id: 'usr_blairfrontend1', name: 'Blair' }],
    });
    const value = overviewWith([mine, theirs]);
    expect(filterFeatures(value.features, 'owned', VIEWER.user_id)).toEqual([mine]);

    renderAt(withOverview(value), `/projects/${PROJECT_ID}`);
    await screen.findByRole('heading', { level: 3, name: 'Theirs' });
    await user.click(screen.getByRole('radio', { name: 'Owned by me' }));
    expect(screen.queryByRole('heading', { level: 3, name: 'Theirs' })).toBeNull();
    expect(screen.getByRole('heading', { level: 3, name: 'Mine' })).toBeTruthy();
    // The viewer's role and the actions it allows are the same either way.
    expect(screen.getByRole('button', { name: 'Create invitation link' })).toBeTruthy();
    await user.click(screen.getByRole('radio', { name: 'All active features' }));
    expect(screen.getByRole('heading', { level: 3, name: 'Theirs' })).toBeTruthy();
  });

  it('an empty project suggests one shared feature and connecting the first agent', async () => {
    renderAt(withOverview(overviewWith([])), `/projects/${PROJECT_ID}`);
    const section = (await screen.findByRole('heading', { level: 2, name: 'Active features' })).closest(
      'section',
    );
    expect(section?.textContent).toMatch(/one meaningful shared feature, then connect the first agent/);
    expect(within(section as HTMLElement).getByRole('link', { name: 'Connect an agent' })).toBeTruthy();
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('admins can create an invitation link and copy it; nobody else is offered it', async () => {
    const user = userEvent.setup();
    const { source, account } = controlledSource(undefined, {
      ...createFixtureSource(() => NOW),
      overview: (_id, listener) => once(() => Promise.resolve(overviewWith([])))(listener),
    });
    account.inviteMember.mockReturnValue({
      send: () =>
        Promise.resolve({
          state: 'created',
          token: TOKEN,
          role: 'reader',
          expires_at: '2026-11-19T10:30:00Z',
        }),
    });
    renderAt(source, `/projects/${PROJECT_ID}`);

    await user.selectOptions(await screen.findByRole('combobox', { name: 'Role' }), 'reader');
    await user.click(screen.getByRole('button', { name: 'Create invitation link' }));
    const link = (await screen.findByRole('textbox', { name: 'Invitation link' })) as HTMLInputElement;
    expect(link.value).toBe(`${window.location.origin}/invite/${PROJECT_ID}#${TOKEN}`);
    expect(account.inviteMember).toHaveBeenCalledWith(PROJECT_ID, 'reader');
    await user.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(await navigator.clipboard.readText()).toBe(link.value);
    expect(screen.getByText('Copied.')).toBeTruthy();
  });

  it('contributors and readers see no invitation form', async () => {
    for (const role of ['contributor', 'reader'] as const) {
      const view = renderAt(withOverview(overviewWith([], role)), `/projects/${PROJECT_ID}`);
      await screen.findByRole('heading', { level: 2, name: 'Active features' });
      expect(screen.queryByRole('button', { name: 'Create invitation link' })).toBeNull();
      view.unmount();
    }
  });

  it('an invitation whose answer was lost is checked again, never created twice', async () => {
    const user = userEvent.setup();
    const { source, account } = controlledSource(undefined, {
      ...createFixtureSource(() => NOW),
      overview: (_id, listener) => once(() => Promise.resolve(overviewWith([])))(listener),
    });
    const answers = [
      { state: 'unknown' },
      { state: 'created', token: TOKEN, role: 'contributor', expires_at: '2026-11-19T10:30:00Z' },
    ] as const satisfies readonly CreateInvitationAnswer[];
    let sends = 0;
    account.inviteMember.mockReturnValue({
      send: () => Promise.resolve(sends++ === 0 ? answers[0] : answers[1]),
    });
    renderAt(source, `/projects/${PROJECT_ID}`);

    await user.click(await screen.findByRole('button', { name: 'Create invitation link' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/isn’t known yet/);
    expect(
      (screen.getByRole('button', { name: 'Create invitation link' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByRole('textbox', { name: 'Invitation link' })).toBeTruthy();
    expect(account.inviteMember).toHaveBeenCalledTimes(1);
    expect(sends).toBe(2);
  });

  it('with live data, needs-your-attention says it is not available yet rather than that nothing is open', async () => {
    const coordinator = fakeFetch({
      'GET /v1/me': me(),
      'GET /v1/me/projects': projectList,
      [`GET /v1/projects/${PROJECT}/overview`]: overviewBody([room]),
    });
    renderAt(createCoordinatorSource({ baseUrl: BASE, fetch: coordinator.fetch }), `/projects/${PROJECT}`);
    expect(await screen.findByRole('heading', { level: 1, name: 'Checkout' })).toBeTruthy();
    const attention = screen.getByRole('region', { name: 'Needs your attention' });
    expect(attention.textContent).toMatch(/isn’t available yet/);
    expect(attention.textContent).not.toMatch(/Nothing needs you/);
  });
});
