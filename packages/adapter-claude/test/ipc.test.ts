// Local IPC and `consort status` (issue #14).
import { join } from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

import { startDaemon } from '../src/cli/daemon.js';
import { formatStatus, runStatus } from '../src/cli/status.js';
import { callDaemon } from '../src/ipc/client.js';
import { endpointFor, issueToken, readToken } from '../src/ipc/endpoint.js';
import { startIpcServer } from '../src/ipc/server.js';
import { checkPrivate, securePrivateDir } from '../src/store/paths.js';

import { cleanupTempDirs, fakeLink, inboxFrame, PROJECT, SUBSCRIPTION, tempDir } from './support.js';

afterAll(cleanupTempDirs);

/** A per-test endpoint, so parallel test files never share a pipe or socket. */
function freshDir(): string {
  const dir = join(tempDir(), 'data');
  securePrivateDir(dir);
  return dir;
}

describe('local IPC', () => {
  it('answers a caller holding the token, and keeps the token private', async () => {
    const running = await startDaemon({ dataDir: freshDir() });
    try {
      const result = await callDaemon('ping', null, { dataDir: running.dataDir, deadlineMs: 2_000 });
      expect(result).toEqual({ ok: true, result: { pong: true } });
      expect(checkPrivate(join(running.dataDir, 'ipc-token'))).toEqual({ private: true });
    } finally {
      await running.stop();
    }
  });

  it('IPC from another OS user is refused', async () => {
    // Another account can reach the endpoint (on Windows, Node cannot restrict a pipe) but cannot
    // read the private token file, so it can only send a wrong token or none.
    const dir = freshDir();
    const earlier = await startDaemon({ dataDir: dir });
    const stale = readToken(dir)!;
    await earlier.stop();
    const running = await startDaemon({ dataDir: dir });
    try {
      const options = { dataDir: running.dataDir, deadlineMs: 2_000 };
      expect(await callDaemon('status', null, { ...options, token: 'not-the-token' })).toEqual({
        ok: false,
        error: { code: 'unauthorized' },
      });
      expect(await callDaemon('status', null, { ...options, token: '' })).toEqual({
        ok: false,
        error: { code: 'unauthorized' },
      });
      // A token from an earlier daemon in the same folder is refused once a new one starts.
      expect(await callDaemon('status', null, { ...options, token: stale })).toEqual({
        ok: false,
        error: { code: 'unauthorized' },
      });
      expect(await callDaemon('status', null, options)).toMatchObject({ ok: true });
    } finally {
      await running.stop();
    }
  });

  it('an IPC call returns a result or a timeout error within the caller’s deadline', async () => {
    const dir = freshDir();
    const token = issueToken(dir);
    const server = await startIpcServer(endpointFor(dir), token, {
      hang: () => new Promise(() => {}),
      fast: () => 'done',
    });
    try {
      const started = Date.now();
      expect(await callDaemon('hang', null, { dataDir: dir, deadlineMs: 150 })).toEqual({
        ok: false,
        error: { code: 'timeout' },
      });
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(140);
      expect(elapsed).toBeLessThan(1_000);
      expect(await callDaemon('fast', null, { dataDir: dir, deadlineMs: 2_000 })).toEqual({
        ok: true,
        result: 'done',
      });
      expect(await callDaemon('nope', null, { dataDir: dir, deadlineMs: 2_000 })).toEqual({
        ok: false,
        error: { code: 'unknown_method' },
      });
      // Methods are looked up as own properties only.
      expect(await callDaemon('toString', null, { dataDir: dir, deadlineMs: 2_000 })).toEqual({
        ok: false,
        error: { code: 'unknown_method' },
      });
    } finally {
      await server.close();
    }
  });

  it('a call with no daemon running reports it unavailable, within the deadline', async () => {
    const dir = freshDir();
    expect(await callDaemon('status', null, { dataDir: dir, deadlineMs: 500 })).toEqual({
      ok: false,
      error: { code: 'daemon_unavailable' },
    });
    // A token left behind by a daemon that has stopped.
    issueToken(dir);
    expect(await callDaemon('status', null, { dataDir: dir, deadlineMs: 500 })).toEqual({
      ok: false,
      error: { code: 'daemon_unavailable' },
    });
  });

  it('a second daemon for the same folder fails to start', async () => {
    const dir = freshDir();
    const running = await startDaemon({ dataDir: dir });
    try {
      await expect(startDaemon({ dataDir: dir })).rejects.toMatchObject({ code: 'EADDRINUSE' });
    } finally {
      await running.stop();
    }
  });
});

describe('consort status', () => {
  it('prints connection state, cursor, queue depths and last error, with no credentials or message bodies', async () => {
    const running = await startDaemon({ dataDir: freshDir(), link: fakeLink() });
    try {
      running.store.setCredentialRef(PROJECT, 'C:/secret-place/project.cred');
      running.store.setConnection(PROJECT, 'disconnected', new Date().toISOString(), { error: 'network' });
      running.daemon.receive(SUBSCRIPTION, inboxFrame(1, { text: 'TOP SECRET ANSWER' }));
      running.daemon.queueCommand(PROJECT, 'req_commandAAAA01', { text: 'PRIVATE COMMAND TEXT' });

      const printed: string[] = [];
      const log = vi.spyOn(console, 'log').mockImplementation((line: string) => printed.push(line));
      try {
        expect(await runStatus({ dataDir: running.dataDir })).toBe(0);
      } finally {
        log.mockRestore();
      }
      const output = printed.join('\n');
      expect(output).toContain('health: ok');
      expect(output).toContain(`connection ${PROJECT}: disconnected, last error network`);
      expect(output).toContain('seq 1');
      expect(output).toContain('queues: inbox 1, outbox 1 commands, 1 reports');
      expect(output).toContain('last error: none');
      for (const secret of [
        'TOP SECRET ANSWER',
        'PRIVATE COMMAND TEXT',
        'secret-place',
        readToken(running.dataDir)!,
        inboxFrame(1).cursor,
      ]) {
        expect(output).not.toContain(secret);
      }
    } finally {
      await running.stop();
    }
  });

  it('says plainly when the daemon is not running', async () => {
    const printed: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: string) => printed.push(line));
    try {
      expect(await runStatus({ dataDir: freshDir(), deadlineMs: 500 })).toBe(1);
    } finally {
      log.mockRestore();
    }
    expect(printed.join('\n')).toMatch(/not running/);
  });

  it('formats an empty, unhealthy status', () => {
    expect(
      formatStatus({
        health: 'recovery_needed',
        connections: [],
        cursors: [],
        queues: { inbox: 0, outbox_commands: 0, outbox_reports: 0 },
        last_error: 'store_write_failed',
      }),
    ).toBe(
      [
        'health: recovery_needed',
        'connection: none',
        'cursor: none',
        'queues: inbox 0, outbox 0 commands, 0 reports',
        'last error: store_write_failed',
      ].join('\n'),
    );
  });
});
