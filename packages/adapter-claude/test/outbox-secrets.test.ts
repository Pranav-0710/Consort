// Credentials never reach the adapter's outbox (issue #97; rule H12, stress E08).
// The token sample is built from fragments at runtime so the repository holds no token-shaped
// literal for the secret scan to find.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { formatId } from '@consort/protocol';
import { afterAll, describe, expect, it } from 'vitest';

import { Daemon } from '../src/daemon/daemon.js';
import { createLogger } from '../src/log/log.js';
import { LocalStore } from '../src/store/store.js';

import { cleanupTempDirs, PROJECT, RUN, tempDir } from './support.js';

afterAll(cleanupTempDirs);

const request = (n: number) => formatId('request', `request${String(n).padStart(8, '0')}`);
const ch = (...codes: number[]) => String.fromCharCode(...codes);
const GH_SAMPLE = ['gh', 'p_'].join('') + 'A1b2C3d4'.repeat(5);

const ask = (text: string) => ({
  type: 'question.ask',
  agent: { run_id: RUN, context_generation: 1 },
  payload: { to: { kind: 'member', user_id: formatId('user', 'aliceAAAAA01') }, text },
});

function setup() {
  const dir = tempDir();
  const store = LocalStore.open(dir);
  const lines: string[] = [];
  const daemon = new Daemon(store, { logger: createLogger((_level, line) => lines.push(line)) });
  return { dir, store, daemon, lines };
}

/** Every byte the store has written to disk, as text, after the store is closed. */
function bytesOnDisk(dir: string): string {
  return readdirSync(dir)
    .map((name) => readFileSync(join(dir, name)).toString('latin1'))
    .join('\n');
}

describe('a credential is refused before it reaches the outbox', () => {
  it('a command holding a token is refused before it reaches the outbox, and the outbox and database file never contain it', () => {
    const { dir, store, daemon } = setup();
    expect(daemon.queueCommand(PROJECT, request(1), ask(`Try ${GH_SAMPLE} please`))).toEqual({
      ok: false,
      reason: 'secret_detected',
      kind: 'github_token',
      field: 'command.payload.text',
    });
    expect(store.outbox()).toEqual([]);
    expect(daemon.health).toBe('ok');

    // The request ID was not used up: the corrected command can be queued under it.
    expect(daemon.queueCommand(PROJECT, request(1), ask('Try the token from the vault'))).toEqual({
      ok: true,
      request_id: request(1),
      queued: true,
    });
    store.close();
    const disk = bytesOnDisk(dir);
    expect(disk).toContain('Try the token from the vault');
    expect(disk).not.toContain(GH_SAMPLE);
    expect(disk).not.toContain(GH_SAMPLE.slice(8));
  });

  it('a token split by invisible characters is refused by the adapter', () => {
    const { store, daemon } = setup();
    // A NUL is removed by normalization; the others are format characters.
    for (const [i, code] of [0x00, 0x202e, 0x200b, 0xad, 0x2060, 0xfeff].entries()) {
      const split = `${GH_SAMPLE.slice(0, 12)}${ch(code)}${GH_SAMPLE.slice(12)}`;
      expect(daemon.queueCommand(PROJECT, request(i + 1), ask(split)), code.toString(16)).toMatchObject({
        ok: false,
        reason: 'secret_detected',
      });
    }
    expect(store.outbox()).toEqual([]);
    store.close();
  });

  it('a token in an object key or deep inside a payload is refused too', () => {
    const { store, daemon } = setup();
    expect(
      daemon.queueCommand(PROJECT, request(1), { type: 'x', payload: { meta: { [GH_SAMPLE]: true } } }),
    ).toMatchObject({ ok: false, reason: 'secret_detected', field: 'command.payload.meta' });
    expect(
      daemon.queueCommand(PROJECT, request(2), {
        type: 'x',
        payload: { steps: [{ text: 'a' }, { text: GH_SAMPLE }] },
      }),
    ).toMatchObject({ ok: false, reason: 'secret_detected', field: 'command.payload.steps.1.text' });
    expect(store.outbox()).toEqual([]);
    store.close();
  });

  it('a token in an object key split by a control character is refused, with a clean field path', () => {
    const { store, daemon } = setup();
    const split = (code: number) => `${GH_SAMPLE.slice(0, 12)}${ch(code)}${GH_SAMPLE.slice(12)}`;
    for (const [i, code] of [0x01, 0x1b, 0x7f, 0x202e].entries()) {
      expect(
        daemon.queueCommand(PROJECT, request(i + 1), {
          type: 'x',
          payload: { meta: { [split(code)]: true } },
        }),
        code.toString(16),
      ).toMatchObject({ ok: false, reason: 'secret_detected', field: 'command.payload.meta' });
    }
    // Two keys that normalize to the same text cannot hide one another's values.
    expect(
      daemon.queueCommand(PROJECT, request(9), { type: 'x', payload: { [`k${ch(1)}`]: split(0), k: 'x' } }),
    ).toMatchObject({ ok: false, reason: 'secret_detected' });
    // The path the caller gets back uses normalized keys: no control or bidi characters.
    expect(
      daemon.queueCommand(PROJECT, request(10), {
        type: 'x',
        payload: { [`no${ch(1)}te${ch(0x202e)}`]: GH_SAMPLE },
      }),
    ).toMatchObject({ ok: false, reason: 'secret_detected', field: 'command.payload.note' });
    expect(store.outbox()).toEqual([]);
    store.close();
  });

  it('what is stored is exactly what was checked, whatever getters or toJSON say', () => {
    const { dir, store, daemon } = setup();
    // A hidden toJSON would make JSON.stringify write a value the field walk never saw.
    const hidden = { type: 'x', payload: { text: 'fine' } };
    Object.defineProperty(hidden, 'toJSON', { value: () => ({ text: GH_SAMPLE }), enumerable: false });
    expect(daemon.queueCommand(PROJECT, request(1), hidden).ok).toBe(true);
    // A getter that answers differently on each read is read once.
    let reads = 0;
    const shifting = { type: 'x', payload: {} as Record<string, unknown> };
    Object.defineProperty(shifting.payload, 'text', {
      enumerable: true,
      get: () => (reads++ === 0 ? 'safe' : GH_SAMPLE),
    });
    expect(daemon.queueCommand(PROJECT, request(2), shifting).ok).toBe(true);
    expect(store.outbox().map((e) => e.payload)).toEqual([
      { type: 'x', payload: { text: 'fine' } },
      { type: 'x', payload: { text: 'safe' } },
    ]);
    store.close();
    expect(bytesOnDisk(dir)).not.toContain(GH_SAMPLE.slice(8));
  });

  it('reports are checked the same way', () => {
    const { store, daemon } = setup();
    expect(daemon.queueReport(PROJECT, { type: 'x', payload: { note: GH_SAMPLE } })).toEqual({
      ok: false,
      reason: 'secret_detected',
      kind: 'github_token',
      field: 'report.payload.note',
    });
    expect(store.outbox()).toEqual([]);
    store.close();
  });

  it('the refusal shows in status and the log as a kind and field only', () => {
    const { store, daemon, lines } = setup();
    daemon.queueCommand(PROJECT, request(1), ask(GH_SAMPLE));
    expect(daemon.status().last_error).toBe('secret_detected (github_token at command.payload.text)');
    expect(daemon.status().health).toBe('ok');
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      {
        level: 'warn',
        event: 'outbox.secret_refused',
        project_id: PROJECT,
        request_id: request(1),
        command_type: 'question.ask',
        error_code: 'secret_detected',
        field: 'command.payload.text',
      },
    ]);
    expect(lines.join('\n')).not.toContain(GH_SAMPLE.slice(4));
    store.close();
  });

  it('a field path that is not a plain identifier is left out of status, and redacted in the log', () => {
    const { store, daemon, lines } = setup();
    const odd = 'a key with spaces';
    daemon.queueCommand(PROJECT, request(1), { type: 'x', payload: { [odd]: GH_SAMPLE } });
    expect(daemon.status().last_error).toBe('secret_detected (github_token)');
    expect(JSON.parse(lines[0]!)).toMatchObject({ field: '[redacted]' });
    expect(lines.join('\n')).not.toContain(odd);
    store.close();
  });

  it('ordinary text that only resembles a credential is queued', () => {
    const { store, daemon, lines } = setup();
    expect(
      daemon.queueCommand(PROJECT, request(1), ask('We use sk-learn; ghp_ starts a GitHub token.')).ok,
    ).toBe(true);
    expect(store.outbox()).toHaveLength(1);
    expect(lines).toEqual([]);
    expect(daemon.status().last_error).toBeNull();
    store.close();
  });
});
