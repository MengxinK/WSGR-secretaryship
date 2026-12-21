/**
 * 在**临时根目录**里跑一遍 scripts/smoke.mjs。
 *
 * 为什么需要它：smoke.mjs 本身要求"后端已在跑"，而直接对真实后端跑会
 * 改写 `models/*|memory/` 与 `data/`（HANDOFF §6 的纪律：测试前备份、跑完还原）。
 * 这里把整个应用指到 `_verify/smoke-temp-*`：mocdel 与 config 复制过去、data 全新，
 * 所以对话、日记、设置全落在临时目录，跑完连目录一起删——真实数据一个字节都不动。
 *
 * 用法：npx tsx scripts/smoke-in-temp.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { bootApp } from '@secretaryship/preset';

const REPO = process.cwd();
const PORT = 8789;
const TMP_ROOT = path.join(REPO, '_verify', `smoke-temp-${process.pid}`);

fs.rmSync(TMP_ROOT, { recursive: true, force: true });
fs.mkdirSync(TMP_ROOT, { recursive: true });
fs.cpSync(path.join(REPO, 'models'), path.join(TMP_ROOT, 'models'), { recursive: true });
fs.cpSync(path.join(REPO, 'config'), path.join(TMP_ROOT, 'config'), { recursive: true });

console.log(`\n=== 临时根目录冒烟（${TMP_ROOT}）===\n`);

const app = await bootApp({
  rootDir: TMP_ROOT,
  port: PORT,
  // 离线演示：不消耗额度，mock 客户端也支持工具调用链路
  provider: 'mock',
  // 不探测驻地：这条链路与本次改动无关，且会打外部接口
  probeLocation: false,
});

const exitCode = await new Promise<number>((resolve) => {
  const child = spawn(process.execPath, [path.join(REPO, 'scripts', 'smoke.mjs'), String(PORT)], {
    // 继承 stdio：沙箱下捕获子进程管道会 EPERM，inherit 不受影响
    stdio: 'inherit',
    cwd: REPO,
  });
  child.on('exit', (code) => resolve(code ?? -1));
  child.on('error', (err) => {
    console.log(`无法启动 smoke.mjs：${err.message}`);
    resolve(-1);
  });
});

await app.server.close();
fs.rmSync(TMP_ROOT, { recursive: true, force: true });

process.exit(exitCode);
