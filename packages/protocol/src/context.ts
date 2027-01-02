// The context a run is given, and acknowledges (#25; rule H07; invariants 6 and 7):
//
//   GET /v1/projects/:id/runs/:runId/context   RunContextSchema
//
// Built from stored records when it is read, for the run's current context generation. It is
// bounded because an agreement is: its text and lists were limited when it was written. That text
// was written by people, so it goes into an agent's context through `frameRoomText` (rule H12).
import { z } from 'zod';

import { bundleDigest, contractVersions, versionNumber } from './commands/common.js';
import { idSchema } from './ids.js';
import { AgreementRevisionSchema } from './rooms.js';

export const RunContextSchema = z.strictObject({
  run_id: idSchema('run'),
  context_generation: versionNumber,
  package_id: idSchema('package'),
  /** The current revision. Its `contract_versions` are the package's pins. */
  agreement: AgreementRevisionSchema,
  /** The accepted version of each pinned contract, which the pin may lag (rule H02). */
  contract_targets: contractVersions,
  /**
   * Stands for the package, agreement and targets above. An acknowledgement names it, and is
   * refused once any of them changes.
   */
  bundle_digest: bundleDigest,
});
export type RunContext = z.infer<typeof RunContextSchema>;
