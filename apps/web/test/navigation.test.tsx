import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';

import { App } from '../src/App';
import { unavailableSource, type DataSource } from '../src/data/source';
import { createFixtureSource } from '../src/fixtures/walkthrough';

function renderApp(source: DataSource, path = '/') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App source={source} />
    </MemoryRouter>,
  );
}

describe('web shell', () => {
  it('reaches all three screens through the main navigation and room links', async () => {
    const user = userEvent.setup();
    renderApp(createFixtureSource());
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(nav).toBeTruthy();

    expect(
      await screen.findByRole('heading', { level: 1, name: 'Checkout (walkthrough fixture)' }),
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Project overview' }).getAttribute('aria-current')).toBe('page');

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
    renderApp(unavailableSource, '/features/feat_retrysafecheckout');
    expect(await screen.findByRole('button', { name: 'Coordinator not connected' })).toBeTruthy();
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('the disconnected walkthrough run shows its last state, not a current acknowledgement', async () => {
    renderApp(createFixtureSource(), '/features/feat_retrysafecheckout');
    const blair = await screen.findByRole('table', { name: /Blair’s Claude Code/ });
    expect(blair.textContent).toContain('Disconnected');
    expect(blair.textContent).toContain('Acknowledged before disconnecting');
    expect(blair.textContent).not.toContain('Current task acknowledged');
    expect(blair.textContent).toContain('Replacement available; older handoff still selected');
    expect(blair.textContent).toContain('Checked against an older revision');
  });

  it('renders participant text as text, never as markup', async () => {
    const base = createFixtureSource();
    const room = await base.featureRoom('feat_retrysafecheckout');
    if (room === null) throw new Error('fixture room missing');
    const hostile = '<img src=x onerror="alert(1)">';
    const source: DataSource = {
      ...base,
      featureRoom: () => Promise.resolve({ ...room, questions: [{ ...room.questions[0]!, text: hostile }] }),
    };
    renderApp(source, '/features/feat_retrysafecheckout');
    expect(await screen.findByText(hostile)).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
  });
});
