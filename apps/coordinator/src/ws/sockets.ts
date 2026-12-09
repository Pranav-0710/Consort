// What a subscription needs from a WebSocket, and what is remembered about each one (#13).
//
// Sockets use the hibernation API, so the object can leave memory while they stay open. All that
// is known about a socket therefore lives in its attachment and its tags, never in a field.
import { isId } from '@consort/protocol';

import { isPrincipal, principalKey, type Principal } from '../mutations/principal.js';

/** The part of a hibernatable WebSocket the coordinator uses. */
export interface Socket {
  send(text: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

/** The object's open sockets. Production passes `ctx.getWebSockets`. */
export interface SocketHost {
  sockets(tag?: string): readonly Socket[];
}

export const NO_SOCKETS: SocketHost = { sockets: () => [] };

/** Who is connecting, as the Worker authenticated it. Never read from the client's own headers. */
export interface SocketIdentity {
  readonly principal: Principal;
  /** The session or credential it signed in with, so revoking that one closes its sockets. */
  readonly credential: string;
}

const CREDENTIAL = /^[A-Za-z0-9_-]{1,128}$/;

export function isSocketIdentity(value: unknown): value is SocketIdentity {
  if (value === null || typeof value !== 'object') return false;
  const identity = value as Record<string, unknown>;
  const credential = identity['credential'];
  return isPrincipal(identity['principal']) && typeof credential === 'string' && CREDENTIAL.test(credential);
}

/**
 *   new       connected, no hello yet: nothing is sent
 *   live      subscribed: frames flow
 *   snapshot  told to take a snapshot: nothing is sent until it says hello again with its cursor
 *   closed    closing or gone: never sent anything again
 */
export type SocketState = 'new' | 'live' | 'snapshot' | 'closed';

export interface Attachment extends SocketIdentity {
  readonly state: SocketState;
  /** The run an adapter's connection is bound to. Null for people. */
  readonly run_id: string | null;
  /** The run's connection generation. 0 for people, whose tabs do not replace each other. */
  readonly generation: number;
  /** Web only: the last event sent, and the last one acknowledged. */
  readonly position: number;
  readonly acked: number;
  /** The standing the subscription began under (`View.stamp`). */
  readonly stamp: string;
  /** When it opened, in milliseconds since the epoch, so one that never says hello can be closed. */
  readonly opened_at: number;
}

/** The socket's attachment. One that cannot be read counts as closed. */
export function attachmentOf(socket: Socket): Attachment | undefined {
  const value = socket.deserializeAttachment() as Partial<Attachment> | null | undefined;
  if (value === null || typeof value !== 'object' || !isSocketIdentity(value)) return undefined;
  const attachment = value as Attachment;
  const bound = attachment.run_id === null || isId('run', attachment.run_id);
  return bound && attachment.state !== 'closed' ? attachment : undefined;
}

export function update(socket: Socket, change: Partial<Attachment>): void {
  socket.serializeAttachment({ ...(socket.deserializeAttachment() as Attachment), ...change });
}

export const runTag = (runId: string) => `run:${runId}`;

/** A Durable Object allows at most 10 tags of 256 characters on one socket. */
export function tagsFor(attachment: Attachment): string[] {
  return [
    `principal:${principalKey(attachment.principal)}`,
    `credential:${attachment.credential}`,
    `generation:${attachment.generation}`,
    ...(attachment.run_id === null ? [] : [runTag(attachment.run_id)]),
  ];
}

/** Which sockets to close. Every given field must match. */
export interface SubscriptionFilter {
  /** A person's own sockets and those of every agent they paired. */
  readonly user_id?: string;
  readonly principal?: Principal;
  readonly credential?: string;
  readonly run_id?: string;
  /** Only connections of this generation or older. Requires `run_id`. */
  readonly max_generation?: number;
}

export function matches(attachment: Attachment, filter: SubscriptionFilter): boolean {
  const { principal } = attachment;
  const user = principal.kind === 'evidence_collector' ? undefined : principal.user_id;
  return (
    (filter.user_id === undefined || filter.user_id === user) &&
    (filter.principal === undefined || principalKey(filter.principal) === principalKey(principal)) &&
    (filter.credential === undefined || filter.credential === attachment.credential) &&
    (filter.run_id === undefined || filter.run_id === attachment.run_id) &&
    (filter.max_generation === undefined || attachment.generation <= filter.max_generation)
  );
}

/** The narrowest tag that holds every match, or undefined to look through all sockets. */
export function tagFor(filter: SubscriptionFilter): string | undefined {
  if (filter.run_id !== undefined) return runTag(filter.run_id);
  if (filter.credential !== undefined) return `credential:${filter.credential}`;
  if (filter.principal !== undefined) return `principal:${principalKey(filter.principal)}`;
  return undefined;
}
