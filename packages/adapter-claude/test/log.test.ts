// The adapter's logger (#26): allowlisted identifiers only, on stderr.
// Token samples are built from fragments at runtime so the repository holds no token-shaped
// literal for the secret scan to find (see .gitleaksignore).
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../src/log/log.js';

const GITHUB_TOKEN = ['gh', 'o_'].join('') + 'Lm4Np7Rs0Tv3Wx6Yz9Ab2Cd5Ef8Gh1Ij4Kl7Mn';
const PLATFORM_CREDENTIAL = ['consort', 'run', 'H3jK8mN2pQ7rS1tV6wX9yZ4b'].join('_');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the adapter logger', () => {
  it('pairing codes, IPC tokens, credentials, hook payloads and bodies are dropped or redacted', () => {
    const lines: string[] = [];
    const logger = createLogger((_level, line) => lines.push(line));
    logger.info('hook.delivered', {
      hook_event: 'PostToolUse',
      item_id: 'inb_abcdefghij01',
      pairing_code: 'WDJB-MJHT',
      ipc_token: 'f'.repeat(64),
      credential: PLATFORM_CREDENTIAL,
      credential_path: 'C:/Users/someone/AppData/Local/Consort/credential',
      hook_payload: { prompt: 'secret plans', transcript_path: '/home/someone/t.jsonl' },
      text: 'the answer body',
      text_length: 15,
      status: GITHUB_TOKEN,
    });
    expect(lines).toEqual([
      JSON.stringify({
        level: 'info',
        event: 'hook.delivered',
        hook_event: 'PostToolUse',
        item_id: 'inb_abcdefghij01',
        text_length: 15,
        status: '[redacted:github_token]',
        dropped_fields: 6,
      }),
    ]);
    expect(lines.join('\n')).not.toContain(PLATFORM_CREDENTIAL);
  });

  it('writes to stderr at every level and never to stdout, which carries the MCP protocol', () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const logger = createLogger();
    logger.info('daemon.started', { count: 1 });
    logger.warn('queue.full', { depth: 50 });
    logger.error('store.failed', { error_name: 'Error' });
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr.mock.calls.map(([line]) => String(line))).toEqual([
      '{"level":"info","event":"daemon.started","count":1}\n',
      '{"level":"warn","event":"queue.full","depth":50}\n',
      '{"level":"error","event":"store.failed","error_name":"Error"}\n',
    ]);
  });
});
