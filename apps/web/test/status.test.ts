import type { RunStatus } from '@consort/protocol';
import { describe, expect, it } from 'vitest';

import type { AdoptionFact, HandoffRef, ImplementationFact, VerificationFact } from '../src/data/types';
import {
  CAPABILITY_STATE_TEXT,
  describeAttention,
  describeConnection,
  describeQuestion,
  describeRunFacts,
  EXTRA_LABELS,
  FACTS,
  SPEC_LABELS,
  type FactRow,
  type StatusText,
} from '../src/status';
import { AS_OF, bundle, live, runStatus, runView } from './support';

const label = (rows: FactRow[], fact: FactRow['fact']) => rows.find((r) => r.fact === fact)?.label;
const allText = (s: StatusText) => [s.label, s.meaning, s.nextAction].join(' ');

describe('status language', () => {
  it('disconnected run never renders "Current task acknowledged"', () => {
    const current = bundle(2);
    const cases: RunStatus['connection'][] = [
      { state: 'disconnected', last_observed_at: '2026-11-12T10:00:00Z' },
      { state: 'disconnected' },
      { state: 'not_connected' },
      { state: 'needs_attention', reason: 'Adapter version is older than the coordinator supports.' },
      // Still says "connected", but its observation expired before as_of: not observed now.
      {
        state: 'connected',
        connection_generation: 2,
        last_observed_at: '2026-11-12T10:00:00Z',
        observation_expires_at: '2026-11-12T10:02:00Z',
      },
    ];
    for (const connection of cases) {
      const status = runStatus({ connection, acknowledgement: { state: 'acknowledged', ...current } });
      const rows = describeRunFacts(runView(status), current);
      const labels = rows.map((r) => r.label);
      expect(labels, connection.state).not.toContain(SPEC_LABELS.currentTaskAcknowledged.label);
      expect(label(rows, 'acknowledgement'), connection.state).toBe('Acknowledged before disconnecting');
    }

    // Control: the same acknowledgement on a live connection is current.
    const liveRows = describeRunFacts(
      runView(runStatus({ connection: live, acknowledgement: { state: 'acknowledged', ...current } })),
      current,
    );
    expect(label(liveRows, 'acknowledgement')).toBe('Current task acknowledged');
  });

  it("context supplied without acknowledgement renders 'Context supplied; response pending'", () => {
    for (const acknowledgement of [{ state: 'none' }, { state: 'pending' }] as const) {
      const status = runStatus({
        acknowledgement,
        delivery: { queued: 1, adapter_received: 1, context_supplied: 1 },
      });
      const rows = describeRunFacts(runView(status), bundle(2));
      expect(label(rows, 'acknowledgement')).toBe('Context supplied; response pending');
      // Delivery and context keep their own rows: neither is turned into an acknowledgement.
      expect(label(rows, 'delivery')).toBe('Received by the adapter');
      expect(label(rows, 'context')).toBe('Context supplied at a checkpoint');
    }
  });

  it("queued but not yet supplied renders 'Waiting for client checkpoint'", () => {
    const status = runStatus({ delivery: { queued: 2, adapter_received: 2, context_supplied: 1 } });
    const rows = describeRunFacts(runView(status), bundle(2));
    expect(label(rows, 'context')).toBe('Waiting for client checkpoint');
    expect(label(rows, 'acknowledgement')).toBe('Context supplied; response pending');
  });

  it("silence renders 'Awaiting response', never a quota or permission failure", () => {
    // How long a question has gone unanswered does not change what is known.
    // The copy may say silence is *not* a failure; it must never claim one.
    const text = allText(describeQuestion('awaiting_response')).replace(/not a failure/gi, '');
    expect(describeQuestion('awaiting_response').label).toBe('Awaiting response');
    expect(text).not.toMatch(/quota|limit|permission|denied|fail(ed|ure)?\b|error|timed? ?out|unavailable/i);

    const attention = describeAttention({
      kind: 'question',
      feature_id: 'feat_retrysafecheckout',
      from: 'Blair’s Claude Code',
      asked_at: '2026-11-01T00:00:00Z',
    });
    expect(allText(attention)).not.toMatch(/quota|limit|permission|denied|error|timed? ?out/i);
  });

  it('acknowledgement of v3 while v4 is current renders as outdated', () => {
    const acknowledged = runStatus({ acknowledgement: { state: 'acknowledged', ...bundle(3) } });
    expect(label(describeRunFacts(runView(acknowledged), bundle(4)), 'acknowledgement')).toBe(
      'Acknowledged an older version',
    );

    // A changed contract pin is also a different bundle.
    expect(label(describeRunFacts(runView(acknowledged), bundle(3, 3)), 'acknowledgement')).toBe(
      'Acknowledged an older version',
    );

    // The coordinator's own "outdated" state wins even if the versions happen to match.
    const outdated = runStatus({ acknowledgement: { state: 'outdated', ...bundle(4) } });
    expect(label(describeRunFacts(runView(outdated), bundle(4)), 'acknowledgement')).toBe(
      'Acknowledged an older version',
    );

    // The connection row does not call the run settled either.
    expect(describeConnection(acknowledged, bundle(4)).label).toBe('Connected; task acknowledgement pending');
  });

  it("no combination of facts renders 'synced', 'done' or 'safe to merge'", () => {
    const forbidden = /\bsync(ed|hroni[sz]ed)?\b|\bdone\b|safe to merge|\ball (good|clear)\b/i;
    const forbiddenInLabel = /\bverified\b|\bcomplete\b/i;
    const h = (n: number): HandoffRef => ({
      handoff_id: `ho_handoffnumber${n}`,
      label: `B${n}`,
      commit: 'a'.repeat(40),
    });

    const connections: RunStatus['connection'][] = [
      { state: 'not_connected' },
      live,
      { state: 'disconnected' },
      { state: 'needs_attention', reason: 'Token expired.' },
      { ...live, observation_expires_at: '2026-11-12T10:29:55Z' },
    ];
    const acknowledgements: RunStatus['acknowledgement'][] = [
      { state: 'none' },
      { state: 'pending' },
      { state: 'acknowledged', ...bundle(4) },
      { state: 'acknowledged', ...bundle(3) },
      { state: 'outdated', ...bundle(3) },
    ];
    const deliveries: RunStatus['delivery'][] = [
      { queued: 0, adapter_received: 0, context_supplied: 0 },
      { queued: 2, adapter_received: 1, context_supplied: 0 },
      { queued: 2, adapter_received: 2, context_supplied: 1 },
      { queued: 2, adapter_received: 2, context_supplied: 2 },
    ];
    const adoptions: AdoptionFact[] = [
      { state: 'not_applicable' },
      { state: 'none', available: h(1) },
      { state: 'adopted', handoff: h(1) },
      { state: 'adopted', handoff: h(1), replacement: h(2) },
      { state: 'incompatible', handoff: h(2), reason: 'Error body changed.' },
    ];
    const implementations: ImplementationFact[] = [
      { state: 'none' },
      { state: 'reported', versions: bundle(4), reported_at: AS_OF },
      { state: 'reported', versions: bundle(3), reported_at: AS_OF },
    ];
    const checked = (
      result: 'passed' | 'failed' | 'error' | 'assembly_conflict',
      applies: 'current' | 'outdated',
    ) =>
      ({
        state: 'checked',
        evidence_id: 'ev_evidencetest01',
        criterion_id: 'AC1',
        candidate: 'main + B1',
        result,
        source: 'participant_collected',
        checked_at: AS_OF,
        applies,
      }) satisfies VerificationFact;
    const verifications: VerificationFact[] = [
      { state: 'none', criterion_id: 'AC1' },
      ...(['passed', 'failed', 'error', 'assembly_conflict'] as const).flatMap((r) => [
        checked(r, 'current'),
        checked(r, 'outdated'),
      ]),
    ];

    let combinations = 0;
    for (const connection of connections)
      for (const acknowledgement of acknowledgements)
        for (const delivery of deliveries)
          for (const adoption of adoptions)
            for (const implementation of implementations)
              for (const verification of verifications) {
                const status = runStatus({ connection, acknowledgement, delivery });
                const rows = describeRunFacts(
                  runView(status, { adoption, implementation, verification }),
                  bundle(4),
                );
                expect(rows.map((r) => r.fact)).toEqual([...FACTS]);
                for (const row of rows) {
                  expect(allText(row)).not.toMatch(forbidden);
                  expect(row.label).not.toMatch(forbiddenInLabel);
                }
                combinations++;
              }
    expect(combinations).toBe(5 * 5 * 4 * 5 * 3 * 9);

    // And no entry in the copy tables, whether used above or not.
    for (const s of [
      ...Object.values(SPEC_LABELS),
      ...Object.values(EXTRA_LABELS),
      ...Object.values(CAPABILITY_STATE_TEXT),
    ]) {
      expect(allText(s), s.label).not.toMatch(forbidden);
      expect(s.label).not.toMatch(forbiddenInLabel);
    }
  });

  it('labels use FIRST_RELEASE_SPEC §4 wording', () => {
    expect(Object.values(SPEC_LABELS).map((s) => s.label)).toEqual([
      'Not connected',
      'Connected; task acknowledgement pending',
      'Current task acknowledged',
      'Waiting for client checkpoint',
      'Context supplied; response pending',
      'Disconnected',
      'Connection needs attention',
      'Decision needed',
      'Input blocked',
      'Evidence missing or outdated',
    ]);
  });

  it('a replacement handoff never moves the selected revision', () => {
    const b1: HandoffRef = { handoff_id: 'ho_backendretryb1', label: 'B1', commit: 'b'.repeat(40) };
    const b2: HandoffRef = { handoff_id: 'ho_backendretryb2', label: 'B2', commit: 'c'.repeat(40) };
    const rows = describeRunFacts(
      runView(runStatus(), { adoption: { state: 'adopted', handoff: b1, replacement: b2 } }),
      bundle(2),
    );
    const adoption = rows.find((r) => r.fact === 'adoption');
    expect(adoption?.label).toBe('Replacement available; older handoff still selected');
    expect(adoption?.details).toEqual([
      { term: 'Selected', value: `B1 (ho_backendretryb1, ${'b'.repeat(12)})` },
      { term: 'Replacement', value: `B2 (ho_backendretryb2, ${'c'.repeat(12)})` },
    ]);
  });

  it('a passing check on older inputs renders as checked against an older revision', () => {
    const rows = describeRunFacts(
      runView(runStatus(), {
        verification: {
          state: 'checked',
          evidence_id: 'ev_combinedcheck01',
          criterion_id: 'AC2',
          candidate: 'main + B1 + F1',
          result: 'passed',
          source: 'participant_collected',
          checked_at: AS_OF,
          applies: 'outdated',
        },
      }),
      bundle(2),
    );
    expect(label(rows, 'verification')).toBe('Checked against an older revision');
  });
});
