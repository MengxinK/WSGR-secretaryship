/**
 * 冒烟测试：不依赖浏览器，直接把「HTTP + WebSocket + 对话 + 工具调用」整条链路跑一遍。
 *
 * 用法：node scripts/smoke.mjs            （需要后端已在 8787 上运行）
 *       node scripts/smoke.mjs 9000       （指定端口）
 */
import WebSocket from 'ws';

const PORT = Number(process.argv[2] ?? 8787);
const BASE = `http://127.0.0.1:${PORT}`;

const log = (...args) => console.log(...args);
let failures = 0;

function check(name, condition, extra = '') {
  if (condition) {
    log(`  ✅ ${name}${extra ? ` — ${extra}` : ''}`);
  } else {
    failures += 1;
    log(`  ❌ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

async function getJson(path) {
  const res = await fetch(`${BASE}${path}`);
  if (!res.ok) throw new Error(`${path} → HTTP ${res.status}`);
  return res.json();
}

log(`\n=== 白雪 · 冒烟测试 (${BASE}) ===\n`);

/* ---------------------------- 1. HTTP 层 ---------------------------- */

log('[1] HTTP 接口');
const health = await getJson('/api/health');
check('GET /api/health', health.ok === true, `模块 ${health.modules.join('、')}`);

const state = await getJson('/api/state');
check('GET /api/state', Array.isArray(state.modules) && state.modules.length > 0, `模型 ${state.llm.label}`);
check(
  '模块状态齐全',
  state.modules.some((m) => m.id === 'art' && m.status === 'ready') &&
    state.modules.some((m) => m.id === 'tts' && m.status === 'stub'),
  state.modules.map((m) => `${m.id}:${m.status}`).join(' '),
);

const personas = await getJson('/api/personas');
const activePersona =
  personas.personas?.find((p) => p.id === personas.activePersonaId) ?? personas.personas?.[0];
const emotionCount = activePersona?.emotions?.filter((e) => e.exists).length ?? 0;
check(
  'GET /api/personas',
  emotionCount > 0,
  `当前人格 ${activePersona?.name}，可用立绘 ${emotionCount} 张，共 ${personas.personas?.length ?? 0} 个人格`,
);

const artUrl = activePersona?.emotions?.find((e) => e.exists)?.url;
const artRes = await fetch(`${BASE}${artUrl ?? '/none'}`);
check('立绘文件可访问', artRes.ok, `${artUrl} → HTTP ${artRes.status}, ${artRes.headers.get('content-type')}`);

const switchRes = await fetch(`${BASE}/api/persona`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ id: activePersona?.id }),
});
check('POST /api/persona（切到自己，幂等）', switchRes.ok);

const badSwitch = await fetch(`${BASE}/api/persona`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ id: 'no-such-persona' }),
});
check('POST /api/persona（不存在的人格应报错）', badSwitch.status === 404, `HTTP ${badSwitch.status}`);

/* ------------------------- 2. WebSocket 对话 ------------------------- */

log('\n[2] 对话链路（WebSocket 流式）');

const socket = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
const events = [];
const waits = [];
let welcome = null;

socket.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.type === 'welcome') {
    welcome = msg;
    return;
  }
  if (msg.type === 'event') {
    events.push(msg.event);
    for (const waiter of [...waits]) waiter(msg.event);
  }
});

const ready = new Promise((resolve, reject) => {
  socket.on('open', () => socket.send(JSON.stringify({ type: 'hello', sessionId: 'smoke' })));
  const timer = setTimeout(() => reject(new Error('连接超时')), 8000);
  socket.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'welcome') {
      clearTimeout(timer);
      resolve();
    }
  });
  socket.on('error', reject);
});

await ready;
check('WS 连接 + welcome', welcome !== null, `历史 ${welcome?.history?.length ?? 0} 条`);

function waitForEvent(type, timeout = 20000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`等待 ${type} 超时`)), timeout);
    const waiter = (event) => {
      if (event.type !== type) return;
      clearTimeout(timer);
      waits.splice(waits.indexOf(waiter), 1);
      resolve(event);
    };
    waits.push(waiter);
  });
}

async function ask(text) {
  const before = events.length;
  socket.send(JSON.stringify({ type: 'user.message', sessionId: 'smoke', text }));
  const done = await waitForEvent('assistant.done');
  return { done, produced: events.slice(before) };
}

// 2.1 普通对话
const first = await ask('白雪，你好呀');
const deltas = first.produced.filter((e) => e.type === 'assistant.delta');
check('流式增量输出', deltas.length > 1, `${deltas.length} 个 delta`);
check('收到 assistant.done', Boolean(first.done.text), JSON.stringify(first.done.text).slice(0, 60));
check(
  '情绪标记已剥离',
  !first.done.text.includes('[[emo:'),
  `正文不含标记，emotion=${first.done.emotion}`,
);
check(
  'emotion.change 事件',
  first.produced.some((e) => e.type === 'emotion.change' && e.source === 'tag'),
);

// 2.2 工具调用（会走 info 模块的 get_time）
events.length = 0;
const second = await ask('现在几点了？');
const toolCall = second.produced.find((e) => e.type === 'tool.call');
const toolResult = second.produced.find((e) => e.type === 'tool.result');
check('触发工具调用', Boolean(toolCall), toolCall ? `${toolCall.name}` : '');
check('工具执行成功', Boolean(toolResult?.ok), toolResult ? toolResult.preview.slice(0, 80) : '');
check('工具结果回灌后仍有回复', Boolean(second.done.text), JSON.stringify(second.done.text).slice(0, 60));

// 2.3 历史持久化
const history = await getJson('/api/history?sessionId=smoke');
check('会话历史已落盘', history.messages.length >= 4, `${history.messages.length} 条消息`);
// 2.4 立绘情绪切换
events.length = 0;
socket.send(JSON.stringify({ type: 'emotion.set', emotion: 'angry' }));
await waitForEvent('emotion.change', 5000).catch(() => null);
check(
  'UI 主动切换立绘',
  events.some((e) => e.type === 'emotion.change' && e.emotion === 'angry'),
);

/* ----------------------------- 汇总 ----------------------------- */

socket.close();
log(`\n=== 结果：${failures === 0 ? '全部通过 🎉' : `${failures} 项失败`} ===\n`);
process.exit(failures === 0 ? 0 : 1);
