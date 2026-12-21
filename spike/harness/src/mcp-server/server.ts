// Spike MCP server (stdio). Register it in project-local Claude Code settings; see spike/README.md.
// Tools: spike_whoami, spike_read_inbox, spike_ask, spike_answer, spike_ack, and spike_listen
// (only when SPIKE_ENABLE_LISTEN is set). Every call is logged, redacted, to raw/mcp.jsonl.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { loadConfig } from '../config.js';
import { UNTRUSTED_NOTE } from '../format.js';
import { chooseHandshake, readHandshakes, type BindingResult } from '../handshake/handshake.js';
import { chainFrom, readProcessTable, type ProcessEntry } from '../handshake/process-chain.js';
import { logEvent } from '../log.js';
import { RelayClient } from '../relay/client.js';
import type { Item } from '../relay/store.js';

const cfg = loadConfig();
const relay = new RelayClient(cfg, 10_000);

/** Names only: values of CLAUDE_* variables may be credentials and are never read or logged. */
function claudeEnvNames(): string[] {
  return Object.keys(process.env)
    .filter((name) => name.startsWith('CLAUDE'))
    .sort();
}

/**
 * This server's ancestry, read once: its parents don't change while it runs. Read in the
 * background at start so the first tool call rarely waits for it.
 */
const serverChain: Promise<{ chain: ProcessEntry[]; error?: string }> = readProcessTable(10_000).then(
  (table) => ({ chain: chainFrom(table, process.pid) }),
  (error: unknown) => ({ chain: [], error: error instanceof Error ? error.message : String(error) }),
);

/**
 * The session this server belongs to, by handshake (#100), worked out again on every call:
 * a /clear or /resume inside the same client writes a new handshake without restarting the server.
 * Logged beside CLAUDE_CODE_SESSION_ID so the record can compare the two.
 */
async function binding(): Promise<BindingResult & { chainError?: string; envSessionId: string | null }> {
  const { chain, error } = await serverChain;
  const result = chooseHandshake(readHandshakes(cfg), chain);
  return {
    ...result,
    ...(error ? { chainError: error } : {}),
    envSessionId: process.env['CLAUDE_CODE_SESSION_ID'] ?? null,
  };
}

function whoami() {
  const sessionId = process.env['CLAUDE_CODE_SESSION_ID'];
  return {
    participant: cfg.participant,
    pid: process.pid,
    ppid: process.ppid,
    cwd: process.cwd(),
    claudeCodeSessionId: { present: sessionId !== undefined, value: sessionId ?? null },
    claudeEnvVarNames: claudeEnvNames(),
    listenEnabled: cfg.listenEnabled,
  };
}

/**
 * Who sent an item or acknowledgement: the session the handshake binds this server to, never a
 * value the model supplied (#6). Unbound, it carries no session, and the note says why.
 */
async function attribution(): Promise<{ sessionId?: string; note: string }> {
  const bound = await binding();
  return bound.bound
    ? {
        sessionId: bound.binding.sessionId,
        note: `bound by handshake via ${bound.binding.shared.name || 'pid'} ${bound.binding.shared.pid}`,
      }
    : { note: `unbound: ${bound.reason}` };
}

/** Sender fields for a new item, from attribution(). */
async function sender(): Promise<{ fromSession?: string; fromBinding: string }> {
  const { sessionId, note } = await attribution();
  return { ...(sessionId === undefined ? {} : { fromSession: sessionId }), fromBinding: note };
}

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

async function run(tool: string, args: unknown, fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    const result = await fn();
    logEvent(cfg, 'mcp', { tool, args, result, binding: await binding() });
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logEvent(cfg, 'mcp', { tool, args, error: message });
    return { content: [{ type: 'text', text: `error: ${message}` }], isError: true };
  }
}

const summary = (item: Item) => ({
  id: item.id,
  version: item.version,
  kind: item.kind,
  from: item.from,
  to: item.to,
  body: item.body,
  ...(item.replyTo ? { replyTo: item.replyTo } : {}),
  ...(item.fromSession ? { fromSession: item.fromSession } : {}),
});

const server = new McpServer({ name: 'consort-spike', version: '0.0.0' });

server.registerTool(
  'spike_whoami',
  {
    description:
      'Report this MCP server process: pid, ppid, cwd, whether CLAUDE_CODE_SESSION_ID is set, and the session the SessionStart handshake binds it to.',
  },
  () =>
    run('spike_whoami', {}, async () => {
      const { chain } = await serverChain;
      return { ...whoami(), chain, handshake: await binding() };
    }),
);

server.registerTool(
  'spike_read_inbox',
  { description: 'List items addressed to this participant that are not yet acknowledged or answered.' },
  () =>
    run('spike_read_inbox', {}, async () => {
      const items = await relay.list({ to: cfg.participant, pending: true });
      for (const item of items) await relay.observe(item.id, { type: 'read_via_tool' });
      return { note: UNTRUSTED_NOTE, items: items.map(summary) };
    }),
);

server.registerTool(
  'spike_ask',
  {
    description: 'Ask another participant a question. Returns the question id.',
    inputSchema: { to: z.string().min(1), body: z.string().min(1) },
  },
  (args) =>
    run('spike_ask', args, async () =>
      summary(await relay.create({ kind: 'question', ...args, ...(await sender()) })),
    ),
);

server.registerTool(
  'spike_answer',
  {
    description: 'Answer a question addressed to this participant.',
    inputSchema: { question_id: z.string().min(1), body: z.string().min(1) },
  },
  (args) =>
    run('spike_answer', args, async () => {
      const question = await relay.get(args.question_id);
      if (question.kind !== 'question')
        throw new Error(`item ${question.id} is a ${question.kind}, not a question`);
      if (question.to !== cfg.participant)
        throw new Error(`question ${question.id} is addressed to ${question.to}`);
      const answer = await relay.create({
        kind: 'answer',
        to: question.from,
        body: args.body,
        replyTo: question.id,
        ...(await sender()),
      });
      await relay.observe(question.id, {
        type: 'answered',
        ...(answer.fromSession === undefined ? {} : { sessionId: answer.fromSession }),
        detail: `answer ${answer.id}`,
      });
      return summary(answer);
    }),
);

server.registerTool(
  'spike_ack',
  {
    description: 'Acknowledge an item and the exact version you recognised.',
    inputSchema: {
      item_id: z.string().min(1),
      version: z.number().int().positive(),
      note: z.string().optional(),
    },
  },
  (args) =>
    run('spike_ack', args, async () => {
      const item = await relay.get(args.item_id);
      if (item.to !== cfg.participant) throw new Error(`item ${item.id} is addressed to ${item.to}`);
      const detail = `version ${args.version}${args.version === item.version ? '' : ` (current is ${item.version})`}${
        args.note ? `: ${args.note}` : ''
      }`;
      const { sessionId, note } = await attribution();
      return summary(
        await relay.observe(args.item_id, {
          type: 'acked',
          ...(sessionId === undefined ? {} : { sessionId }),
          detail: `${detail} [${note}]`,
        }),
      );
    }),
);

if (cfg.listenEnabled) {
  server.registerTool(
    'spike_listen',
    {
      description: `Wait until an item addressed to this participant arrives, up to ${cfg.listenMaxSeconds} seconds.`,
      inputSchema: { timeout_seconds: z.number().int().positive() },
    },
    (args) =>
      run('spike_listen', args, async () => {
        const deadline = Date.now() + Math.min(args.timeout_seconds, cfg.listenMaxSeconds) * 1000;
        while (Date.now() < deadline) {
          const items = await relay.list({ to: cfg.participant, pending: true });
          if (items.length > 0) return { timedOut: false, note: UNTRUSTED_NOTE, items: items.map(summary) };
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        return { timedOut: true, items: [] };
      }),
  );
}

logEvent(cfg, 'mcp', { event: 'server_start', whoami: whoami() });
void serverChain.then(({ chain, error }) =>
  logEvent(cfg, 'mcp', { event: 'server_chain', chain, ...(error ? { error } : {}) }),
);
await server.connect(new StdioServerTransport());
