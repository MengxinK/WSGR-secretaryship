/**
 * 界面截图验证（审批卡 + 胶囊提示），不需要人手动点。
 *
 * 用法：npx tsx scripts/ui-shot.ts
 *
 * 做法（对齐 HANDOFF §8.3 的四条要求）：
 *  1. 后端跑在 `_verify/` 下的临时目录（models/config 复制过去、data 全新），**绝不碰真实 data/**；
 *  2. 跑完删临时目录；Chromium 用独立的 `--user-data-dir`，并给 URL 带时间戳，不吃缓存里的旧 CSS/JS；
 *  3. Electron 的 stdout 在沙箱下会 EPERM，所以结果只写文件，不靠控制台；
 *  4. 结果图存 docs/，与其它留档截图放一起。
 *
 * 为了让"卡片和胶囊"真的出现在画面里，脚本按时间线做真实动作：
 *   +2.5s 首次静默定位（发胶囊）→ +2.8s 模型发起改驻地（出确认卡）→ +4.5s 截图，
 *   然后把窗口压窄再截一张，最后刷新一次确认卡片能从 `/api/settings/pending` 补回来。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { bootApp } from '@secretaryship/preset';

const REPO = process.cwd();
const PORT = 8795;
const URL_BASE = `http://127.0.0.1:${PORT}`;
/*
 * 临时目录必须放在仓库里、**不能放 %TEMP%**：实测 Electron 以 Low 完整性运行
 * （icacls 能看到 Low Mandatory Level），只能写同样 Low 标签的目录。
 * 往 %TEMP%（Medium）写会 EPERM，而写失败后 Electron 会弹模态错误框卡住不退。
 * 同理，截图也不能直接写 docs/（Medium），先落这里再由 Node 拷过去。
 */
const TMP_ROOT = path.join(REPO, '_verify', `ui-shot-${process.pid}`);
const SHOT_DIR = path.join(REPO, 'docs');

/* ----------------------------- 假 fetch ----------------------------- */

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.includes('geocoding-api.open-meteo.com')) {
    const name = new URL(url).searchParams.get('name') ?? '';
    const table: Record<string, unknown[]> = {
      杭州: [{ name: '杭州', admin1: '浙江省', latitude: 30.2741, longitude: 120.1551 }],
      上海: [{ name: '上海', admin1: '上海市', latitude: 31.2304, longitude: 121.4737 }],
    };
    return new Response(JSON.stringify({ results: table[name] ?? [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  return realFetch(input as never, init);
}) as typeof fetch;

/* ------------------------------ 准备 ------------------------------ */

fs.rmSync(TMP_ROOT, { recursive: true, force: true });
fs.mkdirSync(TMP_ROOT, { recursive: true });
// 人格与配置复制过去（只读用途），web 产物用目录联接，免得每次拷一份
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
const planPath = process.argv[2];
const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.disableHardwareAcceleration();

(async () => {
  await app.whenReady();
  const win = new BrowserWindow({
    width: plan.width,
    height: plan.height,
    /*
     * 必须**可见**：隐藏窗口（show:false）不重绘，capturePage 抓到的是旧帧 ——
     * 实测会截到"事件到达之前"的画面，看起来像功能没生效。
     */
    show: true,
    backgroundColor: '#12131a',
    webPreferences: { backgroundThrottling: false },
  });
  /** 强制走两帧再截，避免抓到正在合成的半帧 */
  const settle = async () => {
    await win.webContents.executeJavaScript(
      'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))',
    );
  };
  await win.loadURL(plan.url);
  await sleep(plan.waitMs);
  await settle();

  // 1) 常规宽度：胶囊 + 审批卡
  fs.writeFileSync(plan.outs[0], (await win.capturePage()).toPNG());

  // 2) 压到桌宠窄窗：卡片要重新贴住输入行，不能溢出
  win.setContentSize(plan.narrow.width, plan.narrow.height);
  await sleep(900);
  await settle();
  fs.writeFileSync(plan.outs[1], (await win.capturePage()).toPNG());

  // 3) 刷新一次：卡片应当从 /api/settings/pending 补回来（N9）
  await win.webContents.reload();
  await sleep(2200);
  const probe = await win.webContents.executeJavaScript(
    "JSON.stringify({card: !!document.querySelector('.proposal-card'), labels: [...document.querySelectorAll('.proposal-card button')].map(b => b.textContent), toastCount: document.querySelectorAll('.toast').length, messages: document.querySelectorAll('.bubble').length})",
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

console.log(`\n=== 界面截图（临时目录 ${TMP_ROOT}）===\n`);

const app = await bootApp({
  rootDir: TMP_ROOT,
  port: PORT,
  provider: 'mock',
  probeLocation: false,
  proposalTtlMs: 60_000,
});

const planPath = path.join(TMP_ROOT, 'plan.json');
const errorPath = path.join(TMP_ROOT, 'error.txt');
const resultPath = path.join(TMP_ROOT, 'result.json');
const outs = [
  path.join(TMP_ROOT, 'ui-settings-card.png'),
  path.join(TMP_ROOT, 'ui-settings-card-narrow.png'),
];
fs.writeFileSync(
  planPath,
  JSON.stringify({
    url: `${URL_BASE}/?pet=1&t=${Date.now()}`,
    width: 440,
    height: 780,
    waitMs: 4500,
    narrow: { width: 330, height: 700 },
    outs,
    resultOut: resultPath,
    errorOut: errorPath,
  }),
  'utf8',
);

// 时间线：先让页面连上，再做事（胶囊是实时事件，连上之前发的它看不到）
const timers: NodeJS.Timeout[] = [];
timers.push(
  setTimeout(() => {
    void app.settings.applySilently({
      value: {
        name: '杭州',
        admin1: '浙江省',
        latitude: 30.2741,
        longitude: 120.1551,
        source: 'auto',
        detectedAt: Date.now(),
      },
      reason: 'IP 探测（startup）',
    });
  }, 2500),
);
const pendingCall = new Promise<void>((resolve) => {
  timers.push(
    setTimeout(() => {
      void app.registry
        .callTool('set_location', { city: '上海', reason: '提督说他这周搬去上海了' })
        .then(() => resolve());
    }, 2800),
  );
});

const electronBin = path.join(REPO, 'node_modules', 'electron', 'dist', 'electron.exe');
const env = { ...process.env };
// 这个变量会让 Electron 退化成纯 Node（不启动界面），必须剥掉
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(
  electronBin,
  [shotScript, planPath, '--no-sandbox', `--user-data-dir=${path.join(TMP_ROOT, 'electron')}`],
  { env, stdio: 'ignore', windowsHide: true },
);

const exitCode = await new Promise<number>((resolve) => {
  // 兜底：Electron 卡住时不能把整个脚本一起拖死（它可能弹了模态框、也可能等 GPU）
  const timer = setTimeout(() => {
    try {
      child.kill();
    } catch {
      /* 已经退了 */
    }
    resolve(-1);
  }, 90_000);
  child.on('exit', (code) => {
    clearTimeout(timer);
    resolve(code ?? -1);
  });
  child.on('error', (err) => {
    clearTimeout(timer);
    console.log(`spawn 失败：${err instanceof Error ? err.message : String(err)}`);
    resolve(-1);
  });
});

for (const timer of timers) clearTimeout(timer);

const errorText = fs.existsSync(errorPath) ? fs.readFileSync(errorPath, 'utf8') : '';
console.log(`Electron 退出码 ${exitCode}${errorText ? `\n错误：${errorText}` : ''}`);

const probe = fs.existsSync(resultPath) ? fs.readFileSync(resultPath, 'utf8') : '';
if (probe) console.log(`刷新后 DOM 探针：${probe}`);

// 从 Low 标签的临时目录搬进 docs/（由 Node 做，它能写 Medium 目录）
const names = ['ui-settings-card.png', 'ui-settings-card-narrow.png'];
let copied = 0;
for (let i = 0; i < outs.length; i += 1) {
  const src = outs[i]!;
  if (!fs.existsSync(src) || fs.statSync(src).size === 0) {
    console.log(`  ❌ ${names[i]} — 缺失`);
    continue;
  }
  const dest = path.join(SHOT_DIR, names[i]!);
  fs.copyFileSync(src, dest);
  copied += 1;
  console.log(`  ✅ ${names[i]} — ${Math.round(fs.statSync(dest).size / 1024)} KB`);
}

// 把还挂着的那张卡按「拒绝」收掉，否则 callTool 的 promise 会一直悬着
const pending = app.settings.pendingView();
if (pending) await app.settings.decide(pending.id, 'deny');
await pendingCall;

await app.server.close();
globalThis.fetch = realFetch;
fs.rmSync(TMP_ROOT, { recursive: true, force: true });

const allOk = copied === outs.length && exitCode === 0;
console.log(`\n=== 结果：${allOk ? '截图已生成 🎉' : '截图失败'} ===\n`);
process.exit(allOk ? 0 : 1);
