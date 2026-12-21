/** Paths of the three first-release screens (FIRST_RELEASE_SPEC §3). */
export const ROUTES = {
  overview: '/',
  featureRoom: (featureId: string) => `/features/${encodeURIComponent(featureId)}`,
  connection: '/connection',
} as const;
