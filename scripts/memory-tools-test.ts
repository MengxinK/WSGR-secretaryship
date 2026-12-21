/**
 * 日记「工具轮」标注回归（离线、脚本模型、临时根目录）。
 *
 * 规则：日记只记人说的话，工具做了什么不记。
 *  - 会改变状态的工具（set_ui / set_location / switch_persona / 远征）标成
 *    「【本轮工具】界面调整」这类提示；
 *  - 查询类（get_weather / get_time / get_news / recall_diary / list_expeditions）不标；
 *  - 旧 pending 没有 tools 字段也要能正常整理。
 *
 * 用法：npx tsx scripts/memory-tools-test.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { bootApp } from '@secretaryship/preset';
import type { ChatMessage, LlmChunk, LlmClient } from '@secretaryship/shared';

let failures = 0;
function check(name: string, ok: boolean, extra = ''): void {
  console.log((ok ? '  ✅ ' : '  ❌ ') + name + (extra ? ` — ${extra}` : ''));
  if (!ok) failures += 1;
}

const PORT = 8610 + Math.floor(Math.random() * 100);
process.env.PORT = String(PORT);
process.env.HOST = '127.0.0.1';

class ScriptedLlm implements LlmClient {
  readonly provider = 'scripted';
  readonly model = 'scripted';
  readonly label = '脚本模型';
  /** 整理调用收到的 system/user 消息（用来检查提示词与转写） */
  memoryPrompts: ChatMessage[][] = [];

  async *chat(messages: ChatMessage[]): AsyncGenerator<LlmChunk, void, unknown> {
    const system = String(messages[0]?.content ?? '');
    if (system.includes('记忆整理助手')) {
      this.memoryPrompts.push(messages);
      yield { text: '## 日记要点\n- 提督让我把气泡调暗了一点\n\n## 画像更新' };
      return;
    }
    // 第一轮（历史里还没有带 tool_calls 的 assistant）→ 调 set_ui
    const called = messages.some((m) => m.role === 'assistant' && (m.tool_calls?.length ?? 0) > 0);
    if (!called) {
      yield {
        toolCallDelta: {
          index: 0,
          id: 'call_set_ui_1',
          name: 'set_ui',
          argumentsText: JSON.stringify({ bubbleOpacity: 0.78, reason: '测试：气泡调暗' }),
        },
      };
      yield { finishReason: 'tool_calls' };
      return;
    }
    yield { text: '好，调暗了一点。' };
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const root = path.join(os.tmpdir(), `secretaryship-tools-${process.pid}`);
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(path.join(root, 'data'), { recursive: true });
fs.writeFileSync(
  path.join(root, 'data', 'settings.json'),
  JSON.stringify({ permissions: { settings: 'auto' } }),
  'utf8',
);

const app = await bootApp({ rootDir: root, port: PORT, provider: 'mock', probeLocation: false });

try {
  const personaId = app.personas.activeId() || 'default';
  const memoryDir = path.join(root, 'models', personaId, 'memory');
  const pendingPath = path.join(memoryDir, '.pending.jsonl');
  const llm = new ScriptedLlm();
  app.orchestrator.setLlm(llm);

  console.log('\n[1] 一轮 set_ui：pending 里应带上工具名');
  await app.orchestrator.handleUserMessage('main', '气泡调暗一点。');
  await sleep(700);

  const lines = fs.existsSync(pendingPath)
    ? fs.readFileSync(pendingPath, 'utf8').split('\n').filter(Boolean)
    : [];
  const record = lines.map((line) => JSON.parse(line) as { tools?: string[]; user: string }).find((item) =>
    item.user.includes('气泡调暗'),
  );
  check('对话确实进了 pending', record !== undefined);
  check('pending 记下了 set_ui', record?.tools?.includes('set_ui') === true, JSON.stringify(record?.tools));

  // 再塞两条：一条查询工具、一条旧格式（没有 tools）
  const now = Date.now();
  fs.appendFileSync(
    pendingPath,
    `${JSON.stringify({ id: 'q1', at: now, user: '明天天气怎么样', assistant: '明天有雪。', tools: ['get_weather'] })}\n` +
      `${JSON.stringify({ id: 'l1', at: now, user: '在吗', assistant: '在。' })}\n`,
    'utf8',
  );

  console.log('\n[2] 整理提示词：只标操作类工具，查询与旧数据不标');
  const quit = await app.registry.prepareQuit({
    deadline: Date.now() + 8000,
    signal: new AbortController().signal,
  });
  check('整理完成', quit?.status === 'done', String(quit?.status));

  const prompt = llm.memoryPrompts[0];
  check('确实调用了整理', prompt !== undefined);
  const system = String(prompt?.[0]?.content ?? '');
  const user = String(prompt?.find((m) => m.role === 'user')?.content ?? '');

  check('界面调整被标注', user.includes('【本轮工具】界面调整'));
  check('查询工具没有被标注', !user.includes('【本轮工具】查询') && user.includes('明天天气怎么样'));
  check('旧 pending 没有被加标签', user.includes('在吗'));
  check('只出现一次工具标签', (user.match(/【本轮工具】/g) ?? []).length === 1);

  check('提示词里有「工具不是事实」的规则', system.includes('【关于操作】') && system.includes('不是事实'));
  check('提示词允许关系表达但不许写数值', system.includes('靠近些') && system.includes('artZoom'));
  check('提示词有关键词「记住 / 以后都 / 我喜欢」', system.includes('记住 / 以后都 / 我喜欢'));
  check('游戏进度不记，除非明确要求', system.includes('不是日记素材') && system.includes('记住这次远征'));
} finally {
  await app.server.close();
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? '✅ 全部通过' : `❌ ${failures} 项失败`}`);
process.exit(failures === 0 ? 0 : 1);
