// Feature rooms, work packages and task agreements (#23), all through the single mutation path
// (rule H01). People only: the catalogue refuses agent runs and collectors before any of this
// runs (stress A05, AC04).
//
// An agreement is versioned by its `agreement` record: revision N is that record at version N,
// and every revision is a new row that is never edited. Only the package's current owner
// revises it, which is the owner accepting their own change; anyone else proposes a change
// request (#43). Requirement and criterion keys are stable and never reused: a key one revision
// drops is never issued or accepted again for that agreement.
import { protocolError, roleAtLeast } from '@consort/protocol';

import { first, type SqlPort } from '../db/sql.js';
import { activeMember } from '../membership/store.js';
import type { Principal } from '../mutations/principal.js';
import { defineHandler, type AnyHandler, type MutationContext } from '../mutations/registry.js';
import { currentAgreement, currentRevision } from '../read/room.js';

type Context =
  MutationContext<'feature.create'> | MutationContext<'package.create'> | MutationContext<'agreement.revise'>;

interface KeyedText {
  readonly id: string;
  readonly text: string;
}

type KeyKind = 'requirement' | 'criterion';

/** The prefix of keys the coordinator issues for items sent without one. */
const ISSUED_PREFIX: Record<KeyKind, string> = { requirement: 'R', criterion: 'AC' };

/** Issued keys are numbered past every key with this many digits or fewer. */
const MAX_NUMBERED_DIGITS = 9;

/** The catalogue admits only people to these commands. */
function userOf(principal: Principal): string {
  if (principal.kind !== 'human') throw new TypeError('room commands are for people only');
  return principal.user_id;
}

/** An owner must be a current contributor or admin, not a reader or a former member. */
function requireEligibleOwner(context: Context, userId: string, field: string): void {
  const member = activeMember(context.sql, userId);
  if (member === undefined || !roleAtLeast(member.role, 'contributor')) {
    context.reject('owner_ineligible', field);
  }
}

/** Refuses a list that names the same key twice. */
function requireDistinct(
  context: Context,
  items: readonly { readonly id?: string | undefined }[],
  field: string,
): void {
  const seen = new Set<string>();
  items.forEach((item, index) => {
    if (item.id === undefined) return;
    if (seen.has(item.id)) context.reject('duplicate_key', `${field}.${index}.id`);
    seen.add(item.id);
  });
}

function usedKeys(sql: SqlPort, agreementId: string, kind: KeyKind): Set<string> {
  return new Set(
    sql
      .exec<{ key: string }>(
        'SELECT key FROM agreement_keys WHERE agreement_id = ? AND kind = ?',
        agreementId,
        kind,
      )
      .toArray()
      .map((row) => row.key),
  );
}

function recordKeys(
  sql: SqlPort,
  agreementId: string,
  kind: KeyKind,
  items: readonly KeyedText[],
  revision: number,
): void {
  for (const { id } of items) {
    sql.exec(
      'INSERT OR IGNORE INTO agreement_keys (agreement_id, kind, key, first_revision) VALUES (?, ?, ?, ?)',
      agreementId,
      kind,
      id,
      revision,
    );
  }
}

/**
 * Gives every item a key. A supplied key must be one the current revision has, or one this
 * agreement has never used; a key used earlier and since dropped is `key_reused`. Items without
 * a key get the next number past every key used so far (`R4`, `AC3`).
 */
function assignKeys(
  context: Context,
  agreementId: string,
  kind: KeyKind,
  items: readonly { readonly id?: string | undefined; readonly text: string }[],
  current: readonly KeyedText[],
  field: string,
): KeyedText[] {
  requireDistinct(context, items, field);
  const used = usedKeys(context.sql, agreementId, kind);
  const kept = new Set(current.map((item) => item.id));
  items.forEach((item, index) => {
    if (item.id !== undefined && used.has(item.id) && !kept.has(item.id)) {
      context.reject('key_reused', `${field}.${index}.id`);
    }
  });
  const taken = new Set([...used, ...items.flatMap((item) => (item.id === undefined ? [] : [item.id]))]);
  const prefix = ISSUED_PREFIX[kind];
  const numbered = new RegExp(`^${prefix}(\\d{1,${MAX_NUMBERED_DIGITS}})$`);
  let next = 1;
  for (const key of taken) {
    const match = numbered.exec(key);
    if (match !== null) next = Math.max(next, Number(match[1]) + 1);
  }
  return items.map((item) => {
    if (item.id !== undefined) return { id: item.id, text: item.text };
    while (taken.has(`${prefix}${next}`)) next += 1;
    const id = `${prefix}${next}`;
    taken.add(id);
    next += 1;
    return { id, text: item.text };
  });
}

/** Writes a revision. The only statement in the coordinator that writes agreement_revisions. */
function insertRevision(
  context: Context,
  revision: {
    readonly agreementId: string;
    readonly revision: number;
    readonly goal: string;
    readonly requirements: readonly KeyedText[];
    readonly exclusions: readonly string[];
    readonly acceptanceCriteria: readonly KeyedText[];
    readonly contractVersions: Readonly<Record<string, number>>;
    readonly reason: string | undefined;
  },
): void {
  context.sql.exec(
    `INSERT INTO agreement_revisions (agreement_id, revision, goal, requirements, exclusions, acceptance_criteria,
       contract_versions, reason, revised_by, revised_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    revision.agreementId,
    revision.revision,
    revision.goal,
    JSON.stringify(revision.requirements),
    JSON.stringify(revision.exclusions),
    JSON.stringify(revision.acceptanceCriteria),
    JSON.stringify(revision.contractVersions),
    revision.reason ?? null,
    userOf(context.principal),
    context.now,
  );
  recordKeys(context.sql, revision.agreementId, 'requirement', revision.requirements, revision.revision);
  recordKeys(context.sql, revision.agreementId, 'criterion', revision.acceptanceCriteria, revision.revision);
}

interface PackageRow {
  readonly owner_user_id: string;
  readonly owner_version: number;
  readonly agreement_id: string;
}

function packageRow(sql: SqlPort, packageId: string): PackageRow | undefined {
  return first(
    sql.exec<{ owner_user_id: string; owner_version: number; agreement_id: string }>(
      'SELECT owner_user_id, owner_version, agreement_id FROM packages WHERE package_id = ?',
      packageId,
    ),
  );
}

/** The payload's package, which reference resolution has already found in this project. */
function requirePackage(sql: SqlPort, packageId: string): PackageRow {
  const row = packageRow(sql, packageId);
  if (row === undefined) throw new Error(`package ${packageId} has a record but no row`);
  return row;
}

const createFeature = defineHandler({
  type: 'feature.create',
  apply(context) {
    const { title, goal, criteria = [], responsible_owner_id } = context.payload;
    const owner = responsible_owner_id ?? userOf(context.principal);
    requireEligibleOwner(context, owner, 'payload.responsible_owner_id');
    requireDistinct(context, criteria, 'payload.criteria');
    const feature = context.createRecord('feature', 'feature');
    context.sql.exec(
      `INSERT INTO features (feature_id, title, goal, criteria, responsible_owner, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      feature.id,
      title,
      goal,
      JSON.stringify(criteria.map(({ id, text }) => ({ id, text }))),
      owner,
      userOf(context.principal),
      context.now,
    );
    context.emit({
      type: 'feature.created',
      record: { type: 'feature', ...feature },
      payload: { responsible_owner_id: owner, criterion_ids: criteria.map((c) => c.id) },
    });
    return { result: { feature_id: feature.id } };
  },
});

const createPackage = defineHandler({
  type: 'package.create',
  apply(context) {
    const { feature_id: featureId, title, owner_id: owner, agreement } = context.payload;
    requireEligibleOwner(context, owner, 'payload.owner_id');
    requireDistinct(context, agreement.requirements, 'payload.agreement.requirements');
    requireDistinct(context, agreement.acceptance_criteria, 'payload.agreement.acceptance_criteria');
    const pkg = context.createRecord('package', 'package');
    const agreementRecord = context.createRecord('agreement', 'agreement');
    context.sql.exec(
      `INSERT INTO packages (package_id, feature_id, title, owner_user_id, owner_version, agreement_id, created_by,
         created_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
      pkg.id,
      featureId,
      title,
      owner,
      agreementRecord.id,
      userOf(context.principal),
      context.now,
    );
    insertRevision(context, {
      agreementId: agreementRecord.id,
      revision: 1,
      goal: agreement.goal,
      requirements: agreement.requirements.map(({ id, text }) => ({ id, text })),
      exclusions: agreement.exclusions ?? [],
      acceptanceCriteria: agreement.acceptance_criteria.map(({ id, text }) => ({ id, text })),
      contractVersions: {},
      reason: undefined,
    });
    context.emit({
      type: 'package.created',
      record: { type: 'package', ...pkg },
      payload: { feature_id: featureId, owner_id: owner, agreement_id: agreementRecord.id },
    });
    context.emit({
      type: 'agreement.created',
      record: { type: 'agreement', ...agreementRecord },
      payload: { package_id: pkg.id, revision: 1 },
    });
    return { result: { package_id: pkg.id, agreement_id: agreementRecord.id, revision: 1 } };
  },
});

const reviseAgreement = defineHandler({
  type: 'agreement.revise',
  authorize({ sql, principal, payload }) {
    const owner = packageRow(sql, payload.package_id)?.owner_user_id;
    if (principal.kind !== 'human' || owner !== principal.user_id) {
      return protocolError('not_authorized', { field: 'payload.package_id' });
    }
    return undefined;
  },
  versions({ sql, payload }) {
    const row = packageRow(sql, payload.package_id);
    if (row === undefined) return {};
    const revision = currentRevision(sql, row.agreement_id);
    return {
      owner_version: row.owner_version,
      ...(revision === undefined ? {} : { agreement_version: revision }),
    };
  },
  apply(context) {
    const { payload } = context;
    const { agreement_id: agreementId } = requirePackage(context.sql, payload.package_id);
    const current = currentAgreement(context.sql, agreementId);
    const requirements = assignKeys(
      context,
      agreementId,
      'requirement',
      payload.requirements,
      current.requirements,
      'payload.requirements',
    );
    const criteria = assignKeys(
      context,
      agreementId,
      'criterion',
      payload.acceptance_criteria,
      current.acceptance_criteria,
      'payload.acceptance_criteria',
    );
    const revision = context.bumpRecord(agreementId);
    insertRevision(context, {
      agreementId,
      revision,
      goal: payload.goal,
      requirements,
      exclusions: payload.exclusions ?? [],
      acceptanceCriteria: criteria,
      contractVersions: payload.contract_versions ?? {},
      reason: payload.reason,
    });
    context.emit({
      type: 'agreement.revised',
      record: { type: 'agreement', id: agreementId, version: revision },
      payload: { package_id: payload.package_id, revision, previous_revision: current.revision },
    });
    return {
      result: {
        package_id: payload.package_id,
        agreement_id: agreementId,
        revision,
        requirement_ids: requirements.map((item) => item.id),
        criterion_ids: criteria.map((item) => item.id),
      },
    };
  },
});

export const ROOM_HANDLERS: readonly AnyHandler[] = [createFeature, createPackage, reviseAgreement];
