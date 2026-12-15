import { CapabilitiesSchema, isId, RunStatusSchema } from '@consort/protocol';
import { describe, expect, it } from 'vitest';

import { isConnectionLive } from '../src/status';
import { walkthrough, WALKTHROUGH_AS_OF } from '../src/fixtures/walkthrough';

const { overview, room, connections } = walkthrough;
const runs = room.packages.flatMap((p) => (p.run ? [p.run] : []));

describe('walkthrough fixture', () => {
  it('follows the walkthrough: two packages, C1/C2, one disconnected run, B1/B2', () => {
    expect(room.packages).toHaveLength(2);
    expect(room.contracts.flatMap((c) => c.revisions.map((r) => r.label))).toEqual(['C1', 'C2']);
    expect(runs.filter((r) => !isConnectionLive(r.status, Date.parse(WALKTHROUGH_AS_OF)))).toHaveLength(1);
    expect(room.handoffs.map((h) => h.label).sort()).toEqual(['B1', 'B2']);
    expect(room.handoffs.find((h) => h.label === 'B2')?.replaces).toBe('B1');
  });

  it('every run status and capability set is valid protocol data', () => {
    const statuses = [...runs.map((r) => r.status), ...connections.connections.map((c) => c.status)];
    for (const status of statuses) expect(RunStatusSchema.safeParse(status).error).toBeUndefined();
    for (const c of connections.connections)
      expect(CapabilitiesSchema.safeParse(c.capabilities).error).toBeUndefined();
  });

  it('uses well-formed record IDs of the right kind', () => {
    expect(isId('project', overview.project.project_id)).toBe(true);
    expect(isId('feature', room.feature_id)).toBe(true);
    for (const p of room.packages) expect(isId('package', p.package_id), p.package_id).toBe(true);
    for (const c of room.contracts) expect(isId('contract', c.contract_id), c.contract_id).toBe(true);
    for (const h of room.handoffs) expect(isId('handoff', h.handoff_id), h.handoff_id).toBe(true);
    for (const q of room.questions) expect(isId('question', q.question_id), q.question_id).toBe(true);
  });
});
