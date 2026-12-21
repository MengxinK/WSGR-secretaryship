/**
 * 等上一个实例把「正在退出」做完。
 *
 * 快速「关掉马上再启动」会踩两把锁：
 *  1) Electron 的 requestSingleInstanceLock —— 新进程拿不到锁会直接退出，**什么都不显示**；
 *  2) data/backend.lock —— 后端退出前要先写完日记（一次模型调用），可能好几秒。
 *
 * 旧实例在 before-quit 一开始就写 data/backend.quitting，进程真正退出时删掉它。
 * 这里只等「确实在退出」的实例；正常双开（旧实例还好好的）立刻走原流程，
 * 由 Electron 的 second-instance 把旧窗口叫回来。
 */
import fs from 'node:fs';
import path from 'node:path';

const MARKER = 'backend.quitting';
/**
 * 标记太旧就当成残留（进程崩了，或者时钟被改过）。
 *
 * 退出整理最长可等到 120 秒档，主进程在清理期间每 5 秒会刷新一次这个文件的 mtime；
 * 这里留到 130 秒，只要心跳还在就不会误判成残留。
 */
const MAX_AGE_MS = 130_000;

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM：进程在，只是没权限，同样算活着
    return Boolean(err) && err.code === 'EPERM';
  }
}

function readMarker(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const stat = fs.statSync(file);
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = undefined;
    }
    return { pid: payload && payload.pid, ageMs: Date.now() - stat.mtimeMs };
  } catch {
    return undefined;
  }
}

/**
 * @returns {Promise<boolean>} 是否真的等过（用于日志/测试）
 */
export async function waitForPreviousInstance(rootDir, options = {}) {
  // 必须 ≥ 最长退出整理（120 秒档）+ 收尾余量：等不到就启动的话，
  // 新实例会撞上 Electron 单实例锁 / 后端写锁，表现是"双击没反应"
  const timeoutMs = options.timeoutMs ?? 150_000;
  const pollMs = options.pollMs ?? 250;
  const log = options.log ?? (() => {});
  const marker = path.join(rootDir, 'data', MARKER);
  const deadline = Date.now() + timeoutMs;
  let waited = false;

  for (;;) {
    const info = readMarker(marker);
    const stillQuitting = Boolean(info && isAlive(info.pid) && info.ageMs < MAX_AGE_MS);
    if (!stillQuitting) {
      if (waited) log('上一个实例已退出，继续启动');
      return waited;
    }
    if (Date.now() > deadline) {
      log('等上一个实例退出超过 ' + Math.round(timeoutMs / 1000) + ' 秒，仍然尝试启动');
      return waited;
    }
    if (!waited) {
      log('上一个实例正在退出，等它把数据写完…');
      waited = true;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}
