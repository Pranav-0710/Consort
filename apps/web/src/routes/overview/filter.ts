import type { FeatureSummary } from '../../data/types';

export type FeatureFilter = 'all' | 'owned';

/**
 * Owned work: features the viewer is responsible for or owns a package in. Filtering changes
 * only what is listed; it never changes who may do what. Watching has no record yet, so there
 * is no watched filter.
 */
export function filterFeatures(
  features: readonly FeatureSummary[],
  filter: FeatureFilter,
  viewerId: string,
): readonly FeatureSummary[] {
  if (filter === 'all') return features;
  return features.filter((feature) => feature.people.some((person) => person.user_id === viewerId));
}

export const readFilter = (value: string | null): FeatureFilter => (value === 'owned' ? 'owned' : 'all');
