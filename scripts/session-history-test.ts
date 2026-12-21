/**
 * 会话历史里 tool 消息的配对修复（回归测试）。
 *
 * 用法：npx tsx scripts/session-history-test.ts
 *
 * 背景：historyWindow 截断会把 assistant(tool_calls) 与它的 tool 返回切开，
 * 留下一条"没有前因"的 tool 消息。接口对这种历史一律 400，而且之后每一轮都失败。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootApp } from '@secretaryship/preset';
import type { ChatMessage, LlmChunk, LlmClient } from '@secretaryship/shared';
import { sanitizeToolHistory } from '../packages/core/src/orchestrator';

let failures = 0;
function check(name: string, ok: boolean, extra = ''): void {
  console.log((ok ? '  ✅ ' : '  ❌ ') + name + (extra ? ' — ' + extra : ''));
  if (!ok) failures += 1;
}

const call = (id: string) => ({
  id,
  type: 'function' as const,
  function: { name: 'start_expedition', arguments: '{}' },
});

console.log('\n[A] 纯函数');

const full: ChatMessage[] = [
  { role: 'user', content: 'hi' },
  { role: 'assistant', content: '', tool_calls: [call('a'), call('b')] },
  { role: 'tool', tool_call_id: 'a', name: 'start_expedition', content: '{}' },
  { role: 'tool', tool_call_id: 'b', name: 'start_expedition', content: '{}' },
  { role: 'assistant', content: 'ok' },
];
check('完整的一轮工具往返全部保留', sanitizeToolHistory(full).length === 5);

const partial: ChatMessage[] = full.slice(0, 3);
const partialOut = sanitizeToolHistory(partial);
check(
  '半组 tool_calls 整组丢掉（接口会报 must be followed by tool messages）',
  partialOut.length === 1 && partialOut[0]!.role === 'user',
);

const orphan: ChatMessage[] = [
  { role: 'tool', tool_call_id: 'zzz', name: 'get_weather', content: '{}' },
  { role: 'assistant', content: 'a' },
];
const orphanOut = sanitizeToolHistory(orphan);
check('孤儿的 tool 消息被丢掉', orphanOut.length === 1 && orphanOut[0]!.role === 'assistant');

const mismatch: ChatMessage[] = [
  { role: 'assistant', content: '', tool_calls: [call('a')] },
  { role: 'tool', tool_call_id: 'b', name: 'x', content: '{}' },
];
check('id 对不上的 tool 也不会漏过去', sanitizeToolHistory(mismatch).length === 0);

console.log('\n[B] 带着脏历史的会话还能正常回话');

const root = path.join(os.tmpdir(), 'secretaryship-history-' + process.pid);
// 端口随机 + 重试：上一次崩掉的测试进程可能还占着固定端口
const app = await (async () => {
  let lastError: unknown;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      return await bootApp({
        rootDir: root,
        port: 8200 + Math.floor(Math.random() * 400),
        provider: 'mock',
        modules: [],
        probeLocation: false,
      });
    } catch (err) {
      lastError = err;
      const message = err instanceof Error ? err.message : String(err);
      if (!/EADDRINUSE|already in use/i.test(message)) throw err;
    }
  }
  throw new Error('连续 6 次都没抢到端口：' + String(lastError));
})();
const personaId = app.personas.activeId() || 'default';
const sessionFile = path.join(root, 'data', 'sessions', personaId + '__main.json');
fs.mkdirSync(path.dirname(sessionFile), { recursive: true });

// 复刻线上那份文件的开头：一条没有前因的 tool 消息
fs.writeFileSync(
  sessionFile,
  JSON.stringify({
    id: personaId + '__main',
    updatedAt: Date.now(),
    messages: [
      { role: 'tool', tool_call_id: 'call_00_dead', name: 'get_weather', content: '{"城市":"西安"}' },
      { role: 'assistant', content: '明天西安晴。' },
      { role: 'user', content: '嗯' },
      { role: 'assistant', content: '嗯。' },
    ],
  }),
  'utf8',
);

const errors: string[] = [];
app.bus.on('assistant.error', (event) => errors.push(event.message));
await app.orchestrator.handleUserMessage('main', '你好');
await new Promise((r) => setTimeout(r, 300));

const saved = JSON.parse(fs.readFileSync(sessionFile, 'utf8')) as { messages: ChatMessage[] };
check('没有触发错误气泡', errors.length === 0, errors.join(' | '));
check('落盘后第一条不再是 tool', saved.messages[0]?.role !== 'tool', String(saved.messages[0]?.role));
// 原来 4 条：孤儿 tool（被丢）+ assistant + user + assistant，再加上这一轮 2 条 = 5
check('脏历史只剩干净的三条 + 这一轮', saved.messages.length === 5, '实际 ' + saved.messages.length);
check(
  '最后两条是用户的这句话和她的回复',
  saved.messages[saved.messages.length - 2]?.role === 'user' &&
    saved.messages[saved.messages.length - 2]?.content === '你好' &&
    saved.messages[saved.messages.length - 1]?.role === 'assistant',
);

console.log('\n[C] B 方案：历史保留模型写过的表情标记');

class EmoLlm implements LlmClient {
  readonly provider = 'scripted';
  readonly model = 'scripted';
  readonly label = '脚本模型';
  constructor(private readonly text: string) {}
  async *chat(): AsyncGenerator<LlmChunk, void, unknown> {
    yield { text: this.text };
  }
}

app.orchestrator.setLlm(new EmoLlm('[[emo:smile]]你好。[[bubble]]第二句。'));
await app.orchestrator.handleUserMessage('emo1', '测试一');
const emoHistory = await app.orchestrator.getHistory('emo1');
const emoReply = emoHistory[emoHistory.length - 1];
check(
  '写了标记的第一条原样进历史，第二条不补',
  emoReply?.role === 'assistant' &&
    emoReply.content === '[[emo:smile]]你好。[[bubble]]第二句。',
  JSON.stringify(emoReply),
);

app.orchestrator.setLlm(new EmoLlm('没有标记。[[bubble]]真的。'));
await app.orchestrator.handleUserMessage('emo2', '测试二');
const plainHistory = await app.orchestrator.getHistory('emo2');
const plainReply = plainHistory[plainHistory.length - 1];
check(
  '没写标记时历史里也不补前缀',
  plainReply?.role === 'assistant' && plainReply.content === '没有标记。[[bubble]]真的。',
  JSON.stringify(plainReply),
);

await app.server.close();
try {
  fs.rmSync(root, { recursive: true, force: true });
} catch {
  /* 临时目录交给系统清 */
}

console.log('\n--- 结论 ---');
if (failures === 0) {
  console.log('✅ 全部通过');
  process.exit(0);
} else {
  console.log('❌ 失败 ' + failures + ' 项');
  process.exit(1);
}
