/**
 * 地名解析（Open-Meteo geocoding）。
 *
 * 为什么放在 shared：主程序的驻地探测与 info 模块的天气/改驻地都要用它，
 * 而模块只允许依赖 @secretaryship/shared，不能 import core。
 *
 * 为什么 `count` 默认 5 而不是 1：`count=1` 是个老坑——「朝阳」「南山」「滨江」
 * 这类名字会解析到别的城市，或者干脆解析到区县同名地。多取几条再按名字挑，
 * 挑不出来就交给用户看确认卡上的全称。
 */

export interface GeocodeCandidate {
  name: string;
  admin1?: string;
  country?: string;
  latitude: number;
  longitude: number;
  population?: number;
}

interface OpenMeteoPlace {
  name?: unknown;
  admin1?: unknown;
  country?: unknown;
  latitude?: unknown;
  longitude?: unknown;
  population?: unknown;
}

function toCandidate(raw: OpenMeteoPlace): GeocodeCandidate | undefined {
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const latitude = Number(raw.latitude);
  const longitude = Number(raw.longitude);
  if (!name || !Number.isFinite(latitude) || !Number.isFinite(longitude)) return undefined;
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return undefined;
  return {
    name,
    admin1: typeof raw.admin1 === 'string' && raw.admin1.trim() ? raw.admin1.trim() : undefined,
    country: typeof raw.country === 'string' ? raw.country : undefined,
    latitude,
    longitude,
    population: Number.isFinite(Number(raw.population)) ? Number(raw.population) : undefined,
  };
}

/** 查询地名候选；网络异常/超时返回空数组（调用方自己决定怎么降级） */
export async function geocodeCity(
  name: string,
  opts: { count?: number; timeoutMs?: number; language?: string } = {},
): Promise<GeocodeCandidate[]> {
  const query = name.trim();
  if (!query) return [];
  const count = Math.min(Math.max(opts.count ?? 5, 1), 10);
  const url =
    'https://geocoding-api.open-meteo.com/v1/search' +
    `?name=${encodeURIComponent(query)}&count=${count}` +
    `&language=${encodeURIComponent(opts.language ?? 'zh')}&format=json`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 5000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return [];
    const data = (await res.json()) as { results?: OpenMeteoPlace[] };
    return (data.results ?? [])
      .map(toCandidate)
      .filter((item): item is GeocodeCandidate => Boolean(item));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 从候选里挑最像用户说的那一个：
 *  1. 名字完全相同（「杭州」→ 杭州）；
 *  2. 名字包含查询词（「滨江」→ 滨江区）；
 *  3. 都没有就取人口最多的那条（Open-Meteo 通常已按相关度排序，这里只是兜底）。
 *
 * 注意：即使是第 1 种，也可能挑错（「朝阳」既是辽宁朝阳市也是北京朝阳区），
 * 所以调用方必须把 `formatPlace()` 的全称显示在确认卡上，让人自己看出来。
 */
export function pickCity(
  candidates: GeocodeCandidate[],
  query: string,
): GeocodeCandidate | undefined {
  if (candidates.length === 0) return undefined;
  const target = query.trim();
  const exact = candidates.find((item) => item.name === target);
  if (exact) return exact;
  const partial = candidates.find((item) => item.name.includes(target) || target.includes(item.name));
  if (partial) return partial;
  return [...candidates].sort((a, b) => (b.population ?? 0) - (a.population ?? 0))[0];
}

/** 「杭州（浙江省）」；没有省就只给城市名 */
export function formatPlace(place: { name: string; admin1?: string }): string {
  return place.admin1 ? `${place.name}（${place.admin1}）` : place.name;
}

/** 两点间的球面距离（km）。只用来在同名异地之间挑"离 IP 坐标最近"的那个，不需要更高精度 */
export function distanceKm(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number },
): number {
  const toRad = (deg: number): number => (deg * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * 按坐标挑最近的城市。
 *
 * 为什么需要它：地名解析会返回**同名异地**——实测查「Xi’an」返回了
 * 西安（陕西）、西安（湖南）、Xi’an（广东）、Xi’an（辽宁）四个候选，
 * 单纯按名字精确匹配会挑到广东那个村子，把驻地写到 1500 公里以外。
 * IP 服务本来已经给了城市中心坐标，用它做消歧比字符串匹配可靠得多。
 */
export function nearestCity(
  candidates: GeocodeCandidate[],
  latitude: number,
  longitude: number,
): GeocodeCandidate | undefined {
  let best: GeocodeCandidate | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const item of candidates) {
    const distance = distanceKm({ latitude, longitude }, item);
    if (distance < bestDistance) {
      best = item;
      bestDistance = distance;
    }
  }
  return best;
}
