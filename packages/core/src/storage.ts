import fs from 'node:fs/promises';
import path from 'node:path';
import type { Storage } from '@secretaryship/shared';

/**
 * 极简 JSON 文件存储。
 * key 形如 'sessions/main'，落在 <dataDir>/sessions/main.json。
 * 以 `…Jsonl` 结尾的键（见 appendLine）落在 <dataDir>/….jsonl。
 */
export class JsonFileStorage implements Storage {
  constructor(private readonly rootDir: string) {}

  resolve(key: string): string {
    const safe = key
      .replace(/\\/g, '/')
      .split('/')
      .filter((part) => part && part !== '.' && part !== '..')
      .join(path.sep);
    return path.join(this.rootDir, safe);
  }

  private target(key: string): string {
    const file = this.resolve(key);
    return file.endsWith('.json') ? file : `${file}.json`;
  }

  /** JSONL 的落点：`audit/settings` → <dataDir>/audit/settings.jsonl */
  private lineTarget(key: string): string {
    const file = this.resolve(key);
    return file.endsWith('.jsonl') ? file : `${file}.jsonl`;
  }

  async readJson<T>(key: string, fallback: T): Promise<T> {
    try {
      const raw = await fs.readFile(this.target(key), 'utf8');
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  async writeJson<T>(key: string, value: T): Promise<void> {
    const file = this.target(key);
    await fs.mkdir(path.dirname(file), { recursive: true });
    /*
     * 临时文件名必须唯一：以前只有 pid，同一进程里并发写同一个 key 会共用一个临时文件，
     * 先完成的那次 rename 走之后，后一次的 rename 直接 ENOENT（写丢了，还没人报错）。
     */
    const unique = `${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const tmp = `${file}.${unique}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
    await fs.rename(tmp, file);
  }

  async appendLine(key: string, value: unknown): Promise<void> {
    const file = this.lineTarget(key);
    await fs.mkdir(path.dirname(file), { recursive: true });
    // 整体重写会把"写到一半被杀"变成整段历史丢失，所以只用 append。
    await fs.appendFile(file, `${JSON.stringify(value)}\n`, 'utf8');
  }

  async readLines<T>(key: string): Promise<T[]> {
    let raw: string;
    try {
      raw = await fs.readFile(this.lineTarget(key), 'utf8');
    } catch {
      return [];
    }
    const out: T[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        out.push(JSON.parse(trimmed) as T);
      } catch {
        // 坏一行不影响其余：审计是流水，宁可少一条也不要整段读不出来
      }
    }
    return out;
  }

  async remove(key: string): Promise<void> {
    try {
      await fs.unlink(this.target(key));
    } catch {
      /* 文件本来就不存在 */
    }
  }
}
