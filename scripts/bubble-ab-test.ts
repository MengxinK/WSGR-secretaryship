/**
 * 双泡 A/B 对照：A 空历史 vs B 种一条拆泡历史。
 *
 * 用法：npx tsx scripts/bubble-ab-test.ts
 * 注意：会真实调用云端模型；临时根目录跑完删除，两份会话留档到 `_backup/bubble-ab-*.json`。
 *
 * 2026-12-06 结果：A 0/10 = 0%，B 7/10 = 70%（含种子 8/11）。
 * 说明双泡是「二态」的：历史里只要有一条拆泡，后面就容易一路拆；没有就一路不拆。
 */
import fs from 'node:fs';
import path from 'node:path';
import { bootApp } from '@secretaryship/preset';

const REPO = process.cwd();
const ROOT = path.join(REPO, '_verify', `bubble-ab-${process.pid}`);
const PERSONA = 'xuejian';

const PROMPTS = [
  '今天被上司夸了一句，说我最近很可靠。',
  '你别笑，我知道我脸红了。',
  '刚才差点把咖啡洒在键盘上。',
  '我是不是最近太拼了？',
  '如果我说我有点撑不住了，你会怎么想？',
  '别老盯着我看。',
  '你是不是在偷笑？',
  '我今天换了件新衬衫。',
  '夸我一句，认真点。',
  '外面下雨了，我忘带伞。',
];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(path.join(ROOT, 'models'), { recursive: true });
fs.cpSync(path.join(REPO, 'models', PERSONA), path.join(ROOT, 'models', PERSONA), { recursive: true });
fs.rmSync(path.join(ROOT, 'models', PERSONA, 'memory'), { recursive: true, force: true });
fs.mkdirSync(path.join(ROOT, 'models', PERSONA, 'memory'), { recursive: true });
fs.cpSync(path.join(REPO, 'config'), path.join(ROOT, 'config'), { recursive: true });
fs.copyFileSync(path.join(REPO, '.env'), path.join(ROOT, '.env'));
fs.mkdirSync(path.join(ROOT, 'data', 'sessions'), { recursive: true });
fs.writeFileSync(
  path.join(ROOT, 'data', 'settings.json'),
  JSON.stringify(
    { activePersona: PERSONA, historyWindow: 120, historyTokenBudget: 16384, permissions: { settings: 'auto' } },
    null,
    2,
  ),
  'utf8',
);

// B 组：一条真实的「真停顿」拆泡，作为最近的 assistant 历史
fs.writeFileSync(
  path.join(ROOT, 'data', 'sessions', `${PERSONA}__b.json`),
  JSON.stringify(
    {
      id: `${PERSONA}__b`,
      updatedAt: Date.now(),
      messages: [
        { role: 'user', content: '今天演习辛苦了。' },
        { role: 'assistant', content: '[[emo:calm]]还行。[[bubble]][[emo:calm]]就是有点饿了。' },
      ],
    },
    null,
    2,
  ),
  'utf8',
);

process.env.LLM_TRACE = '1';
const app = await bootApp({ rootDir: ROOT, port: 8911, probeLocation: false });

async function run(sessionId: string): Promise<void> {
  console.log(`\n[${sessionId}]`);
  for (let i = 0; i < PROMPTS.length; i += 1) {
    await app.orchestrator.handleUserMessage(sessionId, PROMPTS[i]);
    await sleep(400);
    const history = await app.orchestrator.getHistory(sessionId);
    const reply = String(history[history.length - 1]?.content ?? '');
    const bubbles = reply.split(/\[\[\s*bubble\s*\]\]/gi).filter((s) => s.trim()).length;
    console.log(`#${String(i + 1).padStart(2, '0')} 泡=${bubbles}  ${reply.replace(/\s+/g, ' ').slice(0, 62)}`);
  }
}

await run('a');
await run('b');
await sleep(500);

function stats(file: string, skip = 0): { turns: number; double: number } {
  const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { messages: Array<{ role: string; content: string }> };
  const msgs = j.messages ?? [];
  const pairs: Array<{ user: string; parts: string[] }> = [];
  for (let i = 0; i < msgs.length - 1; i += 1) {
    if (msgs[i].role !== 'user' || msgs[i + 1].role !== 'assistant') continue;
    const parts = String(msgs[i + 1].content ?? '')
      .split(/\[\[\s*bubble\s*\]\]/gi)
      .map((s) => s.replace(/\[\[\s*emo\s*[:：][^\]]*\]\]/gi, '').trim())
      .filter(Boolean);
    pairs.push({ user: msgs[i].content, parts });
  }
  const counted = pairs.slice(skip);
  return { turns: counted.length, double: counted.filter((p) => p.parts.length > 1).length };
}

const a = stats(path.join(ROOT, 'data', 'sessions', `${PERSONA}__a.json`));
const bAll = stats(path.join(ROOT, 'data', 'sessions', `${PERSONA}__b.json`));
const b = stats(path.join(ROOT, 'data', 'sessions', `${PERSONA}__b.json`), 1);

console.log('\n=== 对照结果 ===');
console.log(`A 空历史：  双泡 ${a.double}/${a.turns} = ${((a.double / a.turns) * 100).toFixed(0)}%`);
console.log(`B 种子+10轮：双泡 ${b.double}/${b.turns} = ${((b.double / b.turns) * 100).toFixed(0)}%（含种子 ${bAll.double}/${bAll.turns}）`);

fs.mkdirSync(path.join(REPO, '_backup'), { recursive: true });
const keep = path.join(REPO, '_backup', `bubble-ab-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(
  keep,
  JSON.stringify(
    {
      a: JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'sessions', `${PERSONA}__a.json`), 'utf8')),
      b: JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'sessions', `${PERSONA}__b.json`), 'utf8')),
    },
    null,
    2,
  ),
  'utf8',
);
console.log(`\n会话留档：${keep}`);

await app.server.close();
fs.rmSync(ROOT, { recursive: true, force: true });
process.exit(0);
