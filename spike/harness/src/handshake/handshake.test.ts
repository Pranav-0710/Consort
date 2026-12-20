import { describe, expect, it } from 'vitest';

import { chooseHandshake, type HandshakeRecord } from './handshake.js';
import { chainFrom, isClaudeProcess, parseProcessTable, type ProcessEntry } from './process-chain.js';

const p = (pid: number, ppid: number, name: string): ProcessEntry => ({ pid, ppid, name });

describe('process chain', () => {
  it('parses Windows and ps output, keeping only the executable name', () => {
    const table = parseProcessTable(
      '  4 0 System\r\n100 4 explorer.exe\n200 100 /usr/local/bin/claude\nnot a row\n',
    );
    expect([...table.values()]).toEqual([
      p(4, 0, 'System'),
      p(100, 4, 'explorer.exe'),
      p(200, 100, 'claude'),
    ]);
  });

  it('walks from a process to its oldest known ancestor, nearest first', () => {
    const table = new Map([10, 20, 30].map((pid) => [pid, p(pid, pid + 10, `n${pid}`)]));
    expect(chainFrom(table, 10).map((e) => e.pid)).toEqual([10, 20, 30]);
  });

  it('stops on a loop or PID 0', () => {
    const loop = new Map([p(1, 2, 'a'), p(2, 1, 'b')].map((e) => [e.pid, e]));
    expect(chainFrom(loop, 1).map((e) => e.pid)).toEqual([1, 2]);
    const root = new Map([p(5, 0, 'init')].map((e) => [e.pid, e]));
    expect(chainFrom(root, 5).map((e) => e.pid)).toEqual([5]);
  });

  it('recognises the Claude Code executable', () => {
    expect(isClaudeProcess({ name: 'claude.exe' })).toBe(true);
    expect(isClaudeProcess({ name: 'claude' })).toBe(true);
    expect(isClaudeProcess({ name: 'node.exe' })).toBe(false);
  });
});

// Two Claude Code clients (500, 600) in one terminal (100). Hooks run under a shell; MCP servers directly.
const terminal = p(100, 1, 'WindowsTerminal.exe');
const claudeA = p(500, 100, 'claude.exe');
const claudeB = p(600, 100, 'claude.exe');
const serverA = [p(510, 500, 'node.exe'), claudeA, terminal];

function record(sessionId: string, at: string, parent: ProcessEntry, source = 'startup'): HandshakeRecord {
  const shell = p(parent.pid + 1, parent.pid, 'bash.exe');
  const hook = p(parent.pid + 2, shell.pid, 'node.exe');
  return {
    at,
    sessionId,
    source,
    hookPid: hook.pid,
    hookPpid: shell.pid,
    chain: [hook, shell, parent, terminal],
    chainMs: 2000,
  };
}

describe('chooseHandshake', () => {
  it('binds to the record that shares the nearest ancestor, not a sibling client', () => {
    const result = chooseHandshake(
      [record('a1', '2026-12-18T10:00:00Z', claudeA), record('b1', '2026-12-18T10:05:00Z', claudeB)],
      serverA,
    );
    expect(result).toMatchObject({
      bound: true,
      binding: { sessionId: 'a1', distance: 1, sharedIsClaude: true, ties: 0 },
    });
  });

  it('takes the newest record when one client wrote several (after /clear or /resume)', () => {
    const result = chooseHandshake(
      [record('a1', '2026-12-18T10:00:00Z', claudeA), record('a2', '2026-12-18T10:10:00Z', claudeA, 'clear')],
      serverA,
    );
    expect(result).toMatchObject({ bound: true, binding: { sessionId: 'a2', source: 'clear', ties: 1 } });
  });

  it("refuses a sibling client's record shared only through the terminal", () => {
    const result = chooseHandshake([record('b1', '2026-12-18T10:05:00Z', claudeB)], serverA);
    expect(result).toMatchObject({ bound: false, candidates: 1 });
  });

  it('refuses an outer claude.exe when its own client wrote no handshake (headless --continue)', () => {
    // Server under claude 700 (headless), which runs under the interactive claude 500.
    const inner = p(700, 650, 'claude.exe');
    const server = [p(710, 700, 'node.exe'), inner, p(650, 500, 'bash.exe'), claudeA, terminal];
    const result = chooseHandshake([record('a1', '2026-12-18T10:00:00Z', claudeA)], server);
    expect(result).toMatchObject({ bound: false });
    if (!result.bound) expect(result.reason).toContain('claude 700');
  });

  it('falls back to the hook and its parent when the chain could not be read', () => {
    const noChain: HandshakeRecord = {
      at: '2026-12-18T10:00:00Z',
      sessionId: 'a1',
      source: 'startup',
      hookPid: 520,
      hookPpid: 500,
      chain: null,
      chainError: 'timed out',
      chainMs: 5000,
    };
    expect(chooseHandshake([noChain], serverA)).toMatchObject({
      bound: true,
      binding: { sessionId: 'a1', distance: 1 },
    });
  });

  it('refuses to bind when nothing is shared or the server has no ancestors', () => {
    const stranger = record('x', '2026-12-18T10:00:00Z', p(900, 1, 'claude.exe'));
    stranger.chain = (stranger.chain ?? []).filter((e) => e.pid !== terminal.pid);
    expect(chooseHandshake([stranger], serverA)).toMatchObject({ bound: false, candidates: 1 });
    expect(
      chooseHandshake([record('a1', '2026-12-18T10:00:00Z', claudeA)], [p(510, 500, 'node.exe')]),
    ).toMatchObject({
      bound: false,
    });
  });
});
