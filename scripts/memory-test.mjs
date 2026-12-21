/**
 * 记忆模块专项测试。
 *
 * 用法：
 *   node scripts/memory-test.mjs write   # 阶段一：告诉它一件事，然后立刻整理成日记
 *   node scripts/memory-test.mjs recall  # 阶段二：换一个全新会话（模拟重启后）问它这件事
 *
 * 两个阶段之间请重启后端 —— 这样第二次对话的历史是空的，
 * 能答对就说明信息确实来自记忆，而不是上下文里还留着。
 */
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';

const PHASE = process.argv[2] ?? 'write';
const PORT = Number(process.argv[3] ?? 8787);
const BASE = `http://127.0.0.1:${PORT}`;

const SECRET = '我最讨厌吃香菜，另外下周三要去上海出差三天';
const CHANGE = '对了，我最近开始吃香菜了。出差也改了，改成下周四去北京，不是上海了。';
const QUESTION = '我不吃什么来着？我下周有什么安排？';

function printMemory(dir, title) {
  const diaryDir = path.join(dir, 'diary');
  const files = fs.existsSync(diaryDir) ? fs.readdirSync(diaryDir).filter((f) => f.endsWith('.md')) : [];
  console.log(`\n  ======== ${title} ========`);
  const profilePath = path.join(dir, 'profile.md');
  if (fs.existsSync(profilePath)) {
    console.log('  ---- profile.md（去掉注释后的有效内容）----');
    const body = fs
      .readFileSync(profilePath, 'utf8')
      .replace(/<!--[\s\S]*?-->/g, '')
      .trim();
    console.log(body ? body.split('\n').map((l) => `  ${l}`).join('\n') : '  （空）');
  }
  for (const file of files) {
    console.log(`  ---- diary/${file} ----`);
    console.log(
      fs
        .readFileSync(path.join(diaryDir, file), 'utf8')
        .split('\n')
        .map((line) => `  ${line}`)
        .join('\n'),
    );
  }
}

async function tell(sessionId, text) {
  const conn = connect(sessionId);
  await conn.ready;
  conn.send(text);
  const done = await conn.waitFor('assistant.done');
  conn.socket.close();
  return done.text;
}

async function flushAndShow(label) {
  await new Promise((r) => setTimeout(r, 500));
  const flush = await fetch(`${BASE}/api/memory/flush`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  }).then((r) => r.json());
  console.log(`  [${label}] 整理：entries=${flush.entries} diaries=${flush.diaries} pending=${flush.pendingTurns}`);
  printMemory(flush.memoryDir, label);
} 

function connect(sessionId) {
  const socket = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const events = [];
  const waiters = [];

  socket.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type !== 'event') return;
    events.push(msg.event);
    for (const waiter of [...waiters]) waiter(msg.event);
  });

  const ready = new Promise((resolve) => {
    socket.on('open', () => socket.send(JSON.stringify({ type: 'hello', sessionId })));
    socket.on('message', (raw) => {
      if (JSON.parse(raw.toString()).type === 'welcome') resolve();
    });
  });

  const waitFor = (type, timeout = 60000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等待 ${type} 超时`)), timeout);
      const waiter = (event) => {
        if (event.type !== type) return;
        clearTimeout(timer);
        waiters.splice(waiters.indexOf(waiter), 1);
        resolve(event);
      };
      waiters.push(waiter);
    });

  return { socket, events, ready, waitFor, send: (text) => socket.send(JSON.stringify({ type: 'user.message', sessionId, text })) };
}

async function writePhase() {
  console.log(`\n[阶段一] 告诉它：${SECRET}`);
  console.log(`  它回答：${await tell('memwrite', SECRET)}`);
  await flushAndShow('写入后');

  const search = await fetch(`${BASE}/api/memory/entries?q=${encodeURIComponent('香菜 出差')}`).then((r) => r.json());
  console.log(`\n  关键词检索「香菜 出差」命中 ${search.matches?.length ?? 0} 条：`);
  for (const match of search.matches ?? []) console.log(`    ${match.score}  ${match.date}  ${match.text}`);
}

async function changePhase() {
  console.log(`\n[阶段二] 改口：${CHANGE}`);
  console.log(`  它回答：${await tell('memchange', CHANGE)}`);
  await flushAndShow('改口后');

  const profile = (await fetch(`${BASE}/api/memory/profile`).then((r) => r.json())).profile ?? '';
  const staleGone = !/上海/.test(profile);
  const hasNew = /北京|香菜/.test(profile);
  console.log(`\n  画像里旧说法已作废（不含「上海」）：${staleGone ? '✅' : '❌'}`);
  console.log(`  画像里已有新状态（含「北京」或「香菜」）：${hasNew ? '✅' : '❌'}`);
  process.exit(staleGone && hasNew ? 0 : 1);
}

async function recallPhase() {
  // 全新会话：历史为空，答对只能靠记忆
  const conn = connect('memrecall');
  await conn.ready;
  console.log(`\n[早前的问题] 全新会话里问：${QUESTION}`);
  conn.send(QUESTION);
  const done = await conn.waitFor('assistant.done');

  const toolCalls = conn.events.filter((e) => e.type === 'tool.call').map((e) => e.name);
  console.log(`  触发工具：${toolCalls.length ? toolCalls.join('、') : '（无）'}`);
  console.log(`  它回答：${done.text}`);

  const hit = /香菜/.test(done.text);
  const plan = /上海|北京|出差/.test(done.text);
  console.log(`\n  记住了忌口：${hit ? '✅' : '❌'}    记住了行程：${plan ? '✅' : '❌'}`);
  conn.socket.close();
  process.exit(hit || plan ? 0 : 1);
}

if (PHASE === 'write') await writePhase();
else if (PHASE === 'change') await changePhase();
else await recallPhase();
