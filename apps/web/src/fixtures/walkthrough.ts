// DEV ONLY. Illustrative data from MULTIPLAYER_WALKTHROUGH.md, at a moment after step 11:
//
// - Alex owns the backend package and the checkout API contract; Blair owns the frontend.
// - The contract was accepted as C1, then C2 (shared request ID for retries). Both packages
//   have reconciled to C2.
// - Backend published B1, then B2 as a correction. Blair's run adopted B1 and stays on it.
// - Blair's adapter has disconnected again, with the B2 replacement still queued for it.
// - A participant-collected combined check passed on B1 + F1, so it no longer applies.
//
// These are not observations of a real run. Production builds never include this module
// (test/production-build.test.ts); `loadDataSource` imports it only in Vite's development mode,
// and the build fails if it is ever included.
//
// The fixture's clock starts at the walkthrough moment and runs at real speed, so Alex's
// connection is live when the walkthrough opens and shows as Disconnected once its observation
// expires, as a real one would.
import type { Capabilities, Capability, RunStatus } from '@consort/protocol';

import { once, type Account, type DataSource } from '../data/source';
import type {
  BundleVersions,
  ConnectionPanel,
  FeatureRoom,
  HandoffView,
  PackageView,
  Person,
  ProjectList,
  ProjectOverview,
  VerificationFact,
} from '../data/types';

const AS_OF = '2026-11-12T10:30:00Z';

const PROJECT = { project_id: 'prj_checkoutdemo01', name: 'Checkout (walkthrough fixture)' };
const FEATURE_ID = 'feat_retrysafecheckout';
const CONTRACT_ID = 'ctr_checkoutapi0001';

const alex: Person = { user_id: 'usr_alexbackend01', name: 'Alex' };
const blair: Person = { user_id: 'usr_blairfrontend1', name: 'Blair' };

const c2Bundle = (agreement_version: number): BundleVersions => ({
  agreement_version,
  contract_versions: { [CONTRACT_ID]: 2 },
});

const b1: HandoffView = {
  handoff_id: 'ho_backendretryb1',
  label: 'B1',
  commit: '3f9c2a7e1b4d5c6a8f0e2d4b6a8c0e2f4a6b8d0c',
  title: 'Order endpoint honours the shared request ID',
  producer: 'Alex’s Claude Code',
  published_at: '2026-11-12T09:40:00Z',
  assumptions: ['Request IDs are generated once per checkout attempt by the frontend.'],
};

const b2: HandoffView = {
  handoff_id: 'ho_backendretryb2',
  label: 'B2',
  commit: '7a1d3e5f9b2c4d6e8f0a1b3c5d7e9f1a2b4c6d8e',
  title: 'Duplicate requests return the original order body',
  producer: 'Alex’s Claude Code',
  published_at: '2026-11-12T10:20:00Z',
  assumptions: ['Request IDs are generated once per checkout attempt by the frontend.'],
  replaces: 'B1',
};

const alexStatus: RunStatus = {
  run_id: 'run_alexbackend001',
  as_of: AS_OF,
  connection: {
    state: 'connected',
    connection_generation: 3,
    last_observed_at: '2026-11-12T10:29:40Z',
    observation_expires_at: '2026-11-12T10:31:40Z',
  },
  transport: { state: 'synchronized', last_seq: 214 },
  context: { generation: 4, continuity: 'confirmed' },
  acknowledgement: { state: 'acknowledged', ...c2Bundle(3) },
  checkout: { freshness: 'current', checkout_id: 'chk_alexbackend001' },
  delivery: { queued: 3, adapter_received: 3, context_supplied: 3 },
  plan: { state: 'current', plan_version: 5 },
  inbox: { pending: 1, oldest_pending_at: '2026-11-12T10:22:00Z' },
  reconciliation: { open_obligations: 0 },
  uncertain_effects: { count: 0 },
};

const blairStatus: RunStatus = {
  run_id: 'run_blairfrontend01',
  as_of: AS_OF,
  connection: { state: 'disconnected', last_observed_at: '2026-11-12T10:12:05Z' },
  transport: { state: 'unknown', last_seq: 198 },
  context: { generation: 3, continuity: 'confirmed' },
  acknowledgement: { state: 'acknowledged', ...c2Bundle(2) },
  checkout: { freshness: 'unknown', checkout_id: 'chk_blairfrontend1' },
  delivery: { queued: 4, adapter_received: 3, context_supplied: 3 },
  plan: { state: 'current', plan_version: 3 },
  inbox: { pending: 1, oldest_pending_at: '2026-11-12T10:20:01Z' },
  reconciliation: { open_obligations: 0 },
  uncertain_effects: { count: 0 },
};

const backendVerification: VerificationFact = { state: 'none', criterion_id: 'AC1' };

const frontendVerification: VerificationFact = {
  state: 'checked',
  evidence_id: 'ev_combinedcheck01',
  criterion_id: 'AC2',
  candidate: 'main + B1 (3f9c2a7e1b4d) + F1 (c4e6a8b0d2f4)',
  result: 'passed',
  source: 'participant_collected',
  checked_at: '2026-11-12T10:05:00Z',
  // B2 was published after this check, so its result does not carry forward.
  applies: 'outdated',
};

const backend: PackageView = {
  package_id: 'pkg_checkoutbackend',
  title: 'Checkout backend',
  owner: alex,
  current: c2Bundle(3),
  pinned: c2Bundle(3),
  open_obligations: 0,
  last_report: {
    text: 'Published B2: duplicate requests now return the original order.',
    at: '2026-11-12T10:20:00Z',
  },
  run: {
    run_id: alexStatus.run_id,
    agent: 'Alex’s Claude Code',
    status: alexStatus,
    adoption: { state: 'not_applicable' },
    implementation: { state: 'reported', versions: c2Bundle(3), reported_at: '2026-11-12T10:19:30Z' },
    verification: backendVerification,
  },
};

const frontend: PackageView = {
  package_id: 'pkg_checkoutfrontend',
  title: 'Checkout frontend',
  owner: blair,
  current: c2Bundle(2),
  pinned: c2Bundle(2),
  open_obligations: 0,
  last_report: { text: 'Adopted B1; retry button reuses the request ID.', at: '2026-11-12T09:58:00Z' },
  run: {
    run_id: blairStatus.run_id,
    agent: 'Blair’s Claude Code',
    status: blairStatus,
    adoption: { state: 'adopted', handoff: b1, replacement: b2 },
    implementation: { state: 'reported', versions: c2Bundle(2), reported_at: '2026-11-12T10:01:00Z' },
    verification: frontendVerification,
  },
};

const room: FeatureRoom = {
  feature_id: FEATURE_ID,
  title: 'Retry-safe checkout',
  goal: 'Retrying a purchase never creates a duplicate order.',
  criteria: [
    { id: 'AC1', text: 'A retried request with the same request ID returns the original order.' },
    { id: 'AC2', text: 'The checkout page retries a timed-out purchase without creating a second order.' },
  ],
  packages: [backend, frontend],
  contracts: [
    {
      contract_id: CONTRACT_ID,
      title: 'Checkout API',
      owner: alex,
      current_version: 2,
      revisions: [
        { version: 1, label: 'C1', summary: 'Create-order endpoint and response shape.' },
        {
          version: 2,
          label: 'C2',
          summary: 'Retries carry one shared request ID; duplicates return the original.',
        },
      ],
    },
  ],
  questions: [
    {
      question_id: 'q_retrysafety0001',
      from: 'Blair’s Claude Code',
      to: 'Alex’s Claude Code',
      text: 'Is it safe to retry a timed-out purchase request?',
      asked_at: '2026-11-12T09:05:00Z',
      state: 'answered',
      answer: 'Not yet: retry behaviour is unspecified. I proposed a shared request ID as a contract change.',
    },
    {
      question_id: 'q_b2errorshape001',
      from: 'Blair’s Claude Code',
      to: 'Alex’s Claude Code',
      text: 'Does B2 change the error body for a duplicate request?',
      asked_at: '2026-11-12T10:22:00Z',
      state: 'awaiting_response',
    },
  ],
  handoffs: [b2, b1],
};

const overview: ProjectOverview = {
  project: PROJECT,
  viewer: { ...alex, role: 'admin' },
  attention: [
    {
      kind: 'question',
      feature_id: FEATURE_ID,
      from: 'Blair’s Claude Code',
      asked_at: '2026-11-12T10:22:00Z',
    },
    { kind: 'evidence', feature_id: FEATURE_ID, criterion_id: 'AC2' },
  ],
  features: [
    {
      feature_id: FEATURE_ID,
      title: room.title,
      goal: room.goal,
      people: [alex, blair],
      agents: [
        { run_id: alexStatus.run_id, agent: 'Alex’s Claude Code', status: alexStatus },
        { run_id: blairStatus.run_id, agent: 'Blair’s Claude Code', status: blairStatus },
      ],
      last_report: {
        by: 'Alex’s Claude Code',
        text: backend.last_report?.text ?? '',
        at: '2026-11-12T10:20:00Z',
      },
      open_obligations: 0,
      open_questions: 1,
      open_change_requests: 0,
      evidence: [backendVerification, frontendVerification],
    },
  ],
};

const documented = (reference: string): Capability => ({ state: 'documented', reference });
const detected: Capability = {
  state: 'detected',
  client_version: '2.4.1',
  detected_at: '2026-11-12T08:00:00Z',
};
const disabled = (reason: string): Capability => ({ state: 'disabled', reason });

const claudeCapabilities: Capabilities = {
  structured_publishing: detected,
  context_retrieval: detected,
  checkpoint_delivery: documented('Claude Code hooks: UserPromptSubmit additionalContext'),
  optional_push: disabled('Optional preview push is not part of the first release.'),
  delivery_mode_a: documented('Claude Code hooks: additionalContext at checkpoints'),
  delivery_mode_b: disabled('Needs a per-person delivery policy (#40).'),
  delivery_mode_c: disabled('Needs a per-person delivery policy (#40).'),
  session_id_binding: documented('Claude Code hooks: session_id in hook input'),
  managed_turn_start: disabled('Codex managed sessions only.'),
  active_turn_steering: disabled('Codex managed sessions only.'),
  execution_interruption: disabled('Codex managed sessions only.'),
  local_approval_presentation: disabled('Codex managed sessions only.'),
};

const SHARING = [
  'Short plans',
  'Questions and answers',
  'Proposals',
  'Milestones',
  'Artifact and evidence references',
];

const connections: ConnectionPanel = {
  project: PROJECT,
  connections: [
    {
      package_title: backend.title,
      person: alex,
      agent: 'Alex’s Claude Code',
      repository: 'example-org/checkout',
      worktree: 'checkout-backend',
      client_version: 'Claude Code 2.4.1',
      adapter_version: 'consort-adapter 0.0.0',
      sharing: SHARING,
      capabilities: claudeCapabilities,
      status: alexStatus,
    },
    {
      package_title: frontend.title,
      person: blair,
      agent: 'Blair’s Claude Code',
      repository: 'example-org/checkout',
      worktree: 'checkout-frontend',
      client_version: 'Claude Code 2.4.1',
      adapter_version: 'consort-adapter 0.0.0',
      sharing: SHARING,
      capabilities: claudeCapabilities,
      status: blairStatus,
    },
  ],
};

const projects: ProjectList = {
  projects: [
    {
      project_id: PROJECT.project_id,
      name: PROJECT.name,
      repository_remote: 'example-org/checkout',
      role: 'admin',
    },
  ],
  incomplete: false,
};

export const walkthrough = { overview, room, connections, projects } as const;

/** A token that is not a real invitation: the fixture accepts any well-formed one. */
const FIXTURE_TOKEN = `consort_invite_${'f'.repeat(43)}`;

/** Signed in as Alex for good. Nothing here talks to a coordinator. */
function fixtureAccount(clock: () => number): Account {
  return {
    session: (listener) => {
      listener({
        state: 'signed_in',
        user: { user_id: alex.user_id, login: 'alex' },
        expires_at: new Date(clock() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      });
      return () => undefined;
    },
    signInUrl: undefined,
    signOut: () => Promise.resolve(false),
    previewInvitation: (projectId) =>
      Promise.resolve(
        projectId === PROJECT.project_id
          ? {
              state: 'ready',
              preview: {
                project_name: PROJECT.name,
                role: 'contributor',
                inviter: { user_id: alex.user_id, login: 'alex' },
              },
            }
          : { state: 'unusable' },
      ),
    acceptInvitation: () => Promise.resolve({ state: 'already_a_member' }),
    inviteMember: (_projectId, role) => ({
      send: () =>
        Promise.resolve({
          state: 'created',
          token: FIXTURE_TOKEN,
          role,
          expires_at: new Date(clock() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        }),
    }),
  };
}

/**
 * The walkthrough as a data source.
 *
 * @param now the clock; by default it starts at the walkthrough moment and runs at real speed.
 */
export function createFixtureSource(now?: () => number): DataSource {
  const startedAt = Date.now();
  const clock = now ?? (() => Date.parse(AS_OF) + (Date.now() - startedAt));
  return {
    kind: 'fixture',
    now: clock,
    account: fixtureAccount(clock),
    projects: once(() => Promise.resolve(projects)),
    overview: (projectId, listener) => {
      if (projectId === PROJECT.project_id) return once(() => Promise.resolve(overview))(listener);
      listener({ state: 'no_access' });
      return () => undefined;
    },
    featureRoom: (featureId, listener) =>
      once(() => Promise.resolve(featureId === room.feature_id ? room : null))(listener),
    connections: once(() => Promise.resolve(connections)),
  };
}

/** The walkthrough moment, for tests that pin the fixture clock. */
export const WALKTHROUGH_AS_OF = AS_OF;
