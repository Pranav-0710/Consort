// The data seam between screens and wherever project state comes from. Screens depend only on
// this interface. A production build reads the live coordinator (data/coordinator.ts) at the
// page's own origin, which serves both the app and the API (#18). The dev server uses the
// walkthrough fixture, or the coordinator through its proxy when `VITE_COORDINATOR_URL` is set.
//
// Reads are subscriptions, not one-shot promises: a live source pushes a new snapshot whenever
// its stream delivers, marks what it holds as stale while a gap is being filled (rule C07), and
// drops everything it held when access is removed (rule H06).
import type { InvitationPreview, ProtocolError, Role } from '@consort/protocol';

import type { ConnectionPanel, FeatureRoom, ProjectList, ProjectOverview } from './types';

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
  /** The viewer is not a member of what was asked for. Carries no value, not even a name. */
  | { readonly state: 'no_access' }
  | { readonly state: 'unavailable'; readonly error: unknown };

export type Listener<T> = (snapshot: Snapshot<T>) => void;
export type Unsubscribe = () => void;

export interface SignedInUser {
  readonly user_id: string;
  /** The GitHub login. Display data only, never identity. */
  readonly login: string;
}

/** Who is signed in, as the coordinator last said. */
export type Session =
  | { readonly state: 'loading' }
  | { readonly state: 'signed_in'; readonly user: SignedInUser; readonly expires_at: string }
  /** `expired`: this page was signed in, and the session then ended or was refused. */
  | { readonly state: 'signed_out'; readonly expired: boolean }
  | { readonly state: 'unavailable'; readonly error: unknown };

/**
 * What an invitation offers. `unusable` covers every link the coordinator refuses: expired,
 * revoked, used or another project's. It answers them all with one code, `invitation_invalid`.
 */
export type InvitationAnswer =
  | { readonly state: 'ready'; readonly preview: InvitationPreview }
  | { readonly state: 'unusable' }
  | { readonly state: 'signed_out' }
  | { readonly state: 'unavailable'; readonly error: unknown };

export type AcceptAnswer =
  | { readonly state: 'accepted'; readonly project_id: string; readonly role: Role }
  | { readonly state: 'already_a_member' }
  | { readonly state: 'unusable' }
  | { readonly state: 'signed_out' }
  /** It may have been accepted. Accepting again with the same request ID is safe. */
  | { readonly state: 'unknown' }
  | { readonly state: 'refused'; readonly error: ProtocolError };

export type CreateInvitationAnswer =
  /** The token is shown once: the coordinator keeps only its hash. */
  | { readonly state: 'created'; readonly token: string; readonly role: Role; readonly expires_at: string }
  /** Created by an earlier attempt, whose answer was lost, so the link can't be shown. */
  | { readonly state: 'created_link_lost' }
  /** It may have been created. Sending again asks about the same request, never a second one. */
  | { readonly state: 'unknown' }
  | { readonly state: 'refused'; readonly message: string };

/** One invitation the person asked for. `send` again after `unknown`; it never creates a second. */
export interface InvitationRequest {
  send(): Promise<CreateInvitationAnswer>;
}

/** Signing in, and joining a project. Every call is checked by the coordinator, never here. */
export interface Account {
  session(listener: (session: Session) => void): Unsubscribe;
  /** Where the browser goes to sign in with GitHub. Undefined when this build can't sign in. */
  readonly signInUrl: string | undefined;
  /** Resolves true once the coordinator revoked this session. */
  signOut(): Promise<boolean>;
  previewInvitation(projectId: string, token: string): Promise<InvitationAnswer>;
  /** `requestId` must stay the same for every attempt to accept the same link. */
  acceptInvitation(projectId: string, token: string, requestId: string): Promise<AcceptAnswer>;
  inviteMember(projectId: string, role: Role): InvitationRequest;
}

export interface DataSource {
  /** Shown in the shell so nobody mistakes fixture data for a live project. */
  readonly kind: 'fixture' | 'unavailable' | 'coordinator';
  /** The clock observation expiries are judged against, in milliseconds since the epoch. */
  now(): number;
  readonly account: Account;
  /** The projects the viewer is a member of, each as its own coordinator says. */
  projects(listener: Listener<ProjectList>): Unsubscribe;
  /** Delivers `no_access` when the viewer is not a member. */
  overview(projectId: string, listener: Listener<ProjectOverview>): Unsubscribe;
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

/** Without a coordinator: every read and action reports that none is connected. */
export const unavailableSource: DataSource = {
  kind: 'unavailable',
  now: () => Date.now(),
  account: {
    session: (listener) => {
      listener({ state: 'unavailable', error: new DataUnavailableError() });
      return () => undefined;
    },
    signInUrl: undefined,
    signOut: () => Promise.resolve(false),
    previewInvitation: () => Promise.resolve({ state: 'unavailable', error: new DataUnavailableError() }),
    acceptInvitation: () => Promise.resolve({ state: 'unknown' }),
    inviteMember: () => ({ send: () => Promise.resolve({ state: 'refused', message: UNAVAILABLE }) }),
  },
  projects: unavailable,
  overview: (_projectId, listener) => unavailable(listener),
  featureRoom: (_featureId, listener) => unavailable(listener),
  connections: unavailable,
};

const UNAVAILABLE = 'No coordinator is connected in this build, so nothing was sent.';

export type SourceChoice =
  | { readonly kind: 'coordinator'; readonly baseUrl: string }
  | { readonly kind: 'fixture' }
  | { readonly kind: 'unavailable' };

/**
 * Which data source this build uses. The coordinator sends no CORS headers, so the app always
 * talks to its own origin: in production that origin serves the API too (#18), and in dev
 * vite.config.ts proxies `/v1` and `/auth` to `VITE_COORDINATOR_URL`. Fixtures load only in
 * Vite's `development` mode, which `vite build` never uses unless asked with
 * `--mode development`, whatever NODE_ENV says. The `no-fixtures-in-build` plugin in
 * vite.config.ts fails any build that includes them anyway.
 */
export function chooseDataSource(env: {
  readonly mode: string;
  readonly coordinatorUrl: unknown;
  readonly origin: string | undefined;
}): SourceChoice {
  const live =
    env.mode !== 'development' || (typeof env.coordinatorUrl === 'string' && env.coordinatorUrl !== '');
  if (live) {
    // Only an http(s) page has an origin the API can be on (not a file:// or opaque origin).
    return env.origin !== undefined && /^https?:\/\//.test(env.origin)
      ? { kind: 'coordinator', baseUrl: env.origin }
      : { kind: 'unavailable' };
  }
  return { kind: 'fixture' };
}

export async function loadDataSource(): Promise<DataSource> {
  const choice = chooseDataSource({
    mode: import.meta.env.MODE,
    coordinatorUrl: import.meta.env['VITE_COORDINATOR_URL'],
    origin: typeof window === 'undefined' ? undefined : window.location.origin,
  });
  switch (choice.kind) {
    case 'coordinator': {
      const { createCoordinatorSource } = await import('./coordinator');
      return createCoordinatorSource({ baseUrl: choice.baseUrl });
    }
    case 'fixture':
      // Checked again here so Vite drops the import from production builds.
      if (import.meta.env.MODE === 'development') {
        const { createFixtureSource } = await import('../fixtures/walkthrough');
        return createFixtureSource();
      }
      return unavailableSource;
    case 'unavailable':
      return unavailableSource;
  }
}
