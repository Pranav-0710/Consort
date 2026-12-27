import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { App } from '../src/App';
import { once, unavailableSource, type DataSource, type Listener } from '../src/data/source';
import type { FeatureRoom, PackageView } from '../src/data/types';
import { createFixtureSource, walkthrough, WALKTHROUGH_AS_OF } from '../src/fixtures/walkthrough';

const AT_WALKTHROUGH = Date.parse(WALKTHROUGH_AS_OF);
const ROOM = '/features/feat_retrysafecheckout';

function renderApp(source: DataSource, path = '/') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App source={source} />
    </MemoryRouter>,
  );
}

/** A fixture source whose feature room is whatever the test pushes. */
function pushedRoom(): { source: DataSource; push: Listener<FeatureRoom | null> } {
  let listener: Listener<FeatureRoom | null> = () => undefined;
  const source: DataSource = {
    ...createFixtureSource(() => AT_WALKTHROUGH),
    featureRoom: (_id, l) => {
      listener = l;
      return () => undefined;
    },
  };
  return { source, push: (snapshot) => act(() => listener(snapshot)) };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('web shell', () => {
  it('shows the deployed commit in the footer of every screen', async () => {
    vi.stubEnv('VITE_DEPLOYMENT_ID', 'dbf7d4b2f4aa620950ba55bdbc5ce4361853bf67');
    for (const path of ['/', ROOM, '/connection', '/no-such-page']) {
      const { unmount } = renderApp(createFixtureSource(), path);
      await screen.findByRole('heading', { level: 1 });
      expect(screen.getByRole('contentinfo').textContent, path).toBe('Version dbf7d4b2f4aa');
      unmount();
    }
  });

  it.each([undefined, '', 'main'])('says a build is local when its deployment ID is %j', (id) => {
    vi.stubEnv('VITE_DEPLOYMENT_ID', id);
    renderApp(unavailableSource);
    expect(screen.getByRole('contentinfo').textContent).toBe('Local build');
  });

  it('reaches all three screens through the main navigation and room links', async () => {
    const user = userEvent.setup();
    renderApp(createFixtureSource());
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(nav).toBeTruthy();

    expect(await screen.findByRole('heading', { level: 1, name: 'Your projects' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Your projects' }).getAttribute('aria-current')).toBe('page');

    await user.click(screen.getByRole('link', { name: 'Checkout (walkthrough fixture)' }));
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Checkout (walkthrough fixture)' }),
    ).toBeTruthy();

    await user.click(screen.getByRole('link', { name: 'Retry-safe checkout' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Retry-safe checkout' })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('main'));

    await user.click(screen.getByRole('link', { name: 'Connection and setup' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Connection and setup' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Connection and setup' }).getAttribute('aria-current')).toBe(
      'page',
    );
    expect(document.title).toBe('Connection and setup · Consort');
  });

  it('offers a skip link to the main content', () => {
    renderApp(createFixtureSource());
    expect(screen.getByRole('link', { name: 'Skip to content' }).getAttribute('href')).toBe('#main');
    expect(screen.getByRole('main').id).toBe('main');
  });

  it('labels fixture data as not live', () => {
    renderApp(createFixtureSource());
    expect(screen.getByRole('note').textContent).toMatch(/fixture data/i);
  });

  it('without a coordinator, screens say so instead of showing empty data', async () => {
    renderApp(unavailableSource, ROOM);
    expect(await screen.findByRole('button', { name: 'Coordinator not connected' })).toBeTruthy();
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('the disconnected walkthrough run shows its last state, not a current acknowledgement', async () => {
    renderApp(createFixtureSource(), ROOM);
    const blair = await screen.findByRole('table', { name: /Blair’s Claude Code/ });
    expect(blair.textContent).toContain('Disconnected');
    expect(blair.textContent).toContain('Acknowledged before disconnecting');
    expect(blair.textContent).not.toContain('Current task acknowledged');
    expect(blair.textContent).toContain('Replacement available; older handoff still selected');
    expect(blair.textContent).toContain('Checked against an older revision');
  });

  it('a live acknowledgement turns into "Disconnected" once its observation expires, with no new data', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderApp(createFixtureSource(), ROOM);
    const alex = await screen.findByRole('table', { name: /Alex’s Claude Code/ });
    expect(alex.textContent).toContain('Current task acknowledged');

    // Alex's observation expires 100 seconds after the walkthrough moment.
    await act(() => vi.advanceTimersByTimeAsync(101_000));
    expect(alex.textContent).not.toContain('Current task acknowledged');
    expect(alex.textContent).toContain('Disconnected');
    expect(alex.textContent).toContain('Acknowledged before disconnecting');
  });

  it('renders participant text as text, never as markup', async () => {
    const hostile = '<img src=x onerror="alert(1)">';
    const room = walkthrough.room;
    const source: DataSource = {
      ...createFixtureSource(),
      featureRoom: (_id, listener) =>
        once(() => Promise.resolve({ ...room, questions: [{ ...room.questions[0]!, text: hostile }] }))(
          listener,
        ),
    };
    renderApp(source, ROOM);
    expect(await screen.findByText(hostile)).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
  });

  it('a stale room is shown under a notice; removed access clears it', async () => {
    const { source, push } = pushedRoom();
    renderApp(source, ROOM);

    push({ state: 'stale', value: walkthrough.room, reason: 'gap' });
    expect(await screen.findByRole('heading', { level: 1, name: 'Retry-safe checkout' })).toBeTruthy();
    const notice = screen.getByText(/Some updates were missed and are being fetched/).closest('.notice');
    expect(notice?.textContent).toContain('Not current');

    push({ state: 'ready', value: walkthrough.room });
    expect(screen.queryByText(/Some updates were missed and are being fetched/)).toBeNull();

    // H06: nothing from the project stays on screen once access is removed.
    push({ state: 'access_removed' });
    expect(screen.getByRole('button', { name: 'You no longer have access' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Retry-safe checkout' })).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    expect(document.body.textContent).not.toContain('Is it safe to retry');
  });

  it('a run status the protocol rejects is reported, never rendered', async () => {
    const { source, push } = pushedRoom();
    renderApp(source, ROOM);
    const [backend, frontend] = walkthrough.room.packages;
    if (!backend?.run || !frontend) throw new Error('fixture packages missing');
    const broken = {
      ...walkthrough.room,
      packages: [
        {
          ...backend,
          run: { ...backend.run, status: { ...backend.run.status, transport: { state: 'live' } } },
        },
        frontend,
      ],
    } as unknown as FeatureRoom;
    push({ state: 'ready', value: broken });
    expect(await screen.findByRole('button', { name: 'Could not load' })).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('a package with no run still shows that its owner has a decision to make', async () => {
    const { source, push } = pushedRoom();
    renderApp(source, ROOM);
    const [backend, frontend] = walkthrough.room.packages;
    if (!backend || !frontend) throw new Error('fixture packages missing');
    const offline: PackageView = { ...frontend, open_obligations: 1 };
    delete (offline as { run?: unknown }).run;
    push({
      state: 'ready',
      value: { ...walkthrough.room, packages: [backend, offline] },
    });

    const card = (await screen.findByRole('heading', { name: /Checkout frontend/ })).closest('article');
    if (card === null) throw new Error('package card missing');
    expect(within(card).getByRole('button', { name: 'Decision needed' })).toBeTruthy();
    expect(within(card).getByRole('button', { name: 'Not connected' })).toBeTruthy();
  });

  it('a connection that needs attention shows the observed problem', async () => {
    const panel = walkthrough.connections;
    const [first, second] = panel.connections;
    if (!first || !second) throw new Error('fixture connections missing');
    const reason = 'Adapter 0.0.0 is older than this coordinator accepts; update the adapter.';
    const source: DataSource = {
      ...createFixtureSource(() => AT_WALKTHROUGH),
      connections: once(() =>
        Promise.resolve({
          ...panel,
          connections: [
            {
              ...first,
              status: {
                ...first.status,
                connection: { state: 'needs_attention', reason, last_observed_at: '2026-11-12T10:15:00Z' },
              },
            },
            second,
          ],
        }),
      ),
    };
    renderApp(source, '/connection');
    expect(await screen.findByText(reason)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Connection needs attention' })).toBeTruthy();
    // Disconnected and needs-attention runs show when they were last observed.
    expect(screen.getAllByText('Last observed')).toHaveLength(2);
  });

  it('one screen failing to render leaves the shell usable', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { source, push } = pushedRoom();
    renderApp(source, ROOM);
    const broken = new Proxy(walkthrough.room, {
      get(target, key, receiver) {
        if (key === 'criteria') throw new Error('render failure');
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    push({ state: 'ready', value: broken });
    expect(await screen.findByRole('button', { name: 'Could not load' })).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeTruthy();
    error.mockRestore();
  });
});
