/** Paths of the app's screens (FIRST_RELEASE_SPEC §3). */
export const ROUTES = {
  /** The viewer's projects. */
  home: '/',
  signIn: '/sign-in',
  project: (projectId: string) => `/projects/${encodeURIComponent(projectId)}`,
  /** An invitation link. Its token travels in the fragment, which browsers never send to a server. */
  invite: (projectId: string, token?: string) =>
    `/invite/${encodeURIComponent(projectId)}${token === undefined ? '' : `#${token}`}`,
  featureRoom: (featureId: string) => `/features/${encodeURIComponent(featureId)}`,
  connection: '/connection',
} as const;
