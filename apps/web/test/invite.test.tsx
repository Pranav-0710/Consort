import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, useNavigate, type NavigateFunction } from 'react-router';

import { App } from '../src/App';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { peekReturnTo } from '../src/routes/auth/returnTo';
import { controlledSource, PROJECT_ID, renderAt, TOKEN } from './account';

const LINK = `/invite/${PROJECT_ID}#${TOKEN}`;

afterEach(() => {
  sessionStorage.clear();
});

describe('invitation page', () => {
  it('shows the project, inviter and role, and accepting opens the project', async () => {
    const user = userEvent.setup();
    const { source, account } = controlledSource();
    renderAt(source, LINK);

    expect(await screen.findByRole('heading', { level: 1, name: 'Join Checkout' })).toBeTruthy();
    expect(screen.getByText('Invited by').nextElementSibling?.textContent).toBe('alex');
    expect(screen.getByText('Your role').nextElementSibling?.textContent).toBe('Contributor');
    // The token is read from the fragment and sent only through the account, never in a path.
    expect(account.previewInvitation).toHaveBeenCalledWith(PROJECT_ID, TOKEN);

    await user.click(screen.getByRole('button', { name: 'Accept invitation' }));
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Checkout (walkthrough fixture)' }),
    ).toBeTruthy();
  });

  it('an expired, revoked or used link shows one state that names every cause', async () => {
    const { source, account } = controlledSource();
    account.previewInvitation.mockResolvedValue({ state: 'unusable' });
    renderAt(source, LINK);

    const notice = (await screen.findByText(/can’t be used/)).closest('[role="status"]') as HTMLElement;
    expect(notice.textContent).toMatch(/expired, been revoked or already been used/);
    expect(notice.textContent).toMatch(/Ask the person who invited you for a new link/);
    expect(screen.queryByRole('button', { name: 'Accept invitation' })).toBeNull();
  });

  it('a lost answer can be retried, with the same request ID every time', async () => {
    const user = userEvent.setup();
    const { source, account } = controlledSource();
    account.acceptInvitation.mockResolvedValueOnce({ state: 'unknown' });
    renderAt(source, LINK);

    await user.click(await screen.findByRole('button', { name: 'Accept invitation' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/can’t make you join twice/);
    await user.click(screen.getByRole('button', { name: 'Try accepting again' }));
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Checkout (walkthrough fixture)' }),
    ).toBeTruthy();

    const [first, second] = account.acceptInvitation.mock.calls;
    expect(first?.[2]).toMatch(/^req_/);
    expect(second?.[2]).toBe(first?.[2]);
  });

  it('declining sends nothing and says the link still works', async () => {
    const user = userEvent.setup();
    const { source, account } = controlledSource();
    renderAt(source, LINK);

    await user.click(await screen.findByRole('button', { name: 'Decline' }));
    expect(screen.getByRole('status').textContent).toMatch(/Nothing was recorded/);
    expect(account.acceptInvitation).not.toHaveBeenCalled();
  });

  it('an existing member is told nothing changed and pointed to the project', async () => {
    const user = userEvent.setup();
    const { source, account } = controlledSource();
    account.acceptInvitation.mockResolvedValue({ state: 'already_a_member' });
    renderAt(source, LINK);

    await user.click(await screen.findByRole('button', { name: 'Accept invitation' }));
    expect((await screen.findByRole('status')).textContent).toMatch(/already a member/);
    expect(screen.queryByRole('button', { name: 'Accept invitation' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Open the project' }).getAttribute('href')).toBe(
      `/projects/${PROJECT_ID}`,
    );
  });

  it('signed out, it asks for sign-in first and keeps the link for after it', async () => {
    const user = userEvent.setup();
    const { source, account } = controlledSource({ state: 'signed_out', expired: false });
    renderAt(source, LINK);

    expect(await screen.findByText(/Sign in with GitHub to see who invited you/)).toBeTruthy();
    expect(account.previewInvitation).not.toHaveBeenCalled();
    const link = screen.getByRole('link', { name: 'Sign in with GitHub' });
    // jsdom can't follow the link; clicking it saves where to come back to.
    link.addEventListener('click', (event) => event.preventDefault());
    await user.click(link);
    expect(peekReturnTo()).toBe(LINK);
  });

  it('another link opened in the same tab starts afresh, with its own request ID', async () => {
    const user = userEvent.setup();
    const { source, account } = controlledSource();
    account.acceptInvitation.mockResolvedValueOnce({ state: 'unusable' });
    let navigate: NavigateFunction | undefined;
    function Navigator() {
      navigate = useNavigate();
      return null;
    }
    render(
      <MemoryRouter initialEntries={[LINK]}>
        <Navigator />
        <App source={source} />
      </MemoryRouter>,
    );
    await user.click(await screen.findByRole('button', { name: 'Accept invitation' }));
    expect(await screen.findByText(/can’t be used/)).toBeTruthy();

    // Only the fragment changes, so the router keeps the same route mounted.
    const next = `consort_invite_${'B'.repeat(43)}`;
    act(() => void navigate?.(`/invite/${PROJECT_ID}#${next}`));
    await user.click(await screen.findByRole('button', { name: 'Accept invitation' }));
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Checkout (walkthrough fixture)' }),
    ).toBeTruthy();

    const [first, second] = account.acceptInvitation.mock.calls;
    expect(second?.[1]).toBe(next);
    expect(second?.[2]).toMatch(/^req_/);
    expect(second?.[2]).not.toBe(first?.[2]);
  });
});
