/**
 * 日记整理「称呼」回归测试（离线、脚本模型、临时根目录）。
 *
 * 背景：日记提示词长期写死「用户」，角色明明有 userTitle（提督大人 / 长官 / 司令官…），
 * 写出来的日记却是「用户说……」。现在系统提示词和转写标签都按人格的 userTitle 走。
 *
 * 用法：npx tsx scripts/memory-title-test.ts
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

const TITLE = '长官';
const NAME = '测试角色';

const root = path.join(os.tmpdir(), `secretaryship-title-${process.pid}`);
const personaDir = path.join(root, 'models', 'officer');
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(path.join(personaDir, 'art'), { recursive: true });
fs.writeFileSync(
  path.join(personaDir, 'persona.json'),
  JSON.stringify(
    { id: 'officer', name: NAME, userTitle: TITLE, defaultEmotion: 'calm', emotions: {} },
    null,
    2,
  ),
  'utf8',
);
fs.writeFileSync(path.join(personaDir, 'persona.md'), `你是${NAME}，说话简短。\n`, 'utf8');

class RecordingLlm implements LlmClient {
  readonly provider = 'scripted';
  readonly model = 'scripted';
  readonly label = '脚本模型';
  readonly calls: ChatMessage[][] = [];

  async *chat(messages: ChatMessage[]): AsyncGenerator<LlmChunk, void, unknown> {
    this.calls.push(messages.map((message) => ({ ...message })));
    yield { text: '## 日记要点\n- 长官说明天要去巡港\n\n## 画像更新' };
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const port = 8700 + Math.floor(Math.random() * 200);
const app = await bootApp({ rootDir: root, port, probeLocation: false });
const llm = new RecordingLlm();

try {
  check('临时人格已成为当前角色', app.personas.activeId() === 'officer', String(app.personas.activeId()));

  app.orchestrator.setLlm(llm);
  await app.orchestrator.handleUserMessage('titlecheck', '明天我要去巡港，记一下。');
  await sleep(800);

  const quit = await app.registry.prepareQuit({
    deadline: Date.now() + 8000,
    signal: new AbortController().signal,
  });
  check('退出整理成功', quit?.status === 'done', String(quit?.status));

  const memoryCall = llm.calls.find((calls) =>
    String(calls[0]?.content ?? '').includes('记忆整理助手'),
  );
  check('确实调用了日记整理', memoryCall !== undefined);

  const system = String(memoryCall?.[0]?.content ?? '');
  const user = String(memoryCall?.find((message) => message.role === 'user')?.content ?? '');

  check('系统提示词使用人格称呼', system.includes(`「${TITLE}」`));
  check('系统提示词不再出现「用户」', !system.includes('用户'));
  check('提示词禁止把自述知识当事实', system.includes('知识、规则、教程、数据'));
  check('提示词禁止把角色自述写进画像', system.includes('你自己的表态、喜好、承诺'));
  check('转写标签使用人格称呼', user.includes(`${TITLE}：`));
  check('转写标签不再出现「用户：」', !user.includes('用户：'));

  const diaryDir = path.join(personaDir, 'memory', 'diary');
  const diary = fs.existsSync(diaryDir)
    ? fs
        .readdirSync(diaryDir)
        .map((name) => fs.readFileSync(path.join(diaryDir, name), 'utf8'))
        .join('\n')
    : '';
  check('日记落盘且带称呼', diary.includes(TITLE), diary.trim().slice(0, 60));
} finally {
  await app.server.close();
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? '✅ 全部通过' : `❌ ${failures} 项失败`}`);
process.exit(failures === 0 ? 0 : 1);
