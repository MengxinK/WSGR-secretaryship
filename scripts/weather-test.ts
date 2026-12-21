/**
 * 天气主备链路实测（走真实网络，但不碰真实 data/）：
 *  - Open-Meteo 在本机被拦 → 应当自动回退到小米天气；
 *  - 回退一次后 5 分钟内直接走备用源，第二次不该再等满超时。
 *
 * 用法：npx tsx scripts/weather-test.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { bootApp } from '@secretaryship/preset';

const REPO = process.cwd();
const PORT = 8794;
const TMP_ROOT = path.join(REPO, '_verify', `weather-${process.pid}`);

fs.rmSync(TMP_ROOT, { recursive: true, force: true });
fs.mkdirSync(path.join(TMP_ROOT, 'config'), { recursive: true });
fs.mkdirSync(path.join(TMP_ROOT, 'models'), { recursive: true });
fs.writeFileSync(
  path.join(TMP_ROOT, 'config', 'info.json'),
  JSON.stringify({ defaultCity: '北京', news: { cacheMinutes: 10, limit: 5, feeds: [] } }),
  'utf8',
);

const app = await bootApp({ rootDir: TMP_ROOT, port: PORT, provider: 'mock', probeLocation: false });

try {
  await app.preferences.writeLocation({
    name: '西安',
    admin1: '陕西',
    latitude: 34.25833,
    longitude: 108.92861,
    source: 'manual',
    detectedAt: Date.now(),
  });

  console.log('\n[1] 有驻地、不带 city 参数（走坐标 + 主备切换）');
  const t1 = Date.now();
  const first = await app.registry.callTool('get_weather', {});
  console.log(`  耗时 ${Date.now() - t1}ms`);
  console.log(`  ${JSON.stringify(first, null, 2).split('\n').join('\n  ')}`);

  console.log('\n[2] 再问一次（冷却期内应直接走备源，明显更快）');
  const t2 = Date.now();
  const second = await app.registry.callTool('get_weather', {});
  console.log(`  耗时 ${Date.now() - t2}ms`);
  console.log(`  数据来源：${(second.data as Record<string, unknown> | undefined)?.['数据来源']}`);

  console.log('\n[3] 指定城市（先解析地名，再取天气）');
  const t3 = Date.now();
  const third = await app.registry.callTool('get_weather', { city: '杭州' });
  console.log(`  耗时 ${Date.now() - t3}ms`);
  console.log(`  ${JSON.stringify(third, null, 2).split('\n').join('\n  ')}`);

  console.log('\n[4] 手填驻地（新接口走的那条服务方法）');
  const set = await app.settings.applyUserLocation('南京');
  console.log(`  ${JSON.stringify(set)}`);
  const audit = await app.settings.recentAudit(3);
  console.log(`  最近审计：${audit.map((r) => `${r.origin}/${r.decision}:${r.after?.name ?? '-'}`).join(' | ')}`);

  const ok = first.ok === true && second.ok === true && third.ok === true && set.ok === true;
  console.log(`\n=== 结果：${ok ? '通过 🎉' : '失败'} ===\n`);
  process.exitCode = ok ? 0 : 1;
} finally {
  await app.server.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
}
