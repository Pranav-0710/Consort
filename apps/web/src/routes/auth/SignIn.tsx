import { Navigate, useLocation } from 'react-router';

import { usePageTitle } from '../../app/Layout';
import { ROUTES } from '../../app/routes';
import { ResourceView } from '../../components/Resource';
import { useDataSource } from '../../data/context';
import type { SignInState } from './RequireSession';
import { useSession } from './session';

/** Sign in with GitHub. The coordinator runs the whole OAuth exchange; this page only links to it. */
export function SignInScreen() {
  usePageTitle('Sign in');
  const { account } = useDataSource();
  const session = useSession();
  const state = useLocation().state as Partial<SignInState> | null;

  if (session.state === 'signed_in') return <Navigate to={ROUTES.home} replace />;
  if (session.state === 'loading') return <ResourceView resource={session}>{() => null}</ResourceView>;

  const expired = state?.expired === true || (session.state === 'signed_out' && session.expired);
  return (
    <>
      <h1>Sign in to Consort</h1>
      {expired && (
        <p role="status" className="notice">
          Your session ended. Sign in again to continue where you were.
        </p>
      )}
      <p>Consort uses your GitHub account to know who you are. It never sees your GitHub password.</p>
      {account.signInUrl === undefined ? (
        <p className="muted">Sign-in isn’t available in this build: no coordinator is connected.</p>
      ) : (
        <p>
          <a className="button" href={account.signInUrl}>
            Sign in with GitHub
          </a>
        </p>
      )}
    </>
  );
}
