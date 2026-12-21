/**
 * 回归测试：拖动缩小对话区时，**气泡要钉在原地**（锚点是当前最下面那条），
 * 只是从顶部被裁掉，而不是整体跟着框的上沿往下滑。
 *
 * 做法：用调试台的 embed 页（`?ui=embed&scene=dialogue-long`，8 条消息、自动高度已溢出），
 * 分几步向下拖（缩小），每一步记录**最后一条气泡的屏幕位置**：
 *  - 修复前：每缩小 1px，气泡下移 1px（跟着框的上沿走）；
 *  - 修复后：位置基本不动（误差 ≤3px），滚动量随缩小量增加。
 *
 * 为什么必须起 Vite dev：调试台被 `import.meta.env.DEV` 守着，生产构建里没有 `?ui=` 分支。
 * 代价是比别的测试慢（约 40 秒）。
 *
 * 用法：npx tsx scripts/resize-anchor-test.ts
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { bootApp } from '@secretaryship/preset';

const REPO = process.cwd();
const PORT = 8799;
const TMP_ROOT = path.join(REPO, '_verify', `anchor-${process.pid}`);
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

const app = await bootApp({
  rootDir: TMP_ROOT,
  port: PORT,
  provider: 'mock',
  probeLocation: false,
});

/*
 * 必须走 Vite dev：调试台被 `import.meta.env.DEV` 守着，生产构建里根本没有 `?ui=` 这条分支。
 */
const vitePort = await pickPort(5290, 5299);
const viteLog = path.join(TMP_ROOT, 'vite.log');
const viteFd = fs.openSync(viteLog, 'a');
const vite: ChildProcess = spawn(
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
    env: { ...process.env, BACKEND_ORIGIN: `http://127.0.0.1:${PORT}`, BROWSER: 'none' },
    stdio: ['ignore', viteFd, viteFd],
    windowsHide: true,
  },
);
const webBase = `http://127.0.0.1:${vitePort}`;
if (!(await waitForHttp(`${webBase}/`, 45_000))) {
  console.error('Vite 没起来：');
  console.error(fs.readFileSync(viteLog, 'utf8').slice(-2000));
  try {
    vite.kill();
  } catch {
    /* 已退出 */
  }
  await app.server.close();
  process.exit(1);
}

const probe = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    const scroll = document.querySelector('.dialogue__scroll');
    const grip = document.querySelector('.dialogue__resizer');
    const bubbles = [...document.querySelectorAll('.bubble')];
    if (!scroll || !grip || bubbles.length === 0) {
      return JSON.stringify({ error: 'missing', hasScroll: !!scroll, hasGrip: !!grip, bubbles: bubbles.length });
    }
    const last = bubbles[bubbles.length - 1];
    const fire = (type, y) => grip.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse',
      button: 0, buttons: 1, clientY: y, clientX: 200,
    }));
    const snap = () => ({
      h: Math.round(scroll.getBoundingClientRect().height),
      top: Math.round(last.getBoundingClientRect().top),
      bottom: Math.round(last.getBoundingClientRect().bottom),
      scrollTop: Math.round(scroll.scrollTop),
    });

    const steps = [snap()];
    // 1) 一路缩小：400 → 460 → 520 → 580 → 640
    fire('pointerdown', 400);
    await sleep(60);
    for (const y of [460, 520, 580, 640]) {
      fire('pointermove', y);
      await sleep(90);
      steps.push(snap());
    }
    fire('pointerup', 640);
    await sleep(150);
    steps.push(snap());

    /*
     * 2) 反复"放大又缩回"：每轮按下 → 往上拖 80 → 拖回原位 → 松开。
     * 修复前每轮都会净缩 80px、内容跟着漂；修复后每轮结束时三项都应回到原值。
     */
    const cycles = [snap()];
    for (let i = 0; i < 3; i += 1) {
      fire('pointerdown', 400);
      await sleep(40);
      fire('pointermove', 320);
      await sleep(80);
      fire('pointermove', 400);
      await sleep(80);
      fire('pointerup', 400);
      await sleep(120);
      cycles.push(snap());
    }

    return JSON.stringify({ steps, cycles });
  } catch (err) {
    return 'ERR ' + (err && err.message ? err.message : String(err));
  }
})()`;

const shotScript = path.join(TMP_ROOT, 'shot.cjs');
fs.writeFileSync(
  shotScript,
  `const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const plan = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
app.disableHardwareAcceleration();
(async () => {
  await app.whenReady();
  const win = new BrowserWindow({
    width: 440, height: 780, show: true, backgroundColor: '#0b0d16',
    webPreferences: {
      backgroundThrottling: false,
      preload: ${JSON.stringify(path.join(REPO, 'apps', 'desktop', 'dist', 'preload.cjs'))},
    },
  });
  await win.loadURL(plan.url);
  await new Promise((r) => setTimeout(r, 1800));
  const result = await win.webContents.executeJavaScript(${JSON.stringify(probe)});
  fs.writeFileSync(plan.resultOut, result, 'utf8');
  app.quit();
})().catch((err) => { fs.writeFileSync(plan.resultOut, 'ERR ' + String(err)); app.exit(1); });
`,
  'utf8',
);

const planPath = path.join(TMP_ROOT, 'plan.json');
const resultPath = path.join(TMP_ROOT, 'result.json');
fs.writeFileSync(
  planPath,
  JSON.stringify({
    url: `${webBase}/?ui=embed&scene=dialogue-long`,
    resultOut: resultPath,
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

const code = await new Promise<number>((resolve) => {
  const timer = setTimeout(() => {
    try {
      child.kill();
    } catch {
      /* 已退出 */
    }
    resolve(-1);
  }, 60_000);
  child.on('exit', (value) => {
    clearTimeout(timer);
    resolve(value ?? -1);
  });
  child.on('error', () => {
    clearTimeout(timer);
    resolve(-1);
  });
});

const raw = fs.existsSync(resultPath) ? fs.readFileSync(resultPath, 'utf8') : '（没拿到）';
console.log(`Electron 退出码 ${code}`);
console.log(`探针：${raw}`);

type Step = { h: number; top: number; bottom: number; scrollTop: number };
const parsed = (() => {
  try {
    return JSON.parse(raw) as { steps?: Step[]; cycles?: Step[] };
  } catch {
    return {};
  }
})();

const steps = parsed.steps ?? [];
const cycles = parsed.cycles ?? [];
if (steps.length === 0) {
  console.log('\n=== 结果：拿不到探针数据 ❌ ===\n');
  process.exit(1);
}

const first = steps[0]!;
const lastStep = steps[steps.length - 1]!;
const shrunk = first.h - lastStep.h;
const moved = Math.abs(lastStep.bottom - first.bottom);
const scrollGrew = lastStep.scrollTop - first.scrollTop;

console.log(`缩小：高度 ${first.h} → ${lastStep.h}（${shrunk}px）`);
console.log(`      最后一条气泡底边 ${first.bottom} → ${lastStep.bottom}（位移 ${moved}px）`);
console.log(`      scrollTop ${first.scrollTop} → ${lastStep.scrollTop}（补偿 ${scrollGrew}px）`);

const cycleFirst = cycles[0];
const cycleLast = cycles[cycles.length - 1];
const cycleDriftH = cycleFirst && cycleLast ? Math.abs(cycleLast.h - cycleFirst.h) : Number.NaN;
const cycleDriftBottom =
  cycleFirst && cycleLast ? Math.abs(cycleLast.bottom - cycleFirst.bottom) : Number.NaN;
console.log(
  `反复拖动 ${Math.max(0, cycles.length - 1)} 轮：高度漂移 ${cycleDriftH}px、气泡位移 ${cycleDriftBottom}px`,
);
for (const [index, step] of cycles.entries()) {
  console.log(`  #${index} h=${step.h} bottom=${step.bottom} scrollTop=${step.scrollTop}`);
}

const checks: Array<[string, boolean, string]> = [
  ['确实缩小了（≥150px）', shrunk >= 150, `${shrunk}px`],
  ['气泡底边基本不动（≤3px）', moved <= 3, `${moved}px`],
  ['滚动量做了补偿', scrollGrew > 0, `${scrollGrew}px`],
  ['反复拖动后高度回到原值（≤1px）', cycleDriftH <= 1, `${cycleDriftH}px`],
  ['反复拖动后气泡不漂移（≤3px）', cycleDriftBottom <= 3, `${cycleDriftBottom}px`],
];

let failed = 0;
for (const [name, ok, extra] of checks) {
  console.log(`  ${ok ? '✅' : '❌'} ${name} — ${extra}`);
  if (!ok) failed += 1;
}

await app.server.close();
try {
  vite.kill();
} catch {
  /* 已退出 */
}
globalThis.fetch = realFetch;
fs.rmSync(TMP_ROOT, { recursive: true, force: true });
console.log(`\n=== 结果：${failed === 0 ? '通过 🎉' : `${failed} 项失败`} ===\n`);
process.exit(failed === 0 ? 0 : 1);
