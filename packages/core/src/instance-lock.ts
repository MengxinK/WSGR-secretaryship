/**
 * 单写者锁：同一份 data/ 只允许一个后端进程写。
 *
 * 为什么需要：远征、记忆、设置都是「启动时整份读进内存，改完整份写回」。
 * 两个后端同时活着时，后写的一方会拿自己那份**旧快照**覆盖文件——
 * 2026-11-16 实测把两条刚同步进来的远征记录整条覆盖掉了，而且没有任何报错。
 *
 * 做法：`data/backend.lock` 用 `wx` 独占创建，里面记 PID 与心跳。
 * 第二个进程启动时看到锁：
 *  - PID 还活着且心跳新鲜 → 直接拒绝启动，并给出人话；
 *  - PID 已死 / 心跳太旧（PID 被系统复用）→ 视为陈旧锁，删掉重抢。
 *
 * 心跳用 utimes 刷新 mtime，不重写内容，避免和读锁的进程抢同一秒。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from '@secretaryship/shared';

/** 锁文件放在 data/ 根下，和远征/记忆数据同级 */
export const LOCK_FILE = 'backend.lock';
/** 心跳间隔（毫秒） */
const HEARTBEAT_MS = 15_000;
/**
 * 心跳超过这么久没更新，就认为锁是陈旧残留。
 *
 * 取 90 秒 = 6 个心跳周期：正常退出的实例会一直刷心跳到最后一刻，所以「心跳旧了」
 * 基本只有两种可能——那个进程崩了/被强杀，或者 Windows 把它的 PID 复用给了别的程序。
 * 早先取 5 分钟时，PID 被复用会导致「明明没在跑，却报『已有一个实例在运行』」（实测）。
 */
const STALE_MS = 90_000;

export class InstanceLockedError extends Error {
  readonly code = 'INSTANCE_LOCKED';
  constructor(
    message: string,
    readonly pid: number,
    readonly lockPath: string,
  ) {
    super(message);
    this.name = 'InstanceLockedError';
  }
}

export interface InstanceLock {
  readonly file: string;
  release(): void;
}

interface LockPayload {
  pid: number;
  startedAt: number;
}

/** 这个 PID 现在是否还活着；EPERM 说明进程存在但没有权限，同样算活着 */
function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readLock(file: string): { payload?: LockPayload; ageMs: number } | undefined {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const stat = fs.statSync(file);
    let payload: LockPayload | undefined;
    try {
      payload = JSON.parse(raw) as LockPayload;
    } catch {
      payload = undefined;
    }
    return { payload, ageMs: Date.now() - stat.mtimeMs };
  } catch {
    return undefined;
  }
}

/**
 * 拿锁。失败抛 InstanceLockedError（调用方负责把消息展示给人）。
 * 允许重试 3 次：两个进程同时判断「陈旧锁」时，只有一个能抢到 `wx`。
 *
 * 同一进程内重复调用返回同一把锁：桌宠在「端口被占」时会换个端口重新 bootApp，
 * 那不是第二个写者，不该因为自己的锁而失败。
 */
const held = new Map<string, InstanceLock>();

export function acquireInstanceLock(dataDir: string, log?: Logger): InstanceLock {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, LOCK_FILE);
  const existingLock = held.get(file);
  if (existingLock) return existingLock;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const payload: LockPayload = { pid: process.pid, startedAt: Date.now() };
    try {
      fs.writeFileSync(file, JSON.stringify(payload), { encoding: 'utf8', flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;

      const existing = readLock(file);
      const holder = existing?.payload;
      /*
       * 心跳比 PID 可信：PID 会被系统复用，而心跳每 15 秒刷一次。
       * 所以先看老不老，再看那个 PID 还在不在。
       */
      const heartbeatFresh = (existing?.ageMs ?? Number.POSITIVE_INFINITY) < STALE_MS;
      const pidAlive = holder ? holder.pid !== process.pid && isAlive(holder.pid) : false;
      if (holder && heartbeatFresh && pidAlive) {
        throw new InstanceLockedError(
          '已经有一个你的秘书舰在运行（PID ' +
            holder.pid +
            '）。请先用那个实例；如果确认它没在跑，删掉锁文件再启动：del "' +
            file +
            '"',
          holder.pid,
          file,
        );
      }

      // 陈旧锁：删掉重抢。删失败（别人刚删）就继续下一轮
      try {
        fs.unlinkSync(file);
      } catch {
        /* 让别人先删 */
      }
      continue;
    }

    // 抢到了：开始心跳
    const beat = setInterval(() => {
      try {
        const now = new Date();
        fs.utimesSync(file, now, now);
      } catch {
        /* 文件被手动删了也不影响运行，下一次 release 会忽略 */
      }
    }, HEARTBEAT_MS);
    beat.unref?.();

    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      clearInterval(beat);
      held.delete(file);
      try {
        // 只删自己的锁：万一被陈旧锁逻辑接管过，别把别人的锁删了
        const current = readLock(file)?.payload;
        if (!current || current.pid === process.pid) fs.unlinkSync(file);
      } catch {
        /* 文件已经不在就算了 */
      }
    };

    // 进程被强杀时也要尽量清锁；正常退出由 release() 负责
    process.once('exit', release);
    log?.info('已获取单写者锁：' + file);
    const lock: InstanceLock = { file, release };
    held.set(file, lock);
    return lock;
  }

  throw new InstanceLockedError(
    '无法获取数据目录的写锁（可能有另一个实例正在启动）。如果确认没有，删掉 ' + file + ' 再试。',
    0,
    file,
  );
}
