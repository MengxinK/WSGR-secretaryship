/**
 * 单写者锁（data/backend.lock）的回归测试。
 *
 * 用法：npx tsx scripts/instance-lock-test.ts
 *
 * 重点：心跳比 PID 可信。Windows 会把 PID 复用给别的程序，
 * 只看「PID 还活着」会导致误判「已经有实例在跑」，从而谁也别想启动。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { InstanceLockedError, LOCK_FILE, acquireInstanceLock } from '../packages/core/src/instance-lock';

let failures = 0;
function check(name: string, ok: boolean, extra = ''): void {
  console.log((ok ? '  ✅ ' : '  ❌ ') + name + (extra ? ' — ' + extra : ''));
  if (!ok) failures += 1;
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secretaryship-lock-'));
const file = path.join(dir, LOCK_FILE);

/** 造一把锁：pid + 心跳（mtime）设为 ageSec 秒前 */
function writeLock(pid: number, ageSec: number): void {
  fs.writeFileSync(file, JSON.stringify({ pid, startedAt: Date.now() }), 'utf8');
  const stamp = new Date(Date.now() - ageSec * 1000);
  fs.utimesSync(file, stamp, stamp);
}

/** 试着拿锁；拿到就立刻释放 */
function tryAcquire(): { ok: boolean; error?: unknown } {
  try {
    const lock = acquireInstanceLock(dir);
    lock.release();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err };
  }
}

console.log('\n[A] 正常获取与释放');

const first = acquireInstanceLock(dir);
check('首次能拿到锁', fs.existsSync(file));
const payload = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid: number };
check('锁里记的是本进程 PID', payload.pid === process.pid, String(payload.pid));
check('同进程重复获取返回同一把锁', acquireInstanceLock(dir) === first);
first.release();
check('释放后锁文件被删掉', !fs.existsSync(file));

console.log('\n[B] 心跳优先：别被复用的 PID 骗了');

writeLock(process.ppid, 0);
const blocked = tryAcquire();
check(
  '活着的 PID + 心跳新鲜 → 拒绝启动',
  !blocked.ok && blocked.error instanceof InstanceLockedError && (blocked.error as { code?: string }).code === 'INSTANCE_LOCKED',
);

writeLock(process.ppid, 200);
const stale = tryAcquire();
check('同一个 PID，但心跳超过 90 秒 → 判为陈旧锁，可以启动', stale.ok, stale.ok ? '' : String(stale.error));

writeLock(999_999, 0);
const dead = tryAcquire();
check('死掉的 PID → 直接接管', dead.ok, dead.ok ? '' : String(dead.error));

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
