import { useState } from 'react';
import { useNavigate } from 'react-router';

import { ROUTES } from '../../app/routes';
import { useDataSource } from '../../data/context';
import { useSession } from './session';

/** Who is signed in, and signing out. Shows nothing until a person is signed in. */
export function AccountMenu() {
  const { account } = useDataSource();
  const session = useSession();
  const navigate = useNavigate();
  const [state, setState] = useState<'idle' | 'signing_out' | 'failed'>('idle');

  if (session.state !== 'signed_in') return null;
  // Without a coordinator there is no session to end, so there is nothing to offer.
  const canSignOut = account.signInUrl !== undefined;

  const signOut = async () => {
    setState('signing_out');
    if (await account.signOut()) {
      setState('idle');
      void navigate(ROUTES.signIn, { replace: true });
    } else {
      setState('failed');
    }
  };

  return (
    <div className="account">
      <p>
        Signed in as <strong>{session.user.login}</strong>
      </p>
      {canSignOut && (
        <button type="button" onClick={() => void signOut()} disabled={state === 'signing_out'}>
          Sign out
        </button>
      )}
      {state === 'failed' && (
        <p role="alert" className="muted">
          Not signed out: the coordinator did not confirm it. You are still signed in. Try again.
        </p>
      )}
    </div>
  );
}
