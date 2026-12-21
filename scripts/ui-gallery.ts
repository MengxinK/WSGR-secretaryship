/**
 * UI 调试台的截图基线：把每个场景按桌宠窗口尺寸截一张，存进 `docs/ui-gallery/`。
 *
 * 用法：npx tsx scripts/ui-gallery.ts
 *
 * 为什么必须起 Vite 开发服务器而不是直接用 dist：调试台被 `import.meta.env.DEV`
 * 守着，生产构建里根本没有这一页。所以这里起的是"临时后端 + Vite dev"这套开发组合，
 * 前端走 5273 那套代理，Electron 只是当无头浏览器用。
 *
 * 三条纪律与其它截图脚本一致：临时根目录（不碰真实 data/）、独立 user-data-dir、
 * 结果写文件不靠 stdout（沙箱下管道会 EPERM）。
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { bootApp } from '@secretaryship/preset';

const REPO = process.cwd();
const TMP_ROOT = path.join(REPO, '_verify', `ui-gallery-${process.pid}`);
const OUT_DIR = path.join(REPO, 'docs', 'ui-gallery');
const PET = { width: 440, height: 780 };
const NARROW = { width: 330, height: 700 };

/** 场景 id 必须与 apps/web/src/playground/scenes.ts 一一对应 */
const PET_SCENES = [
  'empty',
  'streaming',
  'typing',
  'tool-wait',
  'error',
  'proposal',
  'toasts',
  'settings',
  'dialogue-tall',
  'dialogue-long',
];
/** 窄窗只挑三个最能暴露排版问题的（撤销胶囊在窄窗最容易挤） */
const NARROW_SCENES = ['tool-wait', 'toasts', 'settings'];

const realFetch = globalThis.fetch;

function isFreePort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '127.0.0.1');
  });
}

async function pickPort(from: number, to: number): Promise<number> {
  for (let port = from; port <= to; port += 1) {
    if (await isFreePort(port)) return port;
  }
  throw new Error(`端口 ${from}-${to} 都不可用`);
}

async function waitForHttp(url: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await realFetch(url);
      if (res.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

function killQuietly(child: ChildProcess | undefined): void {
  if (!child || child.killed) return;
  try {
    child.kill();
  } catch {
    /* 已经退出 */
  }
}

/* ------------------------------ 准备 ------------------------------ */

fs.rmSync(TMP_ROOT, { recursive: true, force: true });
fs.mkdirSync(TMP_ROOT, { recursive: true });
fs.cpSync(path.join(REPO, 'models'), path.join(TMP_ROOT, 'models'), { recursive: true });
fs.cpSync(path.join(REPO, 'config'), path.join(TMP_ROOT, 'config'), { recursive: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

const backendPort = await pickPort(8792, 8799);
const backend = await bootApp({
  rootDir: TMP_ROOT,
  port: backendPort,
  provider: 'mock',
  probeLocation: false,
});
const backendUrl = `http://127.0.0.1:${backendPort}`;

const vitePort = await pickPort(5280, 5289);
const viteLog = path.join(TMP_ROOT, 'vite.log');
const viteOut = fs.openSync(viteLog, 'a');
const vite = spawn(
  process.execPath,
  [
    path.join(REPO, 'node_modules', 'vite', 'bin', 'vite.js'),
    '--port',
    String(vitePort),
    '--strictPort',
    '--host',
    '127.0.0.1',
  ],
  {
    cwd: path.join(REPO, 'apps', 'web'),
    env: { ...process.env, BACKEND_ORIGIN: backendUrl, BROWSER: 'none' },
    stdio: ['ignore', viteOut, viteOut],
    windowsHide: true,
  },
);

const webBase = `http://127.0.0.1:${vitePort}`;
const ready = await waitForHttp(`${webBase}/`, 45_000);
if (!ready) {
  console.error('Vite 没起来，日志：');
  console.error(fs.readFileSync(viteLog, 'utf8').slice(-3000));
  killQuietly(vite);
  await backend.server.close();
  process.exit(1);
}
console.log(`\n=== UI 截图基线（后端 ${backendUrl}，前端 ${webBase}）===\n`);

/* ------------------------------ 截图 ------------------------------ */

const shots: Array<{ scene: string; url: string; out: string; width: number; height: number }> = [];
for (const scene of PET_SCENES) {
  shots.push({
    scene,
    url: `${webBase}/?ui=embed&scene=${scene}`,
    out: path.join(TMP_ROOT, `${scene}.png`),
    ...PET,
  });
}
for (const scene of NARROW_SCENES) {
  shots.push({
    scene: `${scene}@330`,
    url: `${webBase}/?ui=embed&scene=${scene}`,
    out: path.join(TMP_ROOT, `${scene}@330.png`),
    ...NARROW,
  });
}
// 外壳本身也留一张：说明这个工具长什么样、怎么切场景
shots.push({
  scene: '_shell',
  url: `${webBase}/?ui=all&scene=streaming`,
  out: path.join(TMP_ROOT, '_shell.png'),
  width: 1280,
  height: 900,
});

const shotScript = path.join(TMP_ROOT, 'shot.cjs');
fs.writeFileSync(
  shotScript,
  `const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const plan = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const probeJs = "JSON.stringify({" +
  "typing: !!document.querySelector('.bubble--typing')," +
  "toasts: document.querySelectorAll('.toast').length," +
  "card: !!document.querySelector('.proposal-card')," +
  "drawer: !!document.querySelector('.drawer')," +
  "emotion: (document.querySelector('.stage__emotion') || {}).textContent || ''," +
  "carets: document.querySelectorAll('.bubble .caret').length," +
  "undoTray: !!document.querySelector('.undo-tray')," +
  "scrollH: (() => { const el = document.querySelector('.dialogue__scroll'); return el ? Math.round(el.getBoundingClientRect().height) : 0; })()," +
  "sections: [...document.querySelectorAll('.drawer__section h3')].map((h) => h.textContent).join('|')," +
  "errors: document.querySelectorAll('.bubble--error').length," +
  "bubbles: document.querySelectorAll('.bubble').length" +
  "})";

app.disableHardwareAcceleration();

(async () => {
  await app.whenReady();
  const win = new BrowserWindow({
    width: plan.shots[0].width,
    height: plan.shots[0].height,
    show: true,
    backgroundColor: '#0b0d16',
    webPreferences: { backgroundThrottling: false },
  });
  await win.loadURL('about:blank');

  const results = [];
  for (const shot of plan.shots) {
    win.setContentSize(shot.width, shot.height);
    await win.loadURL(shot.url);
    await sleep(1400);
    await win.webContents.executeJavaScript(
      'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))',
    );
    const probe = JSON.parse(await win.webContents.executeJavaScript(probeJs));
    fs.writeFileSync(shot.out, (await win.capturePage()).toPNG());
    results.push({ scene: shot.scene, width: shot.width, height: shot.height, probe });
  }
  fs.writeFileSync(plan.resultOut, JSON.stringify(results, null, 2), 'utf8');
  app.quit();
})().catch((err) => {
  fs.writeFileSync(plan.errorOut, String((err && err.stack) || err));
  app.exit(1);
});
`,
  'utf8',
);

const planPath = path.join(TMP_ROOT, 'plan.json');
const errorPath = path.join(TMP_ROOT, 'error.txt');
const resultPath = path.join(TMP_ROOT, 'result.json');
fs.writeFileSync(
  planPath,
  JSON.stringify({
    shots: shots.map((shot) => ({
      scene: shot.scene,
      url: shot.url,
      out: shot.out,
      width: shot.width,
      height: shot.height,
    })),
    resultOut: resultPath,
    errorOut: errorPath,
  }),
  'utf8',
);

const electronBin = path.join(REPO, 'node_modules', 'electron', 'dist', 'electron.exe');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const electron = spawn(
  electronBin,
  [shotScript, planPath, '--no-sandbox', `--user-data-dir=${path.join(TMP_ROOT, 'electron')}`],
  { env, stdio: 'ignore', windowsHide: true },
);

const exitCode = await new Promise<number>((resolve) => {
  const timer = setTimeout(() => {
    killQuietly(electron);
    resolve(-1);
  }, 180_000);
  electron.on('exit', (code) => {
    clearTimeout(timer);
    resolve(code ?? -1);
  });
  electron.on('error', () => {
    clearTimeout(timer);
    resolve(-1);
  });
});

const errorText = fs.existsSync(errorPath) ? fs.readFileSync(errorPath, 'utf8') : '';
if (errorText) console.error(`Electron 报错：\n${errorText}`);

const results = fs.existsSync(resultPath)
  ? (JSON.parse(fs.readFileSync(resultPath, 'utf8')) as Array<{
      scene: string;
      width: number;
      height: number;
      probe: Record<string, unknown>;
    }>)
  : [];

let copied = 0;
for (const shot of shots) {
  if (!fs.existsSync(shot.out) || fs.statSync(shot.out).size === 0) {
    console.log(`  ❌ ${shot.scene} — 缺失`);
    continue;
  }
  const dest = path.join(OUT_DIR, `${shot.scene}.png`);
  fs.copyFileSync(shot.out, dest);
  copied += 1;
  const probe = results.find((item) => item.scene === shot.scene)?.probe;
  console.log(
    `  ✅ ${shot.scene.padEnd(18)} ${String(shot.width).padStart(4)}×${String(shot.height).padEnd(4)} ` +
      `${String(Math.round(fs.statSync(dest).size / 1024)).padStart(4)} KB` +
      (probe ? `  探针 ${JSON.stringify(probe)}` : ''),
  );
}

killQuietly(vite);
fs.closeSync(viteOut);
await backend.server.close();
globalThis.fetch = realFetch;
fs.rmSync(TMP_ROOT, { recursive: true, force: true });

const ok = copied === shots.length && exitCode === 0;
console.log(`\n=== 结果：${ok ? '截图基线已生成 🎉' : `${shots.length - copied} 张失败`} → ${OUT_DIR} ===\n`);
process.exit(ok ? 0 : 1);
