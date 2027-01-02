// The feature room as stored records (#23). Built at read time from the feature, its packages
// and each package's current agreement revision: the room keeps no copy of package scope, so a
// revised agreement shows up here without the room record being written. Nothing here calls a
// model or derives anything that is not stored.
import type { AgreementRevision, PackageView, RoomView } from '@consort/protocol';

import { first, type SqlPort } from '../db/sql.js';

import { runStatus } from './runStatus.js';

interface KeyedText {
  readonly id: string;
  readonly text: string;
}

interface RevisionRow {
  readonly agreement_id: string;
  readonly revision: number;
  readonly goal: string;
  readonly requirements: string;
  readonly exclusions: string;
  readonly acceptance_criteria: string;
  readonly contract_versions: string;
  readonly revised_by: string;
  readonly revised_at: string;
  readonly [column: string]: string | number | null;
}

/** An agreement's current revision: the version of its `agreement` record. */
export function currentRevision(sql: SqlPort, agreementId: string): number | undefined {
  return first(
    sql.exec<{ version: number }>(
      "SELECT version FROM records WHERE id = ? AND type = 'agreement'",
      agreementId,
    ),
  )?.version;
}

/** One stored revision, or undefined if the agreement never had it. */
export function agreementRevision(
  sql: SqlPort,
  agreementId: string,
  revision: number,
): AgreementRevision | undefined {
  const row = first(
    sql.exec<RevisionRow>(
      `SELECT agreement_id, revision, goal, requirements, exclusions, acceptance_criteria, contract_versions,
         revised_by, revised_at
       FROM agreement_revisions WHERE agreement_id = ? AND revision = ?`,
      agreementId,
      revision,
    ),
  );
  if (row === undefined) return undefined;
  return {
    agreement_id: row.agreement_id,
    revision: row.revision,
    goal: row.goal,
    requirements: JSON.parse(row.requirements) as KeyedText[],
    exclusions: JSON.parse(row.exclusions) as string[],
    acceptance_criteria: JSON.parse(row.acceptance_criteria) as KeyedText[],
    contract_versions: JSON.parse(row.contract_versions) as Record<string, number>,
    revised_by: row.revised_by,
    revised_at: row.revised_at,
  };
}

/** An agreement's current revision, which every agreement has from its package's creation. */
export function currentAgreement(sql: SqlPort, agreementId: string): AgreementRevision {
  const revision = currentRevision(sql, agreementId);
  const found = revision === undefined ? undefined : agreementRevision(sql, agreementId, revision);
  if (found === undefined) throw new Error(`agreement ${agreementId} has no current revision`);
  return found;
}

interface PackageRow {
  readonly package_id: string;
  readonly title: string;
  readonly owner_user_id: string;
  readonly owner_version: number;
  readonly agreement_id: string;
  readonly [column: string]: string | number | null;
}

/** A room's packages, oldest first. */
export function packagesOf(sql: SqlPort, featureId: string): PackageRow[] {
  return sql
    .exec<PackageRow>(
      `SELECT package_id, title, owner_user_id, owner_version, agreement_id FROM packages
       WHERE feature_id = ? ORDER BY created_at, package_id`,
      featureId,
    )
    .toArray();
}

/**
 * The room, or undefined when this project has no such feature. `membershipVersion` is the one the
 * reader's standing was resolved under, in the same transaction.
 */
export function roomView(
  sql: SqlPort,
  featureId: string,
  membershipVersion: number,
  now: Date,
): RoomView | undefined {
  const feature = first(
    sql.exec<{
      feature_id: string;
      title: string;
      goal: string;
      criteria: string;
      responsible_owner: string;
      created_at: string;
    }>(
      'SELECT feature_id, title, goal, criteria, responsible_owner, created_at FROM features WHERE feature_id = ?',
      featureId,
    ),
  );
  if (feature === undefined) return undefined;
  const packages: PackageView[] = packagesOf(sql, featureId).map((row) => ({
    package_id: row.package_id,
    title: row.title,
    owner_id: row.owner_user_id,
    owner_version: row.owner_version,
    agreement: currentAgreement(sql, row.agreement_id),
    runs: sql
      .exec<{ run_id: string }>(
        "SELECT run_id FROM runs WHERE package_id = ? AND state = 'active'",
        row.package_id,
      )
      .toArray()
      .flatMap(({ run_id }) => runStatus(sql, run_id, now) ?? []),
  }));
  return {
    feature_id: feature.feature_id,
    title: feature.title,
    goal: feature.goal,
    criteria: JSON.parse(feature.criteria) as KeyedText[],
    responsible_owner_id: feature.responsible_owner,
    created_at: feature.created_at,
    membership_policy_version: membershipVersion,
    packages,
  };
}
