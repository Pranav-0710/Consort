// A data source whose session and account answers each test controls.
import { act, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { vi } from 'vitest';

import { App } from '../src/App';
import type { Account, DataSource, Session } from '../src/data/source';
import { createFixtureSource } from '../src/fixtures/walkthrough';

export const PROJECT_ID = 'prj_checkoutdemo01';
export const TOKEN = `consort_invite_${'A'.repeat(43)}`;
export const SIGN_IN_URL = 'https://api.consort.test/auth/github/start';
export const ALEX = { user_id: 'usr_alexbackend01', login: 'alex' };

export const signedIn: Session = {
  state: 'signed_in',
  user: ALEX,
  expires_at: '2026-11-19T10:30:00Z',
};

export interface Controlled {
  readonly source: DataSource;
  readonly account: Account & {
    signOut: ReturnType<typeof vi.fn<Account['signOut']>>;
    previewInvitation: ReturnType<typeof vi.fn<Account['previewInvitation']>>;
    acceptInvitation: ReturnType<typeof vi.fn<Account['acceptInvitation']>>;
    inviteMember: ReturnType<typeof vi.fn<Account['inviteMember']>>;
  };
  /** Replaces the session, as the coordinator source does when it changes. */
  setSession(session: Session): void;
}

/** The walkthrough fixture, with a session and account answers the test sets. */
export function controlledSource(initial: Session = signedIn, base = createFixtureSource()): Controlled {
  let session = initial;
  const listeners = new Set<(session: Session) => void>();
  const account = {
    session: (listener: (session: Session) => void) => {
      listeners.add(listener);
      listener(session);
      return () => {
        listeners.delete(listener);
      };
    },
    signInUrl: SIGN_IN_URL,
    signOut: vi.fn<Account['signOut']>(() => Promise.resolve(true)),
    previewInvitation: vi.fn<Account['previewInvitation']>(() =>
      Promise.resolve({
        state: 'ready',
        preview: {
          project_name: 'Checkout',
          role: 'contributor',
          inviter: { user_id: ALEX.user_id, login: 'alex' },
        },
      }),
    ),
    acceptInvitation: vi.fn<Account['acceptInvitation']>(() =>
      Promise.resolve({ state: 'accepted', project_id: PROJECT_ID, role: 'contributor' }),
    ),
    inviteMember: vi.fn<Account['inviteMember']>(() => ({
      send: () => Promise.resolve({ state: 'refused', message: 'Not set by this test.' }),
    })),
  };
  const setSession = (next: Session) => {
    session = next;
    act(() => {
      for (const listener of [...listeners]) listener(next);
    });
  };
  return { source: { ...base, account }, account, setSession };
}

export function renderAt(source: DataSource, path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App source={source} />
    </MemoryRouter>,
  );
}
