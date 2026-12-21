// The registry the deployed coordinator uses: current membership as the authority for people
// (#20), paired credentials for evidence collectors (#21), and the handlers of every issue that
// owns a record type. A command with no handler yet is refused. Agent runs stay refused until
// run binding (#24) gives them a verified run.
import { MEMBERSHIP_HANDLERS } from '../commands/membership.js';
import { PAIRING_HANDLERS } from '../commands/pairing.js';
import { ROOM_HANDLERS } from '../commands/rooms.js';
import { MEMBERSHIP_AUTHORITY } from '../membership/store.js';
import { collectorStanding } from '../pairing/store.js';

import { createRegistry, type AnyHandler, type AuthorityPort } from './registry.js';

/** Current standing for every kind of principal, read inside the transaction (rule H01). */
export const PROJECT_AUTHORITY: AuthorityPort = {
  resolve: (sql, principal, command) =>
    principal.kind === 'evidence_collector'
      ? collectorStanding(sql, principal, command)
      : MEMBERSHIP_AUTHORITY.resolve(sql, principal, command),
};

export const PRODUCTION_HANDLERS: readonly AnyHandler[] = [
  ...MEMBERSHIP_HANDLERS,
  ...ROOM_HANDLERS,
  ...PAIRING_HANDLERS,
];

export const PRODUCTION_REGISTRY = createRegistry({
  authority: PROJECT_AUTHORITY,
  handlers: PRODUCTION_HANDLERS,
});
