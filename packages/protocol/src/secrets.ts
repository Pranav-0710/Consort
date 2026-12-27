// Credential detection for free text (rule H12, stress E08, issue #26).
//
// A command whose text matches a known credential format is refused with `secret_detected`, so
// the credential is never stored, queued to another agent or logged. Detection has false
// positives and false negatives: it reduces accidents and guarantees nothing. Matched text is
// never echoed back, in errors or anywhere else; only the kind of credential and the field are.

/** The kinds of credential recognised. A kind is safe to log; the matched text never is. */
export type SecretKind =
  | 'platform_credential'
  | 'github_token'
  | 'anthropic_key'
  | 'openai_key'
  | 'aws_access_key'
  | 'google_api_key'
  | 'slack_token'
  | 'stripe_key'
  | 'private_key'
  | 'jwt';

/**
 * Consort's own credentials (#19 sessions, #21 device codes and run credentials) are to be
 * issued as `consort_<kind>_<secret>`, so text that carries one can be recognised here.
 */
export const PLATFORM_CREDENTIAL_PREFIX = 'consort_';

/**
 * Kinds of platform credential issued so far. `web` is a browser session's cookie (#19),
 * `invite` an invitation's token (#20), `device` a pairing's device code, and `adapter` and
 * `collector` the credentials pairing issues (#21).
 */
export type PlatformCredentialKind = 'web' | 'invite' | 'device' | 'adapter' | 'collector';

/**
 * A platform credential: the prefix, its kind, then the secret, which must be at least 20
 * base64url characters so the `platform_credential` pattern below recognises it.
 */
export function platformCredential(kind: PlatformCredentialKind, secret: string): string {
  if (!/^[A-Za-z0-9_-]{20,}$/.test(secret)) throw new TypeError('platform credential secret is too short');
  return `${PLATFORM_CREDENTIAL_PREFIX}${kind}_${secret}`;
}

// Each pattern starts with a distinctive prefix and needs a minimum length, to keep ordinary
// prose (`sk-learn`, `ghp` in a word) from matching. Prefixes distinctive enough on their own
// match anywhere, so `TOKEN_ghp_…` and `xghp_…` are found; the short `sk-` and `AKIA` prefixes
// must not follow a letter or digit, so `risk-…` and `TAKIA…` are not. The legacy OpenAI form
// takes letters and digits only, so hyphenated prose such as `sk-learn-and-pandas-…` is not a key.
//
// Speed: matching cost must stay linear in the input, since fields reach 64 KiB. Every pattern
// but the JWT one ends in an unbounded run with nothing after it, so each start is checked in
// one pass. The JWT pattern has a `.` after each run, so it may only start where the character
// before cannot belong to a run; with `\b` instead, `-eyJ` repeated made it quadratic.
const PATTERNS: ReadonlyArray<readonly [SecretKind, RegExp]> = [
  ['platform_credential', /consort_[a-z]{2,16}_[A-Za-z0-9_-]{20,}/],
  ['github_token', /gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,}/],
  ['anthropic_key', /sk-ant-[A-Za-z0-9_-]{20,}/],
  ['openai_key', /(?<![A-Za-z0-9])sk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{32,}|[A-Za-z0-9]{32,})/],
  ['aws_access_key', /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/],
  ['google_api_key', /AIza[0-9A-Za-z_-]{35}/],
  ['slack_token', /xox[abposr]-[A-Za-z0-9-]{10,}/],
  ['stripe_key', /[rs]k_live_[A-Za-z0-9]{20,}/],
  ['private_key', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ['jwt', /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
];

// Invisible format characters (soft hyphens, zero-width spaces, joiners, tag characters) can
// split a token without changing how it looks. Stored text keeps the ones words need, so the
// scan also checks a copy with every one of them removed.
const FORMAT_CHARS = /\p{Cf}/gu;

function firstMatch(text: string): SecretKind | undefined {
  for (const [kind, pattern] of PATTERNS) {
    if (pattern.test(text)) return kind;
  }
  return undefined;
}

/** The kind of the first credential found in `text`, or undefined. */
export function findSecret(text: string): SecretKind | undefined {
  const kind = firstMatch(text);
  if (kind !== undefined) return kind;
  const visible = text.replace(FORMAT_CHARS, '');
  return visible.length === text.length ? undefined : firstMatch(visible);
}

export interface SecretFinding {
  readonly kind: SecretKind;
  /** Dotted path of the field that holds it, such as `payload.steps.3.text`. */
  readonly field: string;
}

/**
 * The first string in `value` that holds a credential, searched depth first in key order.
 * Object keys are checked too, since a record's keys are text the client chose.
 */
export function findSecretIn(value: unknown, path = 'payload'): SecretFinding | undefined {
  const stack: Array<{ value: unknown; path: string }> = [{ value, path }];
  while (stack.length > 0) {
    const next = stack.pop()!;
    if (typeof next.value === 'string') {
      const kind = findSecret(next.value);
      if (kind !== undefined) return { kind, field: next.path };
    } else if (Array.isArray(next.value)) {
      for (let i = next.value.length - 1; i >= 0; i--) {
        stack.push({ value: next.value[i], path: `${next.path}.${i}` });
      }
    } else if (next.value !== null && typeof next.value === 'object') {
      const entries = Object.entries(next.value);
      for (let i = entries.length - 1; i >= 0; i--) {
        const [key, child] = entries[i]!;
        const kind = findSecret(key);
        if (kind !== undefined) return { kind, field: next.path };
        stack.push({ value: child, path: `${next.path}.${key}` });
      }
    }
  }
  return undefined;
}

// Log hygiene. The coordinator's and adapter's loggers (`src/log/` in each) pass every line
// through `filterLogFields` with their own allowlist. Only identifiers, codes and numbers are
// logged: free text is never a log value, and a message body is logged only as its length and
// record ID (`describeText`). Auth headers, cookies, device codes and credentials are not on
// any allowlist, so they are dropped by name, and anything credential-shaped is redacted anyway.

export type LogValue = string | number | boolean | null;

/** Longest string value a log line carries. Longer ones are redacted without being scanned. */
const LOG_STRING_MAX = 128;
/** A string that is safe to log as it is: an ID, code, enum value or ISO time. */
const LOGGABLE_STRING = /^[A-Za-z0-9_.:+-]*$/;

function logString(value: string): string {
  if (value.length > LOG_STRING_MAX) return '[redacted]';
  const kind = findSecret(value);
  if (kind !== undefined) return `[redacted:${kind}]`;
  return LOGGABLE_STRING.test(value) ? value : '[redacted]';
}

/**
 * The fields of a log line that may be written. Fields not in `allowed` are dropped and counted
 * in `dropped_fields`. Strings that are not plain identifiers become `[redacted]`, and
 * credential-shaped strings `[redacted:<kind>]`. Objects, arrays and other values are dropped.
 */
export function filterLogFields(
  fields: Readonly<Record<string, unknown>>,
  allowed: ReadonlySet<string>,
): Record<string, LogValue> {
  const out: Record<string, LogValue> = {};
  let dropped = 0;
  for (const [key, value] of Object.entries(fields)) {
    if (!allowed.has(key)) {
      dropped++;
    } else if (value === null || typeof value === 'boolean') {
      out[key] = value;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value;
    } else if (typeof value === 'string') {
      out[key] = logString(value);
    } else {
      dropped++;
    }
  }
  if (dropped > 0) out['dropped_fields'] = dropped;
  return out;
}

/** How a message body appears in a log: its length and, when it has one, its record ID. */
export function describeText(text: string, id?: string): { text_length: number; text_id?: string } {
  return id === undefined ? { text_length: text.length } : { text_length: text.length, text_id: id };
}

/** `text` with every recognised credential replaced by `[redacted:<kind>]`. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const [kind, pattern] of PATTERNS) {
    out = out.replace(new RegExp(pattern.source, 'g'), `[redacted:${kind}]`);
  }
  return out;
}
