// Shared test helpers: temp data folders, inbox frames and a fake coordinator link.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { formatId, untrusted } from '@consort/protocol';

import type { CoordinatorLink, Subscription } from '../src/daemon/daemon.js';

export const PROJECT = formatId('project', 'projectAAAA01');
export const RUN = formatId('run', 'runAAAAAAA01');
export const EPOCH = formatId('recovery_epoch', 'epochAAAAA01');
export const SUBSCRIPTION: Subscription = { project_id: PROJECT, run_id: RUN };

const made: string[] = [];

/** A fresh folder under the OS temp directory, removed after the test file. */
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'consort-adapter-'));
  made.push(dir);
  return dir;
}

export function cleanupTempDirs(): void {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** A protocol-valid cursor string for a position. Its signature is a placeholder. */
export function cursorAt(seq: number): string {
  return `c1.${Buffer.from(JSON.stringify({ seq })).toString('base64url')}.${'s'.repeat(22)}`;
}

/** An inbox frame for RUN (or `run`) at `seq`, following `prev_seq`. */
export function inboxFrame(
  seq: number,
  options: { prev?: number; itemId?: string; epoch?: string; text?: string; run?: string } = {},
) {
  return {
    kind: 'inbox',
    recovery_epoch: options.epoch ?? EPOCH,
    prev_seq: options.prev ?? seq - 1,
    seq,
    cursor: cursorAt(seq),
    item: {
      type: 'question.answered',
      item_id: options.itemId ?? formatId('inbox_item', `item${String(seq).padStart(8, '0')}`),
      project_id: PROJECT,
      run_id: options.run ?? RUN,
      source_seq: seq + 100,
      from: { kind: 'human', user_id: formatId('user', 'aliceAAAAA01') },
      question_id: formatId('question', 'questionAAA1'),
      answer: untrusted(options.text ?? `answer ${seq}`),
    },
  };
}

/** Records every acknowledgement, and lets a test check state at the moment one is sent. */
export function fakeLink(onAck?: (cursor: string) => void): CoordinatorLink & { readonly acks: string[] } {
  const acks: string[] = [];
  return {
    acks,
    acknowledge: (_subscription, cursor) => {
      onAck?.(cursor);
      acks.push(cursor);
    },
  };
}
