// HTTP response bodies (#13). The coordinator's tests parse its real responses with these
// schemas; these check what the schemas themselves accept and refuse.
import { describe, expect, it } from 'vitest';

import {
  CommandResponseSchema,
  ErrorResponseSchema,
  protocolError,
  ReplayResponseSchema,
  SnapshotSchema,
} from '../src/index.js';
import { formatCursor } from '../src/internal.js';
import { id } from './fixtures.js';

const cursor = formatCursor(
  {
    project_id: id('project'),
    recovery_epoch: id('recovery_epoch'),
    principal: { kind: 'human', id: id('user') },
    scope: 'web',
    membership_policy_version: 1,
    seq: 3,
    retention_boundary: 0,
  },
  'c2lnbmF0dXJlLW9mLXRlc3Q',
);

const snapshot = {
  kind: 'snapshot',
  project_id: id('project'),
  recovery_epoch: id('recovery_epoch'),
  boundary_seq: 3,
  cursor,
  membership_policy_version: 1,
  records: [{ id: id('feature'), type: 'feature', version: 2 }],
  inbox: [],
};

describe('HTTP response bodies', () => {
  it('a snapshot names its boundary and cursor, and nothing more', () => {
    expect(SnapshotSchema.parse(snapshot)).toEqual(snapshot);
    expect(SnapshotSchema.safeParse({ ...snapshot, names: ['Checkout'] }).success).toBe(false);
    expect(SnapshotSchema.safeParse({ ...snapshot, cursor: 'not-a-cursor' }).success).toBe(false);
    expect(
      SnapshotSchema.safeParse({ ...snapshot, records: [{ id: id('feature'), type: 'secret', version: 1 }] })
        .success,
    ).toBe(false);
  });

  it('a replay answer is a batch or snapshot_required, never both', () => {
    const batch = { kind: 'batch', frames: [], cursor, has_more: false };
    expect(ReplayResponseSchema.parse(batch)).toEqual(batch);
    const required = { kind: 'snapshot_required', reason: 'history_compacted' };
    expect(ReplayResponseSchema.parse(required)).toEqual(required);
    expect(ReplayResponseSchema.safeParse({ ...batch, reason: 'history_compacted' }).success).toBe(false);
  });

  it('a command answer is committed or a refusal with a known code', () => {
    const committed = {
      ok: true,
      request_id: id('request'),
      outcome: 'committed',
      events: [{ seq: 4, type: 'feature.created' }],
      result: { feature_id: id('feature') },
      replayed: false,
    };
    expect(CommandResponseSchema.parse(committed)).toEqual(committed);
    const refused = { ok: false, error: protocolError('request_id_conflict'), replayed: true };
    expect(CommandResponseSchema.parse(refused)).toEqual(refused);
    expect(
      ErrorResponseSchema.safeParse({ ok: false, error: { code: 'teapot', message: 'no' } }).success,
    ).toBe(false);
  });
});
