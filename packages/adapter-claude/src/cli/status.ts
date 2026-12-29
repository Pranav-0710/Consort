// `consort status`: asks the running daemon for its state and prints it.
//
// It prints connection state, cursor positions, queue depths and the last error, and nothing
// else: never a credential, a token, a cursor string or the text of an item or command.
import type { DaemonStatus } from '../daemon/daemon.js';
import { callDaemon } from '../ipc/client.js';
import { dataDir as defaultDataDir } from '../store/paths.js';

/** What a state means for the person reading it, where the name does not say. */
const NOTES: Readonly<Record<string, string>> = {
  idle: '. No run to follow, so the connection is not being checked.',
  needs_attention: '. Restart the daemon to connect again.',
  pairing_required: '. Pair again with: consort pair <project-url>',
};

export function formatStatus(status: DaemonStatus): string {
  const lines = [`health: ${status.health}`];
  if (status.connections.length === 0) {
    lines.push('connection: none');
  } else {
    for (const c of status.connections) {
      const generation = c.connection_generation === null ? '' : ` (generation ${c.connection_generation})`;
      const error = c.last_error === null ? '' : `, last error ${c.last_error}`;
      const note = NOTES[c.state] ?? '';
      lines.push(`connection ${c.project_id}: ${c.state}${generation}${error}${note}`);
    }
  }
  if (status.cursors.length === 0) {
    lines.push('cursor: none');
  } else {
    for (const c of status.cursors) lines.push(`cursor ${c.project_id} ${c.run_id}: seq ${c.last_seq}`);
  }
  const q = status.queues;
  lines.push(`queues: inbox ${q.inbox}, outbox ${q.outbox_commands} commands, ${q.outbox_reports} reports`);
  if (q.receipts_waiting > 0) lines.push(`receipts waiting for outbox room: ${q.receipts_waiting}`);
  if (q.outbox_held > 0) lines.push(`held, never sent again: ${q.outbox_held}`);
  lines.push(`last error: ${status.last_error ?? 'none'}`);
  return lines.join('\n');
}

export async function runStatus(options: { dataDir?: string; deadlineMs?: number } = {}): Promise<number> {
  const result = await callDaemon('status', null, {
    dataDir: options.dataDir ?? defaultDataDir(),
    deadlineMs: options.deadlineMs ?? 2_000,
  });
  if (!result.ok) {
    console.log(
      result.error.code === 'daemon_unavailable'
        ? 'consort daemon is not running. Start it with: consort daemon'
        : `consort status: ${result.error.code}`,
    );
    return 1;
  }
  console.log(formatStatus(result.result as DaemonStatus));
  return 0;
}
