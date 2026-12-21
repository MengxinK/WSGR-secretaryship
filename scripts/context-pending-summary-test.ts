/**
 * 回归：95% 硬裁时不再丢掉「已经生成好、只等下一轮」的会话摘要。
 *
 * 背景：`prepareHistory` 以前一到 95% 就 `cancelSummary()`，把 pendingSummary 一起删了，
 * 于是明明摘要已经生成，却因为这一轮突然超限而白扔。
 *
 * 做法：脚本模型 + 临时根目录，先把会话推到 80%（启动后台摘要），等摘要生成后
 * 把上一轮 usage 改成 95% 以上，再发一句；断言摘要被套用并落盘。
 *
 * 用法：npx tsx scripts/context-pending-summary-test.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootApp } from '@secretaryship/preset';
import type { ChatMessage, LlmChunk, LlmClient } from '@secretaryship/shared';

let failures = 0;
function check(name: string, ok: boolean, extra = ''): void {
  console.log((ok ? '  ✅ ' : '  ❌ ') + name + (extra ? ` — ${extra}` : ''));
  if (!ok) failures += 1;
}

const SUMMARY_TEXT = '测试摘要：这一段被压缩的剧情都记在这里，硬裁也不能把它丢掉。';

class ScriptedLlm implements LlmClient {
  readonly provider = 'scripted';
  readonly model = 'scripted';
  readonly label = '脚本模型';

  async *chat(messages: ChatMessage[]): AsyncGenerator<LlmChunk, void, unknown> {
    const system = String(messages[0]?.content ?? '');
    if (system.includes('剧情摘要助手')) {
      // 稍微慢一点，保证第一轮 saveHistory 先跑完，摘要留到下一轮才套用
      await new Promise((resolve) => setTimeout(resolve, 150));
      yield { text: SUMMARY_TEXT };
      return;
    }
    yield { text: '好。' };
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const root = path.join(os.tmpdir(), `secretaryship-pending-summary-${process.pid}`);
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(path.join(root, 'data'), { recursive: true });
// 预算下限 12288：默认 16384 会让 10000 离 80% 还差一点
fs.writeFileSync(
  path.join(root, 'data', 'settings.json'),
  JSON.stringify({ historyTokenBudget: 12288 }),
  'utf8',
);

const app = await bootApp({
  rootDir: root,
  port: 8600 + Math.floor(Math.random() * 200),
  provider: 'mock',
  probeLocation: false,
});

try {
  const personaId = app.personas.activeId() || 'default';
  const key = `${personaId}__main`;
  const sessionPath = path.join(root, 'data', 'sessions', `${key}.json`);

  const messages: ChatMessage[] = [];
  for (let i = 0; i < 24; i += 1) {
    messages.push({ role: 'user', content: `第 ${i + 1} 轮：今天港区的风向变了，补给船晚到了两个小时，我先把明天的账重排了一遍。` });
    messages.push({ role: 'assistant', content: `第 ${i + 1} 轮：我记下了，风向和补给都写在本子上，明天你起来先看这一页。` });
  }
  fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
  fs.writeFileSync(
    sessionPath,
    JSON.stringify({
      id: key,
      updatedAt: Date.now(),
      lastPromptTokens: 10_000, // 12288 的 81%：启动后台摘要，但还没到 95% 硬上限
      lastPromptExact: false,
      messages,
    }),
    'utf8',
  );

  app.orchestrator.setLlm(new ScriptedLlm());
  console.log(`\n[1] 第一轮：80% → 后台摘要`);
  await app.orchestrator.handleUserMessage('main', '先这样，我去吃饭了。');

  // 等摘要任务完成、pendingSummary 挂上（contextStatus.pending 同时包含在途与待套用）
  let pending = false;
  for (let i = 0; i < 40; i += 1) {
    const status = await app.orchestrator.contextStatus('main');
    pending = status.pending === true;
    if (pending) break;
    await sleep(100);
  }
  check('摘要已生成或正在生成（pending=true）', pending);
  // pending 同时在途与待套用；等 150ms 的脚本摘要真正写完
  await sleep(500);

  // 把上一轮 usage 改成 96%，模拟下一轮突然越过硬上限
  const record = JSON.parse(fs.readFileSync(sessionPath, 'utf8')) as {
    messages: ChatMessage[];
    lastPromptTokens?: number;
  };
  const beforeCount = record.messages.length;
  record.lastPromptTokens = 12_000; // 12288 的 97.7%
  fs.writeFileSync(sessionPath, JSON.stringify(record), 'utf8');

  console.log(`\n[2] 第二轮：97% 硬裁，摘要应当留下并套用`);
  await app.orchestrator.handleUserMessage('main', '对了，明早记得叫我。');

  const summary = await app.orchestrator.getSummary('main');
  check('摘要被套用，而不是被硬裁丢掉', summary.summary === SUMMARY_TEXT, summary.summary?.slice(0, 30));

  const after = JSON.parse(fs.readFileSync(sessionPath, 'utf8')) as {
    messages: ChatMessage[];
    summary?: string;
  };
  check('摘要已落盘', after.summary === SUMMARY_TEXT);
  check('历史确实被压缩了', after.messages.length < beforeCount, `${beforeCount} → ${after.messages.length}`);
} finally {
  await app.server.close();
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? '✅ 全部通过' : `❌ ${failures} 项失败`}`);
process.exit(failures === 0 ? 0 : 1);
