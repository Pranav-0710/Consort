import { useEffect, useState } from 'react';

import { useDataSource } from '../../data/context';
import type { Session } from '../../data/source';

/** The session, following every change the source reports. */
export function useSession(): Session {
  const { account } = useDataSource();
  const [session, setSession] = useState<Session>({ state: 'loading' });
  useEffect(() => account.session(setSession), [account]);
  return session;
}
