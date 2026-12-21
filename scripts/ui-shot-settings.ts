/**
 * 设置面板「角色能改什么」小节的离屏截图。
 *
 * 用法：npx tsx scripts/ui-shot-settings.ts
 *
 * 与 ui-shot.ts 同样的三条纪律：临时根目录（不碰真实 data/）、独立 user-data-dir、
 * 结果写文件不靠 stdout。这里额外做了两件事：
 *  1. 先塞一条驻地 + 一条审计，让面板有内容可看；
 *  2. 打开抽屉后滚到这一节再截，否则截到的是最上面的模型设置。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { bootApp } from '@secretaryship/preset';

const REPO = process.cwd();
const PORT = 8793;
const URL_BASE = `http://127.0.0.1:${PORT}`;
const TMP_ROOT = path.join(REPO, '_verify', `ui-shot-settings-${process.pid}`);
const SHOT_DIR = path.join(REPO, 'docs');

/* 假 fetch：地名解析与天气都不联网，截图只关心排版 */
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.includes('geocoding-api.open-meteo.com')) {
    const name = new URL(url).searchParams.get('name') ?? '';
    const table: Record<string, unknown[]> = {
      杭州: [{ name: '杭州', admin1: '浙江', latitude: 30.2741, longitude: 120.1551 }],
      南京: [{ name: '南京', admin1: '江苏', latitude: 32.06167, longitude: 118.77778 }],
    };
    return new Response(JSON.stringify({ results: table[name] ?? [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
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
  await win.loadURL(plan.url);
  await sleep(1500);

  // 打开设置抽屉：底栏齿轮按钮
  await win.webContents.executeJavaScript(
    "document.querySelector('button[aria-label=\\"设置\\"]')?.click(); true",
  );
  await sleep(900);

  // 滚到「角色能改什么」那一节，否则截到的是最上面的模型设置
  await win.webContents.executeJavaScript(String.raw\`(() => {
    const section = [...document.querySelectorAll('.drawer__section')]
      .find((el) => (el.querySelector('h3')?.textContent || '').includes('角色能改什么'));
    if (section) section.scrollIntoView({ block: 'start' });
    return !!section;
  })()\`);
  await sleep(700);
  await settle();
  fs.writeFileSync(plan.outs[0], (await win.capturePage()).toPNG());

  // 窄窗（桌宠常见宽度）再看一眼排版
  win.setContentSize(plan.narrow.width, plan.narrow.height);
  await sleep(900);
  await settle();
  fs.writeFileSync(plan.outs[1], (await win.capturePage()).toPNG());

  const probe = await win.webContents.executeJavaScript(
    "JSON.stringify({tiers: document.querySelectorAll('input[name=\\"tier\\"]').length, section: !!document.querySelector('.drawer__section')})",
  );
  fs.writeFileSync(plan.resultOut, probe, 'utf8');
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

// 塞一条驻地 + 一条审计，让面板有内容
await app.settings.applySilently({
  value: {
    name: '西安',
    admin1: '陕西',
    latitude: 34.25833,
    longitude: 108.92861,
    source: 'auto',
    detectedAt: Date.now(),
  },
  reason: 'IP 探测（startup）',
});

const outs = [
  path.join(TMP_ROOT, 'ui-settings-panel.png'),
  path.join(TMP_ROOT, 'ui-settings-panel-narrow.png'),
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
    narrow: { width: 330, height: 700 },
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

const names = ['ui-settings-panel.png', 'ui-settings-panel-narrow.png'];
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
