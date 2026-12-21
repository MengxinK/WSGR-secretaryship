/**
 * 召回兜底排序回归（纯函数，不联网、不读 data/）。
 *
 * 规则：日期优先；同一天内 ★ 优先，其余按出现顺序（晚→早）。
 * 以前是「★ 全局优先」，几天前的 ★ 会把当天的普通条目挤掉。
 *
 * 用法：npx tsx scripts/memory-recall-test.ts
 */
import type { DiaryEntry } from '../packages/modules/memory/src/store';
import { orderForFallback, recentEntries } from '../packages/modules/memory/src/recall';

let failures = 0;
function check(name: string, ok: boolean, extra = ''): void {
  console.log((ok ? '  ✅ ' : '  ❌ ') + name + (extra ? ` — ${extra}` : ''));
  if (!ok) failures += 1;
}

const entry = (id: string, date: string, text: string, important = false): DiaryEntry => ({
  id,
  date,
  text,
  important,
});

// loadEntries 的真实顺序：日期倒序；同一天内按文件顺序（早→晚）
const entries = [
  entry('d6a', '2026-12-06', '当天早上'),
  entry('d6b', '2026-12-06', '当天中午', true),
  entry('d6c', '2026-12-06', '当天傍晚', true),
  entry('d6e', '2026-12-06', '当天深夜'),
  entry('d5', '2026-12-05', '前一天', true),
  entry('d1', '2026-12-01', '五天前'),
];

const ordered = orderForFallback(entries);
const at = (id: string): number => ordered.findIndex((item) => item.id === id);

console.log('[1] 日期优先');
check('12-06 的普通条目在 12-05 的 ★ 之前', at('d6a') < at('d5'));
check('12-06 的普通条目在 12-01 之前', at('d6a') < at('d1'));

console.log('[2] 同一天：★ 优先');
check('当天 ★ 都在当天非 ★ 之前', Math.max(at('d6b'), at('d6c')) < Math.min(at('d6a'), at('d6e')));

console.log('[3] 同一天、同等重要度：新的在前');
check('当天深夜在当天早上之前', at('d6e') < at('d6a'));
check('当天傍晚在当天中午之前', at('d6c') < at('d6b'));

console.log('[4] 兜底取 topK 拿到的是当天最重要的两条');
const recent = recentEntries(ordered, 2, 700).map((item) => item.entry.id);
check('topK=2 取到当天最晚的两条 ★', recent.join(',') === 'd6c,d6b', recent.join(','));

console.log('[5] 不修改入参数组');
check('原数组顺序未变', entries[0]!.id === 'd6a' && entries[5]!.id === 'd1');

console.log(`\n${failures === 0 ? '✅ 全部通过' : `❌ ${failures} 项失败`}`);
process.exit(failures === 0 ? 0 : 1);
