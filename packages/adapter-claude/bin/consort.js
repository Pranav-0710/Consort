#!/usr/bin/env node
// Launcher for the `consort` command.
//
// npm links a package's commands when it installs, and skips a target that does not exist yet.
// `dist/` exists only after a build, so the command points at this committed file instead, and
// this file loads the built command.
import { existsSync } from 'node:fs';

const main = new URL('../dist/cli/main.js', import.meta.url);
if (existsSync(main)) {
  await import(main.href);
} else {
  console.error('consort: not built yet. Run `npm run build` first.');
  process.exitCode = 1;
}
