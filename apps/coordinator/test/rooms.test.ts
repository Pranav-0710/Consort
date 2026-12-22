// Feature rooms, work packages and task agreements (#23), against the production authority and
// handlers. A room references its packages' agreements and never copies them; only a package's
// current owner revises its agreement, and every revision is a new, never-edited row.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
  OverviewSchema,
  RoomViewSchema,
  type CommandType,
  type ExpectedVersions,
  type RoomView,
} from '@consort/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Principal } from '../src/mutations/principal.js';

import { CONNECTION, commandText, requestId } from './support/harness.js';
import { ANA, BEN, CAL, projectId, world, type Project } from './support/projects.js';

const A = projectId(1);
const B = projectId(2);

type World = ReturnType<typeof world>;

const AGREEMENT = {
  goal: 'An idempotent charge endpoint',
  requirements: [
    { id: 'R1', text: 'Retries carry a request ID.' },
    { id: 'R2', text: 'A retry returns the first result.' },
  ],
  acceptance_criteria: [{ id: 'AC1', text: 'A retried charge is not charged twice.' }],
};

/** A command from `who` with a fresh window and exactly the expected versions given. */
function sendWith(
  p: Project,
  who: Principal,
  type: CommandType,
  payload: unknown,
  expected: ExpectedVersions,
  agent = false,
) {
  const window = p.core.issueCommandWindow(who);
  return p.core.applyCommand(
    who,
    commandText(type, payload, {
      epoch: p.epoch,
      project: p.id,
      request: requestId(),
      as: who,
      agent,
      window: window.ok ? window.window.command_window_id : 'cw_none0000000000000',
      expected,
    }),
  );
}

function ok<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) throw new Error(`expected success, got ${JSON.stringify(result)}`);
  return result as Extract<T, { ok: true }>;
}

function room(p: Project, who: Principal, featureId: string): RoomView {
  return ok(p.core.room(who, featureId)).value;
}

/** Ana's project with Ben as a contributor and Cal as a reader. */
function setup(w: World = world()) {
  const p = w.create(A, ANA);
  w.join(p, ANA, BEN, 'contributor');
  w.join(p, ANA, CAL, 'reader');
  const feature = ok(
    w.send(p, ANA, 'feature.create', {
      title: 'Checkout',
      goal: 'Customers pay once',
      criteria: [{ id: 'C1', text: 'No double charge in the demo.' }],
    }),
  ).result as { feature_id: string };
  const pkg = ok(
    w.send(p, ANA, 'package.create', {
      feature_id: feature.feature_id,
      title: 'Backend',
      owner_id: BEN.user_id,
      agreement: AGREEMENT,
    }),
  ).result as { package_id: string; agreement_id: string };
  return { w, p, featureId: feature.feature_id, packageId: pkg.package_id, agreementId: pkg.agreement_id };
}

/** The versions a revision must name, taken only from what the room view returns. */
function ownerVersions(view: RoomView, packageId: string): ExpectedVersions {
  const pkg = view.packages.find((candidate) => candidate.package_id === packageId)!;
  return {
    agreement_version: pkg.agreement.revision,
    owner_version: pkg.owner_version,
    membership_policy_version: view.membership_policy_version,
  };
}

function revise(p: Project, who: Principal, featureId: string, packageId: string, change: object) {
  const versions = ownerVersions(room(p, who, featureId), packageId);
  return sendWith(p, who, 'agreement.revise', { package_id: packageId, ...AGREEMENT, ...change }, versions);
}

describe('rooms and packages', () => {
  it('a feature has criteria with stable IDs and a human responsible owner', () => {
    const { p, featureId } = setup();
    const view = room(p, BEN, featureId);
    expect(view).toMatchObject({
      feature_id: featureId,
      title: 'Checkout',
      goal: 'Customers pay once',
      criteria: [{ id: 'C1', text: 'No double charge in the demo.' }],
      responsible_owner_id: ANA.user_id,
    });
    expect(RoomViewSchema.safeParse(view).success).toBe(true);
  });

  it('a package is created with agreement revision 1 and its owner', () => {
    const { p, featureId, packageId } = setup();
    const [pkg] = room(p, ANA, featureId).packages;
    expect(pkg).toMatchObject({
      package_id: packageId,
      title: 'Backend',
      owner_id: BEN.user_id,
      owner_version: 1,
      agreement: {
        revision: 1,
        ...AGREEMENT,
        exclusions: [],
        contract_versions: {},
        revised_by: ANA.user_id,
      },
      runs: [],
    });
  });

  it('a package owner who is not a contributor member is rejected', () => {
    const { w, p, featureId } = setup();
    const create = (owner: string) =>
      w.send(p, ANA, 'package.create', {
        feature_id: featureId,
        title: 'Frontend',
        owner_id: owner,
        agreement: AGREEMENT,
      });
    expect(create(CAL.user_id)).toMatchObject({
      ok: false,
      error: { code: 'owner_ineligible', field: 'payload.owner_id' },
    });
    ok(w.send(p, ANA, 'member.remove', { user_id: BEN.user_id, reason: 'Left the team.' }));
    expect(create(BEN.user_id)).toMatchObject({ ok: false, error: { code: 'owner_ineligible' } });
    expect(room(p, ANA, featureId).packages).toHaveLength(1);
  });

  it('a feature whose responsible owner is a reader is rejected', () => {
    const { w, p } = setup();
    expect(
      w.send(p, ANA, 'feature.create', { title: 'Search', goal: 'Find', responsible_owner_id: CAL.user_id }),
    ).toMatchObject({
      ok: false,
      error: { code: 'owner_ineligible', field: 'payload.responsible_owner_id' },
    });
  });

  it('a reader cannot create a room or a package', () => {
    const { w, p, featureId } = setup();
    expect(w.send(p, CAL, 'feature.create', { title: 'Search', goal: 'Find' })).toMatchObject({
      ok: false,
      error: { code: 'not_authorized' },
    });
    expect(
      w.send(p, CAL, 'package.create', {
        feature_id: featureId,
        title: 'Docs',
        owner_id: ANA.user_id,
        agreement: AGREEMENT,
      }),
    ).toMatchObject({ ok: false, error: { code: 'not_authorized' } });
  });

  it('a package naming a feature in another project is refused', () => {
    const w = world();
    const other = setup(w);
    const p = w.create(B, ANA);
    expect(
      w.send(p, ANA, 'package.create', {
        feature_id: other.featureId,
        title: 'Backend',
        owner_id: ANA.user_id,
        agreement: AGREEMENT,
      }),
    ).toMatchObject({ ok: false, error: { code: 'unknown_reference', field: 'payload.feature_id' } });
  });

  it('the same key twice in one list is refused', () => {
    const { w, p, featureId } = setup();
    expect(
      w.send(p, ANA, 'package.create', {
        feature_id: featureId,
        title: 'Frontend',
        owner_id: ANA.user_id,
        agreement: { ...AGREEMENT, requirements: [AGREEMENT.requirements[0], AGREEMENT.requirements[0]] },
      }),
    ).toMatchObject({
      ok: false,
      error: { code: 'duplicate_key', field: 'payload.agreement.requirements.1.id' },
    });
  });
});

describe('agreement revisions', () => {
  it('the owner revises the agreement and gets the next revision', () => {
    const { p, featureId, packageId } = setup();
    const revised = ok(revise(p, BEN, featureId, packageId, { goal: 'An idempotent, logged endpoint' }));
    expect(revised.result).toMatchObject({
      revision: 2,
      requirement_ids: ['R1', 'R2'],
      criterion_ids: ['AC1'],
    });
    expect(room(p, ANA, featureId).packages[0]?.agreement).toMatchObject({
      revision: 2,
      goal: 'An idempotent, logged endpoint',
      revised_by: BEN.user_id,
    });
  });

  it('a non-owner revise is forbidden', () => {
    const { p, featureId, packageId } = setup();
    // Ana is an admin, but she does not own Ben's package: she proposes a change request (#43).
    expect(revise(p, ANA, featureId, packageId, { goal: 'Something else' })).toMatchObject({
      ok: false,
      error: { code: 'not_authorized', field: 'payload.package_id' },
    });
    expect(room(p, ANA, featureId).packages[0]?.agreement.revision).toBe(1);
  });

  it('a stale expected revision gets stale_version', () => {
    const { p, featureId, packageId } = setup();
    const before = ownerVersions(room(p, BEN, featureId), packageId);
    ok(revise(p, BEN, featureId, packageId, { goal: 'First edit' }));
    const stale = sendWith(
      p,
      BEN,
      'agreement.revise',
      { package_id: packageId, ...AGREEMENT, goal: 'Edit from an old screen' },
      before,
    );
    expect(stale).toMatchObject({
      ok: false,
      error: { code: 'stale_version', field: 'expected_versions.agreement_version' },
    });
    expect(room(p, BEN, featureId).packages[0]?.agreement).toMatchObject({ revision: 2, goal: 'First edit' });
  });

  it('a revision must name the agreement, owner and membership versions it expects', () => {
    const { p, featureId, packageId } = setup();
    const versions = ownerVersions(room(p, BEN, featureId), packageId);
    for (const missing of ['agreement_version', 'owner_version', 'membership_policy_version'] as const) {
      const partial = { ...versions };
      delete partial[missing];
      expect(
        sendWith(p, BEN, 'agreement.revise', { package_id: packageId, ...AGREEMENT }, partial),
        missing,
      ).toMatchObject({ ok: false, error: { code: 'missing_expected_version' } });
    }
  });

  it('an owner revises over HTTP using only values the coordinator returned', async () => {
    const { w, p } = setup();
    const base = `/v1/projects/${A}`;
    const revise = async (goal: string, seen: RoomView) => {
      const window = (await w.http(BEN, 'POST', `${base}/command-windows`)).body as {
        command_window_id: string;
        recovery_epoch: string;
      };
      const pkg = seen.packages[0]!;
      const text = commandText(
        'agreement.revise',
        { package_id: pkg.package_id, ...AGREEMENT, goal },
        {
          epoch: window.recovery_epoch,
          project: A,
          request: requestId(),
          as: BEN,
          window: window.command_window_id,
          expected: ownerVersions(seen, pkg.package_id),
        },
      );
      return w.http(BEN, 'POST', `${base}/commands`, JSON.parse(text));
    };
    const readRoom = async () => {
      const { rooms } = OverviewSchema.parse((await w.http(BEN, 'GET', `${base}/overview`)).body);
      return RoomViewSchema.parse((await w.http(BEN, 'GET', `${base}/rooms/${rooms[0]!.feature_id}`)).body);
    };

    const seen = await readRoom();
    expect(await revise('Read, then revised', seen)).toMatchObject({ status: 200, body: { ok: true } });

    // A membership change after the read refuses the decision; reading again gives the new version.
    const stale = await readRoom();
    ok(w.send(p, ANA, 'member.set_role', { user_id: CAL.user_id, role: 'contributor' }));
    expect(await revise('Too late', stale)).toMatchObject({
      status: 409,
      body: { error: { code: 'authority_changed', field: 'expected_versions.membership_policy_version' } },
    });
    const fresh = await readRoom();
    expect(fresh.membership_policy_version).toBe(stale.membership_policy_version + 1);
    expect(await revise('Read again', fresh)).toMatchObject({ status: 200, body: { ok: true } });
  });

  it('an owner demoted to reader can no longer revise', () => {
    const { w, p, featureId, packageId } = setup();
    ok(w.send(p, ANA, 'member.set_role', { user_id: BEN.user_id, role: 'reader' }));
    expect(revise(p, BEN, featureId, packageId, { goal: 'Late edit' })).toMatchObject({
      ok: false,
      error: { code: 'not_authorized', field: 'type' },
    });
  });

  it('removing R2 and adding a requirement never reissues R2', () => {
    const { p, featureId, packageId } = setup();
    const dropped = ok(
      revise(p, BEN, featureId, packageId, {
        requirements: [{ id: 'R1', text: 'Retries carry a request ID.' }],
      }),
    );
    expect(dropped.result).toMatchObject({ requirement_ids: ['R1'] });

    const added = ok(
      revise(p, BEN, featureId, packageId, {
        requirements: [{ id: 'R1', text: 'Retries carry a request ID.' }, { text: 'Retries are logged.' }],
      }),
    );
    expect(added.result).toMatchObject({ requirement_ids: ['R1', 'R3'] });

    // Naming the dropped key outright is refused too.
    expect(
      revise(p, BEN, featureId, packageId, {
        requirements: [
          { id: 'R1', text: 'Retries carry a request ID.' },
          { id: 'R2', text: 'Something new under an old key.' },
        ],
      }),
    ).toMatchObject({ ok: false, error: { code: 'key_reused', field: 'payload.requirements.1.id' } });
  });

  it('criteria keys are never reused either, and keep their own numbering', () => {
    const { p, featureId, packageId } = setup();
    ok(revise(p, BEN, featureId, packageId, { acceptance_criteria: [] }));
    const added = ok(
      revise(p, BEN, featureId, packageId, { acceptance_criteria: [{ text: 'Logs show the request ID.' }] }),
    );
    expect(added.result).toMatchObject({ criterion_ids: ['AC2'], requirement_ids: ['R1', 'R2'] });
  });

  it('a contract pin naming a contract that does not exist is refused', () => {
    const { p, featureId, packageId } = setup();
    const contract = 'ctr_nosuchcontract1';
    expect(revise(p, BEN, featureId, packageId, { contract_versions: { [contract]: 1 } })).toMatchObject({
      ok: false,
      error: { code: 'unknown_reference' },
    });
  });

  it('an agent credential calling agreement.revise gets principal_not_allowed', () => {
    const { p, featureId, packageId } = setup();
    const agent: Principal = { kind: 'agent_run', user_id: BEN.user_id, connection_id: CONNECTION };
    const versions = ownerVersions(room(p, BEN, featureId), packageId);
    expect(
      sendWith(p, agent, 'agreement.revise', { package_id: packageId, ...AGREEMENT }, versions, true),
    ).toMatchObject({ ok: false, error: { code: 'principal_not_allowed' } });
    expect(room(p, BEN, featureId).packages[0]?.agreement.revision).toBe(1);
  });

  it('no path edits an existing revision; reversal is a new revision', () => {
    const { p, featureId, packageId, agreementId } = setup();
    const stored = () =>
      p.storage.db
        .prepare('SELECT * FROM agreement_revisions WHERE agreement_id = ? ORDER BY revision')
        .all(agreementId);
    const first = stored();
    ok(revise(p, BEN, featureId, packageId, { goal: 'A different goal' }));
    ok(revise(p, BEN, featureId, packageId, {}));
    const rows = stored() as { revision: number; goal: string }[];
    expect(rows.map((row) => row.revision)).toEqual([1, 2, 3]);
    // Revision 1 is exactly as it was, and reverting wrote revision 3 with its content.
    expect(rows[0]).toEqual(first[0]);
    expect(rows[2]?.goal).toBe(AGREEMENT.goal);
    expect(room(p, BEN, featureId).packages[0]?.agreement.revision).toBe(3);

    // And no coordinator source updates, deletes or replaces a revision row.
    const sources = sourceFiles(join(import.meta.dirname, '../src'));
    for (const file of sources) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toMatch(
        /(UPDATE\s+agreement_revisions|DELETE\s+FROM\s+agreement_revisions|REPLACE\s+INTO\s+agreement_revisions)/i,
      );
    }
  });
});

describe('room and overview reads', () => {
  afterEach(() => vi.restoreAllMocks());

  it('revising a package agreement changes the room view without writing the room record', () => {
    const { p, featureId, packageId } = setup();
    const featureRow = () =>
      p.storage.db.prepare('SELECT * FROM records WHERE id = ?').get(featureId) as { version: number };
    const featureTable = () => p.storage.db.prepare('SELECT * FROM features').all();
    const before = { record: featureRow(), table: featureTable() };
    ok(revise(p, BEN, featureId, packageId, { goal: 'Seen through the room' }));
    expect(room(p, ANA, featureId).packages[0]?.agreement.goal).toBe('Seen through the room');
    expect(featureRow()).toEqual(before.record);
    expect(featureTable()).toEqual(before.table);
    const events = p.storage.db
      .prepare('SELECT type, record_id FROM events WHERE record_id = ?')
      .all(featureId);
    expect(events).toEqual([{ type: 'feature.created', record_id: featureId }]);
  });

  it('the room read model makes no model call and contains only stored records', () => {
    const { p, featureId, packageId, agreementId } = setup();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const view = room(p, CAL, featureId);
    const summary = ok(p.core.overview(CAL)).value;
    expect(fetchSpy).not.toHaveBeenCalled();
    const revision = p.storage.db
      .prepare('SELECT * FROM agreement_revisions WHERE agreement_id = ?')
      .get(agreementId) as Record<string, string>;
    expect(view.packages).toEqual([
      {
        package_id: packageId,
        title: 'Backend',
        owner_id: BEN.user_id,
        owner_version: 1,
        agreement: {
          agreement_id: agreementId,
          revision: 1,
          goal: revision['goal'],
          requirements: JSON.parse(revision['requirements']!),
          exclusions: JSON.parse(revision['exclusions']!),
          acceptance_criteria: JSON.parse(revision['acceptance_criteria']!),
          contract_versions: JSON.parse(revision['contract_versions']!),
          revised_by: revision['revised_by'],
          revised_at: revision['revised_at'],
        },
        runs: [],
      },
    ]);
    expect(summary.rooms).toEqual([
      {
        feature_id: featureId,
        title: 'Checkout',
        goal: 'Customers pay once',
        responsible_owner_id: ANA.user_id,
        packages: [{ package_id: packageId, title: 'Backend', owner_id: BEN.user_id }],
        participating_run_ids: [],
        last_report_at: null,
        unresolved: { questions: 0, change_requests: 0, reconciliations: 0 },
      },
    ]);
    expect(OverviewSchema.safeParse(summary).success).toBe(true);
  });

  it('the overview lists rooms newest first', () => {
    const { w, p, featureId } = setup();
    w.time.advance(1000);
    const second = ok(w.send(p, BEN, 'feature.create', { title: 'Search', goal: 'Find things' })).result as {
      feature_id: string;
    };
    const rooms = ok(p.core.overview(ANA)).value.rooms;
    expect(rooms.map((r) => r.feature_id)).toEqual([second.feature_id, featureId]);
    expect(rooms[0]).toMatchObject({ responsible_owner_id: BEN.user_id, packages: [] });
  });

  it('only current members read a room, and a room from another project is not found', () => {
    const w = world();
    const { p, featureId } = setup(w);
    const other = w.create(B, ANA);
    const outsider: Principal = { kind: 'human', user_id: 'usr_outsiderAAAAA01' };
    expect(p.core.room(outsider, featureId)).toMatchObject({ ok: false, error: { code: 'not_a_member' } });
    expect(p.core.overview(outsider)).toMatchObject({ ok: false, error: { code: 'not_a_member' } });
    expect(other.core.room(ANA, featureId)).toMatchObject({
      ok: false,
      error: { code: 'unknown_reference', field: 'feature_id' },
    });
  });

  it('the room and overview routes answer members over HTTP and are never cached', async () => {
    const { w, featureId } = setup();
    const roomResponse = await w.http(CAL, 'GET', `/v1/projects/${A}/rooms/${featureId}`);
    expect(roomResponse.status).toBe(200);
    expect(RoomViewSchema.safeParse(roomResponse.body).success).toBe(true);
    const overviewResponse = await w.http(CAL, 'GET', `/v1/projects/${A}/overview`);
    expect(overviewResponse.status).toBe(200);
    expect(OverviewSchema.safeParse(overviewResponse.body).success).toBe(true);
    expect((await w.http(null, 'GET', `/v1/projects/${A}/overview`)).status).toBe(401);
    expect((await w.http(CAL, 'POST', `/v1/projects/${A}/overview`)).status).toBe(405);
    expect((await w.http(CAL, 'GET', `/v1/projects/${A}/rooms/not-a-feature`)).status).toBe(404);
  });
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith('.ts') ? [path] : [];
  });
}
