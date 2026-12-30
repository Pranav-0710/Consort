// Local IPC and `consort status` (issue #14).
import { randomBytes, randomUUID } from 'node:crypto';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

import { startDaemon } from '../src/cli/daemon.js';
import { formatStatus, runStatus } from '../src/cli/status.js';
import { callDaemon } from '../src/ipc/client.js';
import {
  newEndpoint,
  newToken,
  publish,
  readEndpoint,
  readToken,
  requestProof,
} from '../src/ipc/endpoint.js';
import { AUTH_DEADLINE_MS, MAX_REQUEST_BYTES, startIpcServer } from '../src/ipc/server.js';
import { checkPrivate, securePrivateDir } from '../src/store/paths.js';

import { cleanupTempDirs, inboxFrame, PROJECT, SUBSCRIPTION, tempDir } from './support.js';

afterAll(cleanupTempDirs);

function freshDir(): string {
  const dir = join(tempDir(), 'data');
  securePrivateDir(dir);
  return dir;
}

/** Sends one raw line to an endpoint and returns the first reply line, or null if it closed. */
function rawCall(endpoint: string, line: string): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = connect(endpoint);
    let buffer = '';
    socket.setEncoding('utf8');
    socket.once('connect', () => socket.write(`${line}\n`));
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.includes('\n')) {
        socket.destroy();
        resolve(buffer.slice(0, buffer.indexOf('\n')));
      }
    });
    socket.once('close', () => resolve(buffer === '' ? null : buffer));
    socket.once('error', () => resolve(null));
  });
}

/** A signed request line, as the real client would send it. */
function signedLine(token: string, method: string, nonce = randomBytes(16).toString('base64url')) {
  const id = randomUUID();
  return JSON.stringify({ id, nonce, method, params: null, proof: requestProof(token, id, nonce, method) });
}

describe('local IPC', () => {
  it('answers a caller holding the token, and keeps the token and endpoint files private', async () => {
    const running = await startDaemon({ dataDir: freshDir() });
    try {
      expect(await callDaemon('ping', null, { dataDir: running.dataDir, deadlineMs: 2_000 })).toEqual({
        ok: true,
        result: { pong: true },
      });
      expect(checkPrivate(join(running.dataDir, 'ipc-token'))).toEqual({ private: true });
      expect(checkPrivate(join(running.dataDir, 'daemon.endpoint'))).toEqual({ private: true });
      // The endpoint is random for each start, so it cannot be predicted and claimed first.
      expect(readEndpoint(running.dataDir)).toMatch(/consort-[0-9a-f]{32}|daemon\.sock$/);
    } finally {
      await running.stop();
    }
  });

  it('IPC from another OS user is refused', async () => {
    // Another account can reach the endpoint (on Windows, Node cannot restrict a pipe), but it
    // cannot read the private token, so it can only offer a wrong proof, a stale one or none.
    const dir = freshDir();
    const earlier = await startDaemon({ dataDir: dir });
    const stale = readToken(dir)!;
    await earlier.stop();
    const running = await startDaemon({ dataDir: dir });
    try {
      const options = { dataDir: dir, deadlineMs: 2_000 };
      const refused = { ok: false, error: { code: 'unauthorized' } };
      expect(await callDaemon('status', null, { ...options, token: 'not-the-token' })).toEqual(refused);
      expect(await callDaemon('status', null, { ...options, token: stale })).toEqual(refused);
      const endpoint = readEndpoint(dir)!;
      // The token itself is never what is checked: sending it raw, as older clients did, fails.
      const raw = JSON.stringify({ id: 'x', token: readToken(dir), method: 'status' });
      expect(JSON.parse((await rawCall(endpoint, raw))!)).toMatchObject({ error: { code: 'unauthorized' } });
      // A captured request cannot be replayed.
      const line = signedLine(readToken(dir)!, 'ping');
      expect(JSON.parse((await rawCall(endpoint, line))!)).toMatchObject({ ok: true });
      expect(JSON.parse((await rawCall(endpoint, line))!)).toMatchObject({ error: { code: 'unauthorized' } });
      expect(await callDaemon('status', null, options)).toMatchObject({ ok: true });
    } finally {
      await running.stop();
    }
  });

  it('a caller accepts no answer from an endpoint that cannot prove it holds the token', async () => {
    const dir = freshDir();
    const token = newToken();
    const replies = [
      JSON.stringify({ id: 'whatever', ok: true, result: { health: 'ok' } }),
      'null',
      '{}',
      'not json',
    ];
    for (const fake of replies) {
      const impostor = createServer((socket) => socket.once('data', () => socket.end(`${fake}\n`)));
      const endpoint = newEndpoint(dir);
      await new Promise<void>((resolve) => impostor.listen(endpoint, resolve));
      try {
        expect(
          await callDaemon('status', null, { dataDir: dir, deadlineMs: 2_000, token, endpoint }),
        ).toEqual({
          ok: false,
          error: { code: 'untrusted_reply' },
        });
      } finally {
        await new Promise<void>((resolve) => impostor.close(() => resolve()));
      }
    }
  });

  it('an IPC call returns a result or a timeout error within the caller’s deadline', async () => {
    const dir = freshDir();
    const token = newToken();
    const server = await startIpcServer(newEndpoint(dir), token, {
      hang: () => new Promise(() => {}),
      fast: () => 'done',
      broken: () => {
        throw new Error('handler failed');
      },
    });
    publish(dir, server.endpoint, token);
    try {
      const started = Date.now();
      expect(await callDaemon('hang', null, { dataDir: dir, deadlineMs: 150 })).toEqual({
        ok: false,
        error: { code: 'timeout' },
      });
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(140);
      expect(elapsed).toBeLessThan(1_000);
      const options = { dataDir: dir, deadlineMs: 2_000 };
      expect(await callDaemon('fast', null, options)).toEqual({ ok: true, result: 'done' });
      expect(await callDaemon('broken', null, options)).toEqual({ ok: false, error: { code: 'internal' } });
      expect(await callDaemon('nope', null, options)).toEqual({
        ok: false,
        error: { code: 'unknown_method' },
      });
      // Methods are looked up as own properties only.
      expect(await callDaemon('toString', null, options)).toEqual({
        ok: false,
        error: { code: 'unknown_method' },
      });
    } finally {
      await server.close();
    }
  });

  it('closes a connection that does not authorize in time, and one that sends an oversized line', async () => {
    const dir = freshDir();
    const token = newToken();
    const server = await startIpcServer(newEndpoint(dir), token, { ping: () => 'pong' });
    try {
      const idle = await new Promise<number>((resolve) => {
        const started = Date.now();
        const socket = connect(server.endpoint);
        socket.on('error', () => {});
        socket.once('close', () => resolve(Date.now() - started));
      });
      expect(idle).toBeGreaterThanOrEqual(AUTH_DEADLINE_MS - 50);
      expect(idle).toBeLessThan(AUTH_DEADLINE_MS + 1_500);

      // A line just over the limit, split so that the end of it arrives with a newline.
      const closed = await new Promise<boolean>((resolve) => {
        const socket = connect(server.endpoint);
        socket.on('error', () => {});
        socket.once('connect', () => {
          socket.write('x'.repeat(MAX_REQUEST_BYTES - 10));
          socket.write(`${'y'.repeat(20)}\n`);
        });
        socket.once('data', () => resolve(false));
        socket.once('close', () => resolve(true));
      });
      expect(closed).toBe(true);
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
    // A stopped daemon removes its endpoint, so callers learn at once that it has gone.
    const running = await startDaemon({ dataDir: dir });
    await running.stop();
    expect(await callDaemon('status', null, { dataDir: dir, deadlineMs: 500 })).toEqual({
      ok: false,
      error: { code: 'daemon_unavailable' },
    });
  });

  it('a second daemon for the same folder fails to start and leaves the first one working', async () => {
    const dir = freshDir();
    const running = await startDaemon({ dataDir: dir });
    try {
      const options = { dataDir: dir, deadlineMs: 2_000 };
      expect(await callDaemon('ping', null, options)).toMatchObject({ ok: true });
      await expect(startDaemon({ dataDir: dir })).rejects.toMatchObject({ code: 'already_running' });
      // The refused start changed nothing the running daemon or its callers depend on.
      expect(await callDaemon('ping', null, options)).toEqual({ ok: true, result: { pong: true } });
    } finally {
      await running.stop();
    }
  });

  it('stopping the daemon ends open connections and releases the store lock at once', async () => {
    const dir = freshDir();
    const running = await startDaemon({ dataDir: dir });
    // An authorized client that stays connected, as a long-lived MCP server would.
    const socket = connect(readEndpoint(dir)!);
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    await new Promise<void>((resolve) => {
      socket.once('connect', () => socket.write(`${signedLine(readToken(dir)!, 'ping')}\n`));
      socket.once('data', () => resolve());
    });

    const started = Date.now();
    await running.stop();
    expect(Date.now() - started).toBeLessThan(AUTH_DEADLINE_MS);
    await closed;
    // The lock is free, so the next daemon for this folder starts.
    const next = await startDaemon({ dataDir: dir });
    await next.stop();
  });

  it('parameters that are not plain JSON are refused, and the call does not throw', async () => {
    const running = await startDaemon({ dataDir: freshDir() });
    try {
      const options = { dataDir: running.dataDir, deadlineMs: 2_000 };
      expect(await callDaemon('ping', { n: 10n }, options)).toEqual({
        ok: false,
        error: { code: 'bad_request' },
      });
      expect(await callDaemon('ping', null, options)).toEqual({ ok: true, result: { pong: true } });
    } finally {
      await running.stop();
    }
  });
});

describe('consort status', () => {
  it('prints connection state, cursor, queue depths and last error, with no credentials or message bodies', async () => {
    const running = await startDaemon({ dataDir: freshDir() });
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
        readEndpoint(running.dataDir)!,
        inboxFrame(1).cursor,
      ]) {
        expect(output).not.toContain(secret);
      }
    } finally {
      await running.stop();
    }
  });

  it('a connection error is shown only as a short code', () => {
    const output = formatStatus({
      health: 'ok',
      connections: [
        { project_id: PROJECT, state: 'disconnected', connection_generation: 2, last_error: 'error' },
      ],
      cursors: [],
      queues: { inbox: 0, outbox_commands: 0, outbox_reports: 0, receipts_waiting: 3, outbox_held: 2 },
      last_error: null,
    });
    expect(output).toContain(`connection ${PROJECT}: disconnected (generation 2), last error error`);
    expect(output).toContain('receipts waiting for outbox room: 3');
    expect(output).toContain('held, never sent again: 2');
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
        queues: { inbox: 0, outbox_commands: 0, outbox_reports: 0, receipts_waiting: 0, outbox_held: 0 },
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
