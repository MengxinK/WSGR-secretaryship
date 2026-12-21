/**
 * 启动桌宠的入口：先构建，再把进程交给 launch.mjs。
 *
 * 为什么不用 npm run build && node scripts/launch.mjs：
 * 构建失败时 npm 只把错误打在控制台。用「启动桌宠.cmd」的隐藏模式启动时那个控制台是看不见的，
 * 表现就是「点了没反应，日志里什么都没有」（2026-11-16 实测）。这里把构建失败的输出
 * 一并写进 data/logs/desktop.log，至少事后能查到原因。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForPreviousInstance } from './wait-previous.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '..');
const rootDir = path.resolve(appDir, '../..');
const logFile = path.join(rootDir, 'data', 'logs', 'desktop.log');
/** 隐藏启动时由 启动桌宠.cmd 传进来；用 node 追加，避免 cmd 的 >> 独占（见 .cmd 里的注释） */
let consoleLog = process.env.SECRETARYSHIP_LAUNCH_LOG || '';

/** 终端里的颜色码写进文件就是一串 `[36m`，在编辑器里看着像乱码 */
const ANSI = /\u001b\[[0-9;]*m/g;

function appendLog(text) {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, text.replace(ANSI, '') + '\n', 'utf8');
  } catch {
    /* 写日志失败不影响启动 */
  }
}

/** 控制台那份日志（隐藏启动时用）。目标被占就换一个带时间戳的文件，绝不因此中断启动 */
function appendConsole(text) {
  if (!consoleLog) return;
  try {
    fs.mkdirSync(path.dirname(consoleLog), { recursive: true });
    fs.appendFileSync(consoleLog, text.replace(ANSI, ''), 'utf8');
  } catch {
    consoleLog = path.join(path.dirname(consoleLog), 'launch-console-' + Date.now() + '.log');
    try {
      fs.appendFileSync(consoleLog, text.replace(ANSI, ''), 'utf8');
    } catch {
      /* 还是写不了就算了，不能因为日志把启动卡住 */
    }
  }
}

/**
 * 老版本的 .cmd 用 `>>` 重定向写过 GBK 内容，和现在追加的 UTF-8 混在一份文件里，
 * 整份日志会有一半读不出来（编辑器只能按一种编码解释）。
 * 启动时检查一次：不是合法 UTF-8 就另存一份，把干净的新文件重新开起来。
 */
function ensureUtf8ConsoleLog() {
  if (!consoleLog) return;
  let raw;
  try {
    raw = fs.readFileSync(consoleLog);
  } catch {
    return; // 没有文件 / 读不了：正常新建
  }
  if (raw.length === 0) return;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    const legacy = consoleLog.replace(/\.log$/i, `-legacy-${Date.now()}.log`);
    try {
      fs.renameSync(consoleLog, legacy);
      fs.appendFileSync(
        consoleLog,
        `[日志] 旧文件不是 UTF-8，已另存为 ${path.basename(legacy)}\n`,
        'utf8',
      );
    } catch {
      /* 挪不动就继续往里追加，至少不影响启动 */
    }
  }
}

ensureUtf8ConsoleLog();
appendConsole('\n===== ' + new Date().toLocaleString('zh-CN') + ' =====\n');

/** 被占时会产生带时间戳的旁路日志：只留最近 5 份，免得目录越来越乱 */
function pruneConsoleLogs() {
  try {
    const dir = path.join(rootDir, 'data', 'logs');
    const files = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith('launch-console-') && name.endsWith('.log'))
      .map((name) => ({ name, at: fs.statSync(path.join(dir, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at)
      .slice(5);
    for (const file of files) {
      try {
        fs.unlinkSync(path.join(dir, file.name));
      } catch {
        /* 删不掉就算了 */
      }
    }
  } catch {
    /* 目录读不了就算了 */
  }
}

pruneConsoleLogs();

/** 跑一个 node 脚本，同时把输出抄送到控制台和内存（构建失败时要落盘） */
function runStep(script, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: options.cwd ?? appDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    /*
     * 用 setEncoding 而不是逐块 chunk.toString()：
     * 一个汉字占 3 个字节，被管道切成两块时各自解码会变成「�」，
     * StringDecoder 会把半个字符留到下一块再拼起来。
     */
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let captured = '';
    const tee = (chunk) => {
      captured += chunk;
      if (captured.length > 20000) captured = captured.slice(-20000);
    };
    child.stdout.on('data', (chunk) => {
      process.stdout.write(chunk);
      tee(chunk);
      appendConsole(chunk);
    });
    child.stderr.on('data', (chunk) => {
      process.stderr.write(chunk);
      tee(chunk);
      appendConsole(chunk);
    });
    child.on('error', (err) => resolve({ code: 1, captured: String(err) }));
    child.on('exit', (code, signal) => resolve({ code: code ?? (signal ? 1 : 0), captured }));
  });
}

// 快速重启时先等旧实例退干净：否则要么被 Electron 的单实例锁挡掉（静默退出），
// 要么被 data/backend.lock 挡住。
await waitForPreviousInstance(rootDir, {
  log: (message) => {
    console.log('ℹ️  ' + message);
    appendLog('[' + new Date().toISOString() + '] INFO ' + message);
  },
});

/*
 * 前端产物（apps/web/dist）不归 Electron 的 build.mjs 管：它只打包主进程。
 * 以前改完界面直接重启桌宠，桌面还是旧页面 —— dist 停留在上一次手动
 * `npm run build:web` 的结果。统一在启动时重建一次（实测约 0.6 秒）。
 */
const webBuild = await runStep(
  path.join(rootDir, 'node_modules/vite/bin/vite.js'),
  ['build'],
  { cwd: path.join(rootDir, 'apps/web') },
);
if (webBuild.code !== 0) {
  appendLog(
    '[' + new Date().toISOString() + '] FATAL 前端构建失败（vite 退出码 ' + webBuild.code + '），桌宠没有启动',
  );
  appendLog(webBuild.captured.trim() || '（没有捕获到输出）');
  console.error('');
  console.error('你的秘书舰没能启动：前端构建失败。');
  console.error('详细错误已经写进 data\\logs\\desktop.log 的末尾。');
  process.exit(1);
}

const build = await runStep('build.mjs', []);
if (build.code !== 0) {
  appendLog(
    '[' +
      new Date().toISOString() +
      '] FATAL 构建失败（build.mjs 退出码 ' +
      build.code +
      '），桌宠没有启动',
  );
  appendLog(build.captured.trim() || '（没有捕获到输出）');
  console.error('');
  console.error('你的秘书舰没能启动：代码构建失败。');
  console.error('详细错误已经写进 data\\logs\\desktop.log 的末尾。');
  console.error('想看当场输出，用：启动桌宠.cmd --debug');
  process.exit(1);
}

const launch = await runStep(path.join('scripts', 'launch.mjs'), process.argv.slice(2));
process.exit(launch.code ?? 0);
