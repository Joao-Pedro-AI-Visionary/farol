// Structured JSON-lines logger. Two layers of secret protection:
// 1. any field whose key looks like a credential is replaced wholesale;
// 2. every registered secret value is scrubbed from every string, so a token
//    echoed inside an error message or URL still never reaches the output.

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogFields = Readonly<Record<string, unknown>>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  child(fields: LogFields): Logger;
}

export type LogSink = (line: string) => void;

const SECRET_KEY = /(token|authorization|api[_-]?key|secret|password|cookie)/i;
const REDACTED = '[redacted]';
const MIN_SECRET_LENGTH = 6;

const secretValues = new Set<string>();

/** Registers a value that must never appear in any log line. */
export function registerSecret(value: string | undefined | null): void {
  if (value && value.length >= MIN_SECRET_LENGTH) secretValues.add(value);
}

export function scrub(text: string): string {
  let out = text;
  for (const s of secretValues) {
    if (out.includes(s)) out = out.split(s).join(REDACTED);
  }
  return out;
}

function sanitize(value: unknown, depth: number): unknown {
  if (depth > 6) return '[depth limit]';
  if (typeof value === 'string') return scrub(value);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Error) {
    return { name: value.name, message: scrub(value.message) };
  }
  if (Array.isArray(value)) return value.map((v) => sanitize(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SECRET_KEY.test(k) ? REDACTED : sanitize(v, depth + 1);
  }
  return out;
}

const LEVELS: Readonly<Record<LogLevel, number>> = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger(opts: { sink?: LogSink; level?: LogLevel; base?: LogFields } = {}): Logger {
  const sink: LogSink = opts.sink ?? ((line) => process.stderr.write(line + '\n'));
  const min = LEVELS[opts.level ?? 'info'];
  const base = opts.base ?? {};
  const emit = (level: LogLevel, msg: string, fields?: LogFields): void => {
    if (LEVELS[level] < min) return;
    const record = sanitize({ ts: new Date().toISOString(), level, msg, ...base, ...(fields ?? {}) }, 0);
    sink(JSON.stringify(record));
  };
  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
    child: (fields) => createLogger({ sink, level: opts.level ?? 'info', base: { ...base, ...fields } }),
  };
}

/** A logger that keeps lines in memory; for tests. */
export function memoryLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  return { logger: createLogger({ sink: (l) => lines.push(l), level: 'debug' }), lines };
}
