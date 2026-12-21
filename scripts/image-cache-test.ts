/**
 * 图片轮缓存测试：临时根目录 + 真实模型。
 * 第 1 轮带图，第 2、3 轮纯文本；看旧图被替换后前缀只断一次、之后是否恢复。
 *
 * 用法：npx tsx scripts/image-cache-test.ts
 * 2026-12-06 结果：主回复能看图；旧图换成占位后缓存只断一次，后续 cached 稳定在 ~4992。
 * 但 caption（给记忆的客观描述）返回空：`describeImages` maxTokens=300 可能被推理吃满。
 */
import fs from 'node:fs';
import path from 'node:path';
import { bootApp } from '@secretaryship/preset';

const REPO = process.cwd();
const ROOT = path.join(REPO, '_verify', `image-test-${process.pid}`);
const PERSONA = 'xuejian';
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

const png = fs.readFileSync(path.join(REPO, '图标.png')).toString('base64');
const dataUrl = `data:image/png;base64,${png}`;

process.env.LLM_TRACE = '1';
const app = await bootApp({ rootDir: ROOT, port: 8914, probeLocation: false });
console.log(`模型：${app.orchestrator.llm.label}`);

await app.orchestrator.handleUserMessage('main', '看看这张图，图里是什么？', [dataUrl]);
await sleep(1500);
let h = await app.orchestrator.getHistory('main');
console.log(`\n#1 带图：${h.length} 条，最后一条 ${h[h.length - 1]?.role}：${String(h[h.length - 1]?.content ?? '').slice(0, 60)}`);

for (const text of ['刚才那张图里有什么？', '嗯，知道了。']) {
  await app.orchestrator.handleUserMessage('main', text);
  await sleep(800);
  h = await app.orchestrator.getHistory('main');
  const last = h[h.length - 1];
  console.log(`# 纯文本：${h.length} 条，${last?.role}：${String(last?.content ?? '').replace(/\s+/g, ' ').slice(0, 60)}`);
}

const status = await app.orchestrator.contextStatus('main');
console.log('\n状态：', JSON.stringify(status));
const session = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'sessions', `${PERSONA}__main.json`), 'utf8'));
const withImage = (session.messages ?? []).find((m: any) => m.images?.length);
const withCaption = (session.messages ?? []).find((m: any) => m.imageCaption);
console.log('落盘图片消息：', withImage ? '有 images' : '无');
console.log('图片描述：', withCaption ? String(withCaption.imageCaption).slice(0, 80) : '无');

const traceFile = path.join(
  ROOT,
  'data',
  'logs',
  'llm-trace',
  `llm-trace-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.jsonl`,
);
if (fs.existsSync(traceFile)) {
  const rows = fs
    .readFileSync(traceFile, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((r) => r && (r.tag === 'chat' || r.tag === 'caption'));
  console.log('\n=== trace ===');
  for (const r of rows) {
    const u = r.response?.usage ?? {};
    const cached = u.prompt_tokens_details?.cached_tokens;
    console.log(
      `${r.tag}  msgs=${r.request?.messages?.length ?? '?'}  prompt=${u.prompt_tokens ?? '?'}  cached=${cached ?? '?'}  ` +
        `err=${r.response?.error ?? '-'}  text=${String(r.response?.text ?? '').replace(/\s+/g, ' ').slice(0, 40)}`,
    );
  }
}

await app.server.close();
fs.rmSync(ROOT, { recursive: true, force: true });
process.exit(0);
