/**
 * 天气备用源（小米）回归测试：强制让 Open-Meteo 失败，验证回退链路和明日字段。
 *
 * 背景：主源在部分网络里会被整段拦掉，备用源才是这台机器上的常用路径；
 *       而 `weather-test.ts` 依赖真实网络状态，主源通的时候备源分支根本不会跑。
 *
 * 做法：拦掉 `api.open-meteo.com`（地名解析用的 geocoding 不动），其余走真实网络。
 *
 * 用法：npx tsx scripts/weather-fallback-test.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { bootApp } from '@secretaryship/preset';

let failures = 0;
function check(name: string, ok: boolean, extra = ''): void {
  console.log((ok ? '  ✅ ' : '  ❌ ') + name + (extra ? ` — ${extra}` : ''));
  if (!ok) failures += 1;
}

const realFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.includes('api.open-meteo.com')) {
    return Promise.reject(new TypeError('模拟主源不可达'));
  }
  return realFetch(input, init);
}) as typeof fetch;

const REPO = process.cwd();
const PORT = 8795;
const TMP_ROOT = path.join(REPO, '_verify', `weather-fallback-${process.pid}`);
fs.rmSync(TMP_ROOT, { recursive: true, force: true });
fs.mkdirSync(path.join(TMP_ROOT, 'config'), { recursive: true });
fs.mkdirSync(path.join(TMP_ROOT, 'models'), { recursive: true });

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

  const first = await app.registry.callTool('get_weather', {});
  const data = (first.data ?? {}) as Record<string, unknown>;
  console.log(`  返回：${JSON.stringify(data)}`);

  check('主源失败后仍返回成功', first.ok === true);
  check('确实走了小米天气', String(data['数据来源'] ?? '').includes('小米'));
  check('有明日天气', typeof data['明日天气'] === 'string' && data['明日天气'] !== '未知', String(data['明日天气']));
  check('有明日温度', typeof data['明日温度'] === 'string' && !String(data['明日温度']).includes('?'), String(data['明日温度']));
  check('有明日降水概率', typeof data['明日降水概率'] === 'string' && !String(data['明日降水概率']).includes('?'), String(data['明日降水概率']));
  check('今日字段还在', data['今日温度'] !== undefined && data['今日降水概率'] !== undefined);

  const t = Date.now();
  const second = await app.registry.callTool('get_weather', {});
  check('冷却期内直接走备源（不再等主源超时）', Date.now() - t < 1500, `${Date.now() - t}ms`);
  check('第二次仍成功', second.ok === true);
} finally {
  await app.server.close();
  globalThis.fetch = realFetch;
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? '✅ 全部通过' : `❌ ${failures} 项失败`}`);
process.exit(failures === 0 ? 0 : 1);
