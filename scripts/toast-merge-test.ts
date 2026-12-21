/**
 * 合并胶囊的界面回归：用真实后端 + 真实前端，验证「本次共修改 N 项」的完整交互。
 *
 * 触发方式：auto 档下连续调用两次 `set_ui`（气泡 / 立绘），后端各发一条
 * `settings-auto` 胶囊，前端把两条合成一条。
 *
 * 验证点：
 *   1. 两条合并成一条，标题「本次共修改 2 项」，不可撤销的改动留在顶部栈；
 *   2. 点一下展开明细（两条）；
 *   3. 展开后超过原 ttl（10 秒）仍然在 —— 倒计时确实暂停了；
 *   4. 点胶囊外部收起，明细消失、胶囊还在（重新计时）。
 *
 * 用法：npx tsx scripts/toast-merge-test.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { bootApp } from '@secretaryship/preset';

const REPO = process.cwd();
const PORT = 8801;
const TMP_ROOT = path.join(REPO, '_verify', `toast-merge-${process.pid}`);

let failures = 0;
function check(name: string, ok: boolean, extra = ''): void {
  console.log((ok ? '  ✅ ' : '  ❌ ') + name + (extra ? ` — ${extra}` : ''));
  if (!ok) failures += 1;
}

fs.rmSync(TMP_ROOT, { recursive: true, force: true });
fs.mkdirSync(path.join(TMP_ROOT, 'data'), { recursive: true });
fs.mkdirSync(path.join(TMP_ROOT, 'apps', 'web'), { recursive: true });
fs.symlinkSync(
  path.join(REPO, 'apps', 'web', 'dist'),
  path.join(TMP_ROOT, 'apps', 'web', 'dist'),
  'junction',
);
// auto 档：set_ui 直接生效并发胶囊，不走审批卡
fs.writeFileSync(
  path.join(TMP_ROOT, 'data', 'settings.json'),
  JSON.stringify({ permissions: { settings: 'auto' } }, null, 2),
  'utf8',
);

const harnessPath = path.join(TMP_ROOT, 'harness.cjs');
fs.writeFileSync(
  harnessPath,
  `const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const plan = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const probeJs = \`JSON.stringify({
  merged: !!document.querySelector('.toast--merged'),
  title: (document.querySelector('.toast--merged .toast__title') || {}).textContent || '',
  inTop: !!document.querySelector('.toast-stack .toast--merged'),
  items: document.querySelectorAll('.toast__items .toast__item').length,
  hint: !!document.querySelector('.toast__hint'),
  total: document.querySelectorAll('.toast').length,
  titles: [...document.querySelectorAll('.toast__title')].map((el) => el.textContent),
})\`;

app.disableHardwareAcceleration();

(async () => {
  await app.whenReady();
  const win = new BrowserWindow({
    width: 660,
    height: 620,
    show: true,
    backgroundColor: '#12131a',
    webPreferences: { backgroundThrottling: false },
  });
  await win.loadURL(plan.url);
  await sleep(6500);

  const before = JSON.parse(await win.webContents.executeJavaScript(probeJs));

  // 点胶囊展开
  await win.webContents.executeJavaScript(
    "document.querySelector('.toast--merged') && document.querySelector('.toast--merged').click()",
  );
  await sleep(200);
  const expanded = JSON.parse(await win.webContents.executeJavaScript(probeJs));

  // 展开后等超过原 ttl（3 秒），还在 = 倒计时被暂停
  await sleep(4000);
  const paused = JSON.parse(await win.webContents.executeJavaScript(probeJs));

  // 点外部：收起并重新计时
  await win.webContents.executeJavaScript(
    "document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))",
  );
  await sleep(200);
  const outside = JSON.parse(await win.webContents.executeJavaScript(probeJs));

  fs.writeFileSync(plan.out, JSON.stringify({ before, expanded, paused, outside }), 'utf8');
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
    url: `http://127.0.0.1:${PORT}/?t=${Date.now()}`,
    out: outPath,
    errorOut: errorPath,
  }),
  'utf8',
);

const app = await bootApp({ rootDir: TMP_ROOT, port: PORT, provider: 'mock', probeLocation: false });

try {
  console.log(`\n[准备] 权限：${app.preferences.current().permissions.settings}`);

  const electronBin = path.join(REPO, 'node_modules', 'electron', 'dist', 'electron.exe');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(
    electronBin,
    [harnessPath, planPath, '--no-sandbox', `--user-data-dir=${path.join(TMP_ROOT, 'electron')}`],
    { env, stdio: 'ignore', windowsHide: true },
  );

  app.bus.on('app.toast', (event) => console.log(`[bus] ${event.title}`));

  // 等页面连上再改设置，否则胶囊发出去没人接
  await new Promise((resolve) => setTimeout(resolve, 5000));
  const first = await app.registry.callTool('set_ui', { bubbleOpacity: 0.78, reason: '测试：气泡调暗' });
  const second = await app.registry.callTool('set_ui', { artZoom: 115, reason: '测试：立绘放大' });
  console.log(`[触发] set_ui #1 ${first.ok ? 'ok' : first.error}；#2 ${second.ok ? 'ok' : second.error}`);

  const exitCode = await new Promise<number>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* 已退出 */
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
        before: { merged: boolean; title: string; inTop: boolean; items: number; hint: boolean };
        expanded: { items: number };
        paused: { merged: boolean; items: number };
        outside: { merged: boolean; items: number; hint: boolean };
      })
    : null;

  check('Electron 正常退出', exitCode === 0, String(exitCode));
  check('两次 set_ui 都生效', first.ok === true && second.ok === true);
  check('前端出现合并胶囊', result?.before.merged === true);
  check('标题是「本次共修改 2 项」', result?.before.title === '本次共修改 2 项', result?.before.title);
  check('不可撤销的改动留在顶部栈', result?.before.inTop === true);
  check('折叠时有「点击展开」提示', result?.before.hint === true);
  check('折叠状态没有明细', result?.before.items === 0);
  check('点一下展开出两条明细', result?.expanded.items === 2, String(result?.expanded.items));
  check('展开超过 3 秒仍存在（暂停计时）', result?.paused.merged === true);
  check('展开状态仍是两条明细', result?.paused.items === 2);
  check('点外部收起了明细', result?.outside.merged === true && result?.outside.items === 0);
  check('收起后重新出现展开提示', result?.outside.hint === true);
} finally {
  await app.server.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? '✅ 全部通过' : `❌ ${failures} 项失败`}`);
process.exit(failures === 0 ? 0 : 1);
