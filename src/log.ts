/**
 * Logging to stderr — stdout carries only MCP JSON-RPC, and one stray line there corrupts the
 * stream. Claude Desktop keeps a server's stderr in its MCP log. LOG_LEVEL: debug, info (default),
 * warn, off.
 */
const LEVELS = { debug: 10, info: 20, warn: 30, off: 100 } as const;
type Level = keyof typeof LEVELS;

const threshold: number = LEVELS[(process.env.LOG_LEVEL?.trim().toLowerCase() as Level) ?? "info"] ?? LEVELS.info;

function write(level: Level, logger: string, message: string, error?: unknown): void {
  if (LEVELS[level] < threshold) return;
  const time = new Date().toISOString().slice(11, 23);
  const detail = error instanceof Error ? `\n${error.stack ?? error.message}` : error !== undefined ? ` ${String(error)}` : "";
  process.stderr.write(`${time} ${level.toUpperCase().padEnd(5)} ${logger} - ${message}${detail}\n`);
}

export interface Logger {
  readonly debugEnabled: boolean;
  debug(message: string): void;
  info(message: string): void;
  warn(message: string, error?: unknown): void;
}

export function logger(name: string): Logger {
  return {
    debugEnabled: LEVELS.debug >= threshold,
    debug: (m) => write("debug", name, m),
    info: (m) => write("info", name, m),
    warn: (m, e) => write("warn", name, m, e),
  };
}
