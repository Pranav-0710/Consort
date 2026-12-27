// Checks at the data seam. Every part of a view model that the protocol defines (run status,
// client capabilities) is parsed with the protocol's own schema before a screen renders it, so
// a malformed or newer-than-understood status is reported as unavailable, never shown as fact.
// The provisional read-model fields are typed only until the protocol defines them.
import { CapabilitiesSchema, RunStatusSchema, type RunStatus } from '@consort/protocol';

import type { ConnectionPanel, FeatureRoom, ProjectOverview } from './types';

function checkStatus(status: RunStatus): void {
  RunStatusSchema.parse(status);
}

export function validateOverview(value: ProjectOverview): void {
  for (const feature of value.features) {
    for (const agent of feature.agents) if (agent.status !== undefined) checkStatus(agent.status);
  }
}

export function validateFeatureRoom(value: FeatureRoom | null): void {
  if (value === null) return;
  for (const pkg of value.packages) if (pkg.run) checkStatus(pkg.run.status);
}

export function validateConnections(value: ConnectionPanel): void {
  for (const connection of value.connections) {
    checkStatus(connection.status);
    CapabilitiesSchema.parse(connection.capabilities);
  }
}
