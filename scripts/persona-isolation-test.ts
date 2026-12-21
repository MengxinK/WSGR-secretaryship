/**
 * 验证「不同人格之间不会串」。
 *
 * 重点是最后一步：生成到一半时切换人格，这一轮必须仍然完整地留在**原来那个角色**名下，
 * 既不能写进新角色的会话文件，也不能被记进新角色的日记。
 *
 *   npx tsx scripts/persona-isolation-test.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { bootApp } from '@secretaryship/preset';

const PORT = 8796;
const BASE = `http://127.0.0.1:${PORT}`;
const SESSION = 'isolation';

const sessionFile = (personaId: string): string =>
  path.join(process.cwd(), 'data', 'sessions', `${personaId}__${SESSION}.json`);

function messageCount(personaId: string): number {
  const file = sessionFile(personaId);
  if (!fs.existsSync(file)) return -1; // -1 = 文件不存在
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { messages?: unknown[] };
    return data.messages?.length ?? 0;
  } catch {
    return -2;
  }
}

function pendingTurns(personaId: string): number {
  const file = path.join(process.cwd(), 'models', personaId, 'memory', '.pending.jsonl');
  if (!fs.existsSync(file)) return 0;
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).length;
}

async function switchTo(id: string): Promise<void> {
  const res = await fetch(`${BASE}/api/persona`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id }),
  });
  if (!res.ok) throw new Error(`切换 ${id} 失败：HTTP ${res.status}`);
}

const app = await bootApp({ port: PORT });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/* -------------------- 1) 正常情况：各聊各的 -------------------- */

console.log('\n[1] 白雪说一句');
await switchTo('shirayuki');
await app.orchestrator.handleUserMessage(SESSION, '用一句话自我介绍，只说你叫什么。');
await sleep(800);
const whiteAfter = messageCount('shirayuki');
const xueAfter = messageCount('xuejian');
console.log(`    白雪会话文件条数：${whiteAfter}`);
console.log(`    雪见会话文件：${xueAfter === -1 ? '不存在（正确）' : `${xueAfter} 条`}`);

/* -------------------- 2) 关键场景：生成到一半切换人格 -------------------- */

console.log('\n[2] 以白雪身份发消息，在它开始回复时立刻切到雪见');
await switchTo('shirayuki');
const before = messageCount('shirayuki');

let switched = false;
const off = app.bus.on('assistant.delta', (event) => {
  if (switched || event.type !== 'assistant.delta') return;
  if (event.personaId !== 'shirayuki') return;
  switched = true;
  console.log(`    ← 收到白雪的第一个字（personaId=${event.personaId}），立刻切换`);
  void switchTo('xuejian').then(() => console.log('    ← 已切到雪见'));
});

await app.orchestrator.handleUserMessage(SESSION, '用两句话描述一下今天的天气，随便编也行。');
await sleep(1200);
if (typeof off === 'function') off();

const whiteMid = messageCount('shirayuki');
const xueMid = messageCount('xuejian');
console.log(`    切走前白雪 ${before} 条 → 现在 ${whiteMid} 条（应 +2：用户 + 回复）`);
console.log(`    雪见 ${xueMid === -1 ? '仍不存在（正确）' : `${xueMid} 条`}`);

/* -------------------- 3) 记忆归属 -------------------- */

console.log('\n[3] 这一轮有没有被记到雪见的名下');
const whitePending = pendingTurns('shirayuki');
const xuePending = pendingTurns('xuejian');
console.log(`    白雪待整理记忆：${whitePending} 条`);
console.log(`    雪见待整理记忆：${xuePending} 条（应为 0）`);

const checks: Array<[string, boolean]> = [
  ['白雪的会话写进了自己的文件', whiteAfter >= 2],
  ['雪见的会话没被白雪污染', xueAfter === -1],
  ['中途切换后白雪这轮仍然完整（+2 条）', whiteMid === before + 2],
  ['中途切换后雪见会话仍不存在', xueMid === -1],
  ['这一轮没被记到雪见记忆里', xuePending === 0],
  ['白雪的记忆缓冲确实收到了这一轮', whitePending > 0],
];

console.log('\n--- 结论 ---');
let allOk = true;
for (const [label, ok] of checks) {
  console.log(`  ${ok ? '✅' : '❌'} ${label}`);
  if (!ok) allOk = false;
}
console.log(`\n${allOk ? '✅ 全部通过：两个人格互不串扰' : '❌ 存在串扰，见上面失败项'}`);
process.exit(allOk ? 0 : 1);
