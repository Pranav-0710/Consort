// Searches relay traffic and harness logs for provider credentials and the relay token (#6).
//   node dist/scan-cli.js [file-or-dir ...]     defaults to the log directory (SPIKE_LOG_DIR)
// Prints counts by kind for each file, never a matched value, and exits 1 if anything matched.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { loadConfig } from './config.js';
import { countRedactions, findCredentials } from './redact.js';

const cfg = loadConfig();
const targets = process.argv.slice(2);

function files(target: string): string[] {
  if (!statSync(target).isDirectory()) return [target];
  return readdirSync(target)
    .filter((name) => name.endsWith('.jsonl') || name.endsWith('.log') || name.endsWith('.txt'))
    .sort()
    .map((name) => path.join(target, name));
}

const format = (counts: Record<string, number>) =>
  Object.keys(counts).length === 0
    ? 'none'
    : Object.entries(counts)
        .map(([kind, n]) => `${kind} ${n}`)
        .join(', ');

let leaks = 0;
for (const file of (targets.length > 0 ? targets : [cfg.logDir]).flatMap(files)) {
  const text = readFileSync(file, 'utf8');
  const found = findCredentials(text, cfg.token ? [cfg.token] : []);
  leaks += Object.values(found).reduce((sum, n) => sum + n, 0);
  process.stdout.write(
    `${path.basename(file)}: ${text.split('\n').filter(Boolean).length} lines; credentials: ${format(found)}; already redacted: ${format(countRedactions(text))}\n`,
  );
}
process.stdout.write(
  `${cfg.token ? 'Relay token checked.' : 'No relay token configured, so it was not checked.'} ${
    leaks === 0 ? 'No credential found.' : `${leaks} credential match(es) found.`
  }\n`,
);
process.exitCode = leaks === 0 ? 0 : 1;
