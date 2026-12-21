import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { Logger } from '@secretaryship/shared';

/** 日记里的一条记忆 */
export interface DiaryEntry {
  id: string;
  /** YYYY-MM-DD */
  date: string;
  /** 所属时段小节的标题 */
  section?: string;
  text: string;
  /** 行首带 ★ 的条目，远期归档时永不淘汰 */
  important: boolean;
}

/** 一轮待整理的对话 */
export interface PendingTurn {
  /** 批次幂等用的稳定标识；旧数据没有，读的时候会补一个 */
  id: string;
  at: number;
  user: string;
  assistant: string;
  /** 这一轮调用过的工具名（查询类也会记，整理时自行忽略） */
  tools?: string[];
}

/** 一批待整理的对话：同一天、不超过上限 */
export interface PendingBatch {
  /** 日记日期键（已考虑换日时间） */
  date: string;
  turns: PendingTurn[];
}

export interface MemoryStats {
  entries: number;
  diaries: number;
  profileChars: number;
  pendingTurns: number;
  lastDiaryAt?: string;
}

const DATE_FILE = /^(\d{4}-\d{2}-\d{2})\.md$/;

/**
 * 原子写：先写同目录的临时文件并 fsync，再 rename 覆盖目标。
 *
 * 任何时刻被杀（退出超时、任务管理器、断电）都只会留下完整的新文件或完整的旧文件，
 * 不会出现"写了一半的日记"。rename 在同一分区上是原子的，临时文件必须和目标同目录。
 */
async function writeFileAtomic(file: string, content: string): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    const handle = await fsp.open(tmp, 'w');
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsp.rename(tmp, file);
  } catch (err) {
    await fsp.unlink(tmp).catch(() => undefined);
    throw err;
  }
}

/** 把一篇日记解析成条目（只认 ## 小节与 - 条目，其他行忽略） */
export function parseDiary(content: string, date: string): DiaryEntry[] {
  const entries: DiaryEntry[] = [];
  let section: string | undefined;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('## ')) {
      section = line.slice(3).trim();
      continue;
    }
    if (line.startsWith('#')) continue;

    if (line.startsWith('- ')) {
      let text = line.slice(2).trim();
      let important = false;
      if (text.startsWith('★')) {
        important = true;
        text = text.replace(/^★\s*/, '').trim();
      }
      if (!text) continue;
      entries.push({ id: `${date}#${entries.length}`, date, section, text, important });
    }
  }

  return entries;
}

function todayKey(date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * 记忆的文件存取。目录形如 models/<人格 id>/memory/：
 *   profile.md        长期画像（人可读，每轮注入）
 *   diary/*.md        每天一篇日记
 *   .pending.jsonl    还没整理进日记的对话（程序写，防丢）
 *   stats.json        召回统计（可选，丢了不影响记忆本体）
 */
export class MemoryStore {
  constructor(
    private readonly dir: string,
    private readonly log: Logger,
  ) {}

  get root(): string {
    return this.dir;
  }

  get profilePath(): string {
    return path.join(this.dir, 'profile.md');
  }

  get diaryDir(): string {
    return path.join(this.dir, 'diary');
  }

  private get pendingPath(): string {
    return path.join(this.dir, '.pending.jsonl');
  }

  private get statsPath(): string {
    return path.join(this.dir, 'stats.json');
  }

  async ensure(): Promise<void> {
    await fsp.mkdir(this.diaryDir, { recursive: true });
  }

  /* ------------------------------ 画像 ------------------------------ */

  async readProfile(): Promise<string> {
    try {
      const raw = await fsp.readFile(this.profilePath, 'utf8');
      return String(raw).replace(/<!--[\s\S]*?-->/g, '').trim();
    } catch {
      return '';
    }
  }

  /** 原始内容（含注释块），用于增量更新时保留你手写的说明 */
  private async readRawProfile(): Promise<string> {
    try {
      return String(await fsp.readFile(this.profilePath, 'utf8'));
    } catch {
      return '';
    }
  }

  async writeProfile(text: string): Promise<void> {
    await writeFileAtomic(this.profilePath, `${text.trim()}\n`);
  }

  /**
   * 增量更新画像。
   *
   * 不整篇重写，只应用模型给出的「新增/更新」与「作废」两类变更，
   * 这样你手写在 profile.md 里的内容不会被动到。
   * 返回是否有实际改动。
   */
  async applyProfileUpdate(add: string[], remove: string[]): Promise<boolean> {
    if (add.length === 0 && remove.length === 0) return false;

    const raw = await this.readRawProfile();
    const comments = (raw.match(/<!--[\s\S]*?-->/g) ?? []).join('\n\n');
    const body = raw.replace(/<!--[\s\S]*?-->/g, '');

    let lines = body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));

    /** 取语义键：`口味：不吃香菜` → `口味`；没有冒号就用整行 */
    const keyOf = (text: string): string => {
      const clean = text.replace(/^[-*•+]\s*/, '').trim();
      const index = clean.search(/[:：]/);
      return index > 0 ? clean.slice(0, index).trim() : clean;
    };
    const strip = (text: string): string => text.replace(/^[-*•+]\s*/, '').trim();

    for (const item of remove) {
      const text = strip(item);
      if (!text) continue;
      // 同时按「语义键相同」和「原文包含」匹配，free-form 的行也能删掉
      lines = lines.filter((line) => keyOf(line) !== keyOf(text) && !line.includes(text));
    }

    for (const item of add) {
      const text = strip(item);
      if (!text) continue;
      const normalized = `- ${text}`;
      const index = lines.findIndex((line) => keyOf(line) === keyOf(text));
      if (index >= 0) lines[index] = normalized;
      else lines.push(normalized);
    }

    const content = lines.join('\n');
    const next = [comments, content].filter(Boolean).join('\n\n');
    await writeFileAtomic(this.profilePath, `${next.trimEnd()}\n`);
    return true;
  }

  /* --------------------------- 待整理缓冲 --------------------------- */

  async readPending(): Promise<PendingTurn[]> {
    try {
      const raw = await fsp.readFile(this.pendingPath, 'utf8');
      return String(raw)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line, index) => {
          try {
            const parsed = JSON.parse(line) as Partial<PendingTurn>;
            if (typeof parsed.at !== 'number') return null;
            // 旧数据没有 id：按"时间 + 行号"补一个，同一份文件每次读出来都一样，
            // 所以按 id 消费依然对得上（重写时会把补出来的 id 一起落盘）
            const id =
              typeof parsed.id === 'string' && parsed.id
                ? parsed.id
                : `legacy-${parsed.at}-${index}`;
            const tools = Array.isArray(parsed.tools)
              ? parsed.tools.filter((name): name is string => typeof name === 'string' && name.trim() !== '')
              : undefined;
            return {
              id,
              at: parsed.at,
              user: parsed.user ?? '',
              assistant: parsed.assistant ?? '',
              ...(tools && tools.length > 0 ? { tools } : {}),
            };
          } catch {
            return null;
          }
        })
        .filter((turn): turn is PendingTurn => turn !== null);
    } catch {
      return [];
    }
  }

  async appendPending(turn: Omit<PendingTurn, 'id'> & { id?: string }): Promise<void> {
    await fsp.mkdir(this.dir, { recursive: true });
    const tools = turn.tools
      ? [...new Set(turn.tools.map((name) => name.trim()).filter(Boolean))].slice(0, 8)
      : undefined;
    const record: PendingTurn = {
      id: turn.id ?? randomUUID(),
      at: turn.at,
      user: turn.user,
      assistant: turn.assistant,
      ...(tools && tools.length > 0 ? { tools } : {}),
    };
    await fsp.appendFile(this.pendingPath, `${JSON.stringify(record)}\n`, 'utf8');
  }

  async clearPending(): Promise<void> {
    try {
      await fsp.unlink(this.pendingPath);
    } catch {
      /* 本来就没有 */
    }
  }

  /**
   * 只摘掉指定 id 的那几条，保留这期间新追加的。
   *
   * 按 id 而不是按条数：整理期间新对话可能已经追加进来，
   * 而"整理过哪几条"才是准确的删除依据。
   */
  async consumePending(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const drop = new Set(ids);
    const all = await this.readPending();
    const rest = all.filter((turn) => !drop.has(turn.id));
    if (rest.length === all.length) return;
    if (rest.length === 0) {
      await this.clearPending();
      return;
    }
    await this.writePending(rest);
  }

  private async writePending(turns: PendingTurn[]): Promise<void> {
    const body = turns.map((turn) => JSON.stringify(turn)).join('\n');
    await writeFileAtomic(this.pendingPath, body ? `${body}\n` : '');
  }

  /* ------------------------------ 日记 ------------------------------ */

  async listDiaryDates(): Promise<string[]> {
    try {
      const files = await fsp.readdir(this.diaryDir);
      return files
        .map((file) => DATE_FILE.exec(file)?.[1])
        .filter((date): date is string => Boolean(date))
        .sort()
        .reverse();
    } catch {
      return [];
    }
  }

  async readDiary(date: string): Promise<string | null> {
    try {
      return String(await fsp.readFile(path.join(this.diaryDir, `${date}.md`), 'utf8'));
    } catch {
      return null;
    }
  }

  /**
   * 把一段要点追加进当天的日记（同名时段小节则接着写）。
   * `marker` 是批次标记（HTML 注释），写在小节末尾，供重试时判断"这批是不是已经写过了"。
   */
  async appendDiarySection(
    date: string,
    title: string,
    lines: string[],
    marker?: string,
  ): Promise<void> {
    if (lines.length === 0) return;
    await this.ensure();

    const file = path.join(this.diaryDir, `${date}.md`);
    let content = '';
    try {
      content = String(await fsp.readFile(file, 'utf8'));
    } catch {
      content = `# ${date}\n`;
    }

    const heading = `## ${title}`;
    const body = [...lines, marker].filter(Boolean).join('\n');
    const trimmed = content.replace(/\s+$/, '');

    // 同一个时段继续追加，避免产生重复小节
    const lastHeading = [...trimmed.matchAll(/^## .*$/gm)].pop()?.[0];
    const next =
      lastHeading === heading
        ? `${trimmed}\n${body}\n`
        : `${trimmed}\n\n${heading}\n${body}\n`;

    await writeFileAtomic(file, next);
  }

  /** 载入全部日记条目（按日期倒序） */
  async loadEntries(maxDays = 400): Promise<DiaryEntry[]> {
    const dates = (await this.listDiaryDates()).slice(0, maxDays);
    const entries: DiaryEntry[] = [];
    for (const date of dates) {
      const content = await this.readDiary(date);
      if (!content) continue;
      entries.push(...parseDiary(content, date));
    }
    return entries;
  }

  /* ------------------------------ 统计 ------------------------------ */

  async readStats(): Promise<Record<string, { hits: number; lastHitAt: number }>> {
    try {
      return JSON.parse(String(await fsp.readFile(this.statsPath, 'utf8'))) as Record<
        string,
        { hits: number; lastHitAt: number }
      >;
    } catch {
      return {};
    }
  }

  async writeStats(stats: Record<string, { hits: number; lastHitAt: number }>): Promise<void> {
    try {
      await fsp.writeFile(this.statsPath, JSON.stringify(stats), 'utf8');
    } catch (err) {
      this.log.warn('写入记忆统计失败（不影响记忆本体）', err);
    }
  }

  async stats(entries: DiaryEntry[]): Promise<MemoryStats> {
    const dates = await this.listDiaryDates();
    const pending = await this.readPending();
    // 报「有效长度」：注释块不会注入，不该算进去
    const profileChars = (await this.readProfile()).length;
    return {
      entries: entries.length,
      diaries: dates.length,
      profileChars,
      pendingTurns: pending.length,
      lastDiaryAt: dates[0],
    };
  }

  /**
   * 日记日期键。
   *
   * `boundaryHour` 是"一天从几点开始"：设 2 就把时间往前推 2 小时再取本地日期，
   * 于是凌晨 01:59 归前一天、02:00 归当天。0 = 自然日。
   * 注意必须用**对话发生的时间**算，不能用整理发生的时刻。
   */
  static dateKey(at = new Date(), boundaryHour = 0): string {
    return todayKey(new Date(at.getTime() - boundaryHour * 3_600_000));
  }

  /**
   * 单轮的短标记。日记里按"轮"记录哪些对话已经写过了，
   * 这样即使重试时候选批次和上次不一样（中间又聊了几句），也不会重复写。
   */
  static turnToken(id: string): string {
    return createHash('sha1').update(id).digest('hex').slice(0, 10);
  }

  /**
   * 批次标记：`<!-- batch:2026-11-19:token1,token2 -->`
   *
   * 用 HTML 注释而不是单独的状态文件：真相只有一份，文件丢了就等于没写过。
   * `parseDiary` 会忽略它，不影响召回。
   */
  static batchMarker(date: string, ids: readonly string[]): string {
    const tokens = ids.map((id) => MemoryStore.turnToken(id)).join(',');
    return `<!-- batch:${date}:${tokens} -->`;
  }

  /** 一篇日记里已经记录过的轮标记 */
  static recordedTokens(content: string): Set<string> {
    const tokens = new Set<string>();
    for (const match of content.matchAll(/<!-- batch:\d{4}-\d{2}-\d{2}:([^>]*)-->/g)) {
      for (const token of (match[1] ?? '').split(',')) {
        const clean = token.trim();
        if (clean) tokens.add(clean);
      }
    }
    return tokens;
  }

  static clock(at: number): string {
    return hhmm(at);
  }

  exists(): boolean {
    return fs.existsSync(this.dir);
  }
}
