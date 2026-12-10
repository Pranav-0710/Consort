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

// Each pattern is anchored on a distinctive prefix and a minimum length, to keep ordinary prose
// (`sk-learn`, `ghp` in a word) from matching. None of them uses nested quantifiers, so a
// hostile 8,000-character field cannot make matching slow.
const PATTERNS: ReadonlyArray<readonly [SecretKind, RegExp]> = [
  ['platform_credential', /\bconsort_[a-z]{2,16}_[A-Za-z0-9_-]{20,}/],
  ['github_token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})/],
  ['anthropic_key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['openai_key', /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/],
  ['aws_access_key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['google_api_key', /\bAIza[0-9A-Za-z_-]{35}/],
  ['slack_token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ['stripe_key', /\b[rs]k_live_[A-Za-z0-9]{20,}/],
  ['private_key', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
];

/** The kind of the first credential found in `text`, or undefined. */
export function findSecret(text: string): SecretKind | undefined {
  for (const [kind, pattern] of PATTERNS) {
    if (pattern.test(text)) return kind;
  }
  return undefined;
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

/** A string that is safe to log as it is: an ID, code, enum value or ISO time. */
const LOGGABLE_STRING = /^[A-Za-z0-9_.:+-]{0,128}$/;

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
      const kind = findSecret(value);
      out[key] =
        kind !== undefined ? `[redacted:${kind}]` : LOGGABLE_STRING.test(value) ? value : '[redacted]';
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
