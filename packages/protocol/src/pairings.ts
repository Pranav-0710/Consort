// Device-code pairing for local adapters and evidence collectors (#21, ADR 0001 item 9).
//
//   POST /v1/projects/:id/pairings          start: unauthenticated, rate-limited
//   POST /v1/projects/:id/pairings/review   a signed-in member looks a request up by user code
//   POST /v1/projects/:id/pairings/poll     the adapter waits for the decision
//
// Approval and denial are the commands `pairing.confirm` and `pairing.deny`. The adapter gets a
// secret device code to poll with and a short user code for its person to type into the web
// panel, never into an agent conversation. The platform credential is returned once, by the
// first poll after approval, and only its hash is stored. Pairing never asks for, reads or stores
// a Claude, ChatGPT or GitHub credential.
import { z } from 'zod';

import { commitSha, repositoryRef, shortText, versionNumber } from './commands/common.js';
import { ProtocolVersionSchema } from './envelope.js';
import { idSchema } from './ids.js';

/** What can be paired: a local agent adapter, or a check runner that submits evidence. */
export const PAIRING_KINDS = ['adapter', 'evidence_collector'] as const;
export type PairingKind = (typeof PAIRING_KINDS)[number];

/** A device code as issued: `consort_device_` and 32 random bytes in base64url. */
export const DEVICE_CODE = /^consort_device_[A-Za-z0-9_-]{43}$/;
export const deviceCode = z.string().regex(DEVICE_CODE, 'expected a device code');

/** A credential as issued: `consort_adapter_` or `consort_collector_`, then 32 random bytes. */
export const PAIRED_CREDENTIAL = /^consort_(?:adapter|collector)_[A-Za-z0-9_-]{43}$/;

/**
 * User codes use 20 consonants, so no code spells a word and none is confused with a digit.
 * Eight of them give about 2.6 × 10^10 codes, and each lives for minutes.
 */
export const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
export const USER_CODE_LENGTH = 8;

/** As people type it: either case, with or without the dash or a space in the middle. */
export const userCode = z
  .string()
  .regex(
    /^[BCDFGHJKLMNPQRSTVWXZ]{4}[- ]?[BCDFGHJKLMNPQRSTVWXZ]{4}$/i,
    'expected a user code such as BCDF-GHJK',
  );

/** The form a user code is hashed in: upper case, no separator. */
export function normalizeUserCode(code: string): string {
  return code.toUpperCase().replace(/[- ]/g, '');
}

/** How a user code is shown: `BCDF-GHJK`. */
export function displayUserCode(normalized: string): string {
  return `${normalized.slice(0, 4)}-${normalized.slice(4)}`;
}

/** The checkout the adapter reports. Reported, not verified: it never proves membership. */
export const ReportedCheckoutSchema = z.strictObject({
  repository: repositoryRef,
  worktree: shortText,
  branch: shortText,
  commit: commitSha,
  dirty: z.boolean(),
});

/** `POST /v1/projects/:id/pairings`. */
export const StartPairingRequestSchema = z.strictObject({
  kind: z.enum(PAIRING_KINDS),
  /** A name the person recognises, such as the machine's hostname. */
  machine_label: shortText,
  /** The operating system, as the adapter names it, such as `macOS 27.0`. */
  os: shortText,
  client: z.strictObject({ name: shortText, version: shortText }),
  adapter_version: shortText,
  /** The version the adapter speaks. An unsupported one is refused before it pairs. */
  protocol_version: ProtocolVersionSchema,
  checkout: ReportedCheckoutSchema.optional(),
});
export type StartPairingRequest = z.infer<typeof StartPairingRequestSchema>;

const when = z.iso.datetime({ offset: true });

/** What the adapter is told when it starts. The device code is shown here and nowhere else. */
export const StartPairingResponseSchema = z.strictObject({
  pairing_id: idSchema('pairing'),
  device_code: deviceCode,
  /** Shown as `BCDF-GHJK`. */
  user_code: z.string().regex(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/),
  expires_at: when,
  /** Poll no faster than this. Provisional (#69). */
  interval_seconds: z.int().min(1).max(3600),
});
export type StartPairingResponse = z.infer<typeof StartPairingResponseSchema>;

/** `POST /v1/projects/:id/pairings/review`. The code travels in the body, never the URL. */
export const ReviewPairingRequestSchema = z.strictObject({ user_code: userCode });

/** Everything the person sees before approving, so a wrong machine or checkout shows first. */
export const PairingReviewSchema = z.strictObject({
  pairing_id: idSchema('pairing'),
  /** Name it as `expected_versions.record_version` when approving or denying. */
  record_version: versionNumber,
  kind: z.enum(PAIRING_KINDS),
  machine_label: shortText,
  os: shortText,
  client: z.strictObject({ name: shortText, version: shortText }),
  adapter_version: shortText,
  protocol_version: ProtocolVersionSchema,
  /** Everything above and this checkout come from the adapter itself. */
  reported_by: z.literal('adapter'),
  checkout: ReportedCheckoutSchema.nullable(),
  requested_at: when,
  expires_at: when,
});
export type PairingReview = z.infer<typeof PairingReviewSchema>;

/** `POST /v1/projects/:id/pairings/poll`. */
export const PollPairingRequestSchema = z.strictObject({ device_code: deviceCode });

/**
 * The decision, as the adapter sees it. `issued` is answered once: the credential is not stored,
 * so a lost answer cannot be repeated and every later poll says `consumed`. Re-pair if that
 * happens.
 */
export const PollPairingResponseSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('pending'), expires_at: when, interval_seconds: z.int().min(1) }),
  z.strictObject({ status: z.literal('denied') }),
  z.strictObject({ status: z.literal('expired') }),
  z.strictObject({ status: z.literal('consumed') }),
  z.strictObject({
    status: z.literal('issued'),
    project_id: idSchema('project'),
    kind: z.enum(PAIRING_KINDS),
    /** A `cred_` ID for an adapter, a `col_` ID for an evidence collector. */
    credential_id: z.union([idSchema('credential'), idSchema('collector')]),
    credential: z.string().regex(PAIRED_CREDENTIAL),
    /** The packages the approver allowed, every one of which they owned. */
    package_ids: z.array(idSchema('package')).min(1),
  }),
]);
export type PollPairingResponse = z.infer<typeof PollPairingResponseSchema>;
