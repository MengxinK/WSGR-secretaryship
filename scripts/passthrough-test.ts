/**
 * 穿透热区回归：用真实 preload + 真实前端页面，验证「可点区域」上报链路。
 *
 * 测什么：
 *   1. 页面挂载后，`[data-passthrough]`（穿透按钮）矩形会通过
 *      `pet:passthrough-zones` 发到主进程；
 *   2. 动态插入一个提示胶囊后，会重新上报并把新矩形带进来；
 *   3. 穿透态下这些元素的 computed pointer-events 是 auto（CSS 没把它们一起关掉）。
 *
 * 不测什么：主进程按光标命中（需要真实鼠标/屏幕坐标），那部分已由数组遍历实现。
 *
 * 用法：npx tsx scripts/passthrough-test.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { bootApp } from '@secretaryship/preset';

const REPO = process.cwd();
const PORT = 8796;
const TMP_ROOT = path.join(REPO, '_verify', `passthrough-${process.pid}`);

fs.rmSync(TMP_ROOT, { recursive: true, force: true });
fs.mkdirSync(path.join(TMP_ROOT, 'apps', 'web'), { recursive: true });
fs.symlinkSync(
  path.join(REPO, 'apps', 'web', 'dist'),
  path.join(TMP_ROOT, 'apps', 'web', 'dist'),
  'junction',
);

const harnessPath = path.join(TMP_ROOT, 'harness.cjs');
fs.writeFileSync(
  harnessPath,
  `const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const plan = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const received = [];

// 前端启动时会问一次状态；没有 handler 会留下未处理的 rejection
ipcMain.handle('pet:get-state', () => ({
  clickThrough: true,
  alwaysOnTop: true,
  visible: true,
  windowSize: 'medium',
  bubbleOpacity: 1,
}));
ipcMain.on('pet:passthrough-zones', (_event, zones) => {
  if (Array.isArray(zones)) received.push(zones);
});

app.disableHardwareAcceleration();

(async () => {
  await app.whenReady();
  // 必须可见：隐藏窗口的 rAF 会被节流，上报就走不动
  const win = new BrowserWindow({
    width: 660,
    height: 620,
    show: true,
    backgroundColor: '#12131a',
    webPreferences: { preload: plan.preload, backgroundThrottling: false },
  });
  await win.loadURL(plan.url);
  await sleep(2500);

  const before = received.length ? received[received.length - 1] : [];

  // 插一个假胶囊并切到穿透态，触发重新上报
  const pointerEvents = await win.webContents.executeJavaScript(\`(() => {
    const host = document.querySelector('.app');
    if (!host) return 'no-app';
    const el = document.createElement('div');
    el.className = 'toast';
    el.setAttribute('data-passthrough', '');
    el.style.cssText = 'position:fixed;left:120px;top:160px;width:180px;height:40px';
    host.appendChild(el);
    document.body.classList.add('is-passthrough');
    window.dispatchEvent(new Event('resize'));
    return getComputedStyle(el).pointerEvents;
  })()\`);

  await sleep(500);
  const after = received.length ? received[received.length - 1] : [];

  fs.writeFileSync(
    plan.out,
    JSON.stringify({ beforeCount: before.length, afterCount: after.length, pointerEvents, after }),
    'utf8',
  );
  app.quit();
})().catch((err) => {
  fs.writeFileSync(plan.errorOut, String((err && err.stack) || err));
  app.exit(1);
});
`,
  'utf8',
);

const planPath = path.join(TMP_ROOT, 'plan.json');
const outPath = path.join(TMP_ROOT, 'out.json');
const errorPath = path.join(TMP_ROOT, 'error.txt');
fs.writeFileSync(
  planPath,
  JSON.stringify({
    url: `http://127.0.0.1:${PORT}/?pet=1&t=${Date.now()}`,
    preload: path.join(REPO, 'apps', 'desktop', 'dist', 'preload.cjs'),
    out: outPath,
    errorOut: errorPath,
  }),
  'utf8',
);

const app = await bootApp({ rootDir: TMP_ROOT, port: PORT, provider: 'mock', probeLocation: false });

let failures = 0;
function check(name: string, ok: boolean, extra = ''): void {
  console.log((ok ? '  ✅ ' : '  ❌ ') + name + (extra ? ` — ${extra}` : ''));
  if (!ok) failures += 1;
}

try {
  const electronBin = path.join(REPO, 'node_modules', 'electron', 'dist', 'electron.exe');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(
    electronBin,
    [harnessPath, planPath, '--no-sandbox', `--user-data-dir=${path.join(TMP_ROOT, 'electron')}`],
    { env, stdio: 'ignore', windowsHide: true },
  );

  const exitCode = await new Promise<number>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* 已经退出 */
      }
      resolve(-1);
    }, 30_000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code ?? -1);
    });
  });

  const errorText = fs.existsSync(errorPath) ? fs.readFileSync(errorPath, 'utf8').trim() : '';
  if (errorText) console.log(`  电子窗报错：${errorText}`);

  const result = fs.existsSync(outPath)
    ? (JSON.parse(fs.readFileSync(outPath, 'utf8')) as {
        beforeCount: number;
        afterCount: number;
        pointerEvents: string;
        after: Array<{ x: number; y: number; width: number; height: number }>;
      })
    : null;

  check('Electron 正常退出', exitCode === 0, String(exitCode));
  check('拿到了上报结果', result !== null);
  check('挂载后已有热区（穿透按钮）', (result?.beforeCount ?? 0) >= 1, `${result?.beforeCount ?? 0} 块`);
  check(
    '插入胶囊后多了一块',
    (result?.afterCount ?? 0) >= (result?.beforeCount ?? 0) + 1,
    `${result?.beforeCount ?? 0} → ${result?.afterCount ?? 0}`,
  );
  check(
    '上报的矩形都有效',
    (result?.after ?? []).every((zone) => zone.width > 0 && zone.height > 0),
    JSON.stringify(result?.after ?? []),
  );
  check('穿透态下胶囊仍可点（pointer-events:auto）', result?.pointerEvents === 'auto', result?.pointerEvents);
} finally {
  await app.server.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? '✅ 全部通过' : `❌ ${failures} 项失败`}`);
process.exit(failures === 0 ? 0 : 1);
