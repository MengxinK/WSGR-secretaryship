/**
 * 远征二期（同步入口）专项测试。
 *
 * 用法：npx tsx scripts/expedition-sync-test.ts
 *
 * 与 expedition-test 一样：临时根目录、mock provider、不联网、不碰真实 data/。
 * 这里只测「侧车把事件发进来之后，状态有没有按规则变」——协议解析本身在
 * expedition-protocol-test.ts 里用真包回放。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootApp, type BootedApp } from '@secretaryship/preset';

let failures = 0;
const roots: string[] = [];
let portSeed = 8600 + Math.floor(Math.random() * 300);

function check(name: string, ok: boolean, extra = ''): void {
  if (ok) console.log('  ✅ ' + name + (extra ? ' — ' + extra : ''));
  else {
    failures += 1;
    console.log('  ❌ ' + name + (extra ? ' — ' + extra : ''));
  }
}

async function withApp(fn: (app: BootedApp, root: string) => Promise<void>): Promise<void> {
  const root = path.join(os.tmpdir(), 'secretaryship-sync-' + process.pid + '-' + roots.length);
  roots.push(root);
  let app: BootedApp | undefined;
  let lastError: unknown;
  for (let attempt = 0; attempt < 6 && !app; attempt += 1) {
    try {
      app = await bootApp({
        rootDir: root,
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
    await fn(app, root);
  } finally {
    await app.server.close().catch(() => undefined);
  }
}

async function post(app: BootedApp, url: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch('http://127.0.0.1:' + app.config.port + url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

async function getJson(app: BootedApp, url: string): Promise<any> {
  const res = await fetch('http://127.0.0.1:' + app.config.port + url);
  return res.json();
}

function runsFile(root: string): { runs: any[]; settings: any } {
  return JSON.parse(fs.readFileSync(path.join(root, 'data', 'expedition.json'), 'utf8'));
}

function syncBody(events: unknown[], source = 'protocol', capturedAt = Date.now()) {
  return { source, capturedAt, events };
}

async function main(): Promise<void> {
  await withApp(async (app, root) => {
    const now = Date.now();
    console.log('\n[1] 初始状态');
    {
      const status = await getJson(app, '/api/expedition/status');
      check('没有远征时 active = 0', status.active === 0);
      check('默认来源是手动', status.source === 'manual');
      check('自动同步默认开启', status.sync.enabled === true);
      check('侧车没报心跳时为 null', status.sidecar === null);
    }

    console.log('\n[2] 7022 状态事件写入');
    {
      const end = now + 15 * 60_000;
      const res = await post(app, '/api/expedition/sync', syncBody([{ kind: 'state', at: now, fleet: 6, id: 10001, endsAt: end }]));
      check('接口返回 ok', res.json.ok === true, JSON.stringify(res.json));
      check('应用了 1 条', res.json.applied === 1, 'applied=' + res.json.applied);

      const status = await getJson(app, '/api/expedition/status');
      check('active = 1', status.active === 1);
      check('来源变成 protocol', status.source === 'protocol', status.source);
      check('章节显示 1-1', status.runs[0]?.chapter === '1-1', status.runs[0]?.chapter);
      check('结束时间与事件一致', status.runs[0]?.endsAt === end);

      const again = await post(app, '/api/expedition/sync', syncBody([{ kind: 'state', at: now, fleet: 6, id: 10001, endsAt: end }]));
      check('重复包不重复应用', again.json.applied === 0 && again.json.skipped === 1, JSON.stringify(again.json));
    }

    console.log('\n[3] 改期会重置提醒闸门');
    {
      const next = now + 40 * 60_000;
      await post(app, '/api/expedition/sync', syncBody([{ kind: 'state', at: now, fleet: 6, id: 90003, endsAt: next }]));
      const saved = runsFile(root);
      const run = saved.runs.find((item) => item.teamId === 'team_6');
      check('结束时间被协议改掉', run?.endsAt === next, String(run?.endsAt));
      check('章节跟着 id 变了', run?.chapter === '9-3', run?.chapter);
      check('外部 id 记下来了', run?.externalId === '90003', run?.externalId);
    }

    console.log('\n[4] 登录快照：只 upsert，没出现的队不删');
    {
      const end5 = now + 30 * 60_000;
      const end8 = now + 50 * 60_000;
      const res = await post(
        app,
        '/api/expedition/sync',
        syncBody(
          [{ kind: 'full', at: now, teams: [{ fleet: 5, id: 90001, endsAt: end5 }, { fleet: 8, id: 20001, endsAt: end8 }] }],
          'login',
        ),
      );
      check('全量应用成功', res.json.ok === true, JSON.stringify(res.json));
      const status = await getJson(app, '/api/expedition/status');
      check('现在有 3 队在跑（第 6 队没被删）', status.active === 3, 'active=' + status.active);
      check('第 6 队还在', status.runs.some((run: any) => run.teamId === 'team_6'));
      check('记录了批量快照时刻', typeof status.sync.loginAt === 'number');

      // 登录时真正的形状：一个大帧里带多队 → snapshot（同样只 upsert）
      const snap = await post(
        app,
        '/api/expedition/sync',
        syncBody([{ kind: 'snapshot', at: now, teams: [{ fleet: 7, id: 90002, endsAt: now + 20 * 60_000 }] }]),
      );
      check('snapshot 应用了 1 条', snap.json.applied === 1, JSON.stringify(snap.json));
      const after = await getJson(app, '/api/expedition/status');
      check('第 7 队被补上，共 4 队', after.active === 4, 'active=' + after.active);
    }

    console.log('\n[5] 7136 收取：清掉对得上的那条');
    {
      /*
       * 真实顺序是「记录先存在、到点后再收」。这里用 now+5s 造一条还在跑、
       * 但已经进入「收取容差（60 秒）」的记录，不用真的等它到点。
       */
      await post(app, '/api/expedition/sync', syncBody([{ kind: 'state', at: now, fleet: 7, id: 90003, endsAt: now + 5000 }]));
      let saved = runsFile(root);
      check('记录已写入', saved.runs.some((run) => run.externalId === '90003' && run.teamId === 'team_7'));
      const before = saved.runs.length;
      const res = await post(app, '/api/expedition/sync', syncBody([{ kind: 'finish', at: now, id: 90003 }]));
      check('收取事件应用了 1 条', res.json.applied === 1, JSON.stringify(res.json));
      saved = runsFile(root);
      check(
        '第 7 队那条记录没了',
        saved.runs.length === before - 1 && !saved.runs.some((run) => run.teamId === 'team_7'),
      );
    }

    console.log('\n[6] 7134 取消：不用等到点，立刻清掉');
    {
      // 先给第 6 队一条还在跑的新记录
      await post(app, '/api/expedition/sync', syncBody([{ kind: 'state', at: now, fleet: 6, id: 90002, endsAt: now + 30 * 60_000 }]));
      let saved = runsFile(root);
      check('第 6 队 9-2 已写入', saved.runs.some((run) => run.teamId === 'team_6' && run.externalId === '90002'));

      const res = await post(app, '/api/expedition/sync', syncBody([{ kind: 'cancel', at: now, id: 90002 }]));
      check('取消事件应用了 1 条', res.json.applied === 1, JSON.stringify(res.json));
      saved = runsFile(root);
      check(
        '第 6 队那条记录被取消掉',
        !saved.runs.some((run) => run.teamId === 'team_6' && run.externalId === '90002'),
      );
    }

    console.log('\n[7] 10 分钟内的人工记录不被协议覆盖');
    {
      const manualEnd = now + 2 * 60 * 60_000;
      const started = await app.registry.callTool('start_expedition', {
        team: '第5舰队',
        chapter: '2-4',
        durationSeconds: 7200,
      });
      check('手动记录成功', started.ok === true, JSON.stringify(started));
      void manualEnd;

      const res = await post(app, '/api/expedition/sync', syncBody([{ kind: 'state', at: now, fleet: 5, id: 90001, endsAt: now + 30 * 60_000 }]));
      check('协议事件被跳过', res.json.applied === 0 && res.json.skipped === 1, JSON.stringify(res.json));
      const saved = runsFile(root);
      const run = saved.runs.find((item) => item.teamId === 'team_5');
      check('手动时间没被改', run?.source === 'manual' && run?.endsAt !== now + 30 * 60_000, run?.source);
    }

    console.log('\n[8] 关闭同步后拒绝写入');
    {
      const teams = (await getJson(app, '/api/expedition/teams')).teams;
      const off = await post(app, '/api/expedition/teams', { teams, sync: { enabled: false } });
      check('设置保存成功', off.json.ok === true, JSON.stringify(off.json));
      const res = await post(app, '/api/expedition/sync', syncBody([{ kind: 'state', at: now, fleet: 6, id: 10001, endsAt: now + 600_000 }]));
      check('同步被拒绝（409）', res.status === 409, 'HTTP ' + res.status);
      await post(app, '/api/expedition/teams', { teams, sync: { enabled: true } });
    }

    console.log('\n[9] 过期数据与坏事件');
    {
      const stale = await post(app, '/api/expedition/sync', syncBody([], 'protocol', now - 30 * 60_000));
      check('超过 10 分钟的抓包被拒（400）', stale.status === 400, 'HTTP ' + stale.status);
      const status = await getJson(app, '/api/expedition/status');
      check('错误写进了 sync.lastError', typeof status.sync.lastError === 'string', status.sync.lastError);

      const bad = await post(app, '/api/expedition/sync', syncBody([{ kind: 'state', at: now, fleet: 99, id: 10001, endsAt: now }]));
      check('非法舰队号整包拒绝', bad.status === 400, 'HTTP ' + bad.status);
    }

    console.log('\n[10] 抓包进程状态归插件管，主程序不保留旧心跳入口');
    {
      const oldHeartbeat = await post(app, '/api/expedition/sidecar', { state: 'running', message: '抓包中' });
      check('旧的主程序心跳入口已移除（404）', oldHeartbeat.status === 404, 'HTTP ' + oldHeartbeat.status);
      const status = await getJson(app, '/api/expedition/status');
      check('主程序状态只保留空的心跳占位以兼容旧前端', status.sidecar === null);
    }
  });

  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  console.log(failures === 0 ? '\n全部通过\n' : '\n失败 ' + failures + ' 项\n');
  process.exitCode = failures === 0 ? 0 : 1;
}

void main();
