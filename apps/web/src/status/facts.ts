// Pure functions from recorded facts to plain language (FIRST_RELEASE_SPEC §4, finding F09).
//
// Each fact is described on its own and never inferred from another: a delivered update is
// not an acknowledgement, an acknowledgement is not an adoption, a report is not a check.
// Positive states are only shown when they hold against the displayed versions and a
// connection observation that is live *now* (invariants 6 and 8). Every function that can show
// a positive state takes `now`, so a snapshot that stops updating cannot keep saying
// "Connected" or "Current task acknowledged".
import type { RunStatus } from '@consort/protocol';

import type {
  AdoptionFact,
  AttentionItem,
  BundleVersions,
  ImplementationFact,
  QuestionState,
  RunView,
  VerificationFact,
} from '../data/types';
import { EXTRA_LABELS as X, SPEC_LABELS as S, type StatusText } from './copy';

/**
 * The connection, how current this view is (transport) and which checkout the run is in, then
 * the six separate facts, in display order.
 */
export const FACTS = [
  'connection',
  'transport',
  'checkout',
  'delivery',
  'context',
  'acknowledgement',
  'adoption',
  'implementation',
  'verification',
] as const;
export type FactKey = (typeof FACTS)[number];

export const FACT_TITLES: Record<FactKey, string> = {
  connection: 'Connection',
  transport: 'Updates received',
  checkout: 'Checkout',
  delivery: 'Delivery',
  context: 'Context supplied',
  acknowledgement: 'Acknowledgement',
  adoption: 'Adoption',
  implementation: 'Reported implementation',
  verification: 'Verification',
};

export interface Detail {
  readonly term: string;
  readonly value: string;
}

export interface FactRow extends StatusText {
  readonly fact: FactKey;
  readonly title: string;
  /**
   * False when updates are missing or still arriving (transport not synchronized): the row
   * shows the last known state, which may be behind (C07). Always true for the transport row.
   */
  readonly current: boolean;
  /** Versions, receipts and IDs. Shown behind a disclosure, never in the label. */
  readonly details: readonly Detail[];
}

/** True when both name the same agreement version and exactly the same contract pins. */
export function sameBundle(a: BundleVersions, b: BundleVersions): boolean {
  if (a.agreement_version !== b.agreement_version) return false;
  const aKeys = Object.keys(a.contract_versions);
  const bKeys = Object.keys(b.contract_versions);
  return (
    aKeys.length === bKeys.length && aKeys.every((k) => a.contract_versions[k] === b.contract_versions[k])
  );
}

export function formatBundle(bundle: BundleVersions): string {
  const pins = Object.entries(bundle.contract_versions)
    .sort(([x], [y]) => x.localeCompare(y))
    .map(([id, v]) => `${id} v${v}`);
  return [`agreement v${bundle.agreement_version}`, ...pins].join(', ');
}

/**
 * Whether the connection is observed now. A `connected` state whose observation has expired,
 * either when the coordinator assembled the view or by the viewer's clock, is shown as
 * disconnected: connected means observed recently, not "no error seen".
 *
 * @param now milliseconds since the epoch, from the data source's clock.
 */
export function isConnectionLive(status: RunStatus, now: number): boolean {
  const c = status.connection;
  if (c.state !== 'connected') return false;
  const expires = Date.parse(c.observation_expires_at);
  return Date.parse(status.as_of) < expires && now < expires;
}

/**
 * When the next of these connections stops being observed, so a screen can re-render then.
 * `undefined` when none is live.
 */
export function nextObservationExpiry(statuses: readonly RunStatus[], now: number): number | undefined {
  let next: number | undefined;
  for (const status of statuses) {
    if (!isConnectionLive(status, now) || status.connection.state !== 'connected') continue;
    const expires = Date.parse(status.connection.observation_expires_at);
    if (next === undefined || expires < next) next = expires;
  }
  return next;
}

/**
 * The connection label. With the current versions it folds in whether the agent acknowledged
 * them (§4 "Connected; task acknowledgement pending"); without them it says only "Connected".
 */
export function describeConnection(status: RunStatus, now: number, current?: BundleVersions): StatusText {
  const c = status.connection;
  switch (c.state) {
    case 'not_connected':
      return S.notConnected;
    case 'disconnected':
      return S.disconnected;
    case 'needs_attention':
      return S.connectionNeedsAttention;
    case 'connected': {
      if (!isConnectionLive(status, now)) return S.disconnected;
      if (current === undefined) return X.connected;
      const a = status.acknowledgement;
      return a.state === 'acknowledged' && sameBundle(a, current)
        ? X.connected
        : S.connectedAcknowledgementPending;
    }
  }
}

/** Whether updates up to now have all arrived, so the other rows can be read as current. */
export function isTransportCurrent(status: RunStatus): boolean {
  return status.transport.state === 'synchronized';
}

function transportText(t: RunStatus['transport']): StatusText {
  switch (t.state) {
    case 'synchronized':
      return X.transportUpToDate;
    case 'catching_up':
      return X.transportCatchingUp;
    case 'gap':
      return X.transportGap;
    case 'snapshot_required':
      return X.transportSnapshotRequired;
    case 'unknown':
      return X.transportUnknown;
  }
}

function checkoutText(c: RunStatus['checkout']): StatusText {
  switch (c.freshness) {
    case 'current':
      return X.checkoutCurrent;
    case 'changed':
      return X.checkoutChanged;
    case 'unknown':
      return X.checkoutUnknown;
  }
}

function checkoutDetails(c: RunStatus['checkout']): Detail[] {
  return c.checkout_id === undefined ? [] : [{ term: 'Checkout', value: c.checkout_id }];
}

function connectionDetails(status: RunStatus): Detail[] {
  const c = status.connection;
  const details: Detail[] = [{ term: 'Run', value: status.run_id }];
  if (c.state === 'connected') {
    details.push(
      { term: 'Connection generation', value: String(c.connection_generation) },
      { term: 'Last observed', value: c.last_observed_at },
      { term: 'Observation expires', value: c.observation_expires_at },
    );
  } else if (c.state !== 'not_connected' && c.last_observed_at !== undefined) {
    details.push({ term: 'Last observed', value: c.last_observed_at });
  }
  if (c.state === 'needs_attention') details.push({ term: 'Observed problem', value: c.reason });
  details.push({ term: 'As of', value: status.as_of });
  return details;
}

// Delivery counts are read as cumulative: how many items reached each stage. The protocol
// does not define them further yet; only "fewer reached the later stage" is relied on.
function deliveryText(d: RunStatus['delivery']): StatusText {
  if (d.queued === 0) return X.nothingQueued;
  return d.adapter_received < d.queued ? X.notReceivedByAdapter : X.receivedByAdapter;
}

function contextText(d: RunStatus['delivery']): StatusText {
  const reached = Math.max(d.queued, d.adapter_received);
  if (reached === 0 && d.context_supplied === 0) return X.noContextYet;
  return d.context_supplied < reached ? S.waitingForClientCheckpoint : X.contextSupplied;
}

function deliveryDetails(d: RunStatus['delivery']): Detail[] {
  return [
    { term: 'Queued', value: String(d.queued) },
    { term: 'Received by adapter', value: String(d.adapter_received) },
    { term: 'Context supplied', value: String(d.context_supplied) },
  ];
}

function acknowledgementText(status: RunStatus, current: BundleVersions, now: number): StatusText {
  const a = status.acknowledgement;
  if (a.state === 'acknowledged' || a.state === 'outdated') {
    if (a.state === 'outdated' || !sameBundle(a, current)) return X.acknowledgedOlderVersion;
    // Never claim a current acknowledgement for a run that cannot be observed now.
    if (!isConnectionLive(status, now)) return X.acknowledgedBeforeDisconnect;
    // Nor reuse one blindly after resume, compaction or a checkout change (rule H07).
    if (status.context.continuity === 'unconfirmed') return X.acknowledgedBeforeContextRefresh;
    if (status.checkout.freshness !== 'current') return X.acknowledgedBeforeCheckoutChange;
    return S.currentTaskAcknowledged;
  }
  const d = status.delivery;
  if (d.context_supplied > 0) return S.contextSuppliedResponsePending;
  if (d.queued > 0) return S.waitingForClientCheckpoint;
  if (isConnectionLive(status, now)) return S.connectedAcknowledgementPending;
  return X.notAcknowledged;
}

function acknowledgementDetails(status: RunStatus, current: BundleVersions): Detail[] {
  const a = status.acknowledgement;
  const details: Detail[] = [{ term: 'Current versions', value: formatBundle(current) }];
  if (a.state === 'acknowledged' || a.state === 'outdated') {
    details.push({ term: 'Acknowledged versions', value: formatBundle(a) });
  }
  details.push({ term: 'Context generation', value: String(status.context.generation) });
  details.push({
    term: 'Context continuity',
    value: status.context.continuity === 'confirmed' ? 'confirmed' : 'unconfirmed after resume or compaction',
  });
  return details;
}

function adoptionText(f: AdoptionFact): StatusText {
  switch (f.state) {
    case 'not_applicable':
      return X.noHandoffToAdopt;
    case 'none':
      return X.handoffNotAdopted;
    case 'adopted':
      return f.replacement ? X.replacementAvailable : X.usingHandoff;
    case 'incompatible':
      return S.inputBlocked;
  }
}

function adoptionDetails(f: AdoptionFact): Detail[] {
  const ref = (label: string, h: { label: string; handoff_id: string; commit: string }): Detail => ({
    term: label,
    value: `${h.label} (${h.handoff_id}, ${h.commit.slice(0, 12)})`,
  });
  switch (f.state) {
    case 'not_applicable':
      return [];
    case 'none':
      return [ref('Available', f.available)];
    case 'adopted':
      return f.replacement
        ? [ref('Selected', f.handoff), ref('Replacement', f.replacement)]
        : [ref('Selected', f.handoff)];
    case 'incompatible':
      return [ref('Handoff', f.handoff), { term: 'Reported incompatibility', value: f.reason }];
  }
}

function implementationText(f: ImplementationFact, current: BundleVersions): StatusText {
  if (f.state === 'none') return X.noImplementationReported;
  return sameBundle(f.versions, current) ? X.implementationReported : X.implementationReportedOlder;
}

function implementationDetails(f: ImplementationFact): Detail[] {
  if (f.state === 'none') return [];
  return [
    { term: 'Reported versions', value: formatBundle(f.versions) },
    { term: 'Reported at', value: f.reported_at },
  ];
}

/** A pass in the words of where it came from: never upgraded to a stronger source (rule H08). */
function passedText(f: VerificationFact & { state: 'checked' }): StatusText {
  switch (f.source) {
    case 'agent_report':
      return X.checkedPassedAgentReport;
    case 'participant_collected':
      return X.checkedPassedParticipant;
    case 'human_action':
      return X.checkedPassedHumanReview;
  }
}

const SOURCE_NAMES: Record<(VerificationFact & { state: 'checked' })['source'], string> = {
  agent_report: 'agent report',
  participant_collected: 'participant-collected',
  human_action: 'human review',
};

export function verificationText(f: VerificationFact): StatusText {
  if (f.state === 'none') return S.evidenceMissingOrOutdated;
  if (f.applies === 'outdated') return X.checkedOlderRevision;
  switch (f.result) {
    case 'passed':
      return passedText(f);
    case 'failed':
      return X.checkFailed;
    case 'error':
      return X.checkCouldNotRun;
    case 'assembly_conflict':
      return X.assemblyConflict;
  }
}

function verificationDetails(f: VerificationFact): Detail[] {
  const details: Detail[] = [{ term: 'Criterion', value: f.criterion_id }];
  if (f.state === 'checked') {
    details.push(
      { term: 'Evidence', value: f.evidence_id },
      { term: 'Candidate', value: f.candidate },
      { term: 'Source', value: SOURCE_NAMES[f.source] },
      { term: 'Checked at', value: f.checked_at },
    );
  }
  return details;
}

/**
 * One row per fact for a run, judged against the versions its package currently targets and
 * the viewer's clock. While updates are missing or still arriving, every row but the transport
 * row is marked not current.
 */
export function describeRunFacts(run: RunView, current: BundleVersions, now: number): FactRow[] {
  const { status } = run;
  const upToDate = isTransportCurrent(status);
  const row = (fact: FactKey, text: StatusText, details: readonly Detail[]): FactRow => ({
    fact,
    title: FACT_TITLES[fact],
    ...text,
    current: fact === 'transport' || upToDate,
    details,
  });
  return [
    row('connection', describeConnection(status, now, current), connectionDetails(status)),
    row('transport', transportText(status.transport), [
      { term: 'Last sequence', value: String(status.transport.last_seq) },
    ]),
    row('checkout', checkoutText(status.checkout), checkoutDetails(status.checkout)),
    row('delivery', deliveryText(status.delivery), deliveryDetails(status.delivery)),
    row('context', contextText(status.delivery), deliveryDetails(status.delivery)),
    row(
      'acknowledgement',
      acknowledgementText(status, current, now),
      acknowledgementDetails(status, current),
    ),
    row('adoption', adoptionText(run.adoption), adoptionDetails(run.adoption)),
    row(
      'implementation',
      implementationText(run.implementation, current),
      implementationDetails(run.implementation),
    ),
    row('verification', verificationText(run.verification), verificationDetails(run.verification)),
  ];
}

/**
 * An addressed question. Silence, however long, is "Awaiting response": never a quota,
 * permission or delivery failure, which would need a specific observation.
 */
export function describeQuestion(state: QuestionState): StatusText {
  switch (state) {
    case 'awaiting_response':
      return X.awaitingResponse;
    case 'answered':
      return X.answered;
    case 'declined':
      return X.declined;
    case 'cancelled':
      return X.cancelled;
  }
}

/** Open reconciliation obligations on a package. */
export function describeReconciliation(open: number): StatusText | undefined {
  return open > 0 ? S.decisionNeeded : undefined;
}

/** Commands whose outcome is unknown after a timeout (rule H05). */
export function describeUncertainEffects(status: RunStatus): StatusText | undefined {
  return status.uncertain_effects.count > 0 ? X.uncertainEffects : undefined;
}

/** Why someone is involved in an attention item and what they can do. */
export function describeAttention(item: AttentionItem): StatusText {
  switch (item.kind) {
    case 'reconciliation':
      return S.decisionNeeded;
    case 'question':
      return X.waitingForYourAgent;
    case 'evidence':
      return S.evidenceMissingOrOutdated;
  }
}
