// The data seam between screens and wherever project state comes from. Screens depend only on
// this interface. Dev builds use the walkthrough fixture; production uses `unavailableSource`
// until the coordinator client (#27) provides a real implementation.
//
// Reads are subscriptions, not one-shot promises: a live source pushes a new snapshot whenever
// its stream delivers, marks what it holds as stale while a gap is being filled (rule C07), and
// drops everything it held when access is removed (rule H06).
import type { ConnectionPanel, FeatureRoom, ProjectOverview } from './types';

/** Why a source's last value may be behind. */
export type StaleReason = 'catching_up' | 'gap' | 'snapshot_required' | 'disconnected';

/** What a screen can know about one read at a moment. */
export type Snapshot<T> =
  | { readonly state: 'loading' }
  | { readonly state: 'ready'; readonly value: T }
  /** The last value received. Shown, but never as current. */
  | { readonly state: 'stale'; readonly value: T; readonly reason: StaleReason }
  /** The viewer lost access. Carries no value: anything cached for this read is discarded. */
  | { readonly state: 'access_removed' }
  | { readonly state: 'unavailable'; readonly error: unknown };

export type Listener<T> = (snapshot: Snapshot<T>) => void;
export type Unsubscribe = () => void;

export interface DataSource {
  /** Shown in the shell so nobody mistakes fixture data for a live project. */
  readonly kind: 'fixture' | 'unavailable' | 'coordinator';
  /** The clock observation expiries are judged against, in milliseconds since the epoch. */
  now(): number;
  overview(listener: Listener<ProjectOverview>): Unsubscribe;
  /** Delivers `null` when the feature does not exist or is not visible to the viewer. */
  featureRoom(featureId: string, listener: Listener<FeatureRoom | null>): Unsubscribe;
  connections(listener: Listener<ConnectionPanel>): Unsubscribe;
}

/** Thrown when no data source can answer. Screens show this honestly instead of empty data. */
export class DataUnavailableError extends Error {
  constructor() {
    super('No coordinator connection is available in this build.');
    this.name = 'DataUnavailableError';
  }
}

/**
 * Adapts a one-shot read to a subscription: loading, then ready or unavailable. Nothing is
 * delivered after unsubscribing.
 */
export function once<T>(read: () => Promise<T>): (listener: Listener<T>) => Unsubscribe {
  return (listener) => {
    let active = true;
    listener({ state: 'loading' });
    read().then(
      (value) => active && listener({ state: 'ready', value }),
      (error: unknown) => active && listener({ state: 'unavailable', error }),
    );
    return () => {
      active = false;
    };
  };
}

const unavailable = once<never>(() => Promise.reject(new DataUnavailableError()));

/** Production until #27: every read reports that no coordinator is connected. */
export const unavailableSource: DataSource = {
  kind: 'unavailable',
  now: () => Date.now(),
  overview: unavailable,
  featureRoom: (_featureId, listener) => unavailable(listener),
  connections: unavailable,
};

/**
 * Picks the data source for this build. Fixtures load only in Vite's `development` mode, which
 * `vite build` never uses unless asked with `--mode development`, whatever NODE_ENV says. The
 * `no-fixtures-in-build` plugin in vite.config.ts fails any build that includes them anyway.
 */
export async function loadDataSource(): Promise<DataSource> {
  if (import.meta.env.MODE === 'development') {
    const { createFixtureSource } = await import('../fixtures/walkthrough');
    return createFixtureSource();
  }
  return unavailableSource;
}
