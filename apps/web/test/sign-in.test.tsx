import { render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { MemoryRouter } from 'react-router';

import { App } from '../src/App';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { peekReturnTo } from '../src/routes/auth/returnTo';
import { controlledSource, PROJECT_ID, renderAt, SIGN_IN_URL, signedIn } from './account';

afterEach(() => {
  sessionStorage.clear();
});

describe('sign-in', () => {
  it('a signed-out person is sent to sign-in, and comes back to the page they asked for', async () => {
    const { source, setSession } = controlledSource({ state: 'signed_out', expired: false });
    renderAt(source, `/projects/${PROJECT_ID}`);

    expect(await screen.findByRole('heading', { level: 1, name: 'Sign in to Consort' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Sign in with GitHub' }).getAttribute('href')).toBe(SIGN_IN_URL);
    expect(screen.queryByText(/session ended/i)).toBeNull();
    expect(screen.queryByText('Checkout (walkthrough fixture)')).toBeNull();

    // GitHub sends the browser back to the root; the saved page opens from there.
    setSession(signedIn);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Checkout (walkthrough fixture)' }),
    ).toBeTruthy();
    expect(peekReturnTo()).toBeUndefined();
  });

  it('an expired session returns to sign-in and says the session ended', async () => {
    const { source, setSession } = controlledSource();
    renderAt(source, `/projects/${PROJECT_ID}`);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Checkout (walkthrough fixture)' }),
    ).toBeTruthy();

    setSession({ state: 'signed_out', expired: true });
    expect(await screen.findByRole('heading', { level: 1, name: 'Sign in to Consort' })).toBeTruthy();
    expect(screen.getByText(/Your session ended/)).toBeTruthy();
    expect(screen.queryByText('Checkout (walkthrough fixture)')).toBeNull();
    expect(peekReturnTo()).toBe(`/projects/${PROJECT_ID}`);
  });

  it('the header shows who is signed in, and signing out returns to sign-in', async () => {
    const user = userEvent.setup();
    const { source, account, setSession } = controlledSource();
    account.signOut.mockImplementation(() => {
      setSession({ state: 'signed_out', expired: false });
      return Promise.resolve(true);
    });
    renderAt(source, '/');

    expect(screen.getByText('alex').closest('p')?.textContent).toBe('Signed in as alex');
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Sign in to Consort' })).toBeTruthy();
    expect(screen.queryByText(/Your session ended/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
  });

  it('a sign-out the coordinator did not confirm says the person is still signed in', async () => {
    const user = userEvent.setup();
    const { source, account } = controlledSource();
    account.signOut.mockResolvedValue(false);
    renderAt(source, '/');

    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/You are still signed in/);
    expect(screen.getByText('alex')).toBeTruthy();
  });

  it('a saved page outside this app is never opened after sign-in', () => {
    sessionStorage.setItem('consort.return_to', '//evil.test/steal');
    expect(peekReturnTo()).toBeUndefined();
    sessionStorage.setItem('consort.return_to', 'https://evil.test/');
    expect(peekReturnTo()).toBeUndefined();
  });

  it('the page saved before sign-in still opens when React renders twice (StrictMode)', async () => {
    const { source, setSession } = controlledSource({ state: 'signed_out', expired: false });
    render(
      <StrictMode>
        <MemoryRouter initialEntries={[`/projects/${PROJECT_ID}`]}>
          <App source={source} />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(await screen.findByRole('heading', { level: 1, name: 'Sign in to Consort' })).toBeTruthy();
    setSession(signedIn);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Checkout (walkthrough fixture)' }),
    ).toBeTruthy();
    expect(peekReturnTo()).toBeUndefined();
  });
});
