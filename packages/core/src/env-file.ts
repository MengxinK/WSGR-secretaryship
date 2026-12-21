import fs from 'node:fs';

/**
 * 就地更新 .env 里的若干键，保留原有注释与顺序。
 * 文件不存在时以 .env.example 为模板；键不存在则追加到末尾。
 * 值为 undefined 的键会被跳过（用于「不修改」语义）。
 */
export function updateEnvFile(filePath: string, updates: Record<string, string | undefined>): void {
  const defined = Object.entries(updates).filter((entry): entry is [string, string] => entry[1] !== undefined);
  if (defined.length === 0) return;

  let lines: string[] = [];
  try {
    lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  } catch {
    try {
      lines = fs.readFileSync(`${filePath}.example`, 'utf8').split(/\r?\n/);
    } catch {
      lines = [];
    }
  }

  const pending = new Map<string, string>(defined);
  const out = lines.map((line) => {
    const matched = /^(\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*)=(.*)$/.exec(line);
    if (!matched) return line;
    const key = matched[2] as string;
    const value = pending.get(key);
    if (value === undefined) return line;
    pending.delete(key);
    return `${key}=${value}`;
  });

  if (pending.size > 0) {
    if (out.length > 0 && (out[out.length - 1] as string).trim() !== '') out.push('');
    for (const [key, value] of pending) out.push(`${key}=${value}`);
  }

  const text = `${out.join('\n').replace(/\n+$/, '')}\n`;
  fs.writeFileSync(filePath, text, 'utf8');
}

/** 把更新同步进当前进程环境变量，避免再次读取时拿到旧值 */
export function applyToProcessEnv(updates: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) continue;
    process.env[key] = value;
  }
}
