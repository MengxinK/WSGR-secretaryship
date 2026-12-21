/**
 * 启动桌宠的包装脚本。
 *
 * 这里集中处理「Electron 根本起不来」的几种环境问题（都实测遇到过）：
 *
 * 1) ELECTRON_RUN_AS_NODE=1
 *    某些终端 / IDE / 宿主程序会带上这个变量，Electron 会退化成纯 Node：
 *    `require('electron')` 不再返回 app 等接口，主进程开头就崩，窗口也不会出现。
 *    → 统一剥掉。
 *
 * 2) Chromium 沙箱起不来（常见于宿主程序以「管理员身份」运行、或受限会话）
 *    表现为 GPU 子进程启动失败 → `GPU process isn't usable. Goodbye.`，
 *    或者**完全静默地**以 0xC0000003 退出、连一行日志都没有。
 *    → 默认加 --no-sandbox；想保留沙箱就设 SECRETARYSHIP_SANDBOX=1，
 *      那样一旦启动失败会自动退回 --no-sandbox 再试一次。
 *
 * 3) 用户数据目录损坏（`Lock file can not be created! Error code: 5`）
 *    这类问题由主进程把 userData 放到 data/electron 来规避；
 *    真出问题时删掉 data/electron 即可恢复出厂。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '..');

let electronPath;
try {
  electronPath = require('electron');
} catch {
  console.error('找不到 electron，请先在仓库根目录执行 npm install');
  process.exit(1);
}
if (typeof electronPath !== 'string') {
  console.error('electron 模块没有返回可执行文件路径，依赖可能损坏，试试重新 npm install');
  process.exit(1);
}

const env = { ...process.env };
if (env.ELECTRON_RUN_AS_NODE) {
  console.log('ℹ️  已忽略环境里的 ELECTRON_RUN_AS_NODE（它会让 Electron 退化成纯 Node）');
  delete env.ELECTRON_RUN_AS_NODE;
}

/** 启动一次 Electron；stderr 抄送一份，失败时用来判断原因 */
function runElectron(extraSwitches) {
  return new Promise((resolve) => {
    const args = [appDir, ...extraSwitches, ...process.argv.slice(2)];
    const startedAt = Date.now();
    const child = spawn(electronPath, args, { cwd: appDir, env, stdio: ['inherit', 'inherit', 'pipe'] });

    let captured = '';
    child.stderr.on('data', (chunk) => {
      process.stderr.write(chunk);
      captured += chunk.toString();
      if (captured.length > 40_000) captured = captured.slice(-40_000);
    });

    child.on('error', (err) =>
      resolve({
        code: 1,
        signal: null,
        captured: err.message,
        uptimeMs: Date.now() - startedAt,
        pid: child.pid ?? 0,
      }),
    );
    child.on('exit', (code, signal) =>
      resolve({
        code: code ?? 0,
        signal,
        captured,
        uptimeMs: Date.now() - startedAt,
        pid: child.pid ?? 0,
      }),
    );
  });
}

/**
 * 这次启动真的把窗口拉起来了吗。
 *
 * 主进程在窗口/托盘创建成功后写 `data/backend.ready`（内容是它自己的 pid）。
 * 有这份凭据 = 启动成功，之后的非 0 退出只能是"被结束"或"跑挂了"，不该自动重启；
 * 没有 = 连窗口都没出来，才值得用 --no-sandbox 再试一次。
 */
function startedSuccessfully(pid) {
  if (!pid) return false;
  try {
    const raw = fs.readFileSync(path.resolve(appDir, '../../data/backend.ready'), 'utf8');
    return Number(JSON.parse(raw)?.pid) === Number(pid);
  } catch {
    return false;
  }
}

/**
 * 只在这段时间内退出才认为"起不来"（没有就绪凭据时的兜底）。
 *
 * 任务管理器结束进程在 Windows 上同样是 exit code 1，和沙箱崩溃无法靠退出码区分；
 * 沙箱/GPU 崩溃都在窗口出来之前就挂了，跑久了的退出不该被当成启动失败。
 */
const EARLY_CRASH_MS = 20_000;

/** Chromium 极早期 ImmediateCrash 的退出码（多半就是沙箱起不来） */
const CRASH_CODES = new Set([0xc0000003, 0x80000003, -1073741821, -2147483645]);

/**
 * 默认**先按正常沙箱启动**，失败才退回 --no-sandbox。
 *
 * 为什么不默认加 --no-sandbox：实测发现带这个开关时，Windows 通知区域收不到
 * Electron 的托盘图标（同一台机器上：原生 .NET 托盘图标正常、正常沙箱的 Electron 应用也正常），
 * 而"收起"功能完全依赖托盘图标。所以能不用就不用，只有沙箱确实起不来时才退让。
 */
const forceNoSandbox = env.SECRETARYSHIP_NO_SANDBOX === '1';

console.log(
  forceNoSandbox
    ? 'ℹ️  SECRETARYSHIP_NO_SANDBOX=1：直接以 --no-sandbox 启动（注意：托盘图标可能不显示）'
    : 'ℹ️  先按正常沙箱启动（托盘图标正常所需的模式）',
);

let result = await runElectron(forceNoSandbox ? ['--no-sandbox'] : []);

const exitedNormally = result.code === 0 || Boolean(result.signal);
const crashedEarly = result.uptimeMs < EARLY_CRASH_MS;
const startedOk = startedSuccessfully(result.pid);

// 只要没起来就退回 --no-sandbox 重试一次：这类失败常常是静默的，不能只靠匹配日志。
// 但"已经起来过"的进程不能自动重启 —— 任务管理器结束也是 exit code 1，
// 重启会凭空多出一个窗口，还会打断它正在做的退出整理。
if (!forceNoSandbox && !exitedNormally && crashedEarly && !startedOk) {
  // 诊断：把第一次启动失败的原始 stderr 落盘，方便看沙箱到底为什么起不来
  try {
    // appDir 是 apps/desktop，仓库根要往上两级（原来只退了一级，日志被写进 apps\data 里）
    const rootDir = path.resolve(appDir, '../..');
    const errLog = path.join(rootDir, 'data', 'logs', 'launch-error.log');
    fs.mkdirSync(path.dirname(errLog), { recursive: true });
    fs.writeFileSync(errLog, `exit_code=${result.code}\n\n${result.captured}\n`, 'utf8');
  } catch {
    /* 写诊断日志失败不影响后续 */
  }

  const sandboxish =
    CRASH_CODES.has(result.code) ||
    /GPU process isn't usable|gpu_process_host.*launch failed|process_singleton|Lock file|sandbox/i.test(
      result.captured,
    );
  console.log(
    (sandboxish
      ? '\n⚠️  沙箱在这个会话里起不来（GPU 进程等），改用 --no-sandbox 重试一次。'
      : `\n⚠️  启动失败（退出码 ${result.code}），改用 --no-sandbox 再试一次。`) +
      '\n    原始错误已写入 data\\logs\\launch-error.log\n' +
      '    注意：--no-sandbox 模式下 Windows 托盘图标可能不显示；' +
      '想要托盘图标正常，请从**非管理员**的终端或快捷方式启动。\n',
  );
  result = await runElectron(['--no-sandbox']);
} else if (!exitedNormally) {
  console.log(
    startedOk
      ? `ℹ️  程序已经正常启动过（运行 ${Math.round(result.uptimeMs / 1000)} 秒），非正常退出也不自动重启。`
      : `ℹ️  进程运行了 ${Math.round(result.uptimeMs / 1000)} 秒后退出（退出码 ${result.code}），不自动重启。`,
  );
}

if (result.signal) process.exit(0);
process.exit(result.code ?? 0);
