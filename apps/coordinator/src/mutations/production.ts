// The registry the deployed coordinator uses: current membership as the authority (#20), and
// the handlers of every issue that owns a record type. A command with no handler yet is refused.
import { MEMBERSHIP_HANDLERS } from '../commands/membership.js';
import { ROOM_HANDLERS } from '../commands/rooms.js';
import { MEMBERSHIP_AUTHORITY } from '../membership/store.js';

import { createRegistry } from './registry.js';

export const PRODUCTION_REGISTRY = createRegistry({
  authority: MEMBERSHIP_AUTHORITY,
  handlers: [...MEMBERSHIP_HANDLERS, ...ROOM_HANDLERS],
});
