// Content safety for command payloads (rule H12, stress E06 to E08, issue #26).
//
// Free text is kept inert: it is normalized and stored as plain text, never as HTML, so nothing
// the server returns has been rendered or rewritten into markup. Rendering escapes it (#41).
// Links are a separate, stricter shape: `https` only, no user info, stored as untrusted and
// never fetched by the coordinator, the adapter or any tool. Runtime-neutral like the rest of
// this package, so this file parses links by hand instead of using a platform URL parser.
import { z } from 'zod';

import { COMMAND_PAYLOADS, type CommandPayload, type CommandType } from './commands/index.js';
import { protocolError, type ProtocolError } from './errors.js';
import { findSecretIn } from './secrets.js';

// Bidirectional embeddings, overrides and isolates (U+202A to U+202E, U+2066 to U+2069) can make
// text display in a different order from the one it is stored in. They are removed. The
// directional marks (U+200E, U+200F, U+061C) only nudge neighbouring characters and are kept.
const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/g;
// Invisible format characters that plain text has no use for and that can hide content: the
// soft hyphen, Mongolian vowel separator, zero-width space, word joiner and invisible operators,
// the deprecated format controls, the byte-order mark, interlinear annotation marks, and the tag
// characters (U+E0000 to U+E007F), which models read but people cannot see. Characters words
// need are kept: zero-width joiner and non-joiner (emoji, Indic and Persian scripts), variation
// selectors, and the directional marks.
const INVISIBLE = /[\u00AD\u180E\u200B\u2060-\u2064\u206A-\u206F\uFEFF\uFFF9-\uFFFB\u{E0000}-\u{E007F}]/gu;
/** C0 controls except tab and line feed, DEL, and the C1 controls. */
function isRemovedControl(code: number): boolean {
  return (code <= 0x1f && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f);
}

function removeControls(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (!isRemovedControl(text.charCodeAt(i))) out += text[i];
  }
  return out;
}

// Unpaired UTF-16 surrogates are not text; they become the replacement character.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Text as it is stored: unpaired surrogates replaced, every line break as `\n`, control,
 * bidirectional-override and invisible format characters removed, then NFC. Composition comes
 * last because removing a character can bring a base and its combining mark together. Markup is
 * left exactly as written.
 */
export function normalizeText(text: string): string {
  const lines = text.replace(LONE_SURROGATE, '\uFFFD').replace(/\r\n?|[\u2028\u2029\u0085]/g, '\n');
  return removeControls(lines).replace(BIDI_CONTROLS, '').replace(INVISIBLE, '').normalize('NFC');
}

/** `value` with every string in it normalized. Object keys are left alone: schemas restrict them. */
export function normalizeStrings<T>(value: T): T {
  if (typeof value === 'string') return normalizeText(value) as T;
  if (Array.isArray(value)) return value.map((item) => normalizeStrings(item)) as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, normalizeStrings(child)]),
    ) as T;
  }
  return value;
}

export type SanitizeResult<T extends CommandType> =
  | { readonly ok: true; readonly payload: CommandPayload<T> }
  | { readonly ok: false; readonly error: ProtocolError };

/**
 * The payload as the coordinator stores it, or the reason it is refused:
 * - `secret_detected` naming the field, when any text holds a recognised credential, checked
 *   both as sent and after normalization (removing controls can join a split token);
 * - `invalid_payload` or `payload_too_large`, when the normalized payload no longer fits its
 *   schema, for example text that was only control characters is now empty.
 * Neither error carries any submitted content.
 */
export function sanitizePayload<T extends CommandType>(
  type: T,
  payload: CommandPayload<T>,
): SanitizeResult<T> {
  const normalized = normalizeStrings(payload);
  const secret = findSecretIn(normalized) ?? findSecretIn(payload);
  if (secret !== undefined) {
    return { ok: false, error: protocolError('secret_detected', { field: secret.field }) };
  }
  const parsed = COMMAND_PAYLOADS[type].safeParse(normalized);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = ['payload', ...(issue?.path ?? []).map(String)].join('.');
    return issue?.code === 'too_big'
      ? { ok: false, error: protocolError('payload_too_large', { field, limit: Number(issue.maximum) }) }
      : { ok: false, error: protocolError('invalid_payload', { field }) };
  }
  return { ok: true, payload: parsed.data as CommandPayload<T> };
}

/** Longest link accepted. */
export const LINK_MAX_CHARS = 2048;

// Printable ASCII only: a non-ASCII host must arrive as punycode and anything else
// percent-encoded, so what is stored is exactly what any parser will read. Backslashes are
// refused because browsers read them as `/` in https URLs, which can move the host.
const LINK_CHARS = /^[\x21-\x5B\x5D-\x7E]+$/;
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const HOST_NAME = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`);

function isPort(text: string): boolean {
  return /^[0-9]{1,5}$/.test(text) && Number(text) <= 65535;
}

function isIpv4(text: string): boolean {
  const parts = text.split('.');
  return parts.length === 4 && parts.every((part) => /^[0-9]{1,3}$/.test(part) && Number(part) <= 255);
}

/** An IPv6 address as written inside brackets: eight groups, or fewer with one `::`. */
function isIpv6(text: string): boolean {
  const halves = text.split('::');
  if (halves.length > 2) return false;
  const groups = halves.flatMap((half) => (half === '' ? [] : half.split(':')));
  let count = groups.length;
  const last = groups[groups.length - 1];
  if (last !== undefined && last.includes('.')) {
    if (!isIpv4(last)) return false;
    groups.pop();
    count += 1;
  }
  if (!groups.every((group) => /^[0-9A-Fa-f]{1,4}$/.test(group))) return false;
  return halves.length === 2 ? count <= 7 : count === 8;
}

/** A host name or bracketed IPv6 address, then an optional port from 0 to 65535. */
function isAuthority(authority: string): boolean {
  let host = authority;
  let port: string | undefined;
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close === -1) return false;
    host = authority.slice(1, close);
    const after = authority.slice(close + 1);
    if (after !== '') {
      if (!after.startsWith(':')) return false;
      port = after.slice(1);
    }
    if (!isIpv6(host)) return false;
  } else {
    const colon = authority.indexOf(':');
    if (colon !== -1) {
      host = authority.slice(0, colon);
      port = authority.slice(colon + 1);
    }
    if (!HOST_NAME.test(host)) return false;
  }
  return port === undefined || isPort(port);
}

/**
 * Whether `value` is a link Consort will store: `https`, a host, and no user info. It says
 * nothing about where the link points: a link to localhost, a private address or a metadata
 * service is accepted as data and, like every link, is never fetched (stress E07).
 */
export function isUntrustedLink(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > LINK_MAX_CHARS || !LINK_CHARS.test(value)) return false;
  const scheme = /^https:\/\//i.exec(value);
  if (scheme === null) return false;
  const rest = value.slice(scheme[0].length);
  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  return !authority.includes('@') && isAuthority(authority);
}

/** A link field: stored as untrusted data and never fetched. For #49 and #54 to adopt. */
export const untrustedLink = z
  .string()
  .max(LINK_MAX_CHARS)
  .refine(isUntrustedLink, 'expected an https link with no user name or password');
