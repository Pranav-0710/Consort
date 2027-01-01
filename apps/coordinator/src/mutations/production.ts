// The registry the deployed coordinator uses: current membership as the authority for people
// (#20), paired credentials for evidence collectors (#21), adapters and their runs (#24), and the
// handlers of every issue that owns a record type. A command with no handler yet is refused.
import { ACK_HANDLERS } from '../commands/acks.js';
import { CHECKOUT_HANDLERS } from '../commands/checkouts.js';
import { CONNECTION_HANDLERS } from '../commands/connections.js';
import { CONTEXT_HANDLERS } from '../commands/context.js';
import { CREDENTIAL_HANDLERS } from '../commands/credentials.js';
import { DELIVERY_HANDLERS } from '../commands/delivery.js';
import { MEMBERSHIP_HANDLERS } from '../commands/membership.js';
import { PAIRING_HANDLERS } from '../commands/pairing.js';
import { ROOM_HANDLERS } from '../commands/rooms.js';
import { RUN_HANDLERS } from '../commands/runs.js';
import { MEMBERSHIP_AUTHORITY } from '../membership/store.js';
import { collectorStanding } from '../pairing/store.js';
import { adapterStanding, runStanding } from '../runs/store.js';

import { createRegistry, type AnyHandler, type AuthorityPort } from './registry.js';

/** Current standing for every kind of principal, read inside the transaction (rule H01). */
export const PROJECT_AUTHORITY: AuthorityPort = {
  resolve: (sql, principal, request) => {
    switch (principal.kind) {
      case 'human':
        return MEMBERSHIP_AUTHORITY.resolve(sql, principal, request);
      case 'adapter':
        return adapterStanding(sql, principal, request);
      case 'agent_run':
        return runStanding(sql, principal, request === 'window' ? undefined : request);
      case 'evidence_collector':
        return collectorStanding(sql, principal, request);
    }
  },
};

export const PRODUCTION_HANDLERS: readonly AnyHandler[] = [
  ...MEMBERSHIP_HANDLERS,
  ...ROOM_HANDLERS,
  ...PAIRING_HANDLERS,
  ...CREDENTIAL_HANDLERS,
  ...CONNECTION_HANDLERS,
  ...RUN_HANDLERS,
  ...CHECKOUT_HANDLERS,
  ...CONTEXT_HANDLERS,
  ...DELIVERY_HANDLERS,
  ...ACK_HANDLERS,
];

export const PRODUCTION_REGISTRY = createRegistry({
  authority: PROJECT_AUTHORITY,
  handlers: PRODUCTION_HANDLERS,
});
