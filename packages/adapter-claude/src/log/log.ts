// The adapter's logger (rule H12, stress E08, issue #26).
//
// Every line is one JSON object: a level, an event name and allowlisted fields, filtered by
// `filterLogFields` from the protocol. Only identifiers, codes and numbers are written. Message
// bodies appear only as `text_length` and `text_id`. The pairing code, the IPC token, credential
// paths and contents, hook payloads and transcript text have no field here, so they cannot be
// logged by name, and anything credential-shaped in an allowed field is redacted.
//
// Lines go to stderr by default at every level: stdout is reserved for the MCP stdio protocol.
import { filterLogFields, type LogValue } from '@consort/protocol';

export type LogLevel = 'info' | 'warn' | 'error';

export type LogSink = (level: LogLevel, line: string) => void;

/** The only fields an adapter log line may carry. Add to it deliberately, never a free-text field. */
export const ADAPTER_LOG_FIELDS: ReadonlySet<string> = new Set([
  'project_id',
  'request_id',
  'command_type',
  'run_id',
  'connection_id',
  'connection_generation',
  'context_generation',
  'item_id',
  'hook_event',
  'error_code',
  'field',
  'status',
  'state',
  'seq',
  'count',
  'depth',
  'attempt',
  'duration_ms',
  'error_name',
  'text_length',
  'text_id',
]);

const EVENT_NAME = /^[a-z][a-z0-9_.]{0,63}$/;

export interface Logger {
  info(event: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(event: string, fields?: Readonly<Record<string, unknown>>): void;
  error(event: string, fields?: Readonly<Record<string, unknown>>): void;
}

export const stderrSink: LogSink = (_level, line) => {
  process.stderr.write(`${line}\n`);
};

export function createLogger(sink: LogSink = stderrSink): Logger {
  const write = (level: LogLevel, event: string, fields: Readonly<Record<string, unknown>> = {}) => {
    const line: Record<string, LogValue> = {
      level,
      event: EVENT_NAME.test(event) ? event : 'invalid_event_name',
      ...filterLogFields(fields, ADAPTER_LOG_FIELDS),
    };
    sink(level, JSON.stringify(line));
  };
  return {
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
  };
}
