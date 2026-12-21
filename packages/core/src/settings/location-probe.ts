import type { Logger, LocationPreference } from '@secretaryship/shared';
import { distanceKm, formatPlace, geocodeCity, nearestCity, pickCity } from '@secretaryship/shared';
import type { PreferencesStore } from '../preferences';
import type { SettingsService } from './service';

/**
 * 驻地自动探测（IP → 城市 → 坐标）。
 *
 * 几个刻意的取舍：
 *  - **不阻塞启动**：开机 3 秒后 fire-and-forget，断网/接口慢都不会拖着窗口不出来；
 *  - **一天最多一次**（距上次成功 > 24h），失败退避 10 分钟，避免断网时每 30 秒打接口；
 *  - **坐标交给 Open-Meteo 解析**，只把 IP 服务返回的城市名当输入。IP 服务给的经纬度
 *    通常停在运营商出口，解析一次反而更贴合"人住的城市"；解析不到时才退回它的坐标；
 *  - 探测到**变了**才问人；和已存的一样只更新 detectedAt，不打扰（§4.2）。
 *    "变了"按坐标判（2km 内算同一地点），不按名字判——同一座城有「西安」/「Xi’an」两种写法；
 *    解析失败退回的 IP 坐标只用来刷新时间，不改名。
 */

const PROBE_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** 不管上次成没成，10 分钟内不再打接口（失败退避 + 防抖） */
const FAILURE_BACKOFF_MS = 10 * 60 * 1000;
const STARTUP_DELAY_MS = 3_000;
const LOOKUP_TIMEOUT_MS = 4_000;
/**
 * 2km 内算"同一个地方"。
 * 同一座城的解析坐标与 IP 坐标本来就差几百米到一两公里（实测西安两种写法只差 40 米），
 * 但名字可能一个是「西安」、一个是 IP 服务的「Xi’an」——只比名字就会来回发提案。
 */
const SAME_PLACE_KM = 2;

interface IpGuess {
  city: string;
  region?: string;
  latitude?: number;
  longitude?: number;
}

interface ResolvedGuess {
  location: LocationPreference;
  /** true = 地名解析命中；false = 解析失败，退回 IP 服务的原始城市名与坐标 */
  fromGeocode: boolean;
}

interface IpLookup {
  name: string;
  url: string;
  parse: (data: Record<string, unknown>) => IpGuess | undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asNumber(value: unknown): number | undefined {
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
}

/**
 * 两家都免 Key，都走 HTTPS。
 * 第一家是国际服务（纯 JSON），第二家 api.ip.sb 在国内网络下更稳一些。
 * 任何一家挂了就换下一家；全挂就静默跳过——这条链路不值得为它加依赖或加 Key。
 * （曾试过百度的 qifu 免费接口，现在固定返回 404；ipapi.co 对无 Key 请求 403，都删掉了。）
 */
const IP_LOOKUPS: IpLookup[] = [
  {
    name: 'ipwho.is',
    url: 'https://ipwho.is/?fields=success,city,region,latitude,longitude',
    parse: (data) => {
      if (data.success === false) return undefined;
      const city = asText(data.city);
      if (!city) return undefined;
      return {
        city,
        region: asText(data.region) || undefined,
        latitude: asNumber(data.latitude),
        longitude: asNumber(data.longitude),
      };
    },
  },
  {
    name: 'api.ip.sb',
    url: 'https://api.ip.sb/geoip',
    parse: (data) => {
      const city = asText(data.city);
      if (!city) return undefined;
      return {
        city,
        region: asText(data.region) || undefined,
        latitude: asNumber(data.latitude),
        longitude: asNumber(data.longitude),
      };
    },
  },
];

export interface LocationProbeDeps {
  service: SettingsService;
  preferences: PreferencesStore;
  log: Logger;
}

export class LocationProbe {
  private lastAttemptAt = 0;
  private running = false;
  private startupTimer?: NodeJS.Timeout;

  constructor(private readonly deps: LocationProbeDeps) {}

  /** 开机后延迟探测；返回的取消函数用于退出时清理 */
  scheduleStartup(delayMs = STARTUP_DELAY_MS): () => void {
    this.startupTimer = setTimeout(() => {
      void this.probe('startup');
    }, delayMs);
    this.startupTimer.unref?.();
    return () => {
      if (this.startupTimer) clearTimeout(this.startupTimer);
    };
  }

  /** 每 30 秒 tick 调一次：只有满足节流条件才真的去打接口 */
  async maybeProbe(): Promise<void> {
    if (!this.shouldProbe()) return;
    await this.probe('tick');
  }

  private shouldProbe(): boolean {
    if (this.running) return false;
    // 有待确认的提案时不要再发新的（会把它顶掉）
    if (this.deps.service.pendingView()) return false;

    const location = this.deps.preferences.current().location;
    // 用户点过「保持」或手填过：自动探测到此为止，只能靠「重新定位」拉回来
    if (location?.source === 'manual') return false;

    const now = Date.now();
    if (now - this.lastAttemptAt < FAILURE_BACKOFF_MS) return false;

    const anchor = location?.detectedAt ?? 0;
    return now - anchor > PROBE_MIN_INTERVAL_MS;
  }

  /** 设置面板「重新定位」：把 source 拉回 auto 并立刻探一次 */
  async refresh(): Promise<{ ok: boolean; message: string; location?: LocationPreference }> {
    const location = this.deps.preferences.current().location;
    if (location) {
      // 清掉 declinedCity，否则同一个结果会被"拒绝过"的记忆挡住
      await this.deps.preferences.writeLocation({
        ...location,
        source: 'auto',
        declinedCity: undefined,
      });
    }
    this.lastAttemptAt = 0;
    const result = await this.probe('refresh');
    if (!result) return { ok: false, message: '这次没探测到，等会儿再试一次' };
    return {
      ok: true,
      message: result.changed ? `已更新为 ${formatPlace(result.location)}` : '和现在的一样',
      location: this.deps.preferences.current().location,
    };
  }

  private async probe(reason: 'startup' | 'tick' | 'refresh'): Promise<
    { changed: boolean; location: LocationPreference } | undefined
  > {
    if (this.running) return undefined;
    this.running = true;
    const now = Date.now();
    // 先记时间：失败也要退避，不能每 30 秒重试一次
    this.lastAttemptAt = now;

    try {
      const guess = await this.lookupIp();
      if (!guess) {
        this.deps.log.warn(`驻地探测（${reason}）失败：IP 定位服务都没有返回可用城市，保留原值`);
        return undefined;
      }

      const resolved = await this.resolve(guess);
      if (!resolved) {
        this.deps.log.warn(`驻地探测（${reason}）：城市「${guess.city}」解析不到坐标，保留原值`);
        return undefined;
      }
      const next = resolved.location;

      const current = this.deps.preferences.current().location;

      if (!current) {
        // 首次：静默填入，只弹一条胶囊（§4.2 / N12）
        await this.deps.service.applySilently({
          value: next,
          reason: `IP 探测（${reason}）`,
        });
        this.deps.log.info(`驻地首次自动定位：${formatPlace(next)}`);
        return { changed: true, location: next };
      }

      /*
       * "变没变"按坐标判，不按名字判：同一座城会被解析成「西安」，解析失败时又会退回
       * IP 的「Xi’an」，只比名字就会来回发提案（实测两次提案只差 40 米）。
       * 名字相等也走这里，否则同名不同写法、坐标差几公里时会生成一张「西安 → 西安」的卡。
       */
      if (distanceKm(current, next) <= SAME_PLACE_KM || current.name === next.name) {
        // 和已存的一样：只更新探测时间，不打扰；名字、坐标都保留现有的
        await this.deps.service.markDetected(next);
        return { changed: false, location: current };
      }

      /*
       * 回退出口只有 IP 精度（通常是运营商出口），还不够格拿来改名。
       * 有 current 时只用它刷新探测时间，等下一次解析成功再说。
       */
      if (!resolved.fromGeocode) {
        await this.deps.service.markDetected(next);
        this.deps.log.info(`驻地探测：城市「${guess.city}」解析失败，保留现有驻地「${current.name}」`);
        return { changed: false, location: current };
      }

      if (current.declinedCity && current.declinedCity === next.name) {
        // 用户拒绝过的结果，别再问第二遍
        this.deps.log.info(`驻地探测结果「${next.name}」曾被拒绝，跳过`);
        return undefined;
      }

      const outcome = await this.deps.service.proposeFromProgram({
        value: next,
        reason: `IP 探测显示你现在在${next.name}`,
      });
      return outcome.ok ? { changed: true, location: next } : undefined;
    } catch (err) {
      this.deps.log.warn('驻地探测异常，保留原值', err);
      return undefined;
    } finally {
      this.running = false;
    }
  }

  private async lookupIp(): Promise<IpGuess | undefined> {
    for (const lookup of IP_LOOKUPS) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), LOOKUP_TIMEOUT_MS);
      try {
        const res = await fetch(lookup.url, {
          signal: controller.signal,
          headers: { accept: 'application/json' },
        });
        if (!res.ok) {
          this.deps.log.debug(`IP 定位 ${lookup.name} 返回 HTTP ${res.status}`);
          continue;
        }
        const guess = lookup.parse(asRecord(await res.json()));
        if (guess) return guess;
      } catch (err) {
        this.deps.log.debug(`IP 定位 ${lookup.name} 不可用`, err);
      } finally {
        clearTimeout(timer);
      }
    }
    return undefined;
  }

  private async resolve(guess: IpGuess): Promise<ResolvedGuess | undefined> {
    const hasIpCoords = guess.latitude !== undefined && guess.longitude !== undefined;
    const candidates = await geocodeCity(guess.city, { count: 5, timeoutMs: LOOKUP_TIMEOUT_MS });

    /*
     * 有 IP 坐标时按**离它最近**挑，而不是按名字精确匹配：
     * 实测查「Xi’an」会同时返回西安（陕西）、西安（湖南）、Xi’an（广东）、Xi’an（辽宁），
     * 名字匹配挑到了广东那个村子，驻地被写到 1500 公里外。
     */
    let place = hasIpCoords
      ? nearestCity(candidates, guess.latitude!, guess.longitude!)
      : pickCity(candidates, guess.city);

    // 名字对上了但坐标差太远 = 同名异地，宁可不用它（改用 IP 自己的坐标）
    if (place && hasIpCoords) {
      const distance = distanceKm(
        { latitude: guess.latitude!, longitude: guess.longitude! },
        place,
      );
      if (distance > 300) place = undefined;
    }

    if (place) {
      return {
        location: {
          name: place.name,
          admin1: place.admin1 ?? guess.region,
          latitude: place.latitude,
          longitude: place.longitude,
          source: 'auto',
          detectedAt: Date.now(),
        },
        fromGeocode: true,
      };
    }

    /*
     * 解析不到才退回 IP 服务给的坐标：精度差一档，但总比"没定位"强。
     * 首次定位可以用它；已经有驻地时只用来刷新探测时间，不拿它改名（见 probe()）。
     */
    if (hasIpCoords) {
      return {
        location: {
          name: guess.city,
          admin1: guess.region,
          latitude: guess.latitude!,
          longitude: guess.longitude!,
          source: 'auto',
          detectedAt: Date.now(),
        },
        fromGeocode: false,
      };
    }
    return undefined;
  }
}
