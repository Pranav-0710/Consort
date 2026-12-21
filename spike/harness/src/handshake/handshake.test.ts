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

/** A record whose chain was not read: a timeout, or a placeholder whose hook was killed. */
function chainless(at: string, chainError?: string): HandshakeRecord {
  return {
    at,
    sessionId: chainError ? 'a2' : 'unknown',
    source: chainError ? 'clear' : 'unknown',
    hookPid: 522,
    hookPpid: 521,
    chain: null,
    ...(chainError ? { chainError } : {}),
    chainMs: chainError ? 9000 : 0,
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

  it('ignores a `claude -p` started from inside the session, and records the outer session', () => {
    // Session A's Bash tool (530) runs `claude -p` (540), whose SessionStart hook writes c1 later.
    const tool = p(530, 500, 'bash.exe');
    const child = p(540, 530, 'claude.exe');
    const fromChild = record('c1', '2026-12-18T10:20:00Z', child);
    fromChild.chain = [...(fromChild.chain ?? []).slice(0, 3), tool, claudeA, terminal];
    const result = chooseHandshake([record('a1', '2026-12-18T10:00:00Z', claudeA), fromChild], serverA);
    expect(result).toMatchObject({ bound: true, binding: { sessionId: 'a1', ties: 0 } });
    // And the child's own server binds to the child's session.
    const serverC = [p(550, 540, 'node.exe'), child, tool, claudeA, terminal];
    expect(
      chooseHandshake([record('a1', '2026-12-18T10:00:00Z', claudeA), fromChild], serverC),
    ).toMatchObject({
      bound: true,
      binding: { sessionId: 'c1' },
    });
  });

  it('stays unbound when a newer record has no chain, since it may be this client after /clear', () => {
    const unread = chainless('2026-12-18T10:10:00Z', 'timed out');
    const result = chooseHandshake([record('a1', '2026-12-18T10:00:00Z', claudeA), unread], serverA);
    expect(result).toMatchObject({ bound: false });
    if (!result.bound) expect(result.reason).toContain('no process chain');
  });

  it('stays unbound when a hook was killed after its placeholder, and not once the hook finished', () => {
    const placeholder = chainless('2026-12-18T10:10:00Z');
    placeholder.pending = true;
    const earlier = record('a1', '2026-12-18T10:00:00Z', claudeA);
    expect(chooseHandshake([earlier, placeholder], serverA)).toMatchObject({ bound: false });
    // The same hook then wrote its record with a chain: the placeholder no longer counts.
    const finished = {
      ...record('a2', '2026-12-18T10:10:02Z', claudeA, 'clear'),
      hookPid: placeholder.hookPid,
    };
    expect(chooseHandshake([earlier, placeholder, finished], serverA)).toMatchObject({
      bound: true,
      binding: { sessionId: 'a2' },
    });
  });

  it('a record without a chain never binds, and one older than the best match changes nothing', () => {
    expect(chooseHandshake([chainless('2026-12-18T10:00:00Z', 'timed out')], serverA)).toMatchObject({
      bound: false,
    });
    expect(
      chooseHandshake(
        [chainless('2026-12-18T09:00:00Z', 'timed out'), record('a1', '2026-12-18T10:00:00Z', claudeA)],
        serverA,
      ),
    ).toMatchObject({ bound: true, binding: { sessionId: 'a1' } });
  });

  it('stays unbound when the newest record from this client has no session_id', () => {
    const result = chooseHandshake(
      [record('a1', '2026-12-18T10:00:00Z', claudeA), record('unknown', '2026-12-18T10:10:00Z', claudeA)],
      serverA,
    );
    expect(result).toMatchObject({ bound: false });
    if (!result.bound) expect(result.reason).toContain('no session_id');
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
