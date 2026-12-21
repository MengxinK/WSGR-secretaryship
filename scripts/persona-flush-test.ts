/**
 * 验证「切换人格前先写日记」。
 *
 * 场景：在白雪名下留一条未整理的对话 → 切换到她之外的角色 →
 *       白雪的待整理缓冲应该被写成日记（而不是被遗忘）。
 *
 *   npx tsx scripts/persona-flush-test.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { bootApp } from '@secretaryship/preset';

const PORT = 8797;
const BASE = `http://127.0.0.1:${PORT}`;
const FROM = 'shirayuki';
const TO = 'xuejian';

const memoryDir = (id: string): string => path.join(process.cwd(), 'models', id, 'memory');

function pendingCount(id: string): number {
  try {
    return fs
      .readFileSync(path.join(memoryDir(id), '.pending.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line.trim()).length;
  } catch {
    return 0;
  }
}

function lastDiarySection(id: string): string {
  const dir = path.join(memoryDir(id), 'diary');
  const files = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort()
    : [];
  const newest = files[files.length - 1];
  if (!newest) return '（没有日记）';
  const body = fs.readFileSync(path.join(dir, newest), 'utf8').trim();
  return body.split(/\n(?=## )/).pop() ?? body;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function switchTo(id: string): Promise<{ ok?: boolean; persona?: { name?: string } }> {
  const res = await fetch(`${BASE}/api/persona`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id }),
  });
  return (await res.json()) as { ok?: boolean; persona?: { name?: string } };
}

const app = await bootApp({ port: PORT });

console.log(`\n[1] 先切到「白雪」，留一条未整理的对话`);
await switchTo(FROM);
await app.orchestrator.handleUserMessage(
  'switchtest',
  '记住一个暗号：梧桐树下等你。只回一句「记住了」就行。',
);
await sleep(1500);
const beforeFrom = pendingCount(FROM);
console.log(`    ${FROM} 待整理：${beforeFrom} 条`);

console.log(`\n[2] 走真实接口切换到「${TO}」`);
const data = await switchTo(TO);
console.log(`    ok=${data.ok} 现在是谁：${data.persona?.name}`);

console.log(`\n[3] 检查离开的那个角色有没有被写好`);
const afterFrom = pendingCount(FROM);
const afterTo = pendingCount(TO);
const section = lastDiarySection(FROM);
console.log(`    ${FROM} 待整理：${beforeFrom} → ${afterFrom}`);
console.log(`    ${TO} 待整理：${afterTo}`);
console.log(`    ${FROM} 日记最后一段:\n${section.split('\n').map((l) => `      ${l}`).join('\n')}`);

const ok = beforeFrom > 0 && afterFrom === 0 && /梧桐树/.test(section);
console.log(
  `\n${ok ? '✅ 通过：切换前把旧角色的待整理对话写成了日记，没有丢' : '❌ 失败：旧角色的缓冲没有被正确落盘'}`,
);
process.exit(ok ? 0 : 1);
