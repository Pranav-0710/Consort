// Who may send each command (rules H03, H12; AC04, AC13; stress A05).
//
// validateCommand enforces `principals` and `requiredVersions`. The coordinator enforces
// `minRole` and `ownership` against current membership inside the mutation transaction, because
// only it knows current roles and owners. No command here approves or merges a pull request or
// changes a client's local tool permissions: those stay with GitHub and the developer's client.
import type { CommandType } from './commands/index.js';
import type { ExpectedVersionKey } from './envelope.js';
import type { PrincipalKind, Role } from './identity.js';

export type OwnershipRule =
  /** Role alone decides. */
  | 'none'
  /** The sending run acts on its own records; its package comes from its registration. */
  | 'own_run'
  /** Current owner of the target package agreement or shared contract. */
  | 'target_owner'
  /** Current owner of the named work package. */
  | 'package_owner'
  /** Whoever proposed the change request. */
  | 'proposer'
  /** The addressed person or run, or a recorded delegate. */
  | 'addressed_recipient'
  /** The question's author or the originating package's owner. */
  | 'requester_or_package_owner'
  /** The responsible producer human or the producing run. */
  | 'producer'
  /** A declared consumer run or person. */
  | 'consumer'
  /** The run itself or the human it belongs to. */
  | 'run_or_its_human'
  /** The person the credential acts for, or an admin. */
  | 'credential_holder_or_admin';

export interface CatalogueEntry {
  readonly principals: readonly PrincipalKind[];
  readonly minRole: Role;
  readonly ownership: OwnershipRule;
  /** Expected-version keys the envelope must carry. */
  readonly requiredVersions: readonly ExpectedVersionKey[];
  /** The payload schema is a placeholder that a later issue completes. */
  readonly placeholderFor?: string;
}

const HUMAN = ['human'] as const;
/** A paired adapter acting for itself, not as one of its runs. */
const ADAPTER = ['adapter'] as const;
/** A paired credential acting for itself. */
const CREDENTIAL = ['adapter', 'evidence_collector'] as const;
const AGENT = ['agent_run'] as const;
const PARTICIPANT = ['human', 'agent_run'] as const;

/** Every decision by an owner checks the target, ownership and membership versions together. */
const AUTHORITY = ['record_version', 'owner_version', 'membership_policy_version'] as const;

export const CATALOGUE: { readonly [T in CommandType]: CatalogueEntry } = {
  // Work, contracts and decisions
  'feature.create': { principals: HUMAN, minRole: 'contributor', ownership: 'none', requiredVersions: [] },
  'package.create': { principals: HUMAN, minRole: 'contributor', ownership: 'none', requiredVersions: [] },
  // The owner revising their own agreement is the owner accepting their own change (#23), so it
  // checks the same authority as any owner decision, against the agreement's revision.
  'agreement.revise': {
    principals: HUMAN,
    minRole: 'contributor',
    ownership: 'package_owner',
    requiredVersions: ['agreement_version', 'owner_version', 'membership_policy_version'],
  },
  'contract.create': { principals: HUMAN, minRole: 'contributor', ownership: 'none', requiredVersions: [] },
  'change_request.propose': {
    principals: PARTICIPANT,
    minRole: 'contributor',
    ownership: 'none',
    requiredVersions: ['record_version'],
  },
  'change_request.accept': {
    principals: HUMAN,
    minRole: 'contributor',
    ownership: 'target_owner',
    requiredVersions: AUTHORITY,
  },
  'change_request.reject': {
    principals: HUMAN,
    minRole: 'contributor',
    ownership: 'target_owner',
    requiredVersions: AUTHORITY,
  },
  'change_request.withdraw': {
    principals: PARTICIPANT,
    minRole: 'contributor',
    ownership: 'proposer',
    requiredVersions: ['record_version'],
  },
  'reconciliation.accept': {
    principals: HUMAN,
    minRole: 'contributor',
    ownership: 'package_owner',
    requiredVersions: [...AUTHORITY, 'contract_versions'],
  },
  'reconciliation.record_blocker': {
    principals: HUMAN,
    minRole: 'contributor',
    ownership: 'package_owner',
    requiredVersions: [...AUTHORITY, 'contract_versions'],
  },
  'ownership.transfer': {
    principals: HUMAN,
    minRole: 'contributor',
    ownership: 'target_owner',
    requiredVersions: ['owner_version', 'membership_policy_version'],
  },
  'ownership.reassign_orphaned': {
    principals: HUMAN,
    minRole: 'admin',
    ownership: 'none',
    requiredVersions: ['owner_version', 'membership_policy_version'],
    placeholderFor: '#45',
  },

  // Questions and discussion
  'question.ask': {
    principals: PARTICIPANT,
    minRole: 'contributor',
    ownership: 'none',
    requiredVersions: [],
    placeholderFor: '#34',
  },
  'question.answer': {
    principals: PARTICIPANT,
    minRole: 'contributor',
    ownership: 'addressed_recipient',
    requiredVersions: ['record_version'],
    placeholderFor: '#34',
  },
  'question.decline': {
    principals: PARTICIPANT,
    minRole: 'contributor',
    ownership: 'addressed_recipient',
    requiredVersions: ['record_version'],
    placeholderFor: '#34',
  },
  'question.cancel': {
    principals: PARTICIPANT,
    minRole: 'contributor',
    ownership: 'requester_or_package_owner',
    requiredVersions: ['record_version'],
    placeholderFor: '#34',
  },
  'question.supersede': {
    principals: PARTICIPANT,
    minRole: 'contributor',
    ownership: 'requester_or_package_owner',
    requiredVersions: ['record_version'],
    placeholderFor: '#34',
  },
  'discussion.post': {
    principals: PARTICIPANT,
    minRole: 'contributor',
    ownership: 'none',
    requiredVersions: [],
    placeholderFor: '#41',
  },

  // An adapter's connection and its runs (#24). The coordinator limits `run.register` to the
  // packages the credential covers.
  'connection.open': {
    principals: ADAPTER,
    minRole: 'contributor',
    ownership: 'none',
    requiredVersions: [],
  },
  'run.register': {
    principals: ADAPTER,
    minRole: 'contributor',
    ownership: 'none',
    requiredVersions: [],
  },

  // A run's own reports
  'context.begin': {
    principals: AGENT,
    minRole: 'contributor',
    ownership: 'own_run',
    requiredVersions: [],
  },
  'plan.publish': {
    principals: AGENT,
    minRole: 'contributor',
    ownership: 'own_run',
    requiredVersions: ['plan_version'],
  },
  'acknowledgement.record': {
    principals: AGENT,
    minRole: 'contributor',
    ownership: 'own_run',
    requiredVersions: [],
  },
  'delivery.observe': {
    principals: AGENT,
    minRole: 'contributor',
    ownership: 'own_run',
    requiredVersions: [],
  },
  'run.update_checkout': {
    principals: AGENT,
    minRole: 'contributor',
    ownership: 'own_run',
    requiredVersions: [],
  },
  'run.detach': {
    principals: PARTICIPANT,
    minRole: 'contributor',
    ownership: 'run_or_its_human',
    requiredVersions: ['record_version'],
  },
  'report.ingest_historical': {
    principals: PARTICIPANT,
    minRole: 'contributor',
    ownership: 'run_or_its_human',
    requiredVersions: [],
    placeholderFor: '#59',
  },

  // Handoffs
  'handoff.publish': {
    principals: AGENT,
    minRole: 'contributor',
    ownership: 'own_run',
    requiredVersions: [],
    placeholderFor: '#49',
  },
  'handoff.replace': {
    principals: PARTICIPANT,
    minRole: 'contributor',
    ownership: 'producer',
    requiredVersions: ['record_version'],
    placeholderFor: '#49',
  },
  'handoff.withdraw': {
    principals: PARTICIPANT,
    minRole: 'contributor',
    ownership: 'producer',
    requiredVersions: ['record_version'],
    placeholderFor: '#49',
  },
  // COLLABORATION_PROTOCOL §3: an authorized consumer or collector records retrieval.
  'handoff.record_retrieval': {
    principals: ['human', 'agent_run', 'evidence_collector'],
    minRole: 'contributor',
    ownership: 'consumer',
    requiredVersions: [],
    placeholderFor: '#50',
  },
  'handoff.adopt': {
    principals: AGENT,
    minRole: 'contributor',
    ownership: 'consumer',
    requiredVersions: ['plan_version'],
    placeholderFor: '#50',
  },
  'handoff.report_incompatibility': {
    principals: PARTICIPANT,
    minRole: 'contributor',
    ownership: 'consumer',
    requiredVersions: [],
    placeholderFor: '#50',
  },

  // Evidence
  'evidence.attach': {
    principals: AGENT,
    minRole: 'contributor',
    ownership: 'own_run',
    requiredVersions: [],
    placeholderFor: '#55',
  },
  'evidence.submit_collected': {
    principals: ['human', 'evidence_collector'],
    minRole: 'contributor',
    ownership: 'none',
    requiredVersions: [],
    placeholderFor: '#56',
  },
  // Deliberately narrower than "reviewer or trusted collector" (ROOM_AGENT_CONTRACT §3): a
  // collector's result arrives through evidence.submit_collected, and per the glossary a
  // criterion counts as satisfied only when its human owner accepts the evidence. #54 decides
  // whether a later independent collector may establish it directly.
  'evidence.accept': {
    principals: HUMAN,
    minRole: 'contributor',
    ownership: 'package_owner',
    requiredVersions: AUTHORITY,
    placeholderFor: '#54',
  },

  // Membership (#20). Accepting an invitation is not a command: see commands/membership.ts.
  'invitation.create': {
    principals: HUMAN,
    minRole: 'admin',
    ownership: 'none',
    requiredVersions: ['membership_policy_version'],
  },
  'invitation.revoke': {
    principals: HUMAN,
    minRole: 'admin',
    ownership: 'none',
    requiredVersions: [],
  },
  'member.set_role': {
    principals: HUMAN,
    minRole: 'admin',
    ownership: 'none',
    requiredVersions: ['membership_policy_version'],
  },
  'member.remove': {
    principals: HUMAN,
    minRole: 'admin',
    ownership: 'none',
    requiredVersions: ['membership_policy_version'],
  },

  // Pairing (#21). Confirming is human-only and limited to packages the confirming person owns.
  // It is named `confirm`, not `approve`, so no command name can read as a pull-request approval
  // (AC13). Starting and polling are not commands: the device has no credential yet.
  'pairing.confirm': {
    principals: HUMAN,
    minRole: 'contributor',
    ownership: 'package_owner',
    requiredVersions: ['record_version'],
  },
  'pairing.deny': {
    principals: HUMAN,
    minRole: 'contributor',
    ownership: 'none',
    requiredVersions: ['record_version'],
  },

  // Revoking a paired credential (#22). Any role: a person demoted to reader may still revoke what
  // acts for them.
  'credential.revoke': {
    principals: HUMAN,
    minRole: 'reader',
    ownership: 'credential_holder_or_admin',
    requiredVersions: [],
  },
  'credential.revoke_self': {
    principals: CREDENTIAL,
    minRole: 'reader',
    ownership: 'none',
    requiredVersions: [],
  },
};
