/**
 * 表情标记率测试：连上正在运行的桌宠，按顺序发 N 条消息，等每轮说完。
 *
 * 用法：node scripts/emo-frequency-run.mjs [轮数]
 * 统计以 data/logs/llm-trace/llm-trace-YYYYMMDD.jsonl 里的原始回复为准
 * （assistant.done 的气泡已被剥掉 [[emo:]]，不能拿来数标记）。
 */
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';

const PORT = 8787;
const SESSION = 'main';
const LIMIT = Number(process.argv[2] ?? 30);

const PROMPTS = [
  '在忙吗？',
  '今天训练累不累？',
  '我刚回来，有点饿。',
  '晚饭想吃什么？',
  '你平时这个点都在做什么？',
  '我今天被上司说了一顿，有点烦。',
  '陪我说会儿话吧。',
  '你觉得我今天状态怎么样？',
  '有点困了，但还想再聊两句。',
  '说件你今天遇到的有趣的事。',
  '我是不是最近太拼了？',
  '你会不会觉得我很麻烦？',
  '刚才差点把咖啡洒键盘上。',
  '夸我一句。',
  '我今天换了件新衬衫。',
  '外面好像下雨了。',
  '你怕打雷吗？',
  '如果明天放假，你想做什么？',
  '我有点想偷懒。',
  '别老盯着我看。',
  '你是不是在偷笑？',
  '我今天跑了五公里。',
  '腿有点酸。',
  '给我讲个短故事。',
  '你最喜欢什么季节？',
  '我唱歌很难听。',
  '你会嫌弃我吗？',
  '好了，我该去洗澡了。',
  '今晚早点睡。',
  '晚安，明天见。',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function traceFile() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return path.join('data', 'logs', 'llm-trace', `llm-trace-${y}${m}${day}.jsonl`);
}

function readTraceSince(startIso) {
  const file = traceFile();
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  const rows = [];
  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      if (row.tag === 'chat' && row.meta && row.turnId && row.at >= startIso) rows.push(row);
    } catch {
      /* 忽略半行 */
    }
  }
  return rows;
}

const EMO_START = /^\[\[\s*emo\s*[:：]/;
const EMO_ANY = /\[\[\s*emo\s*[:：][^\]]*\]\]/;
const BUBBLE = /\[\[\s*bubble\s*\]\]/gi;

function analyze(rows) {
  const byTurn = new Map();
  for (const row of rows) {
    if (!byTurn.has(row.turnId)) byTurn.set(row.turnId, []);
    byTurn.get(row.turnId).push(row);
  }
  const turns = [];
  for (const [turnId, list] of byTurn) {
    list.sort((a, b) => (a.meta.round ?? 0) - (b.meta.round ?? 0));
    const bubbles = [];
    let toolRounds = 0;
    for (const row of list) {
      if ((row.response?.toolCalls?.length ?? 0) > 0) toolRounds += 1;
      const text = String(row.response?.text ?? '');
      if (!text.trim()) continue;
      for (const part of text.split(BUBBLE)) {
        const clean = part.trim();
        if (clean) bubbles.push(clean);
      }
    }
    const marked = bubbles.filter((b) => EMO_START.test(b));
    const anyMarked = bubbles.filter((b) => EMO_ANY.test(b));
    const finalText = String(list[list.length - 1]?.response?.text ?? '');
    turns.push({
      turnId,
      at: list[0].at,
      rounds: list.length,
      toolRounds,
      bubbles,
      marked: marked.length,
      anyMarked: anyMarked.length,
      allMarked: bubbles.length > 0 && marked.length === bubbles.length,
      anyTurnMarked: anyMarked.length > 0,
      finalText,
    });
  }
  turns.sort((a, b) => a.at.localeCompare(b.at));
  return turns;
}

const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
let pending = null;
let welcomed = false;
let personaId = '';

ws.on('message', (raw) => {
  let msg;
  try {
    msg = JSON.parse(raw.toString());
  } catch {
    return;
  }
  if (msg.type === 'welcome') {
    welcomed = true;
    personaId = msg.activePersonaId ?? '';
    console.log(`已连接：角色 ${personaId}，历史 ${msg.history?.length ?? 0} 条`);
    return;
  }
  if (msg.type !== 'event') return;
  const ev = msg.event;
  if (ev.type === 'assistant.done' && pending) {
    const p = pending;
    pending = null;
    p.resolve(ev);
  } else if (ev.type === 'assistant.error' && pending) {
    const p = pending;
    pending = null;
    p.resolve(ev);
  }
});

function turn(text) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pending?.timer === timer) pending = null;
      reject(new Error(`等回复超时：${text}`));
    }, 180_000);
    pending = { resolve, timer };
    ws.send(JSON.stringify({ type: 'user.message', sessionId: SESSION, text }));
  });
}

async function main() {
  for (let i = 0; i < 100 && !welcomed; i += 1) await sleep(50);
  if (!welcomed) throw new Error('没收到 welcome，服务没起来？');

  const startIso = new Date(Date.now() - 2000).toISOString();
  const started = Date.now();
  for (let i = 0; i < LIMIT; i += 1) {
    const text = PROMPTS[i % PROMPTS.length];
    const t0 = Date.now();
    const ev = await turn(text);
    const ms = Date.now() - t0;
    if (ev.type === 'assistant.error') {
      console.log(`#${String(i + 1).padStart(2, '0')} 出错：${ev.message ?? '未知'}`);
    } else {
      const reply = String(ev.text ?? '').replace(/\s+/g, ' ').slice(0, 42);
      console.log(`#${String(i + 1).padStart(2, '0')} ${String(ms).padStart(5)}ms  ${reply}`);
    }
    await sleep(350);
  }
  console.log(`\n30 轮结束，用时 ${((Date.now() - started) / 1000).toFixed(0)}s，开始读 trace…`);
  await sleep(1200);

  let rows = readTraceSince(startIso);
  for (let i = 0; i < 10 && new Set(rows.map((r) => r.turnId)).size < LIMIT; i += 1) {
    await sleep(700);
    rows = readTraceSince(startIso);
  }

  const turns = analyze(rows);
  console.log(`\n=== 逐轮（按回合内所有气泡）===`);
  let totalBubbles = 0;
  let totalMarked = 0;
  let allMarkedTurns = 0;
  let anyMarkedTurns = 0;
  const missing = [];
  turns.forEach((t, i) => {
    totalBubbles += t.bubbles.length;
    totalMarked += t.marked;
    if (t.allMarked) allMarkedTurns += 1;
    if (t.anyTurnMarked) anyMarkedTurns += 1;
    if (!t.allMarked) missing.push(i + 1);
    const flag = t.allMarked ? 'OK ' : t.anyTurnMarked ? '半 ' : '-- ';
    const preview = t.bubbles.join(' / ').replace(/\s+/g, ' ').slice(0, 46);
    console.log(
      `#${String(i + 1).padStart(2, '0')} ${flag} ${String(t.marked).padStart(2)}/${String(
        t.bubbles.length,
      ).padStart(2)} 泡  r${t.rounds} t${t.toolRounds}  ${preview}`,
    );
  });

  const pct = (a, b) => (b ? ((a / b) * 100).toFixed(1) + '%' : '—');
  console.log(`\n=== 汇总 ===`);
  console.log(`角色：${personaId || '?'}`);
  console.log(`回合数：${turns.length}`);
  console.log(`按轮（所有气泡都带标记）：${allMarkedTurns}/${turns.length} = ${pct(allMarkedTurns, turns.length)}`);
  console.log(`按轮（至少一条带标记）：${anyMarkedTurns}/${turns.length} = ${pct(anyMarkedTurns, turns.length)}`);
  console.log(`按气泡：${totalMarked}/${totalBubbles} = ${pct(totalMarked, totalBubbles)}`);
  for (const [from, to] of [
    [0, 10],
    [10, 20],
    [20, 30],
  ]) {
    const seg = turns.slice(from, to);
    if (!seg.length) continue;
    const ok = seg.filter((t) => t.allMarked).length;
    console.log(`  ${from + 1}-${to} 轮：${ok}/${seg.length} = ${pct(ok, seg.length)}`);
  }
  if (missing.length) console.log(`不全带标记的轮：${missing.map((n) => '#' + n).join('、')}`);

  const file = `data/logs/emo-frequency-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  fs.writeFileSync(
    file,
    JSON.stringify({ at: new Date().toISOString(), limit: LIMIT, turns }, null, 2),
  );
  console.log(`明细：${file}`);
}

main()
  .catch((err) => {
    console.error('失败：', err.message);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
    setTimeout(() => process.exit(process.exitCode ?? 0), 100);
  });
