/**
 * 单写者锁的「第二个进程」探针 —— 只给 instance-lock-test.ts 用。
 *
 * 为什么必须另起进程：同一进程内 bootApp 两次是桌宠换端口重试的正常路径，
 * 锁会复用；要验证「第二个实例被拒绝」就必须真的起一个进程。
 */
import { bootApp } from '@secretaryship/preset';

const root = process.argv[2];
const port = Number(process.argv[3]);

async function main(): Promise<void> {
  const app = await bootApp({
    rootDir: root,
    port,
    provider: 'mock',
    modules: ['expedition'],
    probeLocation: false,
  });
  console.log('BOOTED');
  await app.server.close();
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error('FAILED: ' + message);
  process.exit(2);
});
