#!/usr/bin/env node
// The `consort` command.
//
// Node 22 marks `node:sqlite` experimental and prints a warning when it loads. The daemon's
// choice of it is deliberate (see the package README), so that one warning is filtered here,
// before the store module is imported; every other warning still prints.
process.removeAllListeners('warning');
process.on('warning', (warning) => {
  if (warning.name === 'ExperimentalWarning' && /SQLite/i.test(warning.message)) return;
  console.warn(`${warning.name}: ${warning.message}`);
});

const USAGE = `Usage: consort <command>

Commands:
  daemon   Run the local adapter daemon in the foreground
  pair     Pair this computer with a project: consort pair <project-url>
  unpair   Delete a project's credential: consort unpair <project>
  status   Show the daemon's connection, cursors, queues and last error`;

async function main(argv: readonly string[]): Promise<number> {
  switch (argv[0]) {
    case 'daemon':
      return (await import('./daemon.js')).runDaemon();
    case 'pair':
      return (await import('./pair.js')).runPair(argv[1]);
    case 'unpair':
      return (await import('./unpair.js')).runUnpair(argv[1]);
    case 'status':
      return (await import('./status.js')).runStatus();
    case undefined:
    case 'help':
    case '--help':
      console.log(USAGE);
      return 0;
    default:
      console.error(`Unknown command: ${argv[0]}\n\n${USAGE}`);
      return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
