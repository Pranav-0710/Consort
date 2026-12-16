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
  isConnectionLive,
  nextObservationExpiry,
  SPEC_LABELS,
  verificationText,
  type FactRow,
  type StatusText,
} from '../src/status';
import { AS_OF, bundle, live, NOW, runStatus, runView } from './support';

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
      const rows = describeRunFacts(runView(status), current, NOW);
      const labels = rows.map((r) => r.label);
      expect(labels, connection.state).not.toContain(SPEC_LABELS.currentTaskAcknowledged.label);
      expect(label(rows, 'acknowledgement'), connection.state).toBe('Acknowledged before disconnecting');
    }

    // Control: the same acknowledgement on a live connection is current.
    const liveRows = describeRunFacts(
      runView(runStatus({ connection: live, acknowledgement: { state: 'acknowledged', ...current } })),
      current,
      NOW,
    );
    expect(label(liveRows, 'acknowledgement')).toBe('Current task acknowledged');
  });

  it("context supplied without acknowledgement renders 'Context supplied; response pending'", () => {
    for (const acknowledgement of [{ state: 'none' }, { state: 'pending' }] as const) {
      const status = runStatus({
        acknowledgement,
        delivery: { queued: 1, adapter_received: 1, context_supplied: 1 },
      });
      const rows = describeRunFacts(runView(status), bundle(2), NOW);
      expect(label(rows, 'acknowledgement')).toBe('Context supplied; response pending');
      // Delivery and context keep their own rows: neither is turned into an acknowledgement.
      expect(label(rows, 'delivery')).toBe('Received by the adapter');
      expect(label(rows, 'context')).toBe('Context supplied at a checkpoint');
    }
  });

  it("queued but not yet supplied renders 'Waiting for client checkpoint'", () => {
    const status = runStatus({ delivery: { queued: 2, adapter_received: 2, context_supplied: 1 } });
    const rows = describeRunFacts(runView(status), bundle(2), NOW);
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
    expect(label(describeRunFacts(runView(acknowledged), bundle(4), NOW), 'acknowledgement')).toBe(
      'Acknowledged an older version',
    );

    // A changed contract pin is also a different bundle.
    expect(label(describeRunFacts(runView(acknowledged), bundle(3, 3), NOW), 'acknowledgement')).toBe(
      'Acknowledged an older version',
    );

    // The coordinator's own "outdated" state wins even if the versions happen to match.
    const outdated = runStatus({ acknowledgement: { state: 'outdated', ...bundle(4) } });
    expect(label(describeRunFacts(runView(outdated), bundle(4), NOW), 'acknowledgement')).toBe(
      'Acknowledged an older version',
    );

    // The connection row does not call the run settled either.
    expect(describeConnection(acknowledged, NOW, bundle(4)).label).toBe(
      'Connected; task acknowledgement pending',
    );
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
      source: 'agent_report' | 'participant_collected' | 'human_action',
    ) =>
      ({
        state: 'checked',
        evidence_id: 'ev_evidencetest01',
        criterion_id: 'AC1',
        candidate: 'main + B1',
        result,
        source,
        checked_at: AS_OF,
        applies,
      }) satisfies VerificationFact;
    const verifications: VerificationFact[] = [
      { state: 'none', criterion_id: 'AC1' },
      ...(['passed', 'failed', 'error', 'assembly_conflict'] as const).flatMap((r) =>
        (['agent_report', 'participant_collected', 'human_action'] as const).flatMap((source) => [
          checked(r, 'current', source),
          checked(r, 'outdated', source),
        ]),
      ),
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
                  NOW,
                );
                expect(rows.map((r) => r.fact)).toEqual([...FACTS]);
                for (const row of rows) {
                  expect(allText(row)).not.toMatch(forbidden);
                  expect(row.label).not.toMatch(forbiddenInLabel);
                }
                combinations++;
              }
    expect(combinations).toBe(5 * 5 * 4 * 5 * 3 * 25);

    // Transport, checkout and continuity, across every acknowledgement and connection.
    const transports = ['synchronized', 'catching_up', 'gap', 'snapshot_required', 'unknown'] as const;
    const checkouts: RunStatus['checkout'][] = [
      { freshness: 'current', checkout_id: 'chk_testcheckout01' },
      { freshness: 'changed', checkout_id: 'chk_testcheckout01' },
      { freshness: 'unknown' },
    ];
    for (const connection of connections)
      for (const acknowledgement of acknowledgements)
        for (const state of transports)
          for (const checkout of checkouts)
            for (const continuity of ['confirmed', 'unconfirmed'] as const) {
              const status = runStatus({
                connection,
                acknowledgement,
                checkout,
                transport: { state, last_seq: 10 },
                context: { generation: 1, continuity },
              });
              for (const row of describeRunFacts(runView(status), bundle(4), NOW)) {
                expect(allText(row)).not.toMatch(forbidden);
                expect(row.label).not.toMatch(forbiddenInLabel);
              }
            }

    // And no entry in the copy tables, whether used above or not.
    for (const s of [
      ...Object.values(SPEC_LABELS),
      ...Object.values(EXTRA_LABELS),
      ...Object.values(CAPABILITY_STATE_TEXT),
    ]) {
      expect(allText(s), s.label).not.toMatch(forbidden);
      expect(s.label).not.toMatch(forbiddenInLabel);
    }
  }, 60_000);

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
      NOW,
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
      NOW,
    );
    expect(label(rows, 'verification')).toBe('Checked against an older revision');
  });

  it('each evidence source keeps its own wording for a pass', () => {
    const passed = (source: 'agent_report' | 'participant_collected' | 'human_action'): VerificationFact => ({
      state: 'checked',
      evidence_id: 'ev_evidencetest01',
      criterion_id: 'AC1',
      candidate: 'main + B1',
      result: 'passed',
      source,
      checked_at: AS_OF,
      applies: 'current',
    });
    expect(verificationText(passed('agent_report')).label).toBe('Agent reports check passed');
    expect(verificationText(passed('participant_collected')).label).toBe(
      'Checked (participant-collected): passed',
    );
    expect(verificationText(passed('human_action')).label).toBe('Human review: passed');

    // An agent's own report never borrows a teammate's or a reviewer's words (rule H08).
    const agent = verificationText(passed('agent_report'));
    expect(agent.label).not.toMatch(/participant-collected|human review|checked/i);
    expect(agent.meaning).toMatch(/agent’s own report/);
  });

  it('a connection whose observation expired by the viewer’s clock is not live', () => {
    const current = bundle(2);
    const status = runStatus({ connection: live, acknowledgement: { state: 'acknowledged', ...current } });
    const expires = Date.parse(live.observation_expires_at);

    expect(isConnectionLive(status, expires - 1)).toBe(true);
    expect(isConnectionLive(status, expires)).toBe(false);

    // The same snapshot, read later: no new data arrived, so nothing positive is claimed.
    const later = describeRunFacts(runView(status), current, expires + 60_000);
    expect(label(later, 'connection')).toBe('Disconnected');
    expect(label(later, 'acknowledgement')).toBe('Acknowledged before disconnecting');
    expect(describeConnection(status, expires + 60_000).label).toBe('Disconnected');

    expect(nextObservationExpiry([status], NOW)).toBe(expires);
    expect(nextObservationExpiry([status], expires)).toBeUndefined();
  });

  it('an acknowledgement is qualified after resume, compaction or a checkout change', () => {
    const current = bundle(2);
    const acknowledgement = { state: 'acknowledged', ...current } as const;
    const ack = (patch: Partial<RunStatus>) =>
      label(
        describeRunFacts(runView(runStatus({ acknowledgement, ...patch })), current, NOW),
        'acknowledgement',
      );

    expect(ack({ context: { generation: 2, continuity: 'unconfirmed' } })).toBe(
      'Acknowledged before context refresh; continuity unconfirmed',
    );
    expect(ack({ checkout: { freshness: 'changed', checkout_id: 'chk_testcheckout01' } })).toBe(
      'Acknowledged before the checkout changed',
    );
    expect(ack({ checkout: { freshness: 'unknown' } })).toBe('Acknowledged before the checkout changed');
    // Control: confirmed continuity in the same checkout is current.
    expect(ack({})).toBe('Current task acknowledged');
  });

  it('rows are marked not current until every update has arrived', () => {
    for (const state of ['catching_up', 'gap', 'snapshot_required', 'unknown'] as const) {
      const rows = describeRunFacts(
        runView(runStatus({ transport: { state, last_seq: 10 } })),
        bundle(2),
        NOW,
      );
      expect(
        rows.filter((r) => r.current).map((r) => r.fact),
        state,
      ).toEqual(['transport']);
    }
    const synchronized = describeRunFacts(runView(runStatus()), bundle(2), NOW);
    expect(synchronized.every((r) => r.current)).toBe(true);
    expect(label(synchronized, 'transport')).toBe('Up to date with the coordinator');
    expect(label(synchronized, 'checkout')).toBe('Same checkout');
  });
});
