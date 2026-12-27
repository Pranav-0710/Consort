// Every status word the web shows lives in this file. Wording changes after #16 happen here.
//
// The first block is FIRST_RELEASE_SPEC §4 verbatim (labels) with its meaning and next action
// in plain sentences. The second block covers states §4 does not name, in the same concrete
// style ("Waiting for backend answer", §3). No entry may say a combination is "synced",
// "done", "verified" or "safe to merge": the six facts stay separate (finding F09).

export interface StatusText {
  /** Short, concrete label. */
  readonly label: string;
  /** One or two sentences, shown on hover and on focus. */
  readonly meaning: string;
  /** What someone can do next. */
  readonly nextAction: string;
}

/** The ten labels of FIRST_RELEASE_SPEC §4. */
export const SPEC_LABELS = {
  notConnected: {
    label: 'Not connected',
    meaning: 'No adapter is attached to this work package.',
    nextAction: 'Connect an agent from the connection panel.',
  },
  connectedAcknowledgementPending: {
    label: 'Connected; task acknowledgement pending',
    meaning: 'The adapter is registered, but the agent has not acknowledged the current task yet.',
    nextAction: 'Reach a supported checkpoint, or inspect the local session.',
  },
  currentTaskAcknowledged: {
    label: 'Current task acknowledged',
    meaning:
      'The run explicitly acknowledged the versions shown here. This says the agent saw them; it is not a check that the work is correct.',
    nextAction: 'Inspect its plan.',
  },
  waitingForClientCheckpoint: {
    label: 'Waiting for client checkpoint',
    meaning: 'An update is queued for this run. It has not been given to the agent yet.',
    nextAction: 'Continue or resume the local session.',
  },
  contextSuppliedResponsePending: {
    label: 'Context supplied; response pending',
    meaning:
      'The adapter reports that it gave the update to the agent. The agent has not explicitly responded.',
    nextAction: 'Give the agent time, or look at the local session.',
  },
  disconnected: {
    label: 'Disconnected',
    meaning: 'The connection was lost, or its last observation expired. Its last known state is shown.',
    nextAction: 'Reconnect, then refresh state.',
  },
  connectionNeedsAttention: {
    label: 'Connection needs attention',
    meaning:
      'A specific authentication, version or scope problem was observed. The problem is shown with it.',
    nextAction: 'Fix the observed problem shown here, then reconnect.',
  },
  decisionNeeded: {
    label: 'Decision needed',
    meaning: 'The responsible person must review a proposal or reconcile their task with an accepted change.',
    nextAction: 'Review the change and accept, reject or record a blocker.',
  },
  inputBlocked: {
    label: 'Input blocked',
    meaning:
      'Work is waiting on an unanswered question, an incompatible handoff or an unavailable dependency.',
    nextAction: 'Open the blocker to see what it is waiting for.',
  },
  evidenceMissingOrOutdated: {
    label: 'Evidence missing or outdated',
    meaning: 'A required check is absent, or it ran against older inputs.',
    nextAction: 'Run the agreed check on the current candidate.',
  },
} as const satisfies Record<string, StatusText>;

/** States §4 does not name. */
export const EXTRA_LABELS = {
  awaitingResponse: {
    label: 'Awaiting response',
    meaning: 'No reply has been observed yet. Silence is not a failure and not an answer.',
    nextAction: 'Wait, follow up, or ask someone else.',
  },
  answered: {
    label: 'Answered',
    meaning: 'The recipient replied. An answer does not change accepted requirements.',
    nextAction: 'Read the answer; propose a change if it needs one.',
  },
  declined: {
    label: 'Declined',
    meaning: 'The recipient said they will not answer this question.',
    nextAction: 'Read their reason, or ask someone else.',
  },
  cancelled: {
    label: 'Cancelled',
    meaning: 'The asker withdrew this question. A late answer is kept as history only.',
    nextAction: 'No action needed.',
  },
  connected: {
    label: 'Connected',
    meaning: 'The adapter was observed recently. Connection alone says nothing about what the agent knows.',
    nextAction: 'See the acknowledgement row for what the agent confirmed.',
  },
  nothingQueued: {
    label: 'No updates queued',
    meaning: 'The coordinator has nothing waiting for this run.',
    nextAction: 'No action needed.',
  },
  notReceivedByAdapter: {
    label: 'Not yet received by the adapter',
    meaning: 'Updates are queued, but the adapter has not reported receiving them.',
    nextAction: 'Check that the adapter is running and connected.',
  },
  receivedByAdapter: {
    label: 'Received by the adapter',
    meaning:
      'The adapter reports receiving every queued update. Receipt is not the same as the agent seeing it.',
    nextAction: 'See the context row for whether the agent was given it.',
  },
  contextSupplied: {
    label: 'Context supplied at a checkpoint',
    meaning: 'The adapter or a hook reports giving every received update to the agent.',
    nextAction: 'See the acknowledgement row for the agent’s response.',
  },
  noContextYet: {
    label: 'No context supplied',
    meaning: 'Nothing has been given to the agent through this connection.',
    nextAction: 'No action needed.',
  },
  notAcknowledged: {
    label: 'Not acknowledged',
    meaning: 'This run has not acknowledged any task versions.',
    nextAction: 'Connect the run and let it reach a checkpoint.',
  },
  acknowledgedOlderVersion: {
    label: 'Acknowledged an older version',
    meaning:
      'The run acknowledged versions that are no longer current. It has not acknowledged the current ones.',
    nextAction: 'Let the run reach a checkpoint so it can see the current versions.',
  },
  acknowledgedBeforeDisconnect: {
    label: 'Acknowledged before disconnecting',
    meaning:
      'The run acknowledged these versions, then disconnected. What it knows now cannot be observed until it reconnects.',
    nextAction: 'Reconnect, then let the run acknowledge again.',
  },
  acknowledgedBeforeContextRefresh: {
    label: 'Acknowledged before context refresh; continuity unconfirmed',
    meaning:
      'The run acknowledged these versions, then resumed or compacted. Whether it still has that context could not be observed.',
    nextAction: 'Let the run reach a checkpoint so it can acknowledge again.',
  },
  acknowledgedBeforeCheckoutChange: {
    label: 'Acknowledged before the checkout changed',
    meaning:
      'The run acknowledged these versions in a checkout that has changed since, or can no longer be identified. The acknowledgement may not apply to the code now in front of it.',
    nextAction: 'Let the run reach a checkpoint in its current checkout.',
  },
  transportUpToDate: {
    label: 'Up to date with the coordinator',
    meaning: 'Every update up to the shown sequence number has arrived. Other rows reflect that point.',
    nextAction: 'No action needed.',
  },
  transportCatchingUp: {
    label: 'Catching up',
    meaning: 'Earlier updates are still arriving. Other rows may be behind until they have.',
    nextAction: 'Wait a moment; rows update as updates arrive.',
  },
  transportGap: {
    label: 'Missing updates; fetching them',
    meaning: 'Some updates did not arrive. Other rows are not current until the missing ones are fetched.',
    nextAction: 'Wait while the missing updates are fetched, or reload.',
  },
  transportSnapshotRequired: {
    label: 'Reloading the full state',
    meaning: 'Too much was missed to fetch update by update. Other rows are not current until it reloads.',
    nextAction: 'Wait for the reload, or reload the page.',
  },
  transportUnknown: {
    label: 'Update stream state unknown',
    meaning: 'Whether every update has arrived cannot be told. Other rows may be out of date.',
    nextAction: 'Reconnect, then refresh state.',
  },
  checkoutCurrent: {
    label: 'Same checkout',
    meaning: 'The run is working in the checkout its context was given for.',
    nextAction: 'No action needed.',
  },
  checkoutChanged: {
    label: 'Checkout changed',
    meaning:
      'The run’s checkout changed after its context was given. Earlier acknowledgements may not apply.',
    nextAction: 'Let the run reach a checkpoint in its current checkout.',
  },
  checkoutUnknown: {
    label: 'Checkout unknown',
    meaning: 'Which checkout the run is working in could not be observed.',
    nextAction: 'Reconnect the run from its checkout.',
  },
  noHandoffToAdopt: {
    label: 'No handoff to adopt',
    meaning: 'This package does not consume another package’s output.',
    nextAction: 'No action needed.',
  },
  handoffNotAdopted: {
    label: 'Handoff available; not adopted',
    meaning: 'A handoff was published for this package. The consumer has not declared that it uses it.',
    nextAction: 'Ask the consumer to evaluate it.',
  },
  usingHandoff: {
    label: 'Using a declared handoff',
    meaning:
      'The consumer declared that it uses this exact revision. That is not proof it was run or checked.',
    nextAction: 'Inspect the declared revision.',
  },
  replacementAvailable: {
    label: 'Replacement available; older handoff still selected',
    meaning:
      'A newer revision was published. The consumer stays on its selected revision until it explicitly adopts the new one.',
    nextAction: 'Ask the consumer to evaluate the replacement.',
  },
  noImplementationReported: {
    label: 'No implementation reported',
    meaning: 'The agent has not reported applying anything.',
    nextAction: 'No action needed yet.',
  },
  implementationReported: {
    label: 'Agent reports it applied the current versions',
    meaning: 'This is the agent’s own report, not proof. Checks are recorded separately.',
    nextAction: 'See the verification row for recorded checks.',
  },
  implementationReportedOlder: {
    label: 'Agent reported applying older versions',
    meaning: 'The agent’s last report refers to versions that are no longer current.',
    nextAction: 'Ask the agent to report against the current versions.',
  },
  checkedPassedAgentReport: {
    label: 'Agent reports check passed',
    meaning:
      'The agent itself reports that the named check passed on this candidate. This is the agent’s own report: no team member’s runner or reviewer confirmed it.',
    nextAction: 'Run the agreed check yourself, or ask for a participant-collected result.',
  },
  checkedPassedParticipant: {
    label: 'Checked (participant-collected): passed',
    meaning:
      'A team member’s local runner ran the named check on this candidate and it passed. It is not independent verification, and it counts only once the criterion owner accepts it.',
    nextAction: 'Inspect the candidate and its source.',
  },
  checkedPassedHumanReview: {
    label: 'Human review: passed',
    meaning:
      'A person reviewed this candidate against the named criterion and recorded a pass. It is one person’s judgement, not an automated check.',
    nextAction: 'Inspect the candidate and who reviewed it.',
  },
  checkedOlderRevision: {
    label: 'Checked against an older revision',
    meaning:
      'The recorded result is for older inputs. It stays as history; the current inputs are unchecked.',
    nextAction: 'Run the agreed check on the current candidate.',
  },
  checkFailed: {
    label: 'Check failed',
    meaning: 'The named check ran on this candidate and failed.',
    nextAction: 'Inspect the output and the inputs that were checked.',
  },
  checkCouldNotRun: {
    label: 'Check could not run',
    meaning: 'The check itself errored, so it says nothing about the candidate.',
    nextAction: 'Fix the check environment and run it again.',
  },
  assemblyConflict: {
    label: 'Candidate could not be assembled',
    meaning: 'The selected inputs did not combine. This is an assembly failure, not a failing check.',
    nextAction: 'Resolve the conflict between the selected inputs.',
  },
  uncertainEffects: {
    label: 'Earlier action may already have happened',
    meaning: 'A command timed out, so its outcome is unknown until it is reconciled.',
    nextAction: 'Inspect what already happened before retrying.',
  },
  waitingForYourAgent: {
    label: 'Waiting for your agent’s answer',
    meaning:
      'Another agent asked your agent a question. No answer has been observed yet; silence is not a failure.',
    nextAction: 'Check your local session. Your agent can receive the question at its next checkpoint.',
  },
  notCurrent: {
    label: 'Not current',
    meaning:
      'Updates are missing or still arriving, so this shows the last known state. It may be behind what has happened since.',
    nextAction: 'Wait for the missing updates, or reload.',
  },
  accessRemoved: {
    label: 'You no longer have access',
    meaning: 'Your access to this project was removed. Everything shown from it has been cleared.',
    nextAction: 'Ask a project admin if you think this is a mistake.',
  },
  noAccess: {
    label: 'No access',
    meaning: 'You are not a current member of this project, so nothing from it is shown.',
    nextAction: 'Ask a project admin for an invitation link.',
  },
  invitationUnusable: {
    label: 'This invitation link can’t be used',
    meaning:
      'It has expired, been revoked or already been used, or it belongs to a different project. The coordinator does not say which.',
    nextAction: 'Ask the person who invited you for a new link.',
  },
  readFailed: {
    label: 'Could not load',
    meaning: 'This read failed or returned data that could not be checked. Nothing shown here is current.',
    nextAction: 'Reload the page.',
  },
  coordinatorUnavailable: {
    label: 'Coordinator not connected',
    meaning: 'This build has no live coordinator connection, so no project state can be shown.',
    nextAction: 'Nothing here is current. Try again once the coordinator client is available.',
  },
} as const satisfies Record<string, StatusText>;

/** How much is known about a client capability (AC10). Never shown as permission. */
export const CAPABILITY_STATE_TEXT = {
  documented: {
    label: 'Documented upstream',
    meaning: 'The client’s documentation describes this. It has not been seen working here.',
    nextAction: 'No action needed.',
  },
  detected: {
    label: 'Detected locally',
    meaning: 'The adapter detected support in this client version. No recorded test has confirmed it.',
    nextAction: 'No action needed.',
  },
  verified: {
    label: 'Confirmed by a recorded test',
    meaning: 'A recorded real-client test showed this working for this client version.',
    nextAction: 'No action needed.',
  },
  disabled: {
    label: 'Unavailable',
    meaning: 'This control is not available for this connection. The reason is shown alongside.',
    nextAction: 'See the reason.',
  },
} as const satisfies Record<'documented' | 'detected' | 'verified' | 'disabled', StatusText>;
