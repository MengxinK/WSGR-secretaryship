/**
 * 上下文预算 / 会话摘要的真实链路测试（真实模型 + 真实存储，独立 sessionId）。
 *
 * 做法：
 *   1. 备份 data/settings.json、目标会话文件、models/<角色>/memory；
 *   2. 把 historyTokenBudget 临时改成 12288，种一段约 80% 预算的历史，只在本会话里；
 *   3. bootApp（无界面）连真实云端模型，连续发若干轮；
 *   4. 从 trace 读每轮 prompt/cached、messages[1] 是否稳定、summary 调用；
 *   5. 结束后还原设置 / 会话 / 记忆，不留测试数据。
 *
 * 用法：npx tsx scripts/context-live-test.ts [轮数]
 */
import fs from 'node:fs';
import path from 'node:path';
import { bootApp } from '@secretaryship/preset';

const ROOT = process.cwd();
const SESSION = 'ctxtest';
const BUDGET = 12288;
const TURNS = Number(process.argv[2] ?? 10);

const stamp = (() => {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
})();
const backupDir = path.join(ROOT, '_backup', `context-live-${stamp}`);
const settingsPath = path.join(ROOT, 'data', 'settings.json');
const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
const personaId = String(settings.activePersona ?? settings.activePersonaId ?? 'fubuki');
const sessionPath = path.join(ROOT, 'data', 'sessions', `${personaId}__${SESSION}.json`);
const memoryDir = path.join(ROOT, 'models', personaId, 'memory');

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ 种子历史 ------------------------------ */

const TOPICS: Array<[string, string]> = [
  ['今天演习结束得挺早，我回来的时候天还亮着。', '那正好，我晚饭还没收，先给你热一热。'],
  ['这次演习里第三舰队配合得不错，队形没散。', '嗯，我看你回来时眉头是松的，应该没出岔子。'],
  ['不过补给消耗比我预计的多，明天得重新算一遍。', '要我帮你把账本摊开吗？你报数，我记。'],
  ['行，明天早上吧，今晚脑子有点转不动了。', '那就别硬撑，热汤喝完就去洗个澡。'],
  ['说到洗澡，热水器前天是不是有点响？', '响了两声而已，我试过水温，没事，别操心。'],
  ['你倒是比我还在意这些小事。', '因为你总忘，我不盯着谁盯。'],
  ['今天食堂的土豆炖肉味道变了。', '换厨子了？我记得你上次说咸。'],
  ['这次不咸，就是土豆切得太大块。', '那下次我切小一点，你别又嫌我抢活。'],
  ['没嫌，你做的我什么时候嫌过。', '……这话听着还行，我记下了。'],
  ['对了，下周可能要去一趟横须贺。', '几天？别又只带一件外套。'],
  ['两三天吧，具体看安排。', '那我提前把行李单子写好，你照着塞。'],
  ['你写的东西比我自己的靠谱。', '那就照做，别到了地方又给我发消息说忘带。'],
  ['今天港区风有点大，旗子响了一整天。', '我晾在外面的抹布差点飞了，还好我眼疾手快。'],
  ['你连这个都要跟我报备。', '不然呢，等你发现窗户响才问吗？'],
  ['好好好，是我话少。', '你知道就好。来，汤好了，先喝。'],
  ['味道不错，比食堂强。', '那当然，我盯着火候的。'],
  ['明天早上几点叫你？', '七点吧，别太早，我想多睡十分钟。'],
  ['行，七点十分，不能再晚。', '成交，拉钩。'],
  ['你今天话比平时多。', '因为你在家待得久，我心情好，不行吗？'],
  ['行，当然行。', '那就多待一会儿，别吃完饭就钻书房。'],
  ['书房那堆文件明天再说。', '你说的，明天。我记住了。'],
  ['嗯，明天。今晚就陪你坐会儿。', '这还差不多。茶还是热水？'],
  ['热水就行，茶晚上睡不着。', '知道，给你兑温的。'],
  ['今天月亮挺亮的。', '窗户那边看得清楚，你要不要挪个位置？'],
  ['不用，坐这儿也能看见。', '那我把灯关小一点。'],
  ['关小吧，正好。', '嗯，安静一会儿也好。'],
  ['最近是不是有点太闲了？', '闲一点不好吗，前阵子你连饭都顾不上。'],
  ['也是，忙起来又嫌累。', '人就是这样，我早看透了。'],
  ['你倒是什么都看得透。', '看得透不代表不操心，别搞混。'],
  ['知道了，听你的。', '这还差不多。'],
  ['明天补给算完，陪你去港区走一圈？', '可以，正好我想看看新到的零件。'],
  ['那就说定了。', '说定了。'],
];

function seedMessages(): Array<{ role: 'user' | 'assistant'; content: string }> {
  // 把对话拉长到约 80% 预算：真实 usage 会比固定开销估算得更准，先按字符量铺够
  const userTail = [
    '，顺便把明天要用的单据也理一理。',
    '，你要是有空就帮我核对一下数。',
    '，别光听着，回头提醒我一句。',
    '，这些事我老是记不全。',
  ];
  const assistantTail = [
    '，我记在手边的小本子上了，明天一早就给你。',
    '，行，我帮你盯着，省得你又漏。',
    '，知道了，别到时候又说我啰嗦。',
    '，嗯，我会提醒你的，放心。',
  ];
  const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (let i = 0; i < 100; i += 1) {
    const pair = TOPICS[i % TOPICS.length];
    messages.push({ role: 'user', content: pair[0] + userTail[i % userTail.length] });
    messages.push({ role: 'assistant', content: pair[1] + assistantTail[i % assistantTail.length] });
  }
  return messages;
}

/* ------------------------------ 备份 ------------------------------ */

fs.mkdirSync(backupDir, { recursive: true });
fs.copyFileSync(settingsPath, path.join(backupDir, 'settings.json'));
const hadSession = fs.existsSync(sessionPath);
if (hadSession) fs.copyFileSync(sessionPath, path.join(backupDir, 'session.json'));
if (fs.existsSync(memoryDir)) fs.cpSync(memoryDir, path.join(backupDir, 'memory'), { recursive: true });
console.log(`备份：${backupDir}`);

function restore(): void {
  fs.copyFileSync(path.join(backupDir, 'settings.json'), settingsPath);
  if (hadSession) fs.copyFileSync(path.join(backupDir, 'session.json'), sessionPath);
  else fs.rmSync(sessionPath, { force: true });
  if (fs.existsSync(path.join(backupDir, 'memory'))) {
    fs.rmSync(memoryDir, { recursive: true, force: true });
    fs.cpSync(path.join(backupDir, 'memory'), memoryDir, { recursive: true });
  }
  console.log('已还原设置 / 会话 / 记忆');
}

let app: Awaited<ReturnType<typeof bootApp>> | undefined;
try {
/* ------------------------------ 临时设置 + 种子会话 ------------------------------ */

settings.historyTokenBudget = BUDGET;
fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');

const messages = seedMessages();
const chars = messages.reduce((sum, m) => sum + m.content.length, 0);
fs.writeFileSync(
  sessionPath,
  JSON.stringify(
    {
      id: `${personaId}__${SESSION}`,
      updatedAt: Date.now(),
      // 先给一个接近真实值的用量，让第一轮就走「80% 启动摘要」而不是字符估算的 95% 硬裁
      lastPromptTokens: 10000,
      lastPromptExact: false,
      messages,
    },
    null,
    2,
  ),
  'utf8',
);
console.log(`种子：${messages.length} 条消息 / ${chars} 字 → 预算 ${BUDGET}`);

/* ------------------------------ 跑 ------------------------------ */

process.env.LLM_TRACE = '1';
const port = 8700 + Math.floor(Math.random() * 200);
const app2 = await bootApp({ port, probeLocation: false });
app = app2;
console.log(`后端 ${port} · 角色 ${personaId} · 实际预算 ${app.preferences.current().historyTokenBudget}`);

const traceStart = new Date(Date.now() - 1500).toISOString();
const PROMPTS = [
  '今天有点累，演习收尾的事明天再弄吧。',
  '刚喝完汤，身上暖和多了。',
  '外面风好像小了。',
  '你刚才是不是在偷偷看我？',
  '明天补给的事，你提醒我一下。',
  '我有点犯困了。',
  '再坐十分钟就去洗。',
  '后天去横须贺，你帮我看看要带什么。',
  '总觉得最近时间过得很快。',
  '晚安，今天谢谢你。',
  '嗯，我还在。',
  '你先去忙你的。',
];

console.log('\n[逐轮]');
for (let i = 0; i < TURNS; i += 1) {
  const before = await app.orchestrator.contextStatus(SESSION);
  const t0 = Date.now();
  await app.orchestrator.handleUserMessage(SESSION, PROMPTS[i % PROMPTS.length]);
  await sleep(900);
  const after = await app.orchestrator.contextStatus(SESSION);
  const summary = await app.orchestrator.getSummary(SESSION);
  console.log(
    `#${String(i + 1).padStart(2, '0')} ${String(Date.now() - t0).padStart(5)}ms  ` +
      `msgs ${before.messageCount}→${after.messageCount}  ` +
      `used ${after.usedTokens ?? '?'}/${after.budget}  ` +
      `cached ${after.cacheHitTokens ?? '?'}  ` +
      `摘要 ${summary.summary ? summary.summary.length + '字' : '无'}  ` +
      `${after.pending ? '摘要生成中' : ''}`,
  );
  // 给后台摘要留时间；太短会在下一轮 apply 时看不出先后
  await sleep(i === 0 ? 4000 : 1200);
}

await sleep(1500);

/* ------------------------------ 读 trace ------------------------------ */

const d = new Date();
const traceFile = path.join(
  ROOT,
  'data',
  'logs',
  'llm-trace',
  `llm-trace-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.jsonl`,
);
const rows = fs.existsSync(traceFile)
  ? fs
      .readFileSync(traceFile, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .flatMap((line) => {
        try {
          const row = JSON.parse(line);
          return row.at >= traceStart ? [row] : [];
        } catch {
          return [];
        }
      })
  : [];

type Row = {
  at: string;
  tag: string;
  meta?: { turnId?: string; round?: number; cut?: number; sessionId?: string };
  request: { messages: Array<{ role: string; content: unknown }> };
  response: {
    text?: string;
    usage?: { prompt_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
    firstChunkMs?: number;
  };
};

const chats = rows.filter((row) => row.tag === 'chat') as Row[];
const summaries = rows.filter((row) => row.tag === 'summary') as Row[];
const textOf = (value: unknown): string =>
  typeof value === 'string' ? value : Array.isArray(value) ? JSON.stringify(value) : '';

console.log('\n[请求序列]');
chats.forEach((row, i) => {
  const u = row.response.usage ?? {};
  const cached = u.prompt_tokens_details?.cached_tokens;
  const head1 = textOf(row.request.messages[1]?.content ?? '').replace(/\s+/g, ' ').slice(0, 28);
  console.log(
    `#${String(i + 1).padStart(2, '0')} ${row.meta?.turnId?.slice(-6) ?? '?'} r${row.meta?.round ?? 0}  ` +
      `msgs ${row.request.messages.length}  prompt ${u.prompt_tokens ?? '?'}  cached ${cached ?? '?'}  ` +
      `首字 ${row.response.firstChunkMs ?? '?'}ms  m[1]=${head1}`,
  );
});

console.log('\n[连续请求：messages[0] / messages[1] 是否一致]');
for (let i = 1; i < chats.length; i += 1) {
  const prev = chats[i - 1];
  const cur = chats[i];
  const same0 = textOf(prev.request.messages[0]?.content) === textOf(cur.request.messages[0]?.content);
  const same1 = textOf(prev.request.messages[1]?.content) === textOf(cur.request.messages[1]?.content);
  let prefix = 0;
  const a = prev.request.messages;
  const b = cur.request.messages;
  while (prefix < a.length && prefix < b.length && textOf(a[prefix]?.content) === textOf(b[prefix]?.content)) {
    prefix += 1;
  }
  console.log(
    `#${String(i).padStart(2, '0')}→#${String(i + 1).padStart(2, '0')}  m0 ${same0 ? '同' : '异'}  m1 ${same1 ? '同' : '异'}  ` +
      `公共前缀 ${prefix}/${Math.min(a.length, b.length)} 条`,
  );
}

console.log(`\n[摘要调用] ${summaries.length} 次`);
for (const row of summaries) {
  const out = String(row.response.text ?? '').replace(/\s+/g, ' ');
  console.log(`  cut=${row.meta?.cut}  ${out.length} 字  ${out.slice(0, 60)}…`);
}

const final = await app.orchestrator.contextStatus(SESSION);
const finalSummary = await app.orchestrator.getSummary(SESSION);
console.log(
  `\n[最终] msgs ${final.messageCount}  used ${final.usedTokens ?? '?'}  ` +
    `摘要 ${finalSummary.summary ? finalSummary.summary.length + '字' : '无'}`,
);

} catch (err) {
  console.error('\n测试失败：', err);
  process.exitCode = 1;
} finally {
  if (app) {
    try { await app.server.close(); } catch { /* 关闭失败不阻塞还原 */ }
  }
  restore();
  console.log('测试结束。');
}
process.exit(process.exitCode ? 1 : 0);
