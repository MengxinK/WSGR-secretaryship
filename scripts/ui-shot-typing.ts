/**
 * 「正在输入……」占位气泡 + 「搜索中」过渡表情的离屏截图。
 *
 * 用法：npx tsx scripts/ui-shot-typing.ts
 *
 * 为什么能稳定截到：mock 客户端在工具调用期间**不吐正文**，而这里的资讯源被
 * 假 fetch 故意拖慢 4 秒 —— 于是「用户消息 → 占位气泡 → 搜索中立绘 → 回完恢复」
 * 这段过程有足够长的窗口，不必靠手速。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { bootApp } from '@secretaryship/preset';

const REPO = process.cwd();
const PORT = 8791;
const URL_BASE = `http://127.0.0.1:${PORT}`;
const TMP_ROOT = path.join(REPO, '_verify', `ui-shot-typing-${process.pid}`);
const SHOT_DIR = path.join(REPO, 'docs');
/** 资讯源故意慢这么久，好把"查询中"的窗口撑开 */
const FEED_DELAY_MS = 4_000;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (/sspai\.com|solidot\.org|ithome\.com/.test(url)) {
    await new Promise((resolve) => setTimeout(resolve, FEED_DELAY_MS));
    const xml = `<?xml version="1.0"?><rss><channel><item><title>测试资讯一条</title>
      <link>https://example.com/a</link><pubDate>Fri, 13 Nov 2026 20:00:00 GMT</pubDate></item></channel></rss>`;
    return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
  }
  return realFetch(input as never, init);
}) as typeof fetch;

fs.rmSync(TMP_ROOT, { recursive: true, force: true });
fs.mkdirSync(TMP_ROOT, { recursive: true });
fs.cpSync(path.join(REPO, 'models'), path.join(TMP_ROOT, 'models'), { recursive: true });
fs.cpSync(path.join(REPO, 'config'), path.join(TMP_ROOT, 'config'), { recursive: true });
fs.mkdirSync(path.join(TMP_ROOT, 'apps', 'web'), { recursive: true });
fs.symlinkSync(
  path.join(REPO, 'apps', 'web', 'dist'),
  path.join(TMP_ROOT, 'apps', 'web', 'dist'),
  'junction',
);

const shotScript = path.join(TMP_ROOT, 'shot.cjs');
fs.writeFileSync(
  shotScript,
  `const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const plan = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.disableHardwareAcceleration();

const probeJs = "JSON.stringify({typing: !!document.querySelector('.bubble--typing'), emotion: (document.querySelector('.stage__emotion') || {}).textContent || '', bubbles: document.querySelectorAll('.bubble').length, streaming: document.querySelectorAll('.bubble .caret').length})";

(async () => {
  await app.whenReady();
  const win = new BrowserWindow({
    width: plan.width, height: plan.height, show: true, backgroundColor: '#12131a',
    webPreferences: { backgroundThrottling: false },
  });
  const settle = async () => {
    await win.webContents.executeJavaScript(
      'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))',
    );
  };
  const probe = async () => JSON.parse(await win.webContents.executeJavaScript(probeJs));

  await win.loadURL(plan.url);
  await sleep(1600);

  // 用 React 认的方式写进受控 textarea，再点发送
  await win.webContents.executeJavaScript(
    "(() => { const ta = document.querySelector('.dialogue__input textarea'); const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set; setter.call(ta, '有什么新闻'); ta.dispatchEvent(new Event('input', { bubbles: true })); return true; })()",
  );
  await sleep(150);
  await win.webContents.executeJavaScript(
    "document.querySelector('.dialogue__input button.btn--primary')?.click(); true",
  );

  // 1) 查询窗口：用户气泡 + 「正在输入……」 + 搜索中立绘
  await sleep(700);
  await settle();
  fs.writeFileSync(plan.outs[0], (await win.capturePage()).toPNG());
  const during = await probe();

  // 2) 等回复结束：占位气泡消失、立绘恢复
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const now = await probe();
    if (!now.typing && now.streaming === 0 && now.bubbles >= 2) break;
    await sleep(150);
  }
  await sleep(500);
  await settle();
  fs.writeFileSync(plan.outs[1], (await win.capturePage()).toPNG());
  const after = await probe();

  fs.writeFileSync(plan.resultOut, JSON.stringify({ during, after }), 'utf8');
  app.quit();
})().catch((err) => {
  fs.writeFileSync(plan.errorOut, String((err && err.stack) || err));
  app.exit(1);
});
`,
  'utf8',
);

const app = await bootApp({
  rootDir: TMP_ROOT,
  port: PORT,
  provider: 'mock',
  probeLocation: false,
});

const outs = [
  path.join(TMP_ROOT, 'ui-typing.png'),
  path.join(TMP_ROOT, 'ui-typing-done.png'),
];
const planPath = path.join(TMP_ROOT, 'plan.json');
const errorPath = path.join(TMP_ROOT, 'error.txt');
const resultPath = path.join(TMP_ROOT, 'result.json');
fs.writeFileSync(
  planPath,
  JSON.stringify({
    url: `${URL_BASE}/?pet=1&t=${Date.now()}`,
    width: 440,
    height: 780,
    outs,
    resultOut: resultPath,
    errorOut: errorPath,
  }),
  'utf8',
);

const electronBin = path.join(REPO, 'node_modules', 'electron', 'dist', 'electron.exe');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(
  electronBin,
  [shotScript, planPath, '--no-sandbox', `--user-data-dir=${path.join(TMP_ROOT, 'electron')}`],
  { env, stdio: 'ignore', windowsHide: true },
);

const exitCode = await new Promise<number>((resolve) => {
  const timer = setTimeout(() => {
    try {
      child.kill();
    } catch {
      /* 已退出 */
    }
    resolve(-1);
  }, 90_000);
  child.on('exit', (code) => {
    clearTimeout(timer);
    resolve(code ?? -1);
  });
  child.on('error', () => {
    clearTimeout(timer);
    resolve(-1);
  });
});

const errorText = fs.existsSync(errorPath) ? fs.readFileSync(errorPath, 'utf8') : '';
console.log(`Electron 退出码 ${exitCode}${errorText ? `\n错误：${errorText}` : ''}`);
if (fs.existsSync(resultPath)) console.log(`DOM 探针：${fs.readFileSync(resultPath, 'utf8')}`);

const names = ['ui-typing.png', 'ui-typing-done.png'];
let copied = 0;
for (let i = 0; i < outs.length; i += 1) {
  const src = outs[i]!;
  if (!fs.existsSync(src) || fs.statSync(src).size === 0) {
    console.log(`  ❌ ${names[i]} — 缺失`);
    continue;
  }
  fs.copyFileSync(src, path.join(SHOT_DIR, names[i]!));
  copied += 1;
  console.log(`  ✅ ${names[i]} — ${Math.round(fs.statSync(src).size / 1024)} KB`);
}

await app.server.close();
globalThis.fetch = realFetch;
fs.rmSync(TMP_ROOT, { recursive: true, force: true });

const ok = copied === outs.length && exitCode === 0;
console.log(`\n=== 结果：${ok ? '截图已生成 🎉' : '截图失败'} ===\n`);
process.exit(ok ? 0 : 1);
