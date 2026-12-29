// Removes tokens, emails and home paths from text before it is logged or shared.
// Applied to every harness log line, and available as a CLI for captured output (redact-cli).
// The credential patterns also back the scan CLI (scan-cli), which checks logs for leaks.

/** Provider and platform credentials, by kind. Each is also a redaction rule. */
const CREDENTIAL_RULES: ReadonlyArray<readonly [kind: string, pattern: RegExp, replacement: string]> = [
  ['anthropic-key', /sk-ant-[A-Za-z0-9_-]{8,}/g, '[REDACTED:anthropic-key]'],
  ['api-key', /\bsk-[A-Za-z0-9_-]{20,}/g, '[REDACTED:api-key]'],
  ['github-token', /\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[REDACTED:github-token]'],
  ['github-token', /\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED:github-token]'],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[REDACTED:jwt]'],
  ['bearer', /\bBearer\s+(?!\[REDACTED)[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]'],
  ['basic-auth', /\bBasic\s+(?!\[REDACTED)[A-Za-z0-9+/=]{8,}/gi, 'Basic [REDACTED]'],
  ['aws-key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '[REDACTED:aws-key]'],
  ['slack-token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED:slack-token]'],
  [
    'private-key',
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    '[REDACTED:private-key]',
  ],
  // Credentials embedded in URLs: scheme://user:password@host
  ['url-credentials', /(\b[a-z][a-z0-9+.-]*:\/\/)(?!\[REDACTED)[^\s:@/"\\]+:[^\s@/"\\]+@/gi, '$1[REDACTED]@'],
];

const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  ...CREDENTIAL_RULES.map(([, pattern, replacement]) => [pattern, replacement] as const),
  // Cookie headers: the whole value, not just the first pair
  [/((?:set-)?cookie\s*:\s*)(?!\[REDACTED)[^"\\\r\n]+/gi, '$1[REDACTED]'],
  // Quoted JSON values of secret-looking keys, whole (spaces included), at any escaping depth:
  // "password":"correct horse", \"Authorization\":\"token x\", {"cookie":"sid=x"}
  [
    /((\\*)"[A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|authorization|cookie)\2"\s*:\s*\2")(?!\[REDACTED)(?:(?!\2").)+/gi,
    '$1[REDACTED]',
  ],
  // key=value or "key": "value" for secret-looking keys, including prefixed names (DB_PASSWORD,
  // client_secret) and JSON that has been stringified again (\"token\":\"x\").
  [
    /((?:\\?")?[A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|authorization)(?:\\?")?\s*[:=]\s*(?:\\?")?)(?!\[REDACTED)[^"\\\s,}&]+/gi,
    '$1[REDACTED]',
  ],
  // Emails
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED:email]'],
  // Home directories: Windows (raw or JSON-escaped backslashes, or forward slashes), Git Bash, macOS, Linux
  [/[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)[^\\/\s"']+/gi, '%USERPROFILE%'],
  [/(?:\/[a-z])?\/(?:home|Users)\/[^/\s"']+/g, '~'],
];

export function redact(text: string): string {
  let out = text;
  for (const [pattern, replacement] of RULES) out = out.replace(pattern, replacement);
  return out;
}

/**
 * Counts provider-credential matches in text, by kind, plus each exact secret given (such as the
 * relay token) under "known-secret". Never returns the matched values.
 */
export function findCredentials(text: string, secrets: readonly string[] = []): Record<string, number> {
  const counts: Record<string, number> = {};
  const add = (kind: string, n: number) => {
    if (n > 0) counts[kind] = (counts[kind] ?? 0) + n;
  };
  for (const [kind, pattern] of CREDENTIAL_RULES) add(kind, text.match(pattern)?.length ?? 0);
  for (const secret of secrets) if (secret.length >= 8) add('known-secret', text.split(secret).length - 1);
  return counts;
}

/** Counts redaction markers already in text, by kind, so a record can say what was removed. */
export function countRedactions(text: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [, kind] of text.matchAll(/\[REDACTED(?::([a-z-]+))?\]/g)) {
    const key = kind ?? 'value';
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/**
 * Counts the markers left for credentials: every kind but an email. One credential can leave two.
 * Harness logs are redacted before they are written, so there a marker is the only trace of a leak.
 */
export function redactedCredentials(text: string): number {
  return Object.entries(countRedactions(text)).reduce(
    (sum, [kind, n]) => sum + (kind === 'email' ? 0 : n),
    0,
  );
}
