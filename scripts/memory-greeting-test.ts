/**
 * 日记「寒暄过滤」实测（真实模型 + 真实存储，独立 sessionId）。
 *
 * 12-06 实测把「提督来找我，先问了一句『在吗』」写进了日记。
 * 这个脚本用一段「寒暄 + 正事 + 明确承诺」的对话跑真实整理链路，检查：
 *  1. 日记新增段落里没有「在吗 / 在不在 / 先问了一句」这类寒暄；
 *  2. 正事没有被一起过滤掉（横须贺 / 行李 / 补给单 至少出现一个）；
 *  3. 整理后 pending 清空。
 *
 * 会备份并还原 models/<角色>/memory（含 diary / profile / pending），
 * 跑完不留测试数据。用法：npx tsx scripts/memory-greeting-test.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { bootApp } from '@secretaryship/preset';

const ROOT = process.cwd();
const SESSION = `greetcheck-${Date.now()}`;
const settings = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'settings.json'), 'utf8')) as {
  activePersona?: string;
  activePersonaId?: string;
};
const personaId = String(settings.activePersona ?? settings.activePersonaId ?? 'fubuki');
const memoryDir = path.join(ROOT, 'models', personaId, 'memory');
const diaryDir = path.join(memoryDir, 'diary');
const sessionPath = path.join(ROOT, 'data', 'sessions', `${personaId}__${SESSION}.json`);

const p = (n: number): string => String(n).padStart(2, '0');
const d = new Date();
const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
const backupDir = path.join(ROOT, '_backup', `memory-greeting-${stamp}`);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const todayKey = (): string => {
  const now = new Date();
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
};

/* ------------------------------ 备份 ------------------------------ */

fs.mkdirSync(backupDir, { recursive: true });
if (fs.existsSync(memoryDir)) {
  fs.cpSync(memoryDir, path.join(backupDir, 'memory'), { recursive: true });
}
const diaryPath = path.join(diaryDir, `${todayKey()}.md`);
const diaryBefore = fs.existsSync(diaryPath) ? fs.readFileSync(diaryPath, 'utf8') : '';
fs.writeFileSync(path.join(backupDir, 'diary-before.txt'), diaryBefore, 'utf8');
console.log(`备份：${backupDir}`);

function restore(): void {
  if (fs.existsSync(path.join(backupDir, 'memory'))) {
    fs.rmSync(memoryDir, { recursive: true, force: true });
    fs.cpSync(path.join(backupDir, 'memory'), memoryDir, { recursive: true });
  }
  fs.rmSync(sessionPath, { force: true });
  console.log('已还原记忆目录 / 删除测试会话');
}

let app: Awaited<ReturnType<typeof bootApp>> | undefined;
let failures = 0;
const check = (name: string, ok: boolean, extra = ''): void => {
  console.log((ok ? '  ✅ ' : '  ❌ ') + name + (extra ? ' — ' + extra : ''));
  if (!ok) failures += 1;
};

try {
  /*
   * 隔离：把真实 pending 挪走，否则启动补齐会先把积压的对话整理掉，
   * 既慢又会污染判断。备份里有完整副本，结束时整体还原。
   */
  const pendingPath = path.join(memoryDir, '.pending.jsonl');
  if (fs.existsSync(pendingPath)) fs.rmSync(pendingPath);

  const port = 8900 + Math.floor(Math.random() * 90);
  app = await bootApp({ port, probeLocation: false });
  console.log(`后端 ${port} · 角色 ${personaId} · 会话 ${SESSION}`);

  const turns = [
    '在吗',
    '我把下周去横须贺的行李单理好了，打算带两件外套。',
    '对了，以后周日晚上都帮我检查一遍下周的补给单。',
  ];

  console.log('\n[逐轮]');
  for (const text of turns) {
    const t0 = Date.now();
    await app.orchestrator.handleUserMessage(SESSION, text);
    await sleep(2500); // 等 onTurnComplete 把这一轮写进 pending
    console.log(`  提督：${text}  (${Date.now() - t0}ms)`);
  }

  console.log('\n[整理] 模拟退出清理（registry.disposeAll）');
  await app.registry.disposeAll();
  app = undefined; // 已 dispose，finally 不再关

  const after = fs.existsSync(diaryPath) ? fs.readFileSync(diaryPath, 'utf8') : '';
  const appended = after.startsWith(diaryBefore) ? after.slice(diaryBefore.length).trim() : after.trim();
  console.log(`\n[新增日记]\n${appended || '（没有新增）'}`);

  const pendingLeft = (() => {
    try {
      return fs
        .readFileSync(pendingPath, 'utf8')
        .split('\n')
        .filter((line) => line.trim()).length;
    } catch {
      return 0;
    }
  })();

  console.log('\n[判定]');
  check('整理后 pending 清空', pendingLeft === 0, `${pendingLeft} 条`);
  check('日记确实新增了内容', appended.length > 0);
  check('寒暄没有进日记', !/在吗|在不在|先问了一句|问了一句/.test(appended));
  check(
    '正事没有被一起过滤',
    /横须贺|行李|外套|补给|周日/.test(appended),
    appended.slice(0, 80).replace(/\s+/g, ' '),
  );
} catch (err) {
  console.error('\n测试失败：', err);
  failures += 1;
} finally {
  if (app) {
    try {
      await app.server.close();
    } catch {
      /* 关闭失败不阻塞还原 */
    }
  }
  restore();
}

console.log(failures === 0 ? '\n全部通过。' : `\n${failures} 项失败。`);
process.exit(failures === 0 ? 0 : 1);
