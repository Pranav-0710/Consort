// The data seam between screens and wherever project state comes from. Screens depend only on
// this interface. Dev builds use the walkthrough fixture; production uses `unavailableSource`
// until the coordinator client (#27) provides a real implementation.
import type { ConnectionPanel, FeatureRoom, ProjectOverview } from './types';

export interface DataSource {
  /** Shown in the shell so nobody mistakes fixture data for a live project. */
  readonly kind: 'fixture' | 'unavailable';
  overview(): Promise<ProjectOverview>;
  /** `null` when the feature does not exist or is not visible to the viewer. */
  featureRoom(featureId: string): Promise<FeatureRoom | null>;
  connections(): Promise<ConnectionPanel>;
}

/** Thrown when no data source can answer. Screens show this honestly instead of empty data. */
export class DataUnavailableError extends Error {
  constructor() {
    super('No coordinator connection is available in this build.');
    this.name = 'DataUnavailableError';
  }
}

/** Production until #27: every read reports that no coordinator is connected. */
export const unavailableSource: DataSource = {
  kind: 'unavailable',
  overview: () => Promise.reject(new DataUnavailableError()),
  featureRoom: () => Promise.reject(new DataUnavailableError()),
  connections: () => Promise.reject(new DataUnavailableError()),
};

/**
 * Picks the data source for this build. Fixtures sit behind a dynamic import guarded by
 * `import.meta.env.DEV`, which Vite replaces with `false` in production so the bundler drops
 * the import and the fixture module never ships.
 */
export async function loadDataSource(): Promise<DataSource> {
  if (import.meta.env.DEV) {
    const { createFixtureSource } = await import('../fixtures/walkthrough');
    return createFixtureSource();
  }
  return unavailableSource;
}
