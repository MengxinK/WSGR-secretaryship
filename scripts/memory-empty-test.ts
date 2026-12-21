/**
 * 记忆整理「空结果」判定回归测试（纯函数，不联网、不读 data/）。
 *
 * 背景：模型对「在吗？」这类没有可记内容的对话，会按格式输出两个空小节。
 * 旧逻辑把它当失败，pending 永远清不掉，导致每次退出都重试同一批、界面还说「没写完」。
 * 现在只有「输出为空 / 截断 / 跑题」才重试，空小节算正常结束。
 *
 * 用法：npx tsx scripts/memory-empty-test.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootApp } from '@secretaryship/preset';
import type { LlmChunk, LlmClient } from '@secretaryship/shared';
import { hasSummarySections, parseSummary } from '../packages/modules/memory/src/index';

let failures = 0;
function check(name: string, ok: boolean, extra = ''): void {
  console.log((ok ? '  ✅ ' : '  ❌ ') + name + (extra ? ` — ${extra}` : ''));
  if (!ok) failures += 1;
}

/** 与 summarize() 里的判定保持一致：会不会被当成失败、保留 pending 重试 */
function wouldRetry(text: string): boolean {
  const parsed = parseSummary(text);
  if (parsed.diary.length > 0 || parsed.add.length > 0 || parsed.remove.length > 0) return false;
  return !hasSummarySections(text);
}

console.log('[1] 模型明确表示「没有可记的内容」→ 不重试');
for (const text of [
  '## 日记要点\n\n## 画像更新',
  '## 日记要点\n## 画像更新\n',
  '# 日记要点\n\n# 画像更新',
  '## 日记要点\r\n\r\n## 画像更新',
]) {
  check(JSON.stringify(text), wouldRetry(text) === false);
}

console.log('\n[2] 空输出 / 单小节（截断）→ 保留重试');
for (const text of ['', '   \n\n', '## 日记要点']) {
  check(JSON.stringify(text), wouldRetry(text) === true);
}

console.log('\n[2b] 没有小节标题的散文：走旧格式兜底，当日记要点写入（沿用现状）');
for (const text of ['好的，我明白了。', '模型说这次没什么好写的']) {
  check(JSON.stringify(text), wouldRetry(text) === false);
}

console.log('\n[3] 有实际条目 → 正常写入');
const withDiary = parseSummary('## 日记要点\n- 提督说下周三要出差三天\n\n## 画像更新');
check('日记条目被解析出来', withDiary.diary.length === 1, String(withDiary.diary.length));
check('有内容时不判为失败', wouldRetry('## 日记要点\n- 提督说下周三要出差三天\n\n## 画像更新') === false);

const withProfile = parseSummary('## 日记要点\n\n## 画像更新\n+ 称呼：叫提督');
check('画像新增被解析出来', withProfile.add.length === 1, String(withProfile.add.length));
check('只有画像变更时也不判失败', wouldRetry('## 日记要点\n\n## 画像更新\n+ 称呼：叫提督') === false);

console.log('\n[4] 空小节的解析结果确实是空的');
const empties = parseSummary('## 日记要点\n\n## 画像更新');
check('diary / add / remove 都为空',
  empties.diary.length === 0 && empties.add.length === 0 && empties.remove.length === 0);

/*
 * [5] 走一遍真实的退出整理链路：临时目录 + 脚本模型，不联网、不碰 data/。
 * 这是这次 bug 的现场——整理结果为空时，pending 必须清掉，状态是 done 而不是 error。
 */
console.log('\n[5] 退出整理：空结果也应清掉 pending（集成）');

class EmptySummaryLlm implements LlmClient {
  readonly provider = 'scripted';
  readonly model = 'scripted';
  readonly label = '脚本模型';
  async *chat(): AsyncGenerator<LlmChunk, void, unknown> {
    yield { text: '## 日记要点\n\n## 画像更新' };
  }
}

const root = path.join(os.tmpdir(), `secretaryship-memory-empty-${process.pid}`);
const port = 8400 + Math.floor(Math.random() * 300);
const app = await bootApp({ rootDir: root, port, probeLocation: false });
const personaId = app.personas.activeId() || 'default';
const memoryDir = path.join(root, 'models', personaId, 'memory');
const pendingFile = path.join(memoryDir, '.pending.jsonl');
const pendingLines = (): number =>
  fs.existsSync(pendingFile)
    ? fs.readFileSync(pendingFile, 'utf8').split('\n').filter((line) => line.trim()).length
    : 0;

app.orchestrator.setLlm(new EmptySummaryLlm());
await app.orchestrator.handleUserMessage('main', '在吗？');
await new Promise((resolve) => setTimeout(resolve, 800));
check('对话进入了待整理队列', pendingLines() === 1, String(pendingLines()));

const quitController = new AbortController();
const result = await app.registry.prepareQuit({
  deadline: Date.now() + 8000,
  signal: quitController.signal,
});
check('整理返回 done 而不是 error', result?.status === 'done', String(result?.status));
check('pending 被清空（不会每次退出重试）', pendingLines() === 0, String(pendingLines()));

const diaryDir = path.join(memoryDir, 'diary');
const diaryHasEntry =
  fs.existsSync(diaryDir) &&
  fs.readdirSync(diaryDir).some((name) => {
    const body = fs.readFileSync(path.join(diaryDir, name), 'utf8');
    return /^\- /m.test(body);
  });
check('没有往日记里写空条目', diaryHasEntry === false);

// 反向用例：真正拿不到输出时仍要保留 pending 重试，别把内容默默丢掉
class EmptyTextLlm implements LlmClient {
  readonly provider = 'scripted';
  readonly model = 'scripted';
  readonly label = '脚本模型';
  async *chat(): AsyncGenerator<LlmChunk, void, unknown> {
    yield { text: '' };
  }
}
app.orchestrator.setLlm(new EmptyTextLlm());
await app.orchestrator.handleUserMessage('main', '这次要记的：下周三出差。');
await new Promise((resolve) => setTimeout(resolve, 800));
check('第二轮又进了队列', pendingLines() === 1, String(pendingLines()));

const retryController = new AbortController();
const retryResult = await app.registry.prepareQuit({
  deadline: Date.now() + 8000,
  signal: retryController.signal,
});
check('空输出仍判为 error（保留重试）', retryResult?.status === 'error', String(retryResult?.status));
check('pending 没有被误删', pendingLines() === 1, String(pendingLines()));

await app.server.close();
try {
  fs.rmSync(root, { recursive: true, force: true });
} catch {
  /* 临时目录交给系统清 */
}

console.log(`\n${failures === 0 ? '✅ 全部通过' : `❌ ${failures} 项失败`}`);
process.exit(failures === 0 ? 0 : 1);
