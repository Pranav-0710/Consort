// The SessionStart handshake (#100). CLAUDE_CODE_SESSION_ID is read once when the MCP server
// starts, and #5 saw it go stale after /clear, --resume with the picker and a headless --continue.
// The hook payload's session_id was right every time. So at each SessionStart the hook appends a
// record with that session_id and its own process chain, and the MCP server picks the record whose
// chain shares the nearest ancestor with its own. Nothing here trusts a value the model supplies.
import { readFileSync } from 'node:fs';
import path from 'node:path';

import type { HarnessConfig } from '../config.js';
import { isClaudeProcess, type ProcessEntry } from './process-chain.js';

export const HANDSHAKE_STREAM = 'handshakes';

export interface HandshakeRecord {
  at: string;
  sessionId: string;
  /** SessionStart `source`: startup, resume, clear or compact. */
  source: string;
  hookPid: number;
  hookPpid: number;
  /** The hook's ancestry, nearest first; null when it could not be read in time. */
  chain: ProcessEntry[] | null;
  chainError?: string;
  chainMs: number;
}

export interface Binding {
  sessionId: string;
  source: string;
  recordAt: string;
  /** The nearest process both chains share. */
  shared: ProcessEntry;
  /** How many steps up from the MCP server the shared process is (1 = its parent). */
  distance: number;
  /** Whether the shared process is a `claude` executable. When false the match is weak. */
  sharedIsClaude: boolean;
  /** Other records that matched at the same distance: more than zero means a tie, settled by time. */
  ties: number;
}

export type BindingResult =
  | { bound: true; binding: Binding; candidates: number }
  | { bound: false; reason: string; candidates: number };

/** Handshake records from the log, oldest first. Lines that do not parse are skipped. */
export function readHandshakes(cfg: Pick<HarnessConfig, 'logDir'>): HandshakeRecord[] {
  let text: string;
  try {
    text = readFileSync(path.join(cfg.logDir, `${HANDSHAKE_STREAM}.jsonl`), 'utf8');
  } catch {
    return [];
  }
  const records: HandshakeRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as Partial<HandshakeRecord>;
      if (typeof value.sessionId === 'string' && typeof value.hookPid === 'number')
        records.push(value as HandshakeRecord);
    } catch {
      // A torn or redacted line is not a handshake.
    }
  }
  return records;
}

/** PIDs a record can match on: its chain, or the hook and its parent when the chain is missing. */
function recordPids(record: HandshakeRecord): ProcessEntry[] {
  if (record.chain && record.chain.length > 0) return record.chain;
  return [
    { pid: record.hookPid, ppid: record.hookPpid, name: '' },
    { pid: record.hookPpid, ppid: 0, name: '' },
  ];
}

/**
 * Picks the record whose chain shares the process nearest to the MCP server. The server's own
 * PID is skipped: a hook is never its descendant. Ties at the same distance go to the newest
 * record, which is how /clear in a running session is told apart from the session it replaced.
 */
export function chooseHandshake(
  records: readonly HandshakeRecord[],
  serverChain: readonly ProcessEntry[],
): BindingResult {
  const ancestors = serverChain.slice(1);
  if (ancestors.length === 0)
    return { bound: false, reason: 'the MCP server has no known ancestors', candidates: records.length };
  let best: { record: HandshakeRecord; shared: ProcessEntry; distance: number } | undefined;
  let ties = 0;
  for (const record of records) {
    const pids = new Set(recordPids(record).map((p) => p.pid));
    const index = ancestors.findIndex((p) => pids.has(p.pid));
    if (index < 0) continue;
    const distance = index + 1;
    const shared = ancestors[index] as ProcessEntry;
    if (!best || distance < best.distance) {
      best = { record, shared, distance };
      ties = 0;
    } else if (distance === best.distance) {
      ties += 1;
      if (record.at >= best.record.at) best = { record, shared, distance };
    }
  }
  if (!best)
    return {
      bound: false,
      reason: 'no handshake shares an ancestor with this MCP server',
      candidates: records.length,
    };
  // Only the server's own client may vouch for it. A match further up (an outer claude.exe, a
  // terminal) names some other session's record: in #100's headless --continue run it picked an
  // older interactive session. Unbound is the honest answer there, not a guess.
  const ownClient = ancestors.find(isClaudeProcess);
  if (!ownClient || best.shared.pid !== ownClient.pid)
    return {
      bound: false,
      reason: ownClient
        ? `no handshake from this server's own client (claude ${ownClient.pid}); nearest match was ${best.shared.name || 'pid'} ${best.shared.pid}, ${best.distance} levels up`
        : 'no claude process among the MCP server ancestors',
      candidates: records.length,
    };
  return {
    bound: true,
    candidates: records.length,
    binding: {
      sessionId: best.record.sessionId,
      source: best.record.source,
      recordAt: best.record.at,
      shared: best.shared,
      distance: best.distance,
      sharedIsClaude: isClaudeProcess(best.shared),
      ties,
    },
  };
}
