// The coordinator's logger (rule H12, stress E08, issue #26).
//
// Every line is one JSON object: a level, an event name and allowlisted fields. Fields are
// filtered by `filterLogFields` from the protocol, so only identifiers, codes and numbers are
// written. Message bodies appear only as `text_length` and `text_id` (`describeText`). Request
// headers, cookies, device codes, credentials and payloads have no field here: they cannot be
// logged by name, and anything credential-shaped in an allowed field is redacted.
import { filterLogFields, type LogValue } from '@consort/protocol';

export type LogLevel = 'info' | 'warn' | 'error';

/** Where lines go. The Worker's console is collected by Workers Logs. */
export type LogSink = (level: LogLevel, line: string) => void;

/** The only fields a coordinator log line may carry. Add to it deliberately, never a free-text field. */
export const COORDINATOR_LOG_FIELDS: ReadonlySet<string> = new Set([
  'project_id',
  'request_id',
  'command_type',
  'principal_kind',
  'user_id',
  'run_id',
  'connection_id',
  'item_id',
  'record_id',
  'record_type',
  'error_code',
  'field',
  'limit',
  'outcome',
  'status',
  'seq',
  'count',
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

export const consoleSink: LogSink = (level, line) => {
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
};

export function createLogger(sink: LogSink = consoleSink): Logger {
  const write = (level: LogLevel, event: string, fields: Readonly<Record<string, unknown>> = {}) => {
    const line: Record<string, LogValue> = {
      level,
      event: EVENT_NAME.test(event) ? event : 'invalid_event_name',
      ...filterLogFields(fields, COORDINATOR_LOG_FIELDS),
    };
    sink(level, JSON.stringify(line));
  };
  return {
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
  };
}

/**
 * A `reportError` for `CoordinatorCore` that logs only the error's class name. An error's message
 * and stack can quote request content, so they are never logged.
 */
export function reportErrorTo(logger: Logger): (error: unknown) => void {
  return (error) =>
    logger.error('coordinator.failure', { error_name: error instanceof Error ? error.name : 'unknown' });
}
