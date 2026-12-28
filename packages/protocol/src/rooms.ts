// Feature rooms, work packages and task agreements as the coordinator reads them out (#23):
//
//   GET /v1/projects/:id/rooms/:featureId   RoomViewSchema
//   GET /v1/projects/:id/overview           OverviewSchema
//
// Both are built from stored records at read time. A room never keeps its own copy of a
// package's scope: revising an agreement changes the room view without writing the room.
// Questions, decisions, handoffs and evidence are added by the issues that record them.
import { z } from 'zod';

import {
  bodyText,
  contractVersions,
  keyedText,
  reasonText,
  shortText,
  versionNumber,
} from './commands/common.js';
import { idSchema } from './ids.js';
import { RunStatusSchema } from './status.js';

const when = z.iso.datetime({ offset: true });
const count = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const revision = z.int().min(1).max(Number.MAX_SAFE_INTEGER);

/** One revision of a task agreement, exactly as stored. Revisions are never edited. */
export const AgreementRevisionSchema = z.strictObject({
  agreement_id: idSchema('agreement'),
  revision,
  goal: bodyText,
  requirements: z.array(keyedText),
  exclusions: z.array(reasonText),
  acceptance_criteria: z.array(keyedText),
  contract_versions: contractVersions,
  revised_by: idSchema('user'),
  revised_at: when,
});
export type AgreementRevision = z.infer<typeof AgreementRevisionSchema>;

export const PackageViewSchema = z.strictObject({
  package_id: idSchema('package'),
  title: shortText,
  owner_id: idSchema('user'),
  /** Raised by every ownership change (rule H03). */
  owner_version: versionNumber,
  /** The current revision. */
  agreement: AgreementRevisionSchema,
  /** The package's active run, with its separate status fields. Empty until #25 assembles them. */
  runs: z.array(RunStatusSchema),
});
export type PackageView = z.infer<typeof PackageViewSchema>;

/** `GET /v1/projects/:id/rooms/:featureId`. */
export const RoomViewSchema = z.strictObject({
  feature_id: idSchema('feature'),
  title: shortText,
  goal: bodyText,
  criteria: z.array(keyedText),
  responsible_owner_id: idSchema('user'),
  created_at: when,
  /**
   * The project's membership version when this was read. `agreement.revise` must name it with the
   * package's `agreement.revision` and `owner_version`, so an owner can revise from this view alone.
   */
  membership_policy_version: versionNumber,
  packages: z.array(PackageViewSchema),
});
export type RoomView = z.infer<typeof RoomViewSchema>;

/** Work still open in a room, by kind. Each count stays 0 until its issue records the work. */
export const UnresolvedCountsSchema = z.strictObject({
  /** Questions not yet answered, declined, cancelled or superseded (#34). */
  questions: count,
  /** Change requests awaiting their owner's decision (#43). */
  change_requests: count,
  /** Reconciliation obligations not yet settled by their package owner (#44). */
  reconciliations: count,
});

export const RoomSummarySchema = z.strictObject({
  feature_id: idSchema('feature'),
  title: shortText,
  goal: bodyText,
  responsible_owner_id: idSchema('user'),
  packages: z.array(
    z.strictObject({ package_id: idSchema('package'), title: shortText, owner_id: idSchema('user') }),
  ),
  /** Active runs on any of the room's packages, at most one each (#24). */
  participating_run_ids: z.array(idSchema('run')),
  /** When a run last published a plan or acknowledgement here. Null until #25 and #33 record one. */
  last_report_at: when.nullable(),
  unresolved: UnresolvedCountsSchema,
});
export type RoomSummary = z.infer<typeof RoomSummarySchema>;

/** `GET /v1/projects/:id/overview`: every room, newest first. Not paged yet (#58). */
export const OverviewSchema = z.strictObject({
  project_id: idSchema('project'),
  rooms: z.array(RoomSummarySchema),
});
export type Overview = z.infer<typeof OverviewSchema>;
