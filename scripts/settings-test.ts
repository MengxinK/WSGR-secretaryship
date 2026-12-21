/**
 * 设置写入链路（驻地 / 三档权限 / 提案 / CAS / 审计 / 回滚）专项测试。
 *
 * 用法：npx tsx scripts/settings-test.ts
 *
 * 两条纪律：
 *  1. **绝不碰真实 data/**：整个后端跑在系统临时目录里（rootDir 指过去），
 *     跑完连目录一起删掉；
 *  2. **绝不联网**：地名解析与天气接口都用本脚本里的假 fetch 顶掉，
 *     所以结果只取决于这段代码，而不是今天的网络；
 *  3. 驻地自动探测关掉（probeLocation: false），否则 3 秒后它会自己跑起来。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootApp } from '@secretaryship/preset';
import { WebSocket } from 'ws';
import type { LocationPreference, RpEvent } from '@secretaryship/shared';

const PORT = 8796;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP_ROOT = path.join(os.tmpdir(), `secretaryship-settings-test-${process.pid}`);
const TTL_MS = 1500;

let failures = 0;

function check(name: string, condition: boolean, extra = ''): void {
  if (condition) {
    console.log(`  ✅ ${name}${extra ? ` — ${extra}` : ''}`);
  } else {
    failures += 1;
    console.log(`  ❌ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

/* ----------------------------- 假 fetch ----------------------------- */

const GEOCODE: Record<string, Array<{ name: string; admin1?: string; latitude: number; longitude: number }>> = {
  杭州: [{ name: '杭州', admin1: '浙江省', latitude: 30.2741, longitude: 120.1551 }],
  上海: [{ name: '上海', admin1: '上海市', latitude: 31.2304, longitude: 121.4737 }],
  南京: [{ name: '南京', admin1: '江苏省', latitude: 32.0603, longitude: 118.7969 }],
  滨江: [
    { name: '滨江', admin1: '广东省', latitude: 22.0, longitude: 113.0 },
    { name: '滨江区', admin1: '浙江省', latitude: 30.2084, longitude: 120.2113 },
  ],
  /*
   * 真实接口对「Xi’an」返回的四条候选（2026-11 实测，顺序也一致）。
   * 第一条才是 IP 所在的那个；最后两条是同名的村子。用来回归"按名字精确匹配会挑错"。
   */
  'Xi’an': [
    { name: '西安', admin1: '陕西', latitude: 34.25833, longitude: 108.92861 },
    { name: '先锋', admin1: '黑龙江', latitude: 44.57568, longitude: 129.60863 },
    { name: '西安', admin1: '湖南', latitude: 28.46667, longitude: 111.05 },
    { name: 'Xi’an', admin1: '广东', latitude: 24.92056, longitude: 112.28844 },
    { name: 'Xi’an', admin1: '辽宁', latitude: 40.92265, longitude: 122.23481 },
  ],
  // 离西安约 59km 的邻近城市：用来回归"真搬家仍然要弹卡"，同时压住 2km 阈值附近的风险
  渭南: [{ name: '渭南', admin1: '陕西省', latitude: 34.4994, longitude: 109.5022 }],
};

/** 假 IP 定位：返回西安（陕西）——和实测的出口 IP 一致 */
const XI_AN_IP = { city: 'Xi’an', region: 'Shaanxi', latitude: 34.2583333, longitude: 108.9286115 };
/** 可变：后面要模拟"搬家"和"解析失败" */
let ipGuess = XI_AN_IP;
/** 放进来的城市名，地名解析一律返回空 —— 用来走 resolve() 的 IP 回退出口 */
const geocodeEmpty = new Set<string>();

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.includes('geocoding-api.open-meteo.com')) {
    const name = new URL(url).searchParams.get('name') ?? '';
    const results = geocodeEmpty.has(name) ? [] : (GEOCODE[name] ?? []);
    return jsonResponse({ results });
  }
  if (url.includes('api.open-meteo.com')) {
    return jsonResponse({
      current: {
        temperature_2m: 18.5,
        relative_humidity_2m: 62,
        apparent_temperature: 17.9,
        weather_code: 1,
        wind_speed_10m: 8,
      },
      daily: {
        temperature_2m_max: [23],
        temperature_2m_min: [12],
        precipitation_probability_max: [10],
      },
    });
  }
  if (url.includes('ipwho.is') || url.includes('api.ip.sb')) {
    return jsonResponse({ success: true, ...ipGuess });
  }
  return realFetch(input as never, init);
}) as typeof fetch;

/* ------------------------------ 工具 ------------------------------ */

async function getJson(pathname: string): Promise<any> {
  const res = await fetch(`${BASE}${pathname}`);
  if (!res.ok) throw new Error(`${pathname} → HTTP ${res.status}`);
  return res.json();
}

async function postJson(pathname: string, body: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(`${BASE}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    /* 空响应 */
  }
  return { status: res.status, data };
}

async function waitForPending(timeoutMs = 3000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const data = await getJson('/api/settings/pending');
    if (data.pending) return data.pending;
    await new Promise((r) => setTimeout(r, 30));
  }
  return null;
}

function locationNow(prefs: any): LocationPreference | undefined {
  return prefs.location;
}

/* ------------------------------ 准备 ------------------------------ */

fs.rmSync(TMP_ROOT, { recursive: true, force: true });
fs.mkdirSync(path.join(TMP_ROOT, 'config'), { recursive: true });
fs.mkdirSync(path.join(TMP_ROOT, 'models'), { recursive: true });
fs.mkdirSync(path.join(TMP_ROOT, 'data'), { recursive: true });
fs.writeFileSync(
  path.join(TMP_ROOT, 'config', 'info.json'),
  JSON.stringify({ defaultCity: '北京', news: { cacheMinutes: 10, limit: 5, feeds: [] } }, null, 2),
  'utf8',
);

console.log(`\n=== 白雪 · 设置写入链路测试（临时目录 ${TMP_ROOT}）===\n`);

const app = await bootApp({
  rootDir: TMP_ROOT,
  port: PORT,
  provider: 'mock',
  probeLocation: false,
  proposalTtlMs: TTL_MS,
});

const toasts: RpEvent[] = [];
app.bus.on('app.toast', (event) => {
  toasts.push(event as RpEvent);
});
const resolvedEvents: any[] = [];
app.bus.on('settings.resolved', (event) => {
  resolvedEvents.push(event);
});

try {
  /* ---------------------- 1. 初始状态 ---------------------- */

  console.log('[1] 初始状态');
  const prefs0 = await getJson('/api/preferences');
  check('初始没有驻地', prefs0.location === undefined);
  check('默认档位是 ask', prefs0.permissions?.settings === 'ask', prefs0.permissions?.settings);
  check('初始没有待确认', (await getJson('/api/settings/pending')).pending === null);
  check(
    'ask 档注册了 set_location',
    app.registry.toolSpecs().some((tool) => tool.name === 'set_location'),
    app.registry.toolSpecs().map((t) => t.name).join(','),
  );

  /* ---------------------- 2. 模型发起提案 ---------------------- */

  console.log('\n[2] 模型发起 → 确认卡 → 允许');
  const firstCall = app.registry.callTool('set_location', {
    city: '杭州',
    reason: '提督说搬到杭州了',
  });
  const proposal = await waitForPending();
  check('产生待确认提案', Boolean(proposal), proposal?.id);
  check(
    '卡片显示旧 → 新（含解析全称）',
    proposal?.diff?.[0]?.from === '未设置' && proposal?.diff?.[0]?.to === '杭州（浙江省）',
    JSON.stringify(proposal?.diff),
  );
  check('模型提案的按钮是「拒绝 / 允许」', proposal?.denyLabel === '拒绝' && proposal?.approveLabel === '允许');
  check('卡片带 reason', proposal?.reason === '提督说搬到杭州了');
  check('卡片带副作用一行', Array.isArray(proposal?.sideEffects) && proposal.sideEffects.length > 0);

  const approve = await postJson('/api/settings/decide', { id: proposal.id, decision: 'approve' });
  check('批准成功', approve.status === 200 && approve.data.ok === true, JSON.stringify(approve.data));

  const firstResult = await firstCall;
  check('工具返回成功', firstResult.ok === true, JSON.stringify(firstResult.data));
  const prefs1 = await getJson('/api/preferences');
  check(
    '驻地已落盘（坐标来自解析）',
    prefs1.location?.name === '杭州' &&
      prefs1.location?.latitude === 30.2741 &&
      prefs1.location?.source === 'model',
    JSON.stringify(prefs1.location),
  );

  const audit1 = await getJson('/api/settings/audit');
  check(
    '审计记了一条 approved',
    audit1.records?.at(-1)?.decision === 'approved' && audit1.records?.at(-1)?.origin === 'model',
    JSON.stringify(audit1.records?.at(-1)?.decision),
  );
  check('发了 settings.resolved', resolvedEvents.some((e) => e.decision === 'approve' && e.applied === true));

  /* ---------------------- 3. 同一张卡点两次 ---------------------- */

  console.log('\n[3] 卡片单次消费');
  const replay = await postJson('/api/settings/decide', { id: proposal.id, decision: 'approve' });
  check('重复使用同一个 id 被拒', replay.status === 409, `HTTP ${replay.status}`);

  /* ---------------------- 4. CAS：审批期间被改 ---------------------- */

  console.log('\n[4] CAS：审批期间用户手改了驻地');
  const secondCall = app.registry.callTool('set_location', {
    city: '上海',
    reason: '提督说他搬去上海了',
  });
  const proposal2 = await waitForPending();
  check('产生第二张卡', Boolean(proposal2), proposal2?.id);
  // 模拟"用户在这期间自己改了"（面板/手工编辑都走同一个写入点）
  await app.preferences.writeLocation({
    name: '南京',
    admin1: '江苏省',
    latitude: 32.0603,
    longitude: 118.7969,
    source: 'manual',
    detectedAt: Date.now(),
  });
  const conflict = await postJson('/api/settings/decide', { id: proposal2.id, decision: 'approve' });
  check('批准被 CAS 拦下', conflict.status === 409, JSON.stringify(conflict.data));
  const secondResult = await secondCall;
  check(
    '工具如实回答冲突（没有假装成功）',
    secondResult.ok === false && String(secondResult.error).includes('南京'),
    String(secondResult.error),
  );
  const prefs2 = await getJson('/api/preferences');
  check('驻地没有被覆盖，仍是南京', prefs2.location?.name === '南京', prefs2.location?.name);
  const audit2 = await getJson('/api/settings/audit');
  check(
    '冲突也留了审计痕迹',
    audit2.records?.some((r: any) => r.meta?.conflict === true),
  );

  /* ---------------------- 5. 程序发起 → 拒绝 → 停止自动探测 ---------------------- */

  console.log('\n[5] 程序发起（IP 探测结果变了）→ 保持原值');
  const programCall = app.settings.proposeFromProgram({
    value: {
      name: '上海',
      admin1: '上海市',
      latitude: 31.2304,
      longitude: 121.4737,
      source: 'auto',
      detectedAt: Date.now(),
    },
    reason: 'IP 探测显示你在上海',
  });
  const proposal3 = await waitForPending();
  check('程序提案的按钮是「保持南京 / 改用上海」', proposal3?.denyLabel === '保持南京' && proposal3?.approveLabel === '改用上海', `${proposal3?.denyLabel} / ${proposal3?.approveLabel}`);
  check('程序提案标记 origin=program', proposal3?.origin === 'program');
  const deny = await postJson('/api/settings/decide', { id: proposal3.id, decision: 'deny' });
  check('拒绝成功', deny.status === 200 && deny.data.ok === true);
  const programResult = await programCall;
  check('程序侧拿到"保持原值"', programResult.ok === false, String(programResult.error));
  const prefs3 = await getJson('/api/preferences');
  check(
    '拒绝后 source=manual 且记住 declinedCity',
    prefs3.location?.source === 'manual' && prefs3.location?.declinedCity === '上海',
    `${prefs3.location?.source} / ${prefs3.location?.declinedCity}`,
  );

  /* ---------------------- 6. 超时 = 拒绝（fail closed） ---------------------- */

  console.log('\n[6] 提案超时');
  const timeoutCall = app.settings.proposeFromProgram({
    value: {
      name: '杭州',
      admin1: '浙江省',
      latitude: 30.2741,
      longitude: 120.1551,
      source: 'auto',
      detectedAt: Date.now(),
    },
    reason: 'IP 探测显示你在杭州',
  });
  const proposal4 = await waitForPending();
  check('超时前有卡', Boolean(proposal4));
  await new Promise((r) => setTimeout(r, TTL_MS + 400));
  const timeoutResult = await timeoutCall;
  check('超时按拒绝处理', timeoutResult.ok === false && String(timeoutResult.error).includes('超时'), String(timeoutResult.error));
  check('超时后没有残留 pending', (await getJson('/api/settings/pending')).pending === null);
  const prefs4 = await getJson('/api/preferences');
  check(
    '超时不改 source（人只是不在，不是表态）',
    prefs4.location?.source === 'manual' && prefs4.location?.declinedCity === '上海',
    `${prefs4.location?.source} / ${prefs4.location?.declinedCity}`,
  );

  /* ---------------------- 6b. 模型提案超时：文案 ---------------------- */

  console.log('\n[6b] 模型提案超时：说“已取消”，不说“失败 / 拒绝”');
  const modelTimeout = app.settings.propose({
    key: 'location',
    value: {
      name: '苏州',
      admin1: '江苏省',
      latitude: 31.2989,
      longitude: 120.5853,
      source: 'model',
      detectedAt: Date.now(),
    },
    reason: '测试超时文案',
    tool: 'set_location',
  });
  const proposal5 = await waitForPending();
  check('超时前有卡（模型发起）', Boolean(proposal5));
  await new Promise((r) => setTimeout(r, TTL_MS + 400));
  const modelTimeoutResult = await modelTimeout;
  check(
    '模型侧标记为“人没同意”',
    modelTimeoutResult.ok === false && modelTimeoutResult.declined === true,
    String(modelTimeoutResult.declined),
  );
  const timeoutText = String(modelTimeoutResult.error ?? '');
  check('超时文案不含“失败 / 拒绝”', !/失败|拒绝/.test(timeoutText), timeoutText);
  check('超时文案让角色问一句还在不在', timeoutText.includes('还在不在'), timeoutText);

  /* ---------------------- 7. 首次静默定位 ---------------------- */

  console.log('\n[7] 首次静默定位（program / 无提案）');
  const toastBefore = toasts.length;
  const silent = await app.settings.applySilently({
    value: {
      name: '杭州',
      admin1: '浙江省',
      latitude: 30.2741,
      longitude: 120.1551,
      source: 'auto',
      detectedAt: Date.now(),
    },
    reason: 'IP 探测（startup）',
  });
  check('静默写入成功', silent.ok === true, JSON.stringify(silent.data));
  check('静默写入发了胶囊提示', toasts.length > toastBefore, (toasts.at(-1) as any)?.title);
  check('静默写入没有弹确认卡', (await getJson('/api/settings/pending')).pending === null);
  const audit3 = await getJson('/api/settings/audit');
  check('静默写入也进审计', audit3.records?.at(-1)?.origin === 'program' && audit3.records?.at(-1)?.decision === 'auto');

  /* ---------------------- 8. 回滚 ---------------------- */

  console.log('\n[8] 用审计记录回滚');
  const target = audit3.records.at(-1);
  const revert = await postJson('/api/settings/revert', { id: target.id });
  check('回滚成功', revert.status === 200 && revert.data.ok === true, JSON.stringify(revert.data));
  const prefs5 = await getJson('/api/preferences');
  check('驻地回到回滚前的值（南京）', prefs5.location?.name === '南京', prefs5.location?.name);
  const audit4 = await getJson('/api/settings/audit');
  check('回滚本身也记一条审计', audit4.records?.at(-1)?.decision === 'revert');
  // 同一条再回滚一次：不报错，但也不该再写一条审计（值已经等于目标，无事可做）
  const revertAgain = await postJson('/api/settings/revert', { id: target.id });
  check('重复回滚是幂等的（不再写审计）', revertAgain.status === 200, `HTTP ${revertAgain.status}`);
  check(
    '幂等回滚没有长出新记录',
    (await getJson('/api/settings/audit')).records?.length === audit4.records?.length,
  );

  /* ---------------------- 9. 三档：off 不注册 ---------------------- */

  console.log('\n[9] 档位 off');
  const setOff = await postJson('/api/preferences', { permissions: { settings: 'off' } });
  check('可以切到 off', setOff.status === 200 && setOff.data.preferences?.permissions?.settings === 'off');
  check(
    'off 档工具清单里没有 set_location',
    app.registry.toolSpecs().every((tool) => tool.name !== 'set_location'),
    app.registry.toolSpecs().map((t) => t.name).join(','),
  );
  const offCall = await app.registry.callTool('set_location', { city: '杭州', reason: 'x' });
  check('off 档直接调用也进不去', offCall.ok === false, String(offCall.error));
  const offPropose = await app.settings.propose({
    key: 'location',
    value: {
      name: '杭州',
      latitude: 30.2741,
      longitude: 120.1551,
      source: 'model',
      detectedAt: Date.now(),
    },
    reason: 'x',
  });
  check('服务层也拒绝（双保险）', offPropose.ok === false && String(offPropose.error).includes('关闭'), String(offPropose.error));

  console.log('\n[10] 档位 auto（直接写 + 可撤销胶囊）');
  await postJson('/api/preferences', { permissions: { settings: 'auto' } });
  const toastBeforeAuto = toasts.length;
  const autoCall = await app.registry.callTool('set_location', { city: '上海', reason: '提督说搬到上海了' });
  check('auto 档直接写成功', autoCall.ok === true, JSON.stringify(autoCall.data));
  check('没有弹确认卡', (await getJson('/api/settings/pending')).pending === null);
  const autoToast: any = toasts.slice(toastBeforeAuto).find((t: any) => t.action?.kind === 'undo');
  check('发了可撤销胶囊', Boolean(autoToast), autoToast?.title);
  const prefs6 = await getJson('/api/preferences');
  check('驻地已变成上海', prefs6.location?.name === '上海', prefs6.location?.name);
  const undo = await postJson('/api/settings/revert', { id: autoToast.action.id });
  check('胶囊撤销生效', undo.status === 200 && undo.data.ok === true);
  const prefs7 = await getJson('/api/preferences');
  check('撤销后回到南京', prefs7.location?.name === '南京', prefs7.location?.name);

  /* ---------------------- 11. /api/preferences 写不了驻地 ---------------------- */

  console.log('\n[11] /api/preferences 不是后门');
  const auditBeforeBackdoor = (await getJson('/api/settings/audit')).records?.length;
  const backdoor = await postJson('/api/preferences', {
    location: { name: '北京', latitude: 39.9, longitude: 116.4, source: 'manual', detectedAt: Date.now() },
  });
  check('接口调用本身不报错（只忽略该字段）', backdoor.status === 200);
  const prefs8 = await getJson('/api/preferences');
  check('驻地没有被这条路由改掉', prefs8.location?.name === '南京', prefs8.location?.name);
  check(
    '审计里没有多出来的记录',
    (await getJson('/api/settings/audit')).records?.length === auditBeforeBackdoor,
  );

  /* ---------------------- 12. 记忆设置不会抹掉驻地 ---------------------- */

  console.log('\n[12] 保存记忆设置不抹掉驻地');
  const saveMemory = await postJson('/api/preferences', {
    historyWindow: 40,
    memory: { enabled: true, idleMinutes: 30, recallTopK: 3, tokenBudget: 500 },
  });
  check('保存成功', saveMemory.status === 200);
  const prefs9 = await getJson('/api/preferences');
  check('驻地还在', prefs9.location?.name === '南京', prefs9.location?.name);
  check('记忆设置生效', prefs9.historyWindow === 40 && prefs9.memory.recallTopK === 3);

  const disk = JSON.parse(fs.readFileSync(path.join(TMP_ROOT, 'data', 'settings.json'), 'utf8'));
  check('磁盘上的 settings.json 也有 location', disk.location?.name === '南京', disk.location?.name);
  check('磁盘上 permissions 是独立小节', disk.permissions?.settings === 'auto', disk.permissions?.settings);

  /* ------------------ 13. 驻地探测：同名异地按坐标消歧 ------------------ */

  console.log('\n[13] 驻地探测：同名异地按坐标消歧（真实 bug 回归）');
  // 清掉驻地，让探测走"首次静默写入"那条分支
  await app.preferences.writeLocation(undefined);
  const refreshed = await app.locationProbe.refresh();
  const prefsProbe = await getJson('/api/preferences');
  check(
    '探测结果落在西安（陕西），不是广东那个同名村',
    prefsProbe.location?.name === '西安' && prefsProbe.location?.admin1 === '陕西',
    JSON.stringify(prefsProbe.location),
  );
  check(
    '用的是解析后的坐标（34.258 / 108.929）',
    Math.abs((prefsProbe.location?.latitude ?? 0) - 34.25833) < 0.001 &&
      Math.abs((prefsProbe.location?.longitude ?? 0) - 108.92861) < 0.001,
    `${prefsProbe.location?.latitude} / ${prefsProbe.location?.longitude}`,
  );
  check('refresh 返回成功', refreshed.ok === true, refreshed.message);
  check('探测写入算 auto 来源', prefsProbe.location?.source === 'auto', prefsProbe.location?.source);

  /* ---------------- 14. 换档时把还挂着的卡作废（§11 N10） ---------------- */

  console.log('\n[14] 换档作废旧卡');
  await postJson('/api/preferences', { permissions: { settings: 'ask' } });
  const staleCall = app.registry.callTool('set_location', { city: '上海', reason: '提督说他搬去上海了' });
  const staleCard = await waitForPending();
  check('先有一张待确认的卡', Boolean(staleCard), staleCard?.id);
  const switchedOff = await postJson('/api/preferences', { permissions: { settings: 'off' } });
  check('切到 off 成功', switchedOff.status === 200);
  const staleResult = await staleCall;
  check(
    '旧卡随之作废（不能再批准）',
    staleResult.ok === false && String(staleResult.error).includes('作废'),
    String(staleResult.error),
  );
  check('pending 已清空', (await getJson('/api/settings/pending')).pending === null);
  const approveStale = await postJson('/api/settings/decide', { id: staleCard.id, decision: 'approve' });
  check('再批准那张旧卡被拒', approveStale.status === 409, `HTTP ${approveStale.status}`);

  /* ---------------- 15. 设置面板手填驻地（不受三档约束） ---------------- */

  console.log('\n[15] 手填驻地');
  const setCity = await postJson('/api/location/set', { city: '南京' });
  check('off 档也能手填（权限只管模型）', setCity.status === 200 && setCity.data.ok === true, JSON.stringify(setCity.data.location));
  const prefsHand = await getJson('/api/preferences');
  check(
    '手填后 source=manual',
    prefsHand.location?.name === '南京' && prefsHand.location?.source === 'manual',
    `${prefsHand.location?.name} / ${prefsHand.location?.source}`,
  );
  const handAudit = (await getJson('/api/settings/audit')).records.at(-1);
  check(
    '手填记了 origin=user 的审计',
    handAudit?.origin === 'user' && handAudit?.after?.name === '南京',
    `${handAudit?.origin} / ${handAudit?.after?.name}`,
  );
  const badCity = await postJson('/api/location/set', { city: '不存在的地方' });
  check('解析不到就报错', badCity.status === 400 && String(badCity.data.error).includes('找不到'), JSON.stringify(badCity.data));
  const prefsAfterBad = await getJson('/api/preferences');
  check('失败没有改动驻地', prefsAfterBad.location?.name === '南京', prefsAfterBad.location?.name);

  /* ---------- 16. 驻地探测：同一地点不同写法不来回改（真实 bug 回归） ---------- */

  console.log('\n[16] 驻地探测：同坐标不同名不改名、不弹卡');
  // 摆回西安，探测时间设成"很久以前"，让 refresh 真的走完一整轮
  const staleDetectedAt = Date.now() - 3 * 24 * 60 * 60 * 1000;
  await app.preferences.writeLocation({
    name: '西安',
    admin1: '陕西',
    latitude: 34.25833,
    longitude: 108.92861,
    source: 'auto',
    detectedAt: staleDetectedAt,
  });
  const auditBeforeSame = (await getJson('/api/settings/audit')).records.length;
  // 解析失败 → resolve() 走回退出口，名字变成 IP 的「Xi’an」，坐标几乎相同
  geocodeEmpty.add('Xi’an');
  const samePlaceRefresh = await app.locationProbe.refresh();
  const prefsSame = await getJson('/api/preferences');
  check('同坐标不同名：不弹卡', (await getJson('/api/settings/pending')).pending === null);
  check('名字仍是中文「西安」', prefsSame.location?.name === '西安', prefsSame.location?.name);
  check(
    '坐标没被 IP 坐标覆盖',
    Math.abs((prefsSame.location?.latitude ?? 0) - 34.25833) < 0.001,
    String(prefsSame.location?.latitude),
  );
  check('探测时间被刷新（不会每 30 秒重探）', (prefsSame.location?.detectedAt ?? 0) > staleDetectedAt);
  check(
    'refresh 回「和现在的一样」',
    samePlaceRefresh.ok === true && samePlaceRefresh.message.includes('一样'),
    samePlaceRefresh.message,
  );
  check(
    '没多出审计记录（值根本没变）',
    (await getJson('/api/settings/audit')).records.length === auditBeforeSame,
  );

  /* ---------- 16b. 解析失败 + 千里之外：也不拿回退值改名 ---------- */

  console.log('\n[16b] 解析失败 + 千里之外：不改名');
  ipGuess = { city: '哈尔滨', region: 'Heilongjiang', latitude: 45.75, longitude: 126.65 };
  geocodeEmpty.add('哈尔滨');
  const farFallbackRefresh = await app.locationProbe.refresh();
  const prefsFar = await getJson('/api/preferences');
  check('不弹卡', (await getJson('/api/settings/pending')).pending === null);
  check('驻地还是西安', prefsFar.location?.name === '西安', prefsFar.location?.name);
  check(
    '坐标仍是解析值，不是 IP 值',
    Math.abs((prefsFar.location?.latitude ?? 0) - 34.25833) < 0.001,
    String(prefsFar.location?.latitude),
  );
  check(
    'refresh 回「和现在的一样」',
    farFallbackRefresh.ok === true && farFallbackRefresh.message.includes('一样'),
    farFallbackRefresh.message,
  );

  /* ---------- 17. 真搬家（约 59km，跨市）：仍然弹卡 ---------- */

  console.log('\n[17] 真搬家（59km）仍弹卡');
  ipGuess = { city: '渭南', region: 'Shaanxi', latitude: 34.4994, longitude: 109.5022 };
  const movedCall = app.locationProbe.refresh();
  const movedCard = await waitForPending();
  check('真搬家弹卡', Boolean(movedCard), movedCard?.id);
  check(
    '卡面 西安（陕西）→ 渭南（陕西省）',
    movedCard?.diff?.[0]?.from === '西安（陕西）',
    JSON.stringify(movedCard?.diff),
  );
  check(
    '卡面新值带省份全称',
    String(movedCard?.diff?.[0]?.to ?? '').startsWith('渭南'),
    String(movedCard?.diff?.[0]?.to),
  );
  check(
    '按钮是「保持西安 / 改用渭南」',
    movedCard?.denyLabel === '保持西安' && movedCard?.approveLabel === '改用渭南',
    `${movedCard?.denyLabel} / ${movedCard?.approveLabel}`,
  );
  const movedApprove = await postJson('/api/settings/decide', { id: movedCard.id, decision: 'approve' });
  check('批准成功', movedApprove.status === 200 && movedApprove.data.ok === true, JSON.stringify(movedApprove.data));
  const movedResult = await movedCall;
  check(
    'refresh 回「已更新为 渭南…」',
    movedResult.ok === true && movedResult.message.includes('渭南'),
    movedResult.message,
  );
  const prefsMoved = await getJson('/api/preferences');
  check(
    '驻地落到渭南（解析坐标）',
    prefsMoved.location?.name === '渭南' &&
      Math.abs((prefsMoved.location?.latitude ?? 0) - 34.4994) < 0.001,
    JSON.stringify(prefsMoved.location),
  );
  /* ---------- 18. UI 设置：连接能力 / app.ui / 不记审计 ---------- */

  console.log('\n[18] UI 设置：需要前端连接、web 拒绝窗口、app.ui 事件');
  await app.preferences.setPermissionTier('ask');
  app.settings.supersedePending();

  const noClient = (await app.registry.callTool('set_ui', {
    bubbleOpacity: 0.7,
    reason: '提督说气泡淡一点',
  })) as any;
  check('没有前端连接 → 拒绝', !noClient.ok && String(noClient.error).includes('前端连接'), String(noClient.error));

  const openSocket = async (hello: Record<string, unknown>): Promise<WebSocket> => {
    const socket = new WebSocket(`${BASE.replace('http', 'ws')}/ws`);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    socket.send(JSON.stringify({ type: 'hello', sessionId: 'main', ...hello }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    return socket;
  };

  const desktop = await openSocket({
    client: 'desktop',
    capabilities: { windowSize: true },
    ui: { windowSize: 'medium', bubbleOpacity: 1, artZoom: 100, artX: 0, artY: 0 },
  });

  const uiEvents: Array<Record<string, unknown>> = [];
  app.bus.on('app.ui', (event) => uiEvents.push(event as unknown as Record<string, unknown>));
  const auditBeforeUi = (await getJson('/api/settings/audit')).records.length;

  const uiCall = app.registry.callTool('set_ui', {
    bubbleOpacity: 0.7,
    artZoom: 150,
    reason: '提督说气泡淡一点、立绘放大一点',
  });
  const uiCard = await waitForPending();
  check('ask 档弹卡', Boolean(uiCard) && uiCard?.key === 'ui' && uiCard?.label === '窗口与立绘');
  check(
    '多行 diff：气泡 100% → 70%，立绘大小 100% → 150%',
    uiCard?.diff?.some((row: any) => row.label === '气泡' && row.from === '100%' && row.to === '70%') &&
      uiCard?.diff?.some((row: any) => row.label === '立绘大小' && row.from === '100%' && row.to === '150%'),
    JSON.stringify(uiCard?.diff),
  );
  check('UI 不提供撤销', uiCard?.revertible === false);
  check(
    '副作用说明只影响当前设备',
    (uiCard?.sideEffects ?? []).some((line) => line.includes('当前设备')),
  );
  const uiApprove = await postJson('/api/settings/decide', { id: uiCard!.id, decision: 'approve' });
  const uiResult: any = await uiCall;
  check('批准后应用', uiApprove.status === 200 && uiResult.ok === true, String(uiResult.error ?? ''));
  check(
    '发出 app.ui（气泡 + 立绘大小）',
    uiEvents.some((event) => event.bubbleOpacity === 0.7 && event.artZoom === 150),
    JSON.stringify(uiEvents.at(-1)),
  );
  check(
    'UI 不记服务端审计',
    (await getJson('/api/settings/audit')).records.length === auditBeforeUi,
  );

  const windowCall = app.registry.callTool('set_ui', { windowSize: 'large', reason: '提督说窗口大一点' });
  const windowCard = await waitForPending();
  check(
    '窗口 diff 中 → 大',
    windowCard?.diff?.some((row: any) => row.label === '窗口' && row.from === '中' && row.to === '大'),
    JSON.stringify(windowCard?.diff),
  );
  await postJson('/api/settings/decide', { id: windowCard!.id, decision: 'approve' });
  await windowCall;
  check('窗口已发出 app.ui', uiEvents.some((event) => event.windowSize === 'large'));

  /* ---------- 19. 模型只改大小：事件不能带旧的 artY ---------- */

  console.log('\n[19] 模型只改立绘大小：app.ui 只带 artZoom，联动交给前端');
  const zoomOnlyCall = app.registry.callTool('set_ui', { artZoom: 160, reason: '提督说靠近一点' });
  const zoomOnlyCard = await waitForPending();
  check(
    '只改大小时确认卡只有「立绘大小」一行',
    zoomOnlyCard?.diff?.length === 1 && zoomOnlyCard?.diff?.[0]?.label === '立绘大小',
    JSON.stringify(zoomOnlyCard?.diff),
  );
  const uiEventsBefore = uiEvents.length;
  await postJson('/api/settings/decide', { id: zoomOnlyCard!.id, decision: 'approve' });
  const zoomOnlyResult: any = await zoomOnlyCall;
  check('只改大小成功', zoomOnlyResult.ok === true, String(zoomOnlyResult.error ?? ''));
  const zoomOnlyEvent = uiEvents.slice(uiEventsBefore).at(-1) as any;
  check(
    'app.ui 只带 artZoom、不带旧 artY',
    zoomOnlyEvent?.artZoom === 160 && zoomOnlyEvent?.artY === undefined,
    JSON.stringify(zoomOnlyEvent),
  );

  /* ---------- 20. 通用域拒绝文案：教模型收尾 ---------- */

  console.log('\n[20] 模型发起的 UI 提案被拒：不报错、教怎么收尾');
  const denyUiCall = app.registry.callTool('set_ui', { bubbleOpacity: 0.6, reason: '提督说气泡淡一点' });
  const denyUiCard = await waitForPending();
  check('拒绝前弹卡', Boolean(denyUiCard));
  await postJson('/api/settings/decide', { id: denyUiCard!.id, decision: 'deny' });
  const denyUiResult: any = await denyUiCall;
  const denyUiText = String(denyUiResult.error ?? '');
  check(
    '被拒标记为“人没同意”',
    denyUiResult.ok === false && denyUiResult.declined === true,
    String(denyUiResult.declined),
  );
  check('拒绝文案不带“失败 / 没调成”', !/失败|没调成|改不了|出错了/.test(denyUiText), denyUiText);
  check(
    '拒绝文案教模型自然收尾',
    denyUiText.includes('不是系统出错') && denyUiText.includes('收住'),
    denyUiText,
  );

  desktop.close();
  await new Promise((resolve) => setTimeout(resolve, 80));

  const web = await openSocket({ client: 'web', capabilities: { windowSize: false }, ui: { bubbleOpacity: 0.7 } });
  const webWindow = (await app.registry.callTool('set_ui', {
    windowSize: 'small',
    reason: '提督说窗口小一点',
  })) as any;
  check(
    'web 请求窗口大小被拒',
    !webWindow.ok && String(webWindow.error).includes('只在桌宠里'),
    String(webWindow.error),
  );
  check('被拒时不弹卡', (await getJson('/api/settings/pending')).pending === null);

  await app.preferences.setPermissionTier('auto');
  const toastBeforeUi = toasts.length;
  const autoUi: any = await app.registry.callTool('set_ui', {
    bubbleOpacity: 0.5,
    reason: '提督说气泡再淡一点',
  });
  check('auto 档直接应用', autoUi.ok === true);
  check('auto 档发胶囊', toasts.slice(toastBeforeUi).some((event: any) => String(event.title).includes('气泡')));
  check('auto 不弹卡', (await getJson('/api/settings/pending')).pending === null);

  web.close();
} finally {
  await app.server.close();
  globalThis.fetch = realFetch;
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
}

console.log(`\n=== 结果：${failures === 0 ? '全部通过 🎉' : `${failures} 项失败`} ===\n`);
process.exit(failures === 0 ? 0 : 1);
