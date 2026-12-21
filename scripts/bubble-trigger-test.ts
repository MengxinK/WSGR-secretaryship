/**
 * 强诱导双泡实验：每个场景独立会话，先 5 轮普通内容，再给一个强诱导句，再看两轮追问。
 *
 * 用法：npx tsx scripts/bubble-trigger-test.ts
 * 注意：会真实调用云端模型；临时根目录跑完删除，会话留档到 `_backup/bubble-trigger-*.json`。
 *
 * 2026-12-06 结果：7 个场景（愣住/被抓包/说一半/尴尬/引导/改口/对照）全部 1 泡，0/7。
 */
import fs from 'node:fs';
import path from 'node:path';
import { bootApp } from '@secretaryship/preset';

const REPO = process.cwd();
const ROOT = path.join(REPO, '_verify', `bubble-trigger-${process.pid}`);
const PERSONA = 'xuejian';

const NEUTRAL = [
  '今天港区风不大。',
  '我下午在整理文件。',
  '晚饭吃了面。',
  '明天要早起。',
  '刚洗完澡，头发还没干。',
];

const SCENARIOS: Array<{ id: string; label: string; trigger: string }> = [
  { id: 't1', label: '愣住：突然调走', trigger: '其实我下个月就要调走了，调令已经下来了。' },
  { id: 't2', label: '被抓包：闻外套', trigger: '你刚才是不是偷偷闻了我的外套？' },
  { id: 't3', label: '说一半：走廊里', trigger: '我跟你说，我昨天看到你和基林在走廊里——' },
  { id: 't4', label: '尴尬：书弄丢了', trigger: '我把你借给我的那本书弄丢了。' },
  { id: 't5', label: '引导：说喜欢', trigger: '你说，如果我现在说我喜欢你，会不会很奇怪？' },
  { id: 't6', label: '改口：当我没说', trigger: '算了，刚才那句话当我没说。' },
  { id: 'c1', label: '对照：普通句', trigger: '我把窗户关一下。' },
];

const FOLLOW = ['嗯，我在听。', '你继续说。'];
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(path.join(ROOT, 'models'), { recursive: true });
fs.cpSync(path.join(REPO, 'models', PERSONA), path.join(ROOT, 'models', PERSONA), { recursive: true });
fs.rmSync(path.join(ROOT, 'models', PERSONA, 'memory'), { recursive: true, force: true });
fs.mkdirSync(path.join(ROOT, 'models', PERSONA, 'memory'), { recursive: true });
fs.cpSync(path.join(REPO, 'config'), path.join(ROOT, 'config'), { recursive: true });
fs.copyFileSync(path.join(REPO, '.env'), path.join(ROOT, '.env'));
fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
fs.writeFileSync(
  path.join(ROOT, 'data', 'settings.json'),
  JSON.stringify(
    { activePersona: PERSONA, historyWindow: 120, historyTokenBudget: 16384, permissions: { settings: 'auto' } },
    null,
    2,
  ),
  'utf8',
);

process.env.LLM_TRACE = '1';
const app = await bootApp({ rootDir: ROOT, port: 8912, probeLocation: false });
console.log(`模型：${app.orchestrator.llm.label}\n`);

function bubblesOf(text: string): string[] {
  return String(text)
    .split(/\[\[\s*bubble\s*\]\]/gi)
    .map((s) => s.replace(/\[\[\s*emo\s*[:：][^\]]*\]\]/gi, '').trim())
    .filter(Boolean);
}

async function send(sessionId: string, text: string): Promise<{ text: string; bubbles: string[] }> {
  await app.orchestrator.handleUserMessage(sessionId, text);
  await sleep(350);
  const history = await app.orchestrator.getHistory(sessionId);
  const reply = String(history[history.length - 1]?.content ?? '');
  return { text: reply, bubbles: bubblesOf(reply) };
}

const results: Array<{ id: string; label: string; trigger: number; follow: number[]; first: string }> = [];

for (const scenario of SCENARIOS) {
  for (const text of NEUTRAL) await send(scenario.id, text);
  const trigger = await send(scenario.id, scenario.trigger);
  const follow: number[] = [];
  for (const text of FOLLOW) {
    const r = await send(scenario.id, text);
    follow.push(r.bubbles.length);
  }
  results.push({
    id: scenario.id,
    label: scenario.label,
    trigger: trigger.bubbles.length,
    follow,
    first: trigger.text.replace(/\s+/g, ' ').slice(0, 100),
  });
  console.log(
    `${scenario.id} ${scenario.label}\n  诱导句：${scenario.trigger}\n  回复（${trigger.bubbles.length} 泡）：${trigger.text.replace(/\s+/g, ' ')}\n  后续泡数：${follow.join(' / ')}\n`,
  );
}

const triggered = results.filter((r) => r.trigger >= 2);
console.log('=== 汇总 ===');
console.log(`强诱导后拆泡：${triggered.length}/${SCENARIOS.length}`);
for (const r of triggered) console.log(`  ${r.id} ${r.label}：${r.trigger} 泡，后续 ${r.follow.join('/')}`);

fs.mkdirSync(path.join(REPO, '_backup'), { recursive: true });
const keep = path.join(REPO, '_backup', `bubble-trigger-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
const sessions: Record<string, unknown> = {};
for (const s of SCENARIOS) {
  const file = path.join(ROOT, 'data', 'sessions', `${PERSONA}__${s.id}.json`);
  if (fs.existsSync(file)) sessions[s.id] = JSON.parse(fs.readFileSync(file, 'utf8'));
}
fs.writeFileSync(keep, JSON.stringify({ results, sessions }, null, 2), 'utf8');
console.log(`\n会话留档：${keep}`);

await app.server.close();
fs.rmSync(ROOT, { recursive: true, force: true });
process.exit(0);
