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
  /**
   * Written before the chain is read, so a hook killed at its timeout still leaves a record. The
   * same hook's record with a chain supersedes it.
   */
  pending?: true;
}

export interface Binding {
  sessionId: string;
  source: string;
  recordAt: string;
  /** The server's own client: the nearest `claude` above both the server and the hook. */
  shared: ProcessEntry;
  /** How many steps up from the MCP server the client is (1 = its parent). */
  distance: number;
  /** Always true: only the server's own `claude` can vouch for it. Kept for the log's shape. */
  sharedIsClaude: boolean;
  /** Other records from the same client, older than the one chosen. */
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

/** The record's chain, or none when the hook could not read it in time. */
function chainOf(record: HandshakeRecord): ProcessEntry[] | undefined {
  return record.chain && record.chain.length > 0 ? record.chain : undefined;
}

/** The nearest `claude` above the hook: the client whose SessionStart wrote the record. */
function clientOf(record: HandshakeRecord): ProcessEntry | undefined {
  return chainOf(record)?.find(isClaudeProcess);
}

/** For a refusal: the nearest process any record shares with the server, if one does. */
function nearestMatch(records: readonly HandshakeRecord[], ancestors: readonly ProcessEntry[]): string {
  let nearest = -1;
  for (const record of records) {
    const pids = new Set((chainOf(record) ?? []).map((e) => e.pid));
    const index = ancestors.findIndex((e) => pids.has(e.pid));
    if (index >= 0 && (nearest < 0 || index < nearest)) nearest = index;
  }
  if (nearest < 0) return '';
  const shared = ancestors[nearest] as ProcessEntry;
  return `; nearest match was ${shared.name || 'pid'} ${shared.pid}, ${nearest + 1} levels up`;
}

/**
 * Picks the handshake for the MCP server whose ancestry, nearest first, is `serverChain`.
 *
 * Only the server's own client may vouch for it, so a record counts only when the nearest
 * `claude` in its chain is the nearest `claude` above the server. Sharing a process further up is
 * not enough: an outer claude.exe or a terminal names some other session (#100's headless
 * --continue run), and so does a `claude -p` started from inside this session, whose chain passes
 * through this client on the way up. Among this client's records the newest wins, which is how
 * /clear and /resume are told apart from the session they replaced.
 *
 * Unbound is the honest answer when the evidence is missing: no record from this client, a newer
 * record whose chain was never read (it may be this client's /clear), or no session_id.
 */
export function chooseHandshake(
  records: readonly HandshakeRecord[],
  serverChain: readonly ProcessEntry[],
): BindingResult {
  const candidates = records.length;
  const unbound = (reason: string): BindingResult => ({ bound: false, reason, candidates });
  const ancestors = serverChain.slice(1);
  if (ancestors.length === 0) return unbound('the MCP server has no known ancestors');
  const ownIndex = ancestors.findIndex(isClaudeProcess);
  if (ownIndex < 0) return unbound('no claude process among the MCP server ancestors');
  const ownClient = ancestors[ownIndex] as ProcessEntry;

  let best: HandshakeRecord | undefined;
  let matches = 0;
  for (const record of records) {
    if (clientOf(record)?.pid !== ownClient.pid) continue;
    matches += 1;
    if (!best || record.at >= best.at) best = record;
  }
  if (!best)
    return unbound(
      `no handshake from this server's own client (claude ${ownClient.pid})${nearestMatch(records, ancestors)}`,
    );

  // A record without a chain names no client, so it could be this one's. If it is newer than the
  // best match and its hook never went on to write a chain, this client may have moved to another
  // session: keeping the old one would be a wrong answer reported as a right one.
  const since = best.at;
  const unread = records.find(
    (record) =>
      !chainOf(record) &&
      record.at > since &&
      !records.some((other) => other.hookPid === record.hookPid && other.at >= record.at && chainOf(other)),
  );
  if (unread)
    return unbound(
      `a newer handshake (hook ${unread.hookPid} at ${unread.at}) has no process chain, so this client may have changed session`,
    );
  if (!best.sessionId || best.sessionId === 'unknown')
    return unbound(`the handshake from claude ${ownClient.pid} at ${best.at} has no session_id`);

  return {
    bound: true,
    candidates,
    binding: {
      sessionId: best.sessionId,
      source: best.source,
      recordAt: best.at,
      shared: ownClient,
      distance: ownIndex + 1,
      sharedIsClaude: true,
      ties: matches - 1,
    },
  };
}
