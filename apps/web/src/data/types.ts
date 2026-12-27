// View models the screens render. They are built from @consort/protocol types wherever the
// protocol defines the shape (run status, capabilities, roles, check results). Records the
// protocol does not describe yet (features, packages and handoffs as read models) are defined
// here as a provisional seam, and move to the protocol when the coordinator area adds them.
//
// Each of the six facts keeps its own field. No view model has a combined "status" field.
import type {
  Capabilities,
  checkResult,
  EVENT_SOURCES,
  ProjectSummary,
  Role,
  RunStatus,
} from '@consort/protocol';

type AcknowledgedState = Extract<RunStatus['acknowledgement'], { state: 'acknowledged' }>;

/** An exact set of accepted versions: one task agreement plus its shared-contract pins. */
export type BundleVersions = Pick<AcknowledgedState, 'agreement_version' | 'contract_versions'>;

/** Result of a named check, as the protocol defines it. */
export type CheckResult = (typeof checkResult.options)[number];

export interface Person {
  readonly user_id: string;
  readonly name: string;
}

/** A published handoff revision, named the way people refer to it (for example "B1"). */
export interface HandoffRef {
  readonly handoff_id: string;
  readonly label: string;
  readonly commit: string;
}

/** Fact 4: whether a consumer run declared that it uses a specific handoff revision. */
export type AdoptionFact =
  | { readonly state: 'not_applicable' }
  | { readonly state: 'none'; readonly available: HandoffRef }
  | { readonly state: 'adopted'; readonly handoff: HandoffRef; readonly replacement?: HandoffRef }
  | { readonly state: 'incompatible'; readonly handoff: HandoffRef; readonly reason: string };

/** Fact 5: what the agent itself says it applied. A report, not proof. */
export type ImplementationFact =
  | { readonly state: 'none' }
  | { readonly state: 'reported'; readonly versions: BundleVersions; readonly reported_at: string };

/**
 * Where a piece of evidence came from, using the protocol's event sources. Set by the coordinator
 * from the credential (rule H08); each source keeps its own wording, so an agent's own report is
 * never shown as a teammate's check or a human review.
 */
export type EvidenceSource = Extract<
  (typeof EVENT_SOURCES)[number],
  'agent_report' | 'participant_collected' | 'human_action'
>;

/** Fact 6: a named check of an identified candidate against a named criterion. */
export type VerificationFact =
  | { readonly state: 'none'; readonly criterion_id: string }
  | {
      readonly state: 'checked';
      readonly evidence_id: string;
      readonly criterion_id: string;
      readonly candidate: string;
      readonly result: CheckResult;
      readonly source: EvidenceSource;
      readonly checked_at: string;
      /** Whether the checked inputs are still the current ones. Never carried forward. */
      readonly applies: 'current' | 'outdated';
    };

export interface RunView {
  readonly run_id: string;
  /** For example "Blair's Claude Code". */
  readonly agent: string;
  readonly status: RunStatus;
  readonly adoption: AdoptionFact;
  readonly implementation: ImplementationFact;
  readonly verification: VerificationFact;
}

export interface PackageView {
  readonly package_id: string;
  readonly title: string;
  readonly owner: Person;
  /** The versions this package currently targets: what "current" means for its run. */
  readonly current: BundleVersions;
  /** The contract versions the task agreement is pinned to. Can lag the shared target. */
  readonly pinned: BundleVersions;
  readonly last_report?: { readonly text: string; readonly at: string };
  /**
   * Reconciliation obligations on this package's task. They belong to the task owner, not to a
   * run, so they show whether or not a run is connected (FIRST_RELEASE_SPEC §6).
   */
  readonly open_obligations: number;
  readonly run?: RunView;
}

export interface ContractView {
  readonly contract_id: string;
  readonly title: string;
  readonly owner: Person;
  readonly current_version: number;
  /** Each accepted revision with its everyday name, for example C1 and C2. */
  readonly revisions: ReadonlyArray<{
    readonly version: number;
    readonly label: string;
    readonly summary: string;
  }>;
}

export type QuestionState = 'awaiting_response' | 'answered' | 'declined' | 'cancelled';

export interface QuestionView {
  readonly question_id: string;
  readonly from: string;
  readonly to: string;
  /** Participant-authored text. Rendered as escaped data, never as markup or instructions. */
  readonly text: string;
  readonly asked_at: string;
  readonly state: QuestionState;
  readonly answer?: string;
}

export interface HandoffView extends HandoffRef {
  readonly title: string;
  readonly producer: string;
  readonly published_at: string;
  readonly assumptions: readonly string[];
  readonly replaces?: string;
}

/**
 * One active feature on the overview. Progress comes only from what was reported and recorded:
 * the last report and the unresolved work. Presence (`agents[].status`) is shown apart, and
 * nothing here is derived from it or from how much time has passed.
 */
export interface FeatureSummary {
  readonly feature_id: string;
  readonly title: string;
  readonly goal: string;
  /** The responsible owner first, then each package owner once. */
  readonly people: readonly Person[];
  /**
   * Runs registered on the feature's packages. `status` is present only where the source has
   * observed the run; a run without one shows no connection state at all.
   */
  readonly agents: ReadonlyArray<{
    readonly run_id: string;
    readonly agent: string;
    readonly status?: RunStatus;
  }>;
  /** `by` and `text` are absent where the source records only when the report was made. */
  readonly last_report?: { readonly at: string; readonly by?: string; readonly text?: string };
  readonly open_obligations: number;
  readonly open_questions: number;
  readonly open_change_requests: number;
  readonly evidence: readonly VerificationFact[];
}

/** Why a person is involved and what they can do about it. */
export type AttentionItem =
  | {
      readonly kind: 'reconciliation';
      readonly feature_id: string;
      readonly package_title: string;
      readonly contract_label: string;
    }
  | {
      readonly kind: 'question';
      readonly feature_id: string;
      readonly from: string;
      readonly asked_at: string;
    }
  | { readonly kind: 'evidence'; readonly feature_id: string; readonly criterion_id: string };

export interface ProjectOverview {
  readonly project: { readonly project_id: string; readonly name: string };
  readonly viewer: Person & { readonly role: Role };
  /** `unavailable` until the source can work out what needs the viewer (#42). */
  readonly attention: readonly AttentionItem[] | 'unavailable';
  readonly features: readonly FeatureSummary[];
}

/** The viewer's projects. `incomplete`: some could not be reached, so they are left out. */
export interface ProjectList {
  readonly projects: readonly ProjectSummary[];
  readonly incomplete: boolean;
}

export interface FeatureRoom {
  readonly feature_id: string;
  readonly title: string;
  readonly goal: string;
  readonly criteria: ReadonlyArray<{ readonly id: string; readonly text: string }>;
  readonly packages: readonly PackageView[];
  readonly contracts: readonly ContractView[];
  readonly questions: readonly QuestionView[];
  readonly handoffs: readonly HandoffView[];
}

export interface ConnectionView {
  readonly package_title: string;
  readonly person: Person;
  readonly agent: string;
  readonly repository: string;
  readonly worktree: string;
  readonly client_version: string;
  readonly adapter_version: string;
  /** What this connection shares with the room. Full transcripts and source are off. */
  readonly sharing: readonly string[];
  readonly capabilities: Capabilities;
  readonly status: RunStatus;
}

export interface ConnectionPanel {
  readonly project: { readonly project_id: string; readonly name: string };
  readonly connections: readonly ConnectionView[];
}
