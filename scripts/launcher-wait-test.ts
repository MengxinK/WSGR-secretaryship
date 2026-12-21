/**
 * 启动脚本「等上一个实例退出」的回归测试。
 *
 * 用法：npx tsx scripts/launcher-wait-test.ts
 *
 * 背景：快速「关掉马上再启动」会撞上两把锁（Electron 单实例锁 / 后端写锁），
 * 表现是点了没反应。旧实例现在会在退出开始时写 data/backend.quitting，
 * 启动脚本据此等它退干净；正常双开（旧实例没退出）不该被拖慢。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { waitForPreviousInstance } = (await import('../apps/desktop/scripts/wait-previous.mjs')) as {
  waitForPreviousInstance: (
    rootDir: string,
    options?: { timeoutMs?: number; pollMs?: number; log?: (message: string) => void },
  ) => Promise<boolean>;
};

let failures = 0;
function check(name: string, ok: boolean, extra = ''): void {
  console.log((ok ? '  ✅ ' : '  ❌ ') + name + (extra ? ' — ' + extra : ''));
  if (!ok) failures += 1;
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secretaryship-wait-'));
const marker = path.join(dir, 'data', 'backend.quitting');
fs.mkdirSync(path.dirname(marker), { recursive: true });

/** 把标记的 mtime 拨到 ageSec 秒前（模拟「残留的旧标记」） */
function ageMarker(ageSec: number): void {
  const stamp = new Date(Date.now() - ageSec * 1000);
  fs.utimesSync(marker, stamp, stamp);
}

let started = Date.now();
let waited = await waitForPreviousInstance(dir, { timeoutMs: 2000 });
check('没有退出标记 → 不等', !waited && Date.now() - started < 200);

fs.writeFileSync(marker, JSON.stringify({ pid: process.ppid, at: Date.now() }), 'utf8');
started = Date.now();
const blocking = waitForPreviousInstance(dir, { timeoutMs: 800, pollMs: 100 });
setTimeout(() => fs.unlinkSync(marker), 300);
waited = await blocking;
const waitedMs = Date.now() - started;
check('旧实例还活着 → 会等，直到它退出', waited && waitedMs >= 250, waitedMs + 'ms');

fs.writeFileSync(marker, JSON.stringify({ pid: process.ppid, at: Date.now() }), 'utf8');
ageMarker(120);
started = Date.now();
waited = await waitForPreviousInstance(dir, { timeoutMs: 2000 });
check('标记已过期（残留）→ 不等', !waited && Date.now() - started < 200);

fs.writeFileSync(marker, JSON.stringify({ pid: 999_999, at: Date.now() }), 'utf8');
started = Date.now();
waited = await waitForPreviousInstance(dir, { timeoutMs: 2000 });
check('标记指向的进程已死 → 不等', !waited && Date.now() - started < 200);

fs.writeFileSync(marker, JSON.stringify({ pid: process.ppid, at: Date.now() }), 'utf8');
started = Date.now();
waited = await waitForPreviousInstance(dir, { timeoutMs: 400, pollMs: 100 });
check('旧实例一直不退 → 到点仍然继续（不把用户卡死）', waited && Date.now() - started >= 350);

try {
  fs.rmSync(dir, { recursive: true, force: true });
} catch {
  /* 临时目录交给系统清 */
}

console.log('\n--- 结论 ---');
if (failures === 0) {
  console.log('✅ 全部通过');
  process.exit(0);
} else {
  console.log('❌ 失败 ' + failures + ' 项');
  process.exit(1);
}
