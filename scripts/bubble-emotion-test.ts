/**
 * 双泡率 A/B：临时根目录 + 真实模型，跑 20 轮情绪对话。
 *
 * 用法：npx tsx scripts/bubble-emotion-test.ts
 * 注意：会真实调用云端模型（按 .env 的配置）；临时目录跑完删除，
 * 会话文件留档到 `_backup/bubble-retest-*.json`。不碰真实 data / models / 正在运行的桌宠。
 *
 * 2026-12-06 基线：收紧规则后 0/20；放开「先应一声再回答」后仍 0/20。
 */
import fs from 'node:fs';
import path from 'node:path';
import { bootApp } from '@secretaryship/preset';

const REPO = process.cwd();
const ROOT = path.join(REPO, '_verify', `bubble-retest-${process.pid}`);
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
  '你怕打雷吗？',
  '我唱歌很难听，但我现在想唱。',
  '昨天梦到你了，内容不告诉你。',
  '我今天跑了五公里，腿有点酸。',
  '你会不会觉得我很麻烦？',
  '我刚才说错话了，你别放在心上。',
  '其实我有点想偷懒。',
  '明天要早起，可我还不想睡。',
  '要是我出差三天，你会不会想我？',
  '好了，我该去洗澡了。',
];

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
    {
      activePersona: PERSONA,
      historyWindow: 120,
      historyTokenBudget: 16384,
      permissions: { settings: 'auto' },
    },
    null,
    2,
  ),
  'utf8',
);

process.env.LLM_TRACE = '1';
const app = await bootApp({ rootDir: ROOT, port: 8910, probeLocation: false });
console.log(`模型：${app.orchestrator.llm.label}  角色：${app.personas.activeId()}`);

for (let i = 0; i < PROMPTS.length; i += 1) {
  await app.orchestrator.handleUserMessage('main', PROMPTS[i]);
  await sleep(400);
  const history = await app.orchestrator.getHistory('main');
  const reply = history[history.length - 1]?.content ?? '';
  const clean = String(reply).replace(/\s+/g, ' ').slice(0, 70);
  console.log(`#${String(i + 1).padStart(2, '0')} ${PROMPTS[i].slice(0, 14)} → ${clean}`);
}

await sleep(500);
const sessionFile = path.join(ROOT, 'data', 'sessions', `${PERSONA}__main.json`);
const session = JSON.parse(fs.readFileSync(sessionFile, 'utf8')) as {
  messages: Array<{ role: string; content: string }>;
};
const msgs = session.messages ?? [];
const rows: Array<{ user: string; parts: string[] }> = [];
for (let i = 0; i < msgs.length - 1; i += 1) {
  if (msgs[i].role !== 'user' || msgs[i + 1].role !== 'assistant') continue;
  const parts = String(msgs[i + 1].content ?? '')
    .split(/\[\[\s*bubble\s*\]\]/gi)
    .map((s) => s.replace(/\[\[\s*emo\s*[:：][^\]]*\]\]/gi, '').trim())
    .filter(Boolean);
  rows.push({ user: msgs[i].content, parts });
}
const multi = rows.filter((r) => r.parts.length > 1);

console.log('\n=== 双泡统计 ===');
console.log(`回合 ${rows.length}，双泡 ${multi.length}，比例 ${((multi.length / rows.length) * 100).toFixed(1)}%`);
for (const [i, r] of rows.entries()) {
  if (r.parts.length > 1) {
    console.log(`  #${i + 1} ${r.parts.length} 泡  长度 ${r.parts.map((p) => p.length).join('/')}  ${r.parts.join(' || ')}`);
  }
}

// 确认请求里用的是新规则
const traceFile = path.join(
  ROOT,
  'data',
  'logs',
  'llm-trace',
  `llm-trace-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.jsonl`,
);
let system = '';
if (fs.existsSync(traceFile)) {
  const lines = fs.readFileSync(traceFile, 'utf8').split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      if (row.tag === 'chat' && row.request?.messages?.[0]?.role === 'system') {
        system = String(row.request.messages[0].content);
      }
    } catch {
      /* ignore */
    }
  }
}
console.log('\n=== 提示词检查 ===');
console.log('含「先应一声再回答、话到一半」：', system.includes('先应一声再回答、话到一半'));
console.log('旧禁止项仍在：', system.includes('先应一声再回答、承诺、提醒'));

fs.mkdirSync(path.join(REPO, '_backup'), { recursive: true });
const keep = path.join(REPO, '_backup', `bubble-retest-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.copyFileSync(sessionFile, keep);
console.log(`\n会话留档：${keep}`);

await app.server.close();
fs.rmSync(ROOT, { recursive: true, force: true });
process.exit(0);
