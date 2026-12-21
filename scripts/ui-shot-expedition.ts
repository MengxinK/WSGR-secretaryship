/**
 * 设置面板「远征」小节的离屏截图（用来核对排版，尤其是"宽窗口能不能挤成一行"）。
 *
 * 用法：npx tsx scripts/ui-shot-expedition.ts
 *
 * 与 ui-shot-settings.ts 同样的纪律：临时根目录、独立 user-data-dir、
 * 结果写文件不靠 stdout。这里先塞两支正在跑的舰队，才能看到剩余时间那一段。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { bootApp } from '@secretaryship/preset';

const REPO = process.cwd();
const PORT = 8794;
const URL_BASE = 'http://127.0.0.1:' + PORT;
const OUT_DIR = process.argv[2] ? path.resolve(process.argv[2]) : path.join(REPO, 'docs');
const TMP_ROOT = path.join(REPO, '_verify', 'ui-shot-expedition-' + process.pid);

fs.rmSync(TMP_ROOT, { recursive: true, force: true });
fs.mkdirSync(TMP_ROOT, { recursive: true });
/*
 * 只保证输出目录存在，**绝不 rm 它**：默认输出到 docs/ 的时候，
 * 一次 recursive 删除会把整个文档目录清空（这里踩过一次，幸好进程卡在别处没跑到）。
 */
fs.mkdirSync(OUT_DIR, { recursive: true });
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
  [
    "const { app, BrowserWindow } = require('electron');",
    "const fs = require('node:fs');",
    'const plan = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));',
    'const sleep = (ms) => new Promise((r) => setTimeout(r, ms));',
    'const mark = (m) => fs.appendFileSync(plan.logPath, m + "\\n");',
    'app.disableHardwareAcceleration();',
    '(async () => {',
    '  mark("boot");',
    '  await app.whenReady();',
    '  mark("ready");',
    '  const win = new BrowserWindow({',
    '    width: plan.width, height: plan.height, show: true, backgroundColor: "#12131a",',
    '    webPreferences: { backgroundThrottling: false },',
    '  });',
    '  const settle = async () => {',
    '    await win.webContents.executeJavaScript(',
    '      "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))",',
    '    );',
    '  };',
    '  await win.loadURL(plan.url);',
    '  mark("loaded");',
    '  await sleep(1600);',
    '  await win.webContents.executeJavaScript(',
    '    "(() => { const b = [...document.querySelectorAll(\'.bottombar button\')].find((el) => el.getAttribute(\'aria-label\') === \'设置\'); if (b) b.click(); return !!b; })()",',
    '  );',
    '  await sleep(1000);',
    '  const scrollTo = async () => {',
    '    await win.webContents.executeJavaScript(',
    '      "(() => { const s = [...document.querySelectorAll(\'.drawer__section\')].find((el) => (el.querySelector(\'h3\')?.textContent || \'\').includes(\'远征\')); if (s) s.scrollIntoView({ block: \'start\' }); return !!s; })()",',
    '    );',
    '    await sleep(600);',
    '    await settle();',
    '  };',
    '  await scrollTo();',
    '  mark("scrolled");',
    '  fs.writeFileSync(plan.outs[0], (await win.capturePage()).toPNG());',
    '  mark("wide-shot");',
    '  win.setContentSize(plan.narrow.width, plan.narrow.height);',
    '  await sleep(900);',
    '  await scrollTo();',
    '  fs.writeFileSync(plan.outs[1], (await win.capturePage()).toPNG());',
    '  const probe = await win.webContents.executeJavaScript(',
    '    "JSON.stringify({ rows: document.querySelectorAll(\'.exp-team\').length, wrapped: [...document.querySelectorAll(\'.exp-team__head\')].map((el) => el.getBoundingClientRect().height) })",',
    '  );',
    '  fs.writeFileSync(plan.resultOut, probe, "utf8");',
    '  app.quit();',
    '})().catch((err) => {',
    '  fs.writeFileSync(plan.errorOut, String((err && err.stack) || err));',
    '  app.exit(1);',
    '});',
  ].join('\n'),
  'utf8',
);

const app = await bootApp({ rootDir: TMP_ROOT, port: PORT, provider: 'mock', modules: ['expedition'], probeLocation: false });
// 一支不足 1 小时（会带秒）、一支 2 小时半（只到时/分）：两种格式都进截图
await app.registry.callTool('start_expedition', { team: 5, chapter: '3-4', durationSeconds: 2100 });
await app.registry.callTool('start_expedition', { team: 6, chapter: '9-1', durationSeconds: 9000 });

const outs = [
  path.join(OUT_DIR, 'ui-expedition-settings.png'),
  path.join(OUT_DIR, 'ui-expedition-settings-narrow.png'),
];
const planPath = path.join(TMP_ROOT, 'plan.json');
const errorPath = path.join(TMP_ROOT, 'error.txt');
const resultPath = path.join(TMP_ROOT, 'result.json');
const logPath = path.join(TMP_ROOT, 'steps.log');
fs.writeFileSync(
  planPath,
  JSON.stringify({
    url: URL_BASE + '/?pet=1&t=' + Date.now(),
    width: 440,
    height: 820,
    narrow: { width: 330, height: 720 },
    outs,
    resultOut: resultPath,
    errorOut: errorPath,
    logPath,
  }),
  'utf8',
);

const electronBin = path.join(REPO, 'node_modules', 'electron', 'dist', 'electron.exe');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electronBin, [shotScript, planPath, '--no-sandbox', '--user-data-dir=' + path.join(TMP_ROOT, 'electron')], {
  env,
  stdio: 'inherit',
  windowsHide: true,
});

const exitCode = await new Promise((resolve) => {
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
console.log('Electron 退出码 ' + exitCode + (errorText ? '\n错误：' + errorText : ''));
if (fs.existsSync(resultPath)) console.log('DOM 探针：' + fs.readFileSync(resultPath, 'utf8'));
console.log('截图输出：' + OUT_DIR);
await app.server.close();
