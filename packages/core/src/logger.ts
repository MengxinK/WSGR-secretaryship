import type { Logger } from '@secretaryship/shared';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof LEVELS;

function threshold(): number {
  const raw = (process.env.LOG_LEVEL ?? 'info').toLowerCase() as Level;
  return LEVELS[raw] ?? LEVELS.info;
}

const COLORS: Record<Level, string> = {
  debug: '\u001b[90m',
  info: '\u001b[36m',
  warn: '\u001b[33m',
  error: '\u001b[31m',
};

const RESET = '\u001b[0m';

class ConsoleLogger implements Logger {
  constructor(private readonly scope: string) {}

  private write(level: Level, args: unknown[]): void {
    if (LEVELS[level] < threshold()) return;
    const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const head = `${COLORS[level]}[${stamp}] ${level.toUpperCase().padEnd(5)} ${this.scope}${RESET}`;
    const sink = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
    sink(head, ...args);
  }

  debug(...args: unknown[]): void {
    this.write('debug', args);
  }
  info(...args: unknown[]): void {
    this.write('info', args);
  }
  warn(...args: unknown[]): void {
    this.write('warn', args);
  }
  error(...args: unknown[]): void {
    this.write('error', args);
  }
  child(scope: string): Logger {
    return new ConsoleLogger(`${this.scope}:${scope}`);
  }
}

export function createLogger(scope = 'secretaryship'): Logger {
  return new ConsoleLogger(scope);
}
