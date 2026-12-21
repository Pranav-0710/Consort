// Process ancestry for the session-binding handshake (#100). The hook records its chain at
// SessionStart; the MCP server compares its own chain with those records to learn its session.
// Only PIDs and executable names are read: never command lines, which can hold secrets.
import { execFile } from 'node:child_process';

export interface ProcessEntry {
  pid: number;
  ppid: number;
  name: string;
}

/** One line per process: "<pid> <ppid> <name>". Names may contain spaces. */
export function parseProcessTable(text: string): Map<number, ProcessEntry> {
  const table = new Map<number, ProcessEntry>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    table.set(pid, { pid, ppid: Number(match[2]), name: (match[3] ?? '').split(/[\\/]/).pop() ?? '' });
  }
  return table;
}

/**
 * The chain from `pid` up through its ancestors, nearest first, `pid` itself included.
 * Stops at a missing parent, PID 0 or a loop, so it never runs forever on a stale table.
 */
export function chainFrom(table: ReadonlyMap<number, ProcessEntry>, pid: number): ProcessEntry[] {
  const chain: ProcessEntry[] = [];
  const seen = new Set<number>();
  let current = table.get(pid);
  while (current && !seen.has(current.pid) && chain.length < 64) {
    chain.push(current);
    seen.add(current.pid);
    if (current.ppid === 0 || current.ppid === current.pid) break;
    current = table.get(current.ppid);
  }
  return chain;
}

// Asks WMI for only the three fields used. Most of the time is PowerShell starting, not the query:
// #100 measured 0.3 s idle to 8 s while Claude Code was starting. Git Bash ps -W is fast but gives no
// parent PID for Windows processes, and wmic is gone from current Windows. A product adapter would
// need a native call (Toolhelp32 snapshot) instead.
const WINDOWS_COMMAND =
  'Get-CimInstance -Query "SELECT ProcessId,ParentProcessId,Name FROM Win32_Process" | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.Name)" }';

/** Every process with its parent, or an error after `timeoutMs`. On Windows it starts PowerShell: 0.3 to 8 s depending on load. */
export function readProcessTable(timeoutMs: number): Promise<Map<number, ProcessEntry>> {
  const [file, args] =
    process.platform === 'win32'
      ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_COMMAND]]
      : ['ps', ['-A', '-o', 'pid=,ppid=,comm=']];
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(parseProcessTable(stdout))),
    );
  });
}

/** Whether an executable name looks like the Claude Code client. */
export function isClaudeProcess(entry: Pick<ProcessEntry, 'name'>): boolean {
  return /^claude(\.exe)?$/i.test(entry.name);
}
