/**
 * 远征模块（一期）专项测试。
 *
 * 用法：npx tsx scripts/expedition-test.ts
 *
 * 三条纪律（沿用 settings-test 的做法）：
 *  1. **绝不碰真实 data/**：每个用例都跑在自己的系统临时目录里，跑完删掉；
 *  2. **绝不联网**：provider 固定 mock，驻地探测关掉；
 *  3. **不碰真实记忆**：临时根目录下没有 models/，记忆模块也不在启动清单里。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootApp, type BootedApp } from '@secretaryship/preset';
import type { RPModule } from '@secretaryship/shared';
import { JsonFileStorage, SimpleEventBus, createLogger } from '@secretaryship/core';
import {
  createExpeditionModule,
  describeReminderRhythm,
  describeStaleGapBand,
  isQuietNow,
  nextDueDelay,
  reminderRhythmHint,
} from '../packages/modules/expedition/src/index';
import { humanDuration, resolveEndsAt } from '../packages/modules/expedition/src/time';
import {
  findTeam,
  nextSixAm,
  normalizeState,
  parseFleetSpec,
  reminderMode,
  type ExpeditionState,
} from '../packages/modules/expedition/src/state';

let failures = 0;
const roots: string[] = [];
/* 随机基端口：上一次跑挂掉的进程可能还占着固定端口，换个窗口能少一半 EADDRINUSE */
let portSeed = 8100 + Math.floor(Math.random() * 500);

function check(name: string, ok: boolean, extra = ''): void {
  if (ok) {
    console.log('  ✅ ' + name + (extra ? ' — ' + extra : ''));
  } else {
    failures += 1;
    console.log('  ❌ ' + name + (extra ? ' — ' + extra : ''));
  }
}

async function withApp(fn: (app: BootedApp, root: string) => Promise<void>, root?: string): Promise<void> {
  const dir = root ?? path.join(os.tmpdir(), 'secretaryship-exp-' + process.pid + '-' + roots.length);
  if (!root) roots.push(dir);
  let app: BootedApp | undefined;
  let lastError: unknown;
  // 上一次崩掉的进程可能还占着端口：换一个重试，别让一次 EADDRINUSE 把整套测试带停
  for (let attempt = 0; attempt < 6 && !app; attempt += 1) {
    try {
      app = await bootApp({
        rootDir: dir,
        port: portSeed++,
        provider: 'mock',
        modules: ['expedition'],
        probeLocation: false,
      });
    } catch (err) {
      lastError = err;
      const message = err instanceof Error ? err.message : String(err);
      if (!/EADDRINUSE|already in use/i.test(message)) throw err;
    }
  }
  if (!app) throw new Error('连续 6 次都没抢到端口：' + String(lastError));
  try {
    await fn(app, dir);
  } finally {
    await app.server.close();
  }
}

function stateFile(root: string): string {
  return path.join(root, 'data', 'expedition.json');
}

function readState(root: string): ExpeditionState {
  return JSON.parse(fs.readFileSync(stateFile(root), 'utf8')) as ExpeditionState;
}

function writeState(root: string, state: ExpeditionState): void {
  fs.writeFileSync(stateFile(root), JSON.stringify(state, null, 2), 'utf8');
}

function module(app: BootedApp): RPModule {
  const found = app.registry.get('expedition');
  if (!found) throw new Error('没有注册远征模块');
  return found;
}

function collectNotifies(app: BootedApp): Array<Record<string, unknown>> {
  const notes: Array<Record<string, unknown>> = [];
  app.bus.on('module.notify', (event) => {
    if (event.moduleId === 'expedition') notes.push(event as unknown as Record<string, unknown>);
  });
  return notes;
}

function collectToasts(app: BootedApp): Array<Record<string, unknown>> {
  const toasts: Array<Record<string, unknown>> = [];
  app.bus.on('app.toast', (event) => toasts.push(event as unknown as Record<string, unknown>));
  return toasts;
}

interface SpySpeak {
  calls: Array<{ instruction: string; personaId?: string }>;
  restore(): void;
}

function spySpeak(
  app: BootedApp,
  reply: () => { ok: boolean; reason?: string } = () => ({ ok: true }),
  text: () => string = () => '舰队回来了',
): SpySpeak {
  const calls: Array<{ instruction: string; personaId?: string }> = [];
  const original = (app.orchestrator as any).speak as (req: unknown) => Promise<unknown>;
  (app.orchestrator as any).speak = async (req: { instruction: string; personaId?: string }) => {
    calls.push({ instruction: req.instruction, personaId: req.personaId });
    const outcome = reply();
    return outcome.ok
      ? { ok: true, text: text(), personaId: 'test' }
      : { ok: false, reason: outcome.reason ?? 'busy', personaId: 'test' };
  };
  return {
    calls,
    restore() {
      (app.orchestrator as any).speak = original;
    },
  };
}

function startTool(app: BootedApp, args: Record<string, unknown>): Promise<any> {
  return app.registry.callTool('start_expedition', args) as Promise<any>;
}

/* ==================== A. 纯函数（不启动后端） ==================== */

console.log('\n[A] 时间换算与免打扰窗口');

const NOW = new Date(2026, 10, 15, 17, 0, 0, 0).getTime();

{
  const resolved = resolveEndsAt('22:30', NOW);
  check(
    'endsAt 认「22:30」',
    resolved.ok && resolved.endsAt === new Date(2026, 10, 15, 22, 30).getTime() && !resolved.tomorrow,
  );
}
{
  const resolved = resolveEndsAt('22:30:15', NOW);
  check(
    'endsAt 认「22:30:15」',
    resolved.ok && resolved.endsAt === new Date(2026, 10, 15, 22, 30, 15).getTime(),
  );
}
{
  const resolved = resolveEndsAt('2026-12-01 08:00', NOW);
  check(
    'endsAt 认「2026-12-01 08:00」',
    resolved.ok && resolved.endsAt === new Date(2026, 11, 1, 8, 0).getTime(),
  );
}
{
  const resolved = resolveEndsAt('2026-12-01T08:00:00+08:00', NOW);
  check('endsAt 认 ISO（带时区）', resolved.ok && resolved.endsAt === new Date(2026, 11, 1, 8, 0).getTime());
}
{
  const resolved = resolveEndsAt('09:00', NOW);
  check('已过的时刻顺延到明天', resolved.ok && resolved.tomorrow === true);
}
{
  const resolved = resolveEndsAt('17:00:30', NOW);
  check('不到 1 分钟的时刻也顺延到明天', resolved.ok && resolved.tomorrow === true);
}
{
  const resolved = resolveEndsAt('2026-02-31 08:00', NOW);
  check('不存在的日期直接拒绝', !resolved.ok);
}
{
  check('humanDuration(2 小时)', humanDuration(7_200_000) === '2 小时');
  check('humanDuration(4 小时 20 分 15 秒)', humanDuration(15_615_000) === '4 小时 20 分 15 秒');
}
{
  const run = { endsAt: NOW + 1500, notifiedAt: undefined } as any;
  check('精确定时器算出的等待是 1500ms', nextDueDelay([run], NOW) === 1500);
  check('没有未提醒的记录时不挂定时器', nextDueDelay([{ endsAt: NOW + 1000, notifiedAt: 1 } as any], NOW) === undefined);
}
{
  const night = new Date(2026, 10, 15, 23, 30).getTime();
  const morning = new Date(2026, 10, 15, 2, 0).getTime();
  const noon = new Date(2026, 10, 15, 12, 0).getTime();
  const quiet = { enabled: true, start: '23:00', end: '07:00', awakeMinutes: 10 };
  check('跨零点窗口：23:30 在段内', isQuietNow(quiet, night));
  check('跨零点窗口：02:00 在段内', isQuietNow(quiet, morning));
  check('跨零点窗口：12:00 不在段内', !isQuietNow(quiet, noon));
  check('关闭时不生效', !isQuietNow({ ...quiet, enabled: false }, night));
  check('起止相同视为不生效', !isQuietNow({ ...quiet, start: '07:00', end: '07:00' }, morning));
}

/* ==================== B. 首次启动与工具 ==================== */

console.log('\n[B] 首启默认值 / 工具注册 / 落盘位置');

await withApp(async (app, root) => {
  const state = readState(root);
  check(
    '首启生成 4 支队伍（5–8，名字第N舰队）',
    state.teams.length === 4 &&
      state.teams.map((team) => team.number).join(',') === '5,6,7,8' &&
      state.teams.every((team) => team.name === '第' + team.number + '舰队'),
  );
  check('首启 remindMissed 默认关', state.settings.remindMissed === false);
  check(
    '首启免打扰默认关、阈值 10 分钟',
    state.settings.quietHours.enabled === false && state.settings.quietHours.awakeMinutes === 10,
  );

  const tools = (module(app).tools ?? []).map((tool) => tool.name).sort();
  check(
    '工具清单含 start/list/stop',
    tools.includes('start_expedition') && tools.includes('list_expeditions') && tools.includes('stop_expedition'),
    tools.join(','),
  );
  check('数据写在临时根目录', stateFile(root).startsWith(root) && !stateFile(root).startsWith(process.cwd()));
});

/* ==================== C. start_expedition ==================== */

console.log('\n[C] 记录远征');

await withApp(async (app, root) => {
  const before = Date.now();
  const result = await startTool(app, { team: '第5舰队', durationSeconds: 7200 });
  const state = readState(root);
  const run = state.runs[0];
  check('durationSeconds:7200 → 返回「2 小时」', result.ok && String(result.data['剩余']).includes('2 小时'));
  check(
    '落盘 endsAt = now + 2 小时（容差 2 秒）',
    Boolean(run) && Math.abs(run.endsAt - (before + 7_200_000)) <= 2000,
  );

  const precise = await startTool(app, { team: '第6舰队', durationSeconds: 15615, chapter: '3-4' });
  check('durationSeconds:15615 → 返回「4 小时 20 分 15 秒」', precise.ok && String(precise.data['剩余']) === '4 小时 20 分 15 秒');
  check('章节被记下', readState(root).runs.some((item) => item.chapter === '3-4'));

  const both = await startTool(app, { team: '第5舰队', durationSeconds: 600, endsAt: '22:30' });
  check(
    '同时给时长和时刻 → 报错',
    !both.ok && String(both.error).includes('只能填一个'),
  );
  const neither = await startTool(app, { team: '第5舰队' });
  check('两个都不给 → 报错', !neither.ok && String(neither.error).includes('只能填一个'));

  const tooFar = await startTool(app, { team: '第5舰队', endsAt: '2030-01-01 08:00' });
  check('超过 48 小时 → 报错', !tooFar.ok && String(tooFar.error).includes('48 小时'));

  const unknown = await startTool(app, { team: 9, durationSeconds: 600 });
  check('未知队伍 → 报错并列出可选项', !unknown.ok && String(unknown.error).includes('没有找到「9」'));

  const before2 = Date.now();
  const tomorrow = await startTool(app, { team: '第7舰队', endsAt: '03:00' });
  check(
    '半夜三点的时刻顺延到明天并说明',
    tomorrow.ok && String(tomorrow.data['备注'] ?? '').includes('明天') && readState(root).runs.some((item) => item.teamId === 'team_7' && item.endsAt > before2),
  );
});

/* ==================== D. 覆盖 / 查看 / 取消 ==================== */

console.log('\n[D] 改期 / 列表 / 取消');

await withApp(async (app, root) => {
  const first = await startTool(app, { team: '第5舰队', durationSeconds: 7200 });
  const second = await startTool(app, { team: '第5舰队', durationSeconds: 3600 });
  check('同队再记 → 覆盖:true', first.ok && second.ok && second.data['覆盖'] === true);
  const runs = readState(root).runs.filter((run) => run.teamId === 'team_5');
  check('覆盖后同队只剩 1 条', runs.length === 1);

  const listed = (await app.registry.callTool('list_expeditions', {})) as any;
  check('列表里有这支队', listed.ok && listed.data['总数'] === 1);

  const stopped = (await app.registry.callTool('stop_expedition', { team: '第5舰队' })) as any;
  check('按名字取消成功', stopped.ok && stopped.data['已取消'] === 1);
  const empty = (await app.registry.callTool('list_expeditions', {})) as any;
  check('取消后列表为空', empty.ok && empty.data['总数'] === 0);
  const again = (await app.registry.callTool('stop_expedition', { team: '第5舰队' })) as any;
  check('再取消一次 → 没找到', !again.ok && String(again.error).includes('没有进行中'));

  await startTool(app, { team: '第6舰队', durationSeconds: 600 });
  await startTool(app, { team: '第7舰队', durationSeconds: 600 });
  const all = (await app.registry.callTool('stop_expedition', { all: true })) as any;
  check('all:true 清空', all.ok && all.data['已取消'] === 2 && readState(root).runs.length === 0);
  const missing = (await app.registry.callTool('stop_expedition', {})) as any;
  check('team 与 all 都不给 → 报错', !missing.ok && String(missing.error).includes('all=true'));
});

/* ==================== E. 队伍校验（HTTP） ==================== */

console.log('\n[E] 队伍配置校验');

await withApp(async (app, root) => {
  const base = apiBase(app);
  const current = (await (await fetch(base + '/api/expedition/teams')).json()) as any;

  const duplicate = await fetch(base + '/api/expedition/teams', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ teams: [{ number: 5, name: '甲' }, { number: 5, name: '乙' }] }),
  });
  check('重复编号 → 400', duplicate.status === 400);

  const blank = await fetch(base + '/api/expedition/teams', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ teams: [{ number: 5, name: '  ' }] }),
  });
  check('空名称 → 400', blank.status === 400);

  const none = await fetch(base + '/api/expedition/teams', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ teams: [] }),
  });
  check('删到一支不剩 → 400', none.status === 400);

  await startTool(app, { team: '第6舰队', durationSeconds: 7200 });
  const deleteRunning = await fetch(base + '/api/expedition/teams', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ teams: current.teams.filter((team: any) => team.number !== 6) }),
  });
  check('删有进行中远征的队伍 → 400', deleteRunning.status === 400);

  const tooMany = await fetch(base + '/api/expedition/teams', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      teams: [...current.teams, { number: 9, name: '多出来的' }],
    }),
  });
  const tooManyBody = (await tooMany.json()) as any;
  check('超过 4 支 → 400', tooMany.status === 400 && String(tooManyBody.error).includes('最多'));

  const badNumber = await fetch(base + '/api/expedition/teams', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ teams: [{ number: 9, name: '第九舰队' }] }),
  });
  const badNumberBody = (await badNumber.json()) as any;
  check(
    '编号不在 5–8 → 400（和游戏锁死）',
    badNumber.status === 400 && String(badNumberBody.error).includes('5、6、7、8'),
  );

  const statusBody = (await (await fetch(base + '/api/expedition/status')).json()) as any;
  check(
    '状态接口按队伍给出结束时刻',
    Array.isArray(statusBody.runs) &&
      statusBody.runs.some((run: any) => run.teamId === 'team_6' && typeof run.endsAt === 'number'),
  );

  const rename = current.teams.map((team: any) => (team.number === 5 ? { ...team, name: '一队' } : team));
  const saved = (await (
    await fetch(base + '/api/expedition/teams', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ teams: rename, remindMissed: true }),
    })
  ).json()) as any;
  check('改名与开关能存下', saved.ok && saved.teams.some((team: any) => team.name === '一队') && saved.remindMissed === true);
});

/* ==================== O. 队伍解析（编号优先 / 重名拦截） ==================== */

console.log('\n[O] 「第5舰队」「5队」与自定义名字');

{
  check('解析「第5舰队」', parseFleetSpec('第5舰队') === 5);
  check('解析「5队」', parseFleetSpec('5队') === 5);
  check('纯数字「5」不当编号（数数/开玩笑不该被当成舰队）', parseFleetSpec('5') === undefined);
  check('「第5」不认（容易误解）', parseFleetSpec('第5') === undefined);
  check('「第六舰队」不认', parseFleetSpec('第六舰队') === undefined);
  check('自定义名不当编号', parseFleetSpec('钓鱼大队') === undefined);

  const state = {
    version: 1,
    updatedAt: 0,
    teams: [
      { id: 'team_5', number: 5, name: '钓鱼大队' },
      { id: 'team_6', number: 6, name: '第6舰队' },
      { id: 'team_7', number: 7, name: '第7舰队' },
      { id: 'team_8', number: 8, name: '第8舰队' },
    ],
    runs: [],
    settings: { remindMissed: false, quietHours: { enabled: false, start: '23:00', end: '07:00', awakeMinutes: 10 } },
  } as ExpeditionState;

  check('改了名的 5 号仍能被「第5舰队」找到', findTeam(state, '第5舰队')?.number === 5);
  check('「5队」也能找到 5 号', findTeam(state, '5队')?.number === 5);
  check('自定义名可以按名字找到', findTeam(state, '钓鱼大队')?.number === 5);
  check('「第6舰队」只指 6 号，不会被同名骗走', findTeam(state, '第6舰队')?.number === 6);
}

{
  const baseTeams = [
    { id: 'team_5', number: 5, name: '钓鱼大队' },
    { id: 'team_6', number: 6, name: '钓鱼大队' },
    { id: 'team_7', number: 7, name: '第7舰队' },
    { id: 'team_8', number: 8, name: '第8舰队' },
  ];
  const settings = { remindMissed: false, quietHours: { enabled: false, start: '23:00', end: '07:00', awakeMinutes: 10 } };

  const dupHealed = normalizeState({ version: 1, updatedAt: 0, teams: baseTeams, runs: [], settings });
  check(
    '读入时把重名改回默认名',
    dupHealed.teams.find((team) => team.number === 6)?.name === '第6舰队',
    String(dupHealed.teams.find((team) => team.number === 6)?.name),
  );

  const fakeHealed = normalizeState({
    version: 1,
    updatedAt: 0,
    teams: baseTeams.map((team) => (team.number === 5 ? { ...team, name: '第6舰队' } : team)),
    runs: [],
    settings,
  });
  check(
    '读入时把「撞了别的编号」的名字改回默认名',
    fakeHealed.teams.find((team) => team.number === 5)?.name === '第5舰队',
    String(fakeHealed.teams.find((team) => team.number === 5)?.name),
  );
}

await withApp(async (app) => {
  const base = apiBase(app);
  const current = (await (await fetch(base + '/api/expedition/teams')).json()) as any;
  const post = async (teams: unknown): Promise<{ status: number; error?: string }> => {
    const res = await fetch(base + '/api/expedition/teams', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ teams }),
    });
    const data = (await res.json()) as any;
    return { status: res.status, error: data.error };
  };

  const renamed = current.teams.map((team: any) => (team.number === 5 ? { ...team, name: '钓鱼大队' } : team));
  check('自定义名字可以保存', (await post(renamed)).status === 200);

  const duplicate = renamed.map((team: any) => (team.number === 6 ? { ...team, name: '钓鱼大队' } : team));
  const dupResult = await post(duplicate);
  check('重名被拦下（否则按名字找会随机命中）', dupResult.status === 400 && String(dupResult.error).includes('已经被'));

  const fake = renamed.map((team: any) => (team.number === 5 ? { ...team, name: '第6舰队' } : team));
  const fakeResult = await post(fake);
  check(
    '5 号叫「第6舰队」被拦下（会被编号优先盖住）',
    fakeResult.status === 400 && String(fakeResult.error).includes('会被当成'),
  );

  const byDefault = await startTool(app, { team: '第5舰队', durationSeconds: 600 });
  check('改完名后「第5舰队」仍指 5 号', byDefault.ok && byDefault.data['编号'] === 5);
  const byShort = await startTool(app, { team: '5队', durationSeconds: 600 });
  check('「5队」也指 5 号', byShort.ok && byShort.data['编号'] === 5);
  const byName = await startTool(app, { team: '钓鱼大队', durationSeconds: 600 });
  check('自定义名也能用', byName.ok && byName.data['编号'] === 5);
  const bySix = await startTool(app, { team: '第6舰队', durationSeconds: 600 });
  check('「第6舰队」记到 6 号，不会误记到 5 号', bySix.ok && bySix.data['编号'] === 6);

  const bare = await startTool(app, { team: '5', durationSeconds: 600 });
  check(
    '只发一个「5」被拒绝，并提示怎么写',
    !bare.ok && String(bare.error).includes('单个数字不算舰队号'),
    String(bare.error ?? ''),
  );
});

/* ==================== F. 到点提醒 ==================== */

console.log('\n[F] 到点提醒：一次、合并、不重复');

await withApp(async (app, root) => {
  const notes = collectNotifies(app);
  const spy = spySpeak(app);
  await startTool(app, { team: '第5舰队', durationSeconds: 60 });
  const endsAt = readState(root).runs[0]!.endsAt;

  await module(app).onTick!(new Date(endsAt + 1000));
  check('到点恰好 1 条通知', notes.length === 1, String(notes[0]?.body ?? ''));
  check('到点恰好 1 次开口', spy.calls.length === 1);
  {
    const said = spy.calls[0]?.instruction ?? '';
    // 注意：基础指令里现在故意出现「到点」「收取」——那是「别用这两个词」的否定句，
    // 所以断言改成「不再要求去收取」，而不是「不含这两个字」。
    check(
      '开口指令不再要求「去收取」',
      !said.includes('请用一句话提醒提督') && said.includes('别用「到点」「收取」'),
      said,
    );
  }
  const after = readState(root).runs[0]!;
  check('先落 notifiedAt 再提醒', after.notifiedAt !== undefined);
  check('开口成功后记 spokenAt', after.spokenAt !== undefined);

  await module(app).onTick!(new Date(endsAt + 2000));
  check('再扫一次不重复通知', notes.length === 1);
  check('再扫一次不重复开口', spy.calls.length === 1);
  spy.restore();
});

await withApp(async (app, root) => {
  const notes = collectNotifies(app);
  const spy = spySpeak(app);
  await startTool(app, { team: '第5舰队', durationSeconds: 120, chapter: '9-1' });
  await startTool(app, { team: '第6舰队', durationSeconds: 120, chapter: '9-3' });
  const latest = Math.max(...readState(root).runs.map((run) => run.endsAt));
  await module(app).onTick!(new Date(latest + 1000));
  check('两队同刻 → 仍然只有 1 条通知', notes.length === 1);
  const body = String(notes[0]?.body ?? '');
  check('通知正文含两队名字', body.includes('第5舰队') && body.includes('第6舰队'));
  check('两队同刻 → 只开口 1 次', spy.calls.length === 1);
  spy.restore();
});

/* ==================== G. 开口撞 busy 的退避 ==================== */

console.log('\n[G] 开口失败退避（最多 3 次）');

await withApp(async (app, root) => {
  const notes = collectNotifies(app);
  const spy = spySpeak(app, () => ({ ok: false, reason: 'busy' }));
  await startTool(app, { team: '第5舰队', durationSeconds: 60 });
  const endsAt = readState(root).runs[0]!.endsAt;

  for (let i = 0; i < 5; i += 1) {
    await module(app).onTick!(new Date(endsAt + 1000 + i));
  }
  check('busy 时最多试 3 次', spy.calls.length === 3, '实际 ' + spy.calls.length);
  check('胶囊不受开口失败影响', notes.length === 1);
  check('没说出来就不记 spokenAt', readState(root).runs[0]!.spokenAt === undefined);
  spy.restore();
});

/* ==================== H. 真实开口的落盘规则 ==================== */

console.log('\n[H] 开口只写助手回复，不进记忆');

await withApp(async (app, root) => {
  const personaId = app.personas.activeId() || 'default';
  const sessionPath = path.join(root, 'data', 'sessions', personaId + '__main.json');
  const pendingPath = path.join(root, 'models', personaId, 'memory', '.pending.jsonl');
  const pendingBefore = fs.existsSync(pendingPath) ? fs.readFileSync(pendingPath, 'utf8') : '';

  await startTool(app, { team: '第5舰队', durationSeconds: 60 });
  const endsAt = readState(root).runs[0]!.endsAt;
  await module(app).onTick!(new Date(endsAt + 1000));

  const session = JSON.parse(fs.readFileSync(sessionPath, 'utf8')) as { messages: Array<{ role: string; content: string }> };
  const roles = session.messages.map((message) => message.role);
  check('会话里只有助手消息（没有提督没说过的话）', roles.every((role) => role === 'assistant'), roles.join(','));
  check(
    '落盘内容里没有系统指令原文',
    session.messages.every((message) => !message.content.includes('【系统提醒')),
  );
  check('提醒轮不写记忆缓冲', (fs.existsSync(pendingPath) ? fs.readFileSync(pendingPath, 'utf8') : '') === pendingBefore);
});

/* ==================== N. 人格口吻（reminderVoice） ==================== */

console.log('\n[N] 人格的提醒口吻');

const voiceRoot = path.join(os.tmpdir(), 'secretaryship-exp-voice-' + process.pid);
roots.push(voiceRoot);
fs.mkdirSync(path.join(voiceRoot, 'models', 'tester'), { recursive: true });
fs.writeFileSync(
  path.join(voiceRoot, 'models', 'tester', 'persona.json'),
  JSON.stringify(
    {
      id: 'tester',
      name: '测试角色',
      defaultEmotion: 'smile',
      reminderVoice: '轻声提醒就好，别像播报。',
      emotions: {},
    },
    null,
    2,
  ),
  'utf8',
);
fs.writeFileSync(path.join(voiceRoot, 'models', 'tester', 'persona.md'), '你是测试角色。\n', 'utf8');

await withApp(async (app, root) => {
  const spy = spySpeak(app);
  await startTool(app, { team: '第5舰队', durationSeconds: 60 });
  const endsAt = readState(root).runs[0]!.endsAt;
  await module(app).onTick!(new Date(endsAt + 1000));
  const said = spy.calls[0]?.instruction ?? '';
  check('指令里带上了人格口吻', said.includes('口吻：') && said.includes('别像播报'));
  check('最后一行再强调必须说到舰队', said.includes('必须说到：第5舰队') && said.includes('不能代替'));
  check('由写着口吻的那个人来说', spy.calls[0]?.personaId === 'tester', String(spy.calls[0]?.personaId));
  spy.restore();
}, voiceRoot);

await withApp(async (app, root) => {
  const spy = spySpeak(app);
  await startTool(app, { team: '第5舰队', durationSeconds: 60 });
  const endsAt = readState(root).runs[0]!.endsAt;
  await module(app).onTick!(new Date(endsAt + 1000));
  check('没配口吻的角色不会被凭空加限制', !(spy.calls[0]?.instruction ?? '').includes('口吻：'));
  check('没配口吻也会强调必须说到舰队', (spy.calls[0]?.instruction ?? '').includes('必须说到：第5舰队'));
  spy.restore();
});

/* ==================== N2. 第一句没提舰队 → 自动补一句 ==================== */

console.log('\n[N2] 提醒没提到舰队时的补说');

await withApp(async (app, root) => {
  let round = 0;
  const spy = spySpeak(
    app,
    () => ({ ok: true }),
    () => (round++ === 0 ? '长官，您吃饭没？' : '第5舰队回来了。'),
  );
  await startTool(app, { team: '第5舰队', durationSeconds: 60 });
  const endsAt = readState(root).runs[0]!.endsAt;
  await module(app).onTick!(new Date(endsAt + 1000));
  check('第一句没提舰队时会补说一次', spy.calls.length === 2, String(spy.calls.length));
  check(
    '补说指令点名了舰队和「补一句」',
    (spy.calls[1]?.instruction ?? '').includes('第5舰队') &&
      (spy.calls[1]?.instruction ?? '').includes('补一句'),
  );
  spy.restore();
});

/* ==================== I. 提示词块 ==================== */

console.log('\n[I] 提示词块：只在临近回港时注入');

await withApp(async (app, root) => {
  const mod = module(app);
  const emptyBlock = await mod.buildPromptBlock!({ personaId: 'x', userText: '', recent: [], now: new Date() });
  check('没有进行中 → null', emptyBlock === null);

  await startTool(app, { team: '第5舰队', durationSeconds: 7200, chapter: '9-1' });
  await startTool(app, { team: '第6舰队', durationSeconds: 9000 });
  const farBlock = await mod.buildPromptBlock!({ personaId: 'x', userText: '', recent: [], now: new Date() });
  check('离回港还早 → 不注入', farBlock === null, String(farBlock ?? ''));

  await startTool(app, { team: '第7舰队', durationSeconds: 120 });
  const block = await mod.buildPromptBlock!({ personaId: 'x', userText: '', recent: [], now: new Date() });
  const text = String(block ?? '');
  check('临近回港 → 含队伍名与时刻', text.includes('第7舰队') && /\d{2}:\d{2}/.test(text), text);
  check('不夹带离得远的舰队', !text.includes('第5舰队'), text);
  check('提示词块不出现倒计时', !text.includes('剩'));
});

/* ==================== J. 重启不重复提醒 ==================== */

console.log('\n[J] 重启后不重复提醒');

const restartRoot = path.join(os.tmpdir(), 'secretaryship-exp-restart-' + process.pid);
roots.push(restartRoot);
let restartEndsAt = 0;
await withApp(async (app, root) => {
  const notes = collectNotifies(app);
  const spy = spySpeak(app);
  await startTool(app, { team: '第5舰队', durationSeconds: 60 });
  restartEndsAt = readState(root).runs[0]!.endsAt;
  await module(app).onTick!(new Date(restartEndsAt + 1000));
  check('首次到点提醒 1 次', notes.length === 1 && spy.calls.length === 1);
  spy.restore();
}, restartRoot);

await withApp(async (app) => {
  const notes = collectNotifies(app);
  const spy = spySpeak(app);
  await module(app).onTick!(new Date(restartEndsAt + 5000));
  check('重启后同一批不再提醒', notes.length === 0 && spy.calls.length === 0);
  spy.restore();
}, restartRoot);

/* ==================== K. 关机补提醒 ==================== */

console.log('\n[K] 关机期间到点：默认静默、开启后补一次');

const missedRoot = path.join(os.tmpdir(), 'secretaryship-exp-missed-' + process.pid);
roots.push(missedRoot);

// 先把一条"半小时前就该到点"的记录写进文件（模拟关机期间到点；宽限期是 10 分钟）
fs.mkdirSync(path.join(missedRoot, 'data'), { recursive: true });
{
  const now = Date.now();
  const state: ExpeditionState = {
    version: 1,
    updatedAt: now,
    teams: [
      { id: 'team_5', number: 5, name: '第5舰队' },
      { id: 'team_6', number: 6, name: '第6舰队' },
      { id: 'team_7', number: 7, name: '第7舰队' },
      { id: 'team_8', number: 8, name: '第8舰队' },
    ],
    runs: [
      {
        id: 'run_missed_1',
        teamId: 'team_5',
        teamNameSnapshot: '第5舰队',
        startedAt: now - 2 * 3600_000,
        endsAt: now - 30 * 60_000,
        durationMs: 2 * 3600_000,
        source: 'manual',
        createdBy: 'test',
      },
    ],
    settings: { remindMissed: false, quietHours: { enabled: false, start: '23:00', end: '07:00', awakeMinutes: 10 } },
  };
  writeState(missedRoot, state);
}

await withApp(async (app) => {
  const notes = collectNotifies(app);
  const spy = spySpeak(app);
  await module(app).onTick!(new Date());
  check('remindMissed 关：静默标记，不打扰', notes.length === 0 && spy.calls.length === 0);
  check('静默时也落 notifiedAt', readState(missedRoot).runs[0]!.notifiedAt !== undefined);
  spy.restore();
}, missedRoot);

{
  const state = readState(missedRoot);
  state.runs[0]!.notifiedAt = undefined;
  state.settings.remindMissed = true;
  writeState(missedRoot, state);
}

await withApp(async (app) => {
  const notes = collectNotifies(app);
  const spy = spySpeak(app);
  await module(app).onTick!(new Date());
  check('remindMissed 开：补 1 条提醒', notes.length === 1);
  check('补提醒用的是「你不在的时候」', String(notes[0]?.body ?? '').includes('你不在的时候'));
  check('开口指令也说「不在的时候回来了」', (spy.calls[0]?.instruction ?? '').includes('不在的时候回来了'));
  check('补提醒记 missed', readState(missedRoot).runs[0]!.missed === true);
  spy.restore();
}, missedRoot);

{
  const state = readState(missedRoot);
  state.runs[0]!.endsAt = Date.now() - 25 * 3600_000;
  state.runs[0]!.notifiedAt = undefined;
  writeState(missedRoot, state);
}

await withApp(async (app) => {
  const notes = collectNotifies(app);
  await module(app).onTick!(new Date());
  check('超过 24 小时的不再补', notes.length === 0);
}, missedRoot);

/*
 * 回归：关掉桌宠两分钟就打开。
 * 这段时间落在 10 分钟的补提醒宽限期里，老逻辑会把它当成"正常到点"，
 * 于是开关关着也照样开口 —— 提督实测踩到的就是这个。
 */
function seedRecentRun(offsetMs: number, remindMissed: boolean): void {
  const now = Date.now();
  writeState(missedRoot, {
    version: 1,
    updatedAt: now,
    teams: [5, 6, 7, 8].map((n) => ({ id: 'team_' + n, number: n, name: '第' + n + '舰队' })),
    runs: [
      {
        id: 'run_recent_1',
        teamId: 'team_5',
        teamNameSnapshot: '第5舰队',
        startedAt: now - offsetMs - 600_000,
        endsAt: now - offsetMs,
        durationMs: 600_000,
        source: 'manual',
        createdBy: 'test',
      },
    ],
    settings: {
      remindMissed,
      quietHours: { enabled: false, start: '23:00', end: '07:00', awakeMinutes: 10 },
    },
  });
}

seedRecentRun(2 * 60_000, false);
await withApp(async (app) => {
  const notes = collectNotifies(app);
  const spy = spySpeak(app);
  await module(app).onTick!(new Date());
  check('关机两分钟就开、补提醒关着 → 一句都不说', notes.length === 0 && spy.calls.length === 0);
  check('静默丢弃留下 dismissed 标记', readState(missedRoot).runs[0]!.dismissed === true);
  spy.restore();
}, missedRoot);

seedRecentRun(2 * 60_000, true);
await withApp(async (app) => {
  const notes = collectNotifies(app);
  const spy = spySpeak(app);
  await module(app).onTick!(new Date());
  check(
    '补提醒开着 → 两分钟前回来的也算「你不在的时候」',
    notes.length === 1 && String(notes[0]?.body ?? '').includes('你不在的时候'),
  );
  check('这时才开口，且说的是「不在的时候回来了」', spy.calls.length === 1 && (spy.calls[0]?.instruction ?? '').includes('不在的时候回来了'));
  spy.restore();
}, missedRoot);

/* ==================== L. 免打扰 ==================== */

console.log('\n[L] 免打扰：静默通知 + 押后合并开口');

function quietWindowAround(at: number): { start: string; end: string } {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const fmt = (ts: number): string => {
    const date = new Date(ts);
    return pad(date.getHours()) + ':' + pad(date.getMinutes());
  };
  return { start: fmt(at - 3600_000), end: fmt(at + 2 * 3600_000) };
}

async function setQuiet(app: BootedApp, patch: Record<string, unknown>): Promise<void> {
  const current = (await (await fetch(apiBase(app) + '/api/expedition/teams')).json()) as any;
  const res = await fetch(apiBase(app) + '/api/expedition/teams', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ teams: current.teams, remindMissed: current.remindMissed, quietHours: patch }),
  });
  if (!res.ok) throw new Error('设置免打扰失败：HTTP ' + res.status);
}

function apiBase(app: BootedApp): string {
  return app.server.url;
}

await withApp(async (app, root) => {
  const notes = collectNotifies(app);
  const spy = spySpeak(app);
  const window = quietWindowAround(Date.now());
  await setQuiet(app, { enabled: true, start: window.start, end: window.end, awakeMinutes: 10 });

  await startTool(app, { team: '第5舰队', durationSeconds: 60 });
  const endsAt = readState(root).runs[0]!.endsAt;
  await module(app).onTick!(new Date(endsAt + 1000));

  check('免打扰期间照弹通知', notes.length === 1);
  check('免打扰期间通知是静默的', notes[0]?.silent === true);
  check('免打扰期间不开口', spy.calls.length === 0);
  check('押后记录写在 deferredAt', readState(root).runs[0]!.deferredAt !== undefined);

  // 第二位队伍也到点，仍然押后
  await startTool(app, { team: '第6舰队', durationSeconds: 60 });
  const secondEnd = readState(root).runs.find((run) => run.teamId === 'team_6')!.endsAt;
  await module(app).onTick!(new Date(secondEnd + 1000));
  check('两支押后都不开口', spy.calls.length === 0);

  // 天亮：关掉免打扰，下一次扫描合并补说一次
  await setQuiet(app, { enabled: false, start: window.start, end: window.end, awakeMinutes: 10 });
  await module(app).onTick!(new Date(secondEnd + 2000));
  check('免打扰结束后合并成 1 次开口', spy.calls.length === 1, '实际 ' + spy.calls.length);
  const said = spy.calls[0]?.instruction ?? '';
  check('补说的那句话含两支队伍', said.includes('第5舰队') && said.includes('第6舰队'));

  await module(app).onTick!(new Date(secondEnd + 3000));
  check('补说只发生一次', spy.calls.length === 1);
  spy.restore();
});

await withApp(async (app, root) => {
  const notes = collectNotifies(app);
  const spy = spySpeak(app);
  const now = Date.now();
  const window = quietWindowAround(now);
  // 在场阈值取 5 分钟：这样「+6 分钟」既超过阈值、又没超出 10 分钟的补提醒宽限期
  await setQuiet(app, { enabled: true, start: window.start, end: window.end, awakeMinutes: 5 });

  // 免打扰期间提督还在说话 → 视为在场，照常开口
  app.bus.emit({ type: 'user.message', sessionId: 'main', text: '还没睡', at: now });
  await startTool(app, { team: '第5舰队', durationSeconds: 60 });
  const endsAt = readState(root).runs[0]!.endsAt;
  await module(app).onTick!(new Date(endsAt + 1000));
  check('夜里还在聊天 → 照常开口', spy.calls.length === 1);
  check('照常开口时不标 deferredAt', readState(root).runs[0]!.deferredAt === undefined);
  check('通知在这时也不是静默的', notes[0]?.silent === false || notes[0]?.silent === undefined);

  // 超过在场阈值（11 分钟没说话）→ 重新按免打扰处理
  await startTool(app, { team: '第6舰队', durationSeconds: 60 });
  const secondEnd = readState(root).runs.find((run) => run.teamId === 'team_6')!.endsAt;
  await module(app).onTick!(new Date(secondEnd + 6 * 60_000));
  check('超过阈值不说话 → 押后', readState(root).runs.find((run) => run.teamId === 'team_6')!.deferredAt !== undefined);
  spy.restore();
});

await withApp(async (app) => {
  const current = (await (await fetch(apiBase(app) + '/api/expedition/teams')).json()) as any;
  const post = async (awakeMinutes: unknown): Promise<number> => {
    const res = await fetch(apiBase(app) + '/api/expedition/teams', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ teams: current.teams, quietHours: { enabled: true, start: '23:00', end: '07:00', awakeMinutes } }),
    });
    const data = (await res.json()) as any;
    return data.quietHours.awakeMinutes;
  };
  check('awakeMinutes 0 → 夹到 1', (await post(0)) === 1);
  check('awakeMinutes 31 → 夹到 30', (await post(31)) === 30);
  check('awakeMinutes "abc" → 回到默认 10', (await post('abc')) === 10);
});

/* ==================== P. 提醒节奏（关心分五档） ==================== */

console.log('\n[P] 提醒节奏：首次 / 刚说过 / 聊了几句 / 聊得多 / 久未互动');

{
  check('首次（今天还没提醒过）', describeReminderRhythm(undefined, 0) === 'first');
  check('刚说过：<2 条消息且 <10 分钟', describeReminderRhythm(2, 1, 2) === 'just-now');
  check('聊了几句', describeReminderRhythm(20, 3, 20) === 'light');
  check('聊得多：≥6 条', describeReminderRhythm(5, 6, 1) === 'chatty');
  check('久未互动：提醒和提督发言都 ≥30 分钟', describeReminderRhythm(45, 0, 45) === 'stale');
  check('聊得多优先于久未互动', describeReminderRhythm(45, 8, 60) === 'chatty');
  check(
    '刚聊过不 stale：提醒 45 分钟前，但提督 2 分钟前才说话',
    describeReminderRhythm(45, 1, 2) === 'light',
  );
  check('提督 29 分钟前说过话也不 stale', describeReminderRhythm(45, 1, 29) === 'light');
  check('边界：提督整 30 分钟没说话 → stale', describeReminderRhythm(30, 0, 30) === 'stale');
  check('不知道提督多久没说话时不判 stale', describeReminderRhythm(45, 0, undefined) === 'light');

  check('语气档：30–60 分钟是轻的', describeStaleGapBand(45) === 'short');
  check('语气档边界：60 分钟进第二档', describeStaleGapBand(60) === 'medium');
  check('语气档边界：4 小时进第三档', describeStaleGapBand(4 * 60) === 'long');
  check('语气档边界：12 小时进第四档', describeStaleGapBand(12 * 60) === 'very-long');

  const staleShort = reminderRhythmHint('stale', 45, 45);
  const staleLong = reminderRhythmHint('stale', 45, 13 * 60);
  check('stale 语气随静默时长加重', staleShort.includes('有一会儿没动静') && staleLong.includes('小脾气'));
  check('stale 不报具体分钟数', !/\d+\s*(分钟|小时)/.test(staleShort));
  check('stale 保留禁止夸张', staleShort.includes('不要把间隔往长了说'));
  check('just-now 不再报分钟数', !/\d+\s*(分钟|小时)/.test(reminderRhythmHint('just-now', 2, 2)));
  check('light 不再报分钟数', !/\d+\s*(分钟|小时)/.test(reminderRhythmHint('light', 20, 20)));
  check('档位提示自带语气锚点', reminderRhythmHint('just-now', 2, 2).includes('别用「到点」「收取」'));
  check('刚说过的提示要求只报事实', reminderRhythmHint('just-now', 2, 2).includes('只报一句事实'));
  check('首次/隔夜不给档位提示', reminderRhythmHint('first') === '' && reminderRhythmHint('overnight') === '');
}

await withApp(async (app, root) => {
  const spy = spySpeak(app);

  await startTool(app, { team: '第5舰队', durationSeconds: 60 });
  let endsAt = readState(root).runs[0]!.endsAt;
  await module(app).onTick!(new Date(endsAt + 1000));
  const firstSaid = spy.calls[0]?.instruction ?? '';
  check('首次：不加任何档位提示', !firstSaid.includes('刚刚才提醒过一轮') && !firstSaid.includes('刚聊了不少'));
  check('首次：基础指令里已有语气护栏', firstSaid.includes('别用「到点」「收取」'));

  // 紧接着又来一支：刚说过 → 只报事实，不关心
  await startTool(app, { team: '第6舰队', durationSeconds: 60 });
  endsAt = readState(root).runs.find((run) => run.teamId === 'team_6')!.endsAt;
  await module(app).onTick!(new Date(endsAt + 1000));
  const justNow = spy.calls[1]?.instruction ?? '';
  check('刚说过：要求只报一句事实', justNow.includes('只报一句事实'));
  check('刚说过：不再重复「口吻」里那句关心', !justNow.includes('口吻：'));

  // 聊了 6 句话之后再来一支：聊得多 → 接着刚才的话题
  for (let i = 0; i < 6; i += 1) {
    app.bus.emit({ type: 'user.message', sessionId: 'main', text: '第' + i + '句', at: Date.now() });
  }
  await startTool(app, { team: '第7舰队', durationSeconds: 60 });
  endsAt = readState(root).runs.find((run) => run.teamId === 'team_7')!.endsAt;
  await module(app).onTick!(new Date(endsAt + 1000));
  const chatty = spy.calls[2]?.instruction ?? '';
  check('聊得多：要求接着刚才聊的内容', chatty.includes('你们刚聊了不少'));
  check('聊得多：不再套用「只报一句」', !chatty.includes('只报一句事实'));

  spy.restore();
});

/* ==================== Q. stale 双门控（回归） ==================== */

console.log('\n[Q] stale 双门控：真冷落才说，刚聊过不说');

await withApp(async (app, root) => {
  const spy = spySpeak(app);

  await startTool(app, { team: '第5舰队', durationSeconds: 60 });
  let endsAt = readState(root).runs[0]!.endsAt;
  await module(app).onTick!(new Date(endsAt + 1000));
  check('回归前置：第一次提醒记下 spokenAt', readState(root).runs[0]!.spokenAt !== undefined);

  /*
   * 第二支刻意排到 46 分钟后：tick 落在它到点之后一点点，
   * 既满足「距上次提醒 ≥30 分钟」，又不会因为超过 10 分钟宽限期被当成关机补提醒。
   * 这期间没有 user.message —— 本次进程里确实没人说过话。
   */
  await startTool(app, { team: '第6舰队', durationSeconds: 46 * 60 });
  endsAt = readState(root).runs.find((run) => run.teamId === 'team_6')!.endsAt;
  await module(app).onTick!(new Date(endsAt + 1000));
  const said = spy.calls[1]?.instruction ?? '';
  check('真·久未互动：判 stale', said.includes('有一会儿没动静') || said.includes('没搭话'));
  check('stale 不报具体分钟数', !/\d+\s*(分钟|小时)/.test(said));
  check('stale 保留「别往长了说」的禁令', said.includes('不要把间隔往长了说'));
  spy.restore();
});

/*
 * 回归：刚聊完天，下一条提醒不该说「你都不理我了」。
 * 预置一条 46 分钟前已经开口的记录，模拟「提醒确实放了很久」；
 * 但启动后提督刚说过话 —— 老逻辑只看提醒间隔，会判成 stale。
 */
const justChattedRoot = path.join(os.tmpdir(), 'secretaryship-exp-rhythm-' + process.pid);
roots.push(justChattedRoot);
fs.mkdirSync(path.join(justChattedRoot, 'data'), { recursive: true });
{
  const now = Date.now();
  writeState(justChattedRoot, {
    version: 1,
    updatedAt: now,
    teams: [5, 6, 7, 8].map((n) => ({ id: 'team_' + n, number: n, name: '第' + n + '舰队' })),
    runs: [
      {
        id: 'run_old_1',
        teamId: 'team_5',
        teamNameSnapshot: '第5舰队',
        startedAt: now - 47 * 60_000,
        endsAt: now - 46 * 60_000,
        durationMs: 60_000,
        source: 'manual',
        createdBy: 'test',
        notifiedAt: now - 46 * 60_000,
        spokenAt: now - 46 * 60_000,
      },
    ],
    settings: {
      remindMissed: false,
      quietHours: { enabled: false, start: '23:00', end: '07:00', awakeMinutes: 10 },
    },
  });
}

await withApp(
  async (app, root) => {
    const spy = spySpeak(app);
    app.bus.emit({ type: 'user.message', sessionId: 'main', text: '在的', at: Date.now() });

    await startTool(app, { team: '第6舰队', durationSeconds: 60 });
    const endsAt = readState(root).runs.find((run) => run.teamId === 'team_6')!.endsAt;
    await module(app).onTick!(new Date(endsAt + 1000));
    const said = spy.calls[0]?.instruction ?? '';
    check('刚聊过不判 stale', !said.includes('有一会儿没动静') && !said.includes('没搭话'));
    check('刚聊过落 light，不声称「你都不理我」', said.includes('换个角度'));
    check('轻档也不报具体分钟数', !/\d+\s*(分钟|小时)/.test(said));
    spy.restore();
  },
  justChattedRoot,
);

await withApp(async (app, root) => {
  const spy = spySpeak(app);
  const window = quietWindowAround(Date.now());
  await setQuiet(app, { enabled: true, start: window.start, end: window.end, awakeMinutes: 10 });
  await startTool(app, { team: '第5舰队', durationSeconds: 60 });
  const endsAt = readState(root).runs[0]!.endsAt;
  await module(app).onTick!(new Date(endsAt + 1000));
  check('免打扰期间先不开口', spy.calls.length === 0);

  await setQuiet(app, { enabled: false, start: window.start, end: window.end, awakeMinutes: 10 });
  await module(app).onTick!(new Date(endsAt + 2000));
  const said = spy.calls[0]?.instruction ?? '';
  check('隔夜补说：事实说成「你不在的时候回来了」', said.includes('不在的时候回来了'), said.slice(0, 80));
  check('隔夜补说：不套用「刚说过/聊得多」那套', !said.includes('只报一句事实') && !said.includes('刚聊了不少'));
  spy.restore();
});

/* ==================== M. 精确定时器（秒级） ==================== */

console.log('\n[M] 精确定时器在秒级触发');

{
  const delay = nextDueDelay([{ endsAt: Date.now() + 1500, notifiedAt: undefined } as any], Date.now());
  check('1500ms 的到点换算成 1500ms 等待', delay !== undefined && Math.abs(delay - 1500) <= 50, String(delay));
  check(
    '不会超过 24 小时分片上限',
    (nextDueDelay([{ endsAt: Date.now() + 72 * 3600_000, notifiedAt: undefined } as any], Date.now()) ?? 0) <=
      24 * 3600_000,
  );
}

// 真刀真枪跑一次：1 秒的远征必须靠精确定时器触发，30 秒 tick 是兜底而不是主力
{
  const dir = path.join(os.tmpdir(), 'secretaryship-exp-timer-' + process.pid);
  roots.push(dir);
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  const log = createLogger('exp-timer');
  const bus = new SimpleEventBus(log);
  const storage = new JsonFileStorage(path.join(dir, 'data'));
  const notes: Array<Record<string, unknown>> = [];
  bus.on('module.notify', (event) => {
    if (event.moduleId === 'expedition') notes.push(event as unknown as Record<string, unknown>);
  });

  const mod = createExpeditionModule({ minDurationSeconds: 1 });
  await mod.onInit!({
    bus,
    log,
    storage,
    runtime: {
      rootDir: dir,
      configDir: dir,
      assetsDir: dir,
      modelsDir: dir,
      dataDir: path.join(dir, 'data'),
      modules: ['expedition'],
    },
    personas: { list: () => [], active: () => undefined, activeId: () => 'test' },
    llm: null as any,
    preferences: { current: () => ({}) } as any,
    speak: { speak: async () => ({ ok: true, text: '收到', personaId: 'test' }) },
    readConfigJson: async (_file: string, fallback: unknown) => fallback,
  } as any);

  const started = Date.now();
  await mod.callTool!('start_expedition', { team: '第5舰队', durationSeconds: 1 });
  await new Promise((resolve) => setTimeout(resolve, 1600));
  check('1 秒的远征在秒级触发（不等 30 秒 tick）', notes.length === 1, '等了 ' + (Date.now() - started) + 'ms');

  await mod.callTool!('start_expedition', { team: '第6舰队', durationSeconds: 1 });
  await new Promise((resolve) => setTimeout(resolve, 1600));
  check('第二次也准点（定时器每次都重排）', notes.length === 2);
  await mod.onDispose!();
}

/* ==================== R. 提醒开关（今天暂停 / 关闭） ==================== */

console.log('\n[R] 提醒开关：暂停 / 关闭 / 恢复 / 跨重启');

async function postTeams(app: BootedApp, patch: Record<string, unknown>): Promise<any> {
  const current = (await (await fetch(apiBase(app) + '/api/expedition/teams')).json()) as any;
  const res = await fetch(apiBase(app) + '/api/expedition/teams', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ teams: current.teams, ...patch }),
  });
  return res.json();
}

async function waitPending(app: BootedApp): Promise<any | null> {
  for (let i = 0; i < 40; i += 1) {
    const data = (await (await fetch(apiBase(app) + '/api/settings/pending')).json()) as any;
    if (data.pending) return data.pending;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}

async function decide(app: BootedApp, id: string, decision: 'approve' | 'deny'): Promise<any> {
  const res = await fetch(apiBase(app) + '/api/settings/decide', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id, decision }),
  });
  return res.json();
}

{
  const T = (day: number, hour: number, minute: number): number =>
    new Date(2026, 10, day, hour, minute, 0, 0).getTime();
  check('06:00 边界：23:00 → 次日 06:00', nextSixAm(T(29, 23, 0)) === T(30, 6, 0));
  check('06:00 边界：02:00 → 当天 06:00', nextSixAm(T(29, 2, 0)) === T(29, 6, 0));
  check('06:00 边界：07:00 → 次日 06:00', nextSixAm(T(29, 7, 0)) === T(30, 6, 0));
  const base: ExpeditionState = normalizeState({});
  check(
    '派生模式：关 / 暂停 / 正常',
    reminderMode({ ...base.settings, reminders: { enabled: false, mutedUntil: 0 } }, T(29, 12, 0)) === 'off' &&
      reminderMode({ ...base.settings, reminders: { enabled: true, mutedUntil: T(29, 18, 0) } }, T(29, 12, 0)) ===
        'muted' &&
      reminderMode({ ...base.settings, reminders: { enabled: true, mutedUntil: T(29, 11, 0) } }, T(29, 12, 0)) ===
        'on',
  );
}

// off：到点不提醒、不开口、标 dismissed，且跨重启保留
const offRoot = path.join(os.tmpdir(), 'secretaryship-exp-off-' + process.pid);
roots.push(offRoot);
let offEndsAt = 0;
await withApp(async (app, root) => {
  const notes = collectNotifies(app);
  const spy = spySpeak(app);
  const off = await postTeams(app, { reminders: { mode: 'off' } });
  check('关闭提醒：接口回「已关闭」', off.ok && off.reminderMode === 'off', String(off.reminder));

  await startTool(app, { team: '第5舰队', durationSeconds: 60 });
  offEndsAt = readState(root).runs[0]!.endsAt;
  check('关闭状态下仍照常记录远征', readState(root).runs.length === 1);

  const block = await module(app).buildPromptBlock!({ personaId: 'x', userText: '', recent: [], now: new Date() });
  check('关闭时提示词块返回 null', block === null, String(block ?? ''));

  await module(app).onTick!(new Date(offEndsAt + 1000));
  check('关闭时到点不发通知', notes.length === 0);
  check('关闭时到点不开口', spy.calls.length === 0);
  const run = readState(root).runs[0]!;
  check('关闭时到点标 notifiedAt + dismissed', run.notifiedAt !== undefined && run.dismissed === true);
  spy.restore();
}, offRoot);

await withApp(async (app) => {
  const state = readState(offRoot);
  check('关闭状态落盘并跨重启保留', state.settings.reminders.enabled === false);
  const notes = collectNotifies(app);
  const spy = spySpeak(app);
  await module(app).onTick!(new Date(offEndsAt + 2000));
  check('重启后仍不提醒', notes.length === 0 && spy.calls.length === 0);
  spy.restore();
}, offRoot);

// 恢复：不补 backlog
await withApp(async (app, root) => {
  const notes = collectNotifies(app);
  const spy = spySpeak(app);
  const on = await postTeams(app, { reminders: { mode: 'on' } });
  check('重新打开：接口回「正常」', on.ok && on.reminderMode === 'on');
  await module(app).onTick!(new Date(offEndsAt + 3000));
  check('重新打开不补提醒', notes.length === 0 && spy.calls.length === 0);
  spy.restore();
}, offRoot);

// today：今天暂停到下一个 06:00，期间到点静默
await withApp(async (app, root) => {
  const notes = collectNotifies(app);
  const spy = spySpeak(app);
  const before = Date.now();
  const today = await postTeams(app, { reminders: { mode: 'today' } });
  const mutedUntil = today.reminders?.mutedUntil as number;
  check(
    '今天暂停：面板档位是 today（内部状态 muted）',
    today.ok && today.reminderMode === 'today' && today.reminderState === 'muted',
    String(today.reminder),
  );
  check(
    '今天暂停：截止到下一个 06:00',
    Number.isFinite(mutedUntil) && Math.abs(mutedUntil - nextSixAm(before)) < 2000,
    new Date(mutedUntil).toLocaleString(),
  );

  await startTool(app, { team: '第6舰队', durationSeconds: 60 });
  const endsAt = readState(root).runs.find((run) => run.teamId === 'team_6')!.endsAt;
  const block = await module(app).buildPromptBlock!({ personaId: 'x', userText: '', recent: [], now: new Date() });
  check('暂停时提示词块返回 null', block === null);

  await module(app).onTick!(new Date(endsAt + 1000));
  check('暂停时到点不发通知', notes.length === 0);
  check('暂停时到点不开口', spy.calls.length === 0);
  const run = readState(root).runs.find((item) => item.teamId === 'team_6')!;
  check('暂停时到点标 dismissed', run.notifiedAt !== undefined && run.dismissed === true);

  const cancel = await postTeams(app, { reminders: { mode: 'on' } });
  check('取消暂停 → 正常', cancel.ok && cancel.reminderMode === 'on');
  await module(app).onTick!(new Date(endsAt + 2000));
  check('取消暂停不补提醒', notes.length === 0 && spy.calls.length === 0);
  spy.restore();
});

// 跨重启：暂停期内到点的记录在启动时被标掉
const mutedRoot = path.join(os.tmpdir(), 'secretaryship-exp-muted-' + process.pid);
roots.push(mutedRoot);
fs.mkdirSync(path.join(mutedRoot, 'data'), { recursive: true });
{
  const now = Date.now();
  writeState(mutedRoot, {
    version: 1,
    updatedAt: now,
    teams: [5, 6, 7, 8].map((n) => ({ id: 'team_' + n, number: n, name: '第' + n + '舰队' })),
    runs: [
      {
        id: 'run_muted_1',
        teamId: 'team_5',
        teamNameSnapshot: '第5舰队',
        startedAt: now - 2 * 3600_000,
        endsAt: now - 10 * 60_000,
        durationMs: 2 * 3600_000,
        source: 'manual',
        createdBy: 'test',
      },
    ],
    settings: {
      remindMissed: true,
      quietHours: { enabled: false, start: '23:00', end: '07:00', awakeMinutes: 10 },
      reminders: { enabled: true, mutedUntil: now + 3600_000 },
      sync: { enabled: true },
    },
  } as ExpeditionState);
}
await withApp(async (app) => {
  const notes = collectNotifies(app);
  const spy = spySpeak(app);
  const run = readState(mutedRoot).runs[0]!;
  check('暂停期内到点：启动时静默标掉', run.notifiedAt !== undefined && run.dismissed === true);
  await module(app).onTick!(new Date());
  check('暂停期内到点：重启后不补提醒', notes.length === 0 && spy.calls.length === 0);
  spy.restore();
}, mutedRoot);

/* ==================== S. set_expedition 工具 ==================== */

console.log('\n[S] set_expedition：ask 弹卡 / auto 直写 / 关闭不注册');

await withApp(async (app, root) => {
  const toasts = collectToasts(app);
  const tools = (module(app).tools ?? []).map((tool) => tool.name);
  check('ask 档注册 set_expedition', tools.includes('set_expedition'), tools.join(','));

  const call = app.registry.callTool('set_expedition', {
    reminders: 'off',
    reason: '提督说以后别提醒远征了',
  }) as Promise<any>;
  const card = await waitPending(app);
  check('产生一张卡', Boolean(card), card?.id);
  check('卡面是「远征设置」', card?.label === '远征设置' && card?.key === 'expedition');
  check(
    '多行 diff：提醒 正常 → 关闭',
    card?.diff?.some((row: any) => row.label === '提醒' && row.from === '正常' && row.to === '关闭'),
    JSON.stringify(card?.diff),
  );
  check('结果文案是「已生效」', card?.resultLabel === '已生效');
  check('远征设置可撤销', card?.revertible === true);

  const approved = await decide(app, card.id, 'approve');
  const result = await call;
  check('批准后写入成功', approved.ok === true && result.ok === true, String(result.error ?? ''));
  check('落盘为关闭', readState(root).settings.reminders.enabled === false);

  const audit = (await (await fetch(apiBase(app) + '/api/settings/audit?limit=5')).json()) as any;
  const record = audit.records?.at(-1);
  check('审计 key=expedition 且带 items', record?.key === 'expedition' && Array.isArray(record?.items) && record.items.length === 1);
  check('审计决定是 approved', record?.decision === 'approved');

  // 撤销：整批恢复到 before
  const revert = await fetch(apiBase(app) + '/api/settings/revert', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: record.id }),
  });
  const revertData = (await revert.json()) as any;
  check('远征设置可回滚', revert.ok && revertData.ok === true, String(revertData.error ?? ''));
  check('回滚后提醒恢复开启', readState(root).settings.reminders.enabled === true);

  // 多字段一次改：一张卡多行
  const multi = app.registry.callTool('set_expedition', {
    remindMissed: true,
    quietHours: { enabled: true, start: '23:00', end: '07:00' },
    fleetName: { fleet: '第5舰队', name: '捞船队' },
    reason: '提督让晚上别吵，5 队改名叫捞船队',
  }) as Promise<any>;
  const multiCard = await waitPending(app);
  check(
    '一次调用 → 一张卡多行',
    multiCard?.diff?.length === 3,
    JSON.stringify(multiCard?.diff?.map((row: any) => row.label)),
  );
  await decide(app, multiCard.id, 'approve');
  await multi;
  const after = readState(root);
  check(
    '多个字段一起生效',
    after.settings.remindMissed === true &&
      after.settings.quietHours.enabled === true &&
      after.teams.find((team) => team.number === 5)?.name === '捞船队',
  );

  // 校验失败不弹卡
  const bad = (await app.registry.callTool('set_expedition', {
    fleetName: { fleet: '第5舰队', name: '第6舰队' },
    reason: '提督随口说的',
  })) as any;
  check(
    '非法舰队名直接拒绝',
    !bad.ok && /已经被|会被当成/.test(String(bad.error)),
    String(bad.error),
  );
  check('拒绝时没有新卡', (await waitPending(app)) === null);

  const noReason = (await app.registry.callTool('set_expedition', { reminders: 'on' })) as any;
  check('缺 reason 被拒', !noReason.ok && String(noReason.error).includes('reason'), String(noReason.error));

  // auto：直接写 + 胶囊
  await fetch(apiBase(app) + '/api/preferences', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ permissions: { settings: 'auto' } }),
  });
  const toastBefore = toasts.length;
  const autoResult = (await app.registry.callTool('set_expedition', {
    reminders: 'today',
    reason: '提督说今天先别提醒',
  })) as any;
  check('auto 档直接写', autoResult.ok === true && readState(root).settings.reminders.enabled === true);
  check('auto 档写成「今天暂停」', readState(root).settings.reminders.mutedUntil > Date.now());
  check('auto 档没有弹确认卡', (await waitPending(app)) === null);
  check(
    'auto 档发了胶囊',
    toasts.slice(toastBefore).some((item) => /远征设置|提醒/.test(String(item.title ?? ''))),
    JSON.stringify(toasts.slice(toastBefore).map((item) => item.title)),
  );

  // off 档：工具消失
  await fetch(apiBase(app) + '/api/preferences', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ permissions: { settings: 'off' } }),
  });
  const offTools = (module(app).tools ?? []).map((tool) => tool.name);
  check('off 档不注册 set_expedition', !offTools.includes('set_expedition'), offTools.join(','));
  const offCall = (await app.registry.callTool('set_expedition', {
    reminders: 'on',
    reason: '提督说继续提醒',
  })) as any;
  check(
    'off 档直接调用被拒',
    !offCall.ok && /关闭|没有模块提供工具/.test(String(offCall.error)),
    String(offCall.error),
  );
});

/* ==================== 收尾 ==================== */

console.log('\n--- 结论 ---');
for (const dir of roots) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 删不掉就算了，临时目录会被系统清 */
  }
}
if (failures === 0) {
  console.log('✅ 全部通过');
  process.exit(0);
} else {
  console.log('❌ 失败 ' + failures + ' 项');
  process.exit(1);
}