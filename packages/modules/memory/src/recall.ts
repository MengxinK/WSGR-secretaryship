import type { DiaryEntry } from './store';

const CJK = /[\u4e00-\u9fa5]+/g;
const LATIN = /[a-z0-9]{2,}/g;

/**
 * 极简分词：中文取 2-gram，英文/数字取整词。
 * 关键词检索够用，且完全本地、零成本。
 */
export function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens = new Set<string>();

  for (const word of lower.match(LATIN) ?? []) tokens.add(word);

  for (const run of lower.match(CJK) ?? []) {
    if (run.length <= 2) {
      tokens.add(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) tokens.add(run.slice(i, i + 2));
  }

  return [...tokens];
}

export interface ScoredEntry {
  entry: DiaryEntry;
  score: number;
}

/**
 * 打分 = 关键词重叠 × 时间衰减 × 重要度。
 * 时间衰减让老记忆自然沉底，但关键词足够精准时仍能被捞出来。
 */
export function scoreEntry(
  entry: DiaryEntry,
  queryTokens: string[],
  now: number,
  hits: number,
  halfLifeDays = 120,
): number {
  const entryTokens = new Set(tokenize(`${entry.text} ${entry.section ?? ''}`));
  let overlap = 0;
  for (const token of queryTokens) {
    if (entryTokens.has(token)) overlap += token.length >= 2 ? 1 : 0.5;
  }
  if (overlap === 0) return 0;

  const at = Date.parse(`${entry.date}T12:00:00`);
  const ageDays = Number.isFinite(at) ? Math.max(0, (now - at) / 86_400_000) : 0;
  const decay = 1 / (1 + ageDays / halfLifeDays);
  const importance = entry.important ? 1.8 : 1;
  const usage = 1 + Math.log1p(Math.max(0, hits)) * 0.15;

  return overlap * decay * importance * usage;
}

export interface SelectOptions {
  topK: number;
  /** 字符预算（约等于 token 预算 × 1.5） */
  charBudget: number;
  now?: number;
  stats?: Record<string, { hits: number }>;
}

/** 选出与 query 相关的记忆条目 */
export function selectEntries(
  entries: DiaryEntry[],
  query: string,
  options: SelectOptions,
): ScoredEntry[] {
  if (options.topK <= 0 || options.charBudget <= 0) return [];
  const tokens = tokenize(query);
  if (tokens.length === 0) return [];

  const now = options.now ?? Date.now();
  const scored = entries
    .map((entry) => ({
      entry,
      score: scoreEntry(entry, tokens, now, options.stats?.[entry.id]?.hits ?? 0),
    }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);

  const picked: ScoredEntry[] = [];
  let used = 0;
  for (const item of scored) {
    if (picked.length >= options.topK) break;
    const cost = item.entry.text.length + 12;
    if (used + cost > options.charBudget && picked.length > 0) break;
    picked.push(item);
    used += cost;
  }
  return picked;
}

/** 把选中的条目渲染成注入 prompt 的文字块 */
export function renderEntries(picked: ScoredEntry[], charBudget: number): string {
  const lines: string[] = [];
  let used = 0;
  for (const { entry } of picked) {
    const text = entry.text.length > 120 ? `${entry.text.slice(0, 120)}…` : entry.text;
    const line = `- ${entry.date}：${entry.important ? '★' : ''}${text}`;
    if (used + line.length > charBudget && lines.length > 0) break;
    lines.push(line);
    used += line.length;
  }
  return lines.join('\n');
}

/** 记忆总量还很少时的兜底：直接给最近的几条 */
export const SMALL_MEMORY_THRESHOLD = 40;

export function recentEntries(entries: DiaryEntry[], limit: number, charBudget: number): ScoredEntry[] {
  const picked: ScoredEntry[] = [];
  let used = 0;
  for (const entry of entries) {
    if (picked.length >= limit) break;
    const cost = entry.text.length + 12;
    if (used + cost > charBudget && picked.length > 0) break;
    // 重要条目优先留在兜底里
    picked.push({ entry, score: entry.important ? 0.5 : 0.1 });
    used += cost;
  }
  return picked;
}

/**
 * 兜底顺序：日期优先，★ 只在同一天内优先。
 *
 * `loadEntries` 给的是日期倒序，但同一天内是文件顺序（早→晚）。旧实现把 ★
 * 提到全局最前，结果「最近的往事」里可能全是几天前的 ★、当天的普通条目排不上。
 * 现在先按日期倒序；同一天里 ★ 在前，其余按出现顺序（晚→早）。
 */
export function orderForFallback(entries: DiaryEntry[]): DiaryEntry[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const byDate = b.entry.date.localeCompare(a.entry.date);
      if (byDate !== 0) return byDate;
      // 同一天：★ 优先；同等重要度时新的在前
      if (a.entry.important !== b.entry.important) return a.entry.important ? -1 : 1;
      return b.index - a.index;
    })
    .map((item) => item.entry);
}
