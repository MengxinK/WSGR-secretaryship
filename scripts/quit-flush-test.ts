/**
 * 验证「退出时写日记」这条路径。
 *
 * 直接走 bootApp + registry.disposeAll()，等价于 Electron 退出时的清理流程，
 * 不依赖图形界面：
 *   npx tsx scripts/quit-flush-test.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { bootApp } from '@secretaryship/preset';

const MEMORY_DIR = path.join(process.cwd(), 'models', 'shirayuki', 'memory');
const PENDING = path.join(MEMORY_DIR, '.pending.jsonl');

function pendingCount(): number {
  try {
    return fs
      .readFileSync(PENDING, 'utf8')
      .split('\n')
      .filter((line) => line.trim()).length;
  } catch {
    return 0;
  }
}

function lastDiarySection(): string {
  const dir = path.join(MEMORY_DIR, 'diary');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort() : [];
  const newest = files[files.length - 1];
  if (!newest) return '（没有日记）';
  const body = fs.readFileSync(path.join(dir, newest), 'utf8').trim();
  return body.split(/\n(?=## )/).pop() ?? body;
}

console.log('启动后端（端口 8798）…');
const app = await bootApp({ port: 8798 });

console.log(`\n[1] 发一条对话`);
await app.orchestrator.handleUserMessage('quittest', '记住一个暗号：蓝色雨伞。只回一句"知道了"就行。');
// onTurnComplete 是后台跑的，等它把这一轮写进缓冲
await new Promise((resolve) => setTimeout(resolve, 1500));
console.log(`    待整理轮数：${pendingCount()}`);

console.log(`\n[2] 模拟退出清理（等价于关闭桌宠时的流程）`);
await app.registry.disposeAll();

const after = pendingCount();
console.log(`    清理后待整理轮数：${after}`);
console.log(`\n[3] 日记最后一段：\n${lastDiarySection()}`);

const section = lastDiarySection();
const ok = after === 0 && /蓝色雨伞/.test(section);
console.log(
  `\n${ok ? '✅ 通过：退出清理把缓冲写进了日记，且本轮对话没有丢' : '❌ 失败：缓冲残留或本轮对话丢失'}`,
);
process.exit(ok ? 0 : 1);
