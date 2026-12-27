import { useEffect } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router';

import { ROUTES } from '../../app/routes';
import { ResourceView } from '../../components/Resource';
import { clearReturnTo, peekReturnTo, saveReturnTo } from './returnTo';
import { useSession } from './session';

/** What the sign-in page is told about why the person is there. */
export interface SignInState {
  readonly expired: boolean;
}

/**
 * Screens behind sign-in. Signed out, the person goes to sign-in and comes back here after it;
 * an ended session says so there. Signed in, a page saved before sign-in is opened once.
 */
export function RequireSession() {
  const session = useSession();
  const location = useLocation();
  const here = `${location.pathname}${location.search}${location.hash}`;

  switch (session.state) {
    case 'loading':
      return <ResourceView resource={{ state: 'loading' }}>{() => null}</ResourceView>;
    case 'unavailable':
      return <ResourceView resource={session}>{() => null}</ResourceView>;
    case 'signed_out': {
      saveReturnTo(here);
      const state: SignInState = { expired: session.expired };
      return <Navigate to={ROUTES.signIn} replace state={state} />;
    }
    case 'signed_in': {
      const saved = location.pathname === ROUTES.home ? peekReturnTo() : undefined;
      if (saved !== undefined && saved !== here) return <OpenSaved to={saved} />;
      return <Outlet />;
    }
  }
}

/**
 * Opens the page saved before sign-in. The path is only read while rendering and is removed in
 * an effect, so a render that runs twice (React's StrictMode in dev) still finds it.
 */
function OpenSaved({ to }: { readonly to: string }) {
  useEffect(() => clearReturnTo(), []);
  return <Navigate to={to} replace />;
}
