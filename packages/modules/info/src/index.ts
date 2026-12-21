import {
  formatPlace,
  geocodeCity,
  pickCity,
  type LocationPreference,
  type ModuleContext,
  type RPModule,
  type ToolResult,
  type ToolSpec,
} from '@secretaryship/shared';

/* --------------------------- 天气代码表 --------------------------- */

const WMO: Record<number, string> = {
  0: '晴',
  1: '大致晴朗',
  2: '局部多云',
  3: '阴',
  45: '有雾',
  48: '雾凇',
  51: '小毛毛雨',
  53: '毛毛雨',
  55: '浓毛毛雨',
  56: '冻毛毛雨',
  57: '浓冻毛毛雨',
  61: '小雨',
  63: '中雨',
  65: '大雨',
  66: '冻雨',
  67: '强冻雨',
  71: '小雪',
  73: '中雪',
  75: '大雪',
  77: '雪粒',
  80: '阵雨',
  81: '强阵雨',
  82: '暴雨',
  85: '小阵雪',
  86: '大阵雪',
  95: '雷阵雨',
  96: '雷阵雨伴小冰雹',
  99: '雷阵雨伴大冰雹',
};

/*
 * 备用天气源：小米天气（免 Key 的公开接口）。
 *
 * 为什么需要它：`api.open-meteo.com` 在部分网络里会被整段拦掉（实测这台机器上
 * IPv4 直连超时、也没有 AAAA 记录），而 `geocoding-api.open-meteo.com` 是通的——
 * 于是「能解析地名、查不到天气」成了必现故障。备用源只用经纬度，正好和驻地坐标对得上。
 *
 * 天气码是彩云那套（与 WMO 不同），只映射常见的一批，认不出来的显示「未知」，
 * 不猜——猜错的天气比没有天气更糟。
 */
const XIAOMI_APP_KEY = 'weather20151024';
const XIAOMI_SIGN = 'zUFJoAR2ZVrVWYvS9uW2GXkjbTg=';
const XIAOMI_WEATHER: Record<string, string> = {
  '0': '晴',
  '1': '多云',
  '2': '阴',
  '3': '阵雨',
  '4': '雷阵雨',
  '5': '冰雹',
  '6': '雨夹雪',
  '7': '小雨',
  '8': '中雨',
  '9': '大雨',
  '10': '暴雨',
  '11': '大暴雨',
  '12': '特大暴雨',
  '13': '阵雪',
  '14': '小雪',
  '15': '中雪',
  '16': '大雪',
  '17': '暴雪',
  '18': '雾',
  '19': '冻雨',
  '20': '沙尘暴',
  '21': '小到中雨',
  '22': '中到大雨',
  '23': '大到暴雨',
  '24': '暴雨到大暴雨',
  '25': '大暴雨到特大暴雨',
  '26': '小到中雪',
  '27': '中到大雪',
  '28': '大到暴雪',
  '29': '浮尘',
  '30': '扬沙',
  '31': '强沙尘暴',
  '32': '浓雾',
  '33': '强浓雾',
  '34': '中度霾',
  '35': '重度霾',
  '36': '严重霾',
  '37': '大雾',
};

/** Open-Meteo 刚失败过的这段时间里直接走备用源，免得每次问天气都先卡满一次超时 */
const OPEN_METEO_COOLDOWN_MS = 5 * 60_000;

/** 驻地名字太长时截断，避免确认卡/提示词被一句话撑爆 */
const CITY_MAX_CHARS = 30;
/** reason 是审计里最有价值的一列，但没必要让它超过一句话 */
const REASON_MAX_CHARS = 120;

/** 比 count=1 更稳的那档候选数；「朝阳」「南山」「滨江」靠它才能挑对 */
const GEOCODE_COUNT = 5;

const NOT_FOUND_HINT = '换个说法（例如「杭州市」）再试';

interface InfoConfig {
  defaultCity: string;
  news: {
    cacheMinutes: number;
    limit: number;
    feeds: Array<{ name: string; url: string }>;
  };
}

const DEFAULT_CONFIG: InfoConfig = {
  defaultCity: '北京',
  news: {
    cacheMinutes: 10,
    limit: 5,
    feeds: [
      { name: '少数派', url: 'https://sspai.com/feed' },
      { name: 'Solidot', url: 'https://www.solidot.org/index.rss' },
    ],
  },
};

interface NewsItem {
  title: string;
  link: string;
  source: string;
  publishedAt?: string;
}

function decodeEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/<[^>]+>/g, '')
    .trim();
}

/** 极简 RSS / Atom 解析（不引入 xml 依赖，够用即可） */
function parseFeed(xml: string, source: string, limit: number): NewsItem[] {
  const items: NewsItem[] = [];
  const blocks = xml.match(/<(item|entry)[\s>][\s\S]*?<\/(item|entry)>/g) ?? [];
  for (const block of blocks) {
    if (items.length >= limit) break;
    const title = /<title[^>]*>([\s\S]*?)<\/title>/.exec(block)?.[1];
    const linkTag = /<link[^>]*href="([^"]+)"/.exec(block)?.[1] ?? /<link[^>]*>([\s\S]*?)<\/link>/.exec(block)?.[1];
    const date = /<(pubDate|published|updated)[^>]*>([\s\S]*?)<\/\1>/.exec(block)?.[2];
    if (!title) continue;
    items.push({
      title: decodeEntities(title).slice(0, 120),
      link: (linkTag ?? '').trim(),
      source,
      publishedAt: date ? new Date(date.trim()).toISOString() : undefined,
    });
  }
  return items;
}

async function fetchWithTimeout(url: string, ms = 8000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; SecretaryShipBot/0.1)',
        accept: 'application/json, application/rss+xml, application/xml, text/xml, */*',
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

/** 模型偶尔会把字符串参数写成数字，统一在入口收一次，别让下游各自猜 */
function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 信息模块：时间 / 天气 / 资讯。
 * 第三方接口全部做了超时与降级，断网时返回「拿不到」，绝不阻塞对话。
 *
 * 驻地（settings.json 的 location）是本模块唯一的可变状态出口：
 * 天气每次现读、set_location 通过 ctx.settings 走主程序的审批链路。
 */
export function createInfoModule(): RPModule {
  let ctxRef: ModuleContext | undefined;
  let config: InfoConfig = DEFAULT_CONFIG;
  let newsCache: { at: number; items: NewsItem[] } | undefined;
  /** 备用源冷却截止时间（见 fetchWeatherAt 的注释） */
  let openMeteoDownUntil = 0;
  /**
   * 港区（角色那边）的天气：与驻地同一份真实天气，但在提示词里以「你那边·港区」的口径给出。
   * 只缓存摘要，TTL 内不重复请求；失败时退避，避免每轮都卡在网络上。
   */
  const OWN_WEATHER_TTL_MS = 15 * 60_000;
  const OWN_WEATHER_RETRY_MS = 5 * 60_000;
  let ownWeather: { at: number; key: string; text: string } | undefined;
  let ownWeatherRefreshing = false;
  let ownWeatherNextTryAt = 0;

  /** 三件恒有的工具；set_location 是按档位动态加进去的（见 get tools 里的注释） */
  const BASE_TOOLS: ToolSpec[] = [
    {
      name: 'get_time',
      description: '获取当前本地日期、时间和星期。对方问"现在几点""今天星期几"时调用。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'get_weather',
      description:
        '查询某个城市的当前天气，以及今天和明天的温度范围、降水概率。' +
        '对方问天气、气温、要不要带伞时调用；问「明天」也能答，返回值里带明日字段。' +
        '你那边（港区）的天气已写在提示词【你那边】里，不要用本工具查自己那边。',
      parameters: {
        type: 'object',
        properties: {
          city: {
            type: 'string',
            description: '城市中文名，例如"北京""上海"。省略就用对方的驻地。',
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'get_news',
      description: '获取最新资讯标题列表。对方问"有什么新闻""最近发生什么"时调用。',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: '条数，默认 5，最多 10。' },
        },
        additionalProperties: false,
      },
    },
  ];

  /**
   * 专用工具而不是通用 setter：能改哪个键由这个 schema 决定，
   * 模型编不出 apiKey 这种参数来跟人谈条件（见 SETTINGS_PLAN §5.4）。
   */
  const SET_LOCATION_TOOL: ToolSpec = {
    name: 'set_location',
    // 把"只有返回成功才算改好"写进 description：这句话是唯一能每轮都出现在模型眼前的约束
    description:
      '修改对方的驻地（所在城市）。对方说自己搬了家、或让你记住他在哪个城市时调用。' +
      '改完天气和问候都会用新城市。只有本工具返回成功才能说"已经改好了"。',
    parameters: {
      type: 'object',
      properties: {
        city: { type: 'string', description: '中文城市名或区名，例如"杭州""滨江"。' },
        reason: {
          type: 'string',
          description: '对方原话的依据，一句话，例如"对方说搬到杭州了"。',
        },
      },
      required: ['city', 'reason'],
      additionalProperties: false,
    },
  };

  /**
   * 现读驻地，不缓存。
   * 为什么每次现读：onInit 只跑一次，而 location 会在运行中被审批链路改掉，
   * 缓存一份就等于"改完设置天气不变"（这正是本模块要修的老 bug）。
   */
  function currentLocation(): LocationPreference | undefined {
    // preferences 在类型上是必填的，但这里要容忍"只跑部分模块"的调试形态：
    // 让它在 buildPromptBlock 里每轮抛异常，代价比少显示一行驻地大得多。
    const prefs = ctxRef?.preferences;
    const loc = prefs?.current().location;
    if (!loc) return undefined;
    // settings.json 是可以被人手改的：坐标坏了就当没定位，退回默认城市，
    // 总比拿 NaN 去请求接口、然后把「?°C」端给提督强。
    if (!Number.isFinite(loc.latitude) || !Number.isFinite(loc.longitude)) return undefined;
    return loc;
  }

  /** Open-Meteo 主源：数据最全（含体感、降水概率），能连上就用它 */
  async function fetchOpenMeteo(
    latitude: number,
    longitude: number,
    label: string,
  ): Promise<ToolResult> {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}` +
      '&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m' +
      '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code' +
      '&timezone=auto&forecast_days=2';
    try {
      const forecastRes = await fetchWithTimeout(url, 4_000);
      if (!forecastRes.ok) return { ok: false, error: `Open-Meteo 返回 HTTP ${forecastRes.status}` };
      const data = (await forecastRes.json()) as {
        current?: Record<string, number>;
        daily?: Record<string, number[]>;
      };
      const current = data.current ?? {};
      const daily = data.daily ?? {};
      const description = WMO[current.weather_code ?? -1] ?? '未知';
      return {
        ok: true,
        data: {
          城市: label,
          天气: description,
          当前温度: `${current.temperature_2m ?? '?'}°C`,
          体感温度: `${current.apparent_temperature ?? '?'}°C`,
          湿度: `${current.relative_humidity_2m ?? '?'}%`,
          风速: `${current.wind_speed_10m ?? '?'} km/h`,
          今日温度: `${daily.temperature_2m_min?.[0] ?? '?'}°C ~ ${daily.temperature_2m_max?.[0] ?? '?'}°C`,
          今日降水概率: `${daily.precipitation_probability_max?.[0] ?? '?'}%`,
          明日天气: WMO[daily.weather_code?.[1] ?? -1] ?? '未知',
          明日温度: `${daily.temperature_2m_min?.[1] ?? '?'}°C ~ ${daily.temperature_2m_max?.[1] ?? '?'}°C`,
          明日降水概率: `${daily.precipitation_probability_max?.[1] ?? '?'}%`,
          数据来源: 'Open-Meteo',
        },
      };
    } catch (err) {
      const aborted = err instanceof Error && err.name === 'AbortError';
      return {
        ok: false,
        error: aborted ? 'Open-Meteo 超时（4 秒）' : `Open-Meteo 连不上（${err instanceof Error ? err.message : String(err)}）`,
      };
    }
  }

  /** 小米的每日天气是两个码（白天 / 夜间），相同就只写一个，例如「小雨转阴」 */
  function xiaomiDailyWeather(value?: { from?: string; to?: string }): string {
    if (!value) return '未知';
    const day = XIAOMI_WEATHER[String(value.from ?? '')] ?? '未知';
    const night = XIAOMI_WEATHER[String(value.to ?? '')] ?? '未知';
    return day === night ? day : `${day}转${night}`;
  }

  /** 备用源：小米天气（只用经纬度，正好是驻地里存的那两个数） */
  async function fetchXiaomiWeather(
    latitude: number,
    longitude: number,
    label: string,
  ): Promise<ToolResult> {
    const url =
      'https://weatherapi.market.xiaomi.com/wtr-v3/weather/all' +
      `?latitude=${latitude}&longitude=${longitude}&locale=zh_cn&isDaylight=1` +
      `&isGlobal=false&days=2&appKey=${XIAOMI_APP_KEY}&sign=${encodeURIComponent(XIAOMI_SIGN)}`;
    try {
      const res = await fetchWithTimeout(url, 8_000);
      if (!res.ok) return { ok: false, error: `小米天气返回 HTTP ${res.status}` };
      const data = (await res.json()) as {
        errCode?: number;
        current?: Record<string, any>;
        forecastDaily?: {
          temperature?: { value?: Array<{ from?: string; to?: string }> };
          precipitationProbability?: { value?: Array<string | number> };
          weather?: { value?: Array<{ from?: string; to?: string }> };
        };
      };
      if (data.errCode) return { ok: false, error: `小米天气报错（errCode ${data.errCode}）` };
      const current = data.current ?? {};
      const today = data.forecastDaily?.temperature?.value?.[0];
      const rain = data.forecastDaily?.precipitationProbability?.value?.[0];
      const tomorrow = data.forecastDaily?.temperature?.value?.[1];
      const tomorrowRain = data.forecastDaily?.precipitationProbability?.value?.[1];
      const tomorrowWeather = data.forecastDaily?.weather?.value?.[1];
      return {
        ok: true,
        data: {
          城市: label,
          天气: XIAOMI_WEATHER[String(current.weather ?? '')] ?? '未知',
          当前温度: `${current.temperature?.value ?? '?'}°C`,
          体感温度: `${current.feelsLike?.value ?? '?'}°C`,
          湿度: `${current.humidity?.value ?? '?'}%`,
          风速: `${current.wind?.speed?.value ?? '?'} km/h`,
          今日温度: `${today?.to ?? '?'}°C ~ ${today?.from ?? '?'}°C`,
          今日降水概率: `${rain ?? '?'}%`,
          明日天气: xiaomiDailyWeather(tomorrowWeather),
          明日温度: `${tomorrow?.to ?? '?'}°C ~ ${tomorrow?.from ?? '?'}°C`,
          明日降水概率: `${tomorrowRain ?? '?'}%`,
          数据来源: '小米天气（Open-Meteo 不可达时的备用源）',
        },
      };
    } catch (err) {
      const aborted = err instanceof Error && err.name === 'AbortError';
      return {
        ok: false,
        error: aborted
          ? '小米天气超时（8 秒）'
          : `小米天气连不上（${err instanceof Error ? err.message : String(err)}）`,
      };
    }
  }

  /**
   * 按坐标取天气；参数解析 / 驻地 / 默认城市三条路最终都落到这里。
   *
   * 主备关系是刻意的：Open-Meteo 数据最全，但它在本机当前网络里被整段拦掉
   * （geocoding 通、forecast 不通），所以失败后 5 分钟内直接用备用源，
   * 不让用户每问一次天气都先等满一次超时。
   */
  async function fetchWeatherAt(latitude: number, longitude: number, label: string): Promise<ToolResult> {
    if (Date.now() >= openMeteoDownUntil) {
      const primary = await fetchOpenMeteo(latitude, longitude, label);
      if (primary.ok) return primary;

      openMeteoDownUntil = Date.now() + OPEN_METEO_COOLDOWN_MS;
      ctxRef?.log.warn(`${primary.error}；改用小米天气，5 分钟内直接走备源`);
      const fallback = await fetchXiaomiWeather(latitude, longitude, label);
      if (fallback.ok) return fallback;
      return { ok: false, error: `两个天气源都不可用：${primary.error}；${fallback.error}` };
    }

    const fallback = await fetchXiaomiWeather(latitude, longitude, label);
    if (fallback.ok) return fallback;
    // 备用源也挂了：可能是断网。把冷却清掉，下次重新试主源
    openMeteoDownUntil = 0;
    return { ok: false, error: `天气暂时查不到（${fallback.error}），等会儿再试` };
  }

  /** 把天气工具返回压成一行提示词摘要；字段不全都容忍，拿不到就返回空串 */
  function ownWeatherSummary(data: Record<string, unknown>): string {
    const weather = String(data['天气'] ?? '').trim();
    if (!weather || weather === '未知') return '';
    const parts = [weather];
    const current = String(data['当前温度'] ?? '').trim();
    const today = String(data['今日温度'] ?? '').trim();
    const rain = String(data['今日降水概率'] ?? '').trim();
    if (current && !current.includes('?')) parts.push(`现在 ${current}`);
    if (today && !today.includes('?') && today !== '?°C ~ ?°C') parts.push(`今天 ${today}`);
    if (rain && !rain.includes('?')) parts.push(`降水概率 ${rain}`);
    return parts.join('，');
  }

  /** 刷新港区天气缓存；失败静默等待下次重试，不阻塞对话 */
  async function refreshOwnWeather(): Promise<void> {
    if (ownWeatherRefreshing) return;
    const loc = currentLocation();
    if (!loc && !config.defaultCity.trim()) return;
    const key = loc ? `${loc.latitude},${loc.longitude}` : '';
    const now = Date.now();
    if (ownWeather && ownWeather.key === key && now - ownWeather.at < OWN_WEATHER_TTL_MS) return;
    if (now < ownWeatherNextTryAt) return;
    ownWeatherRefreshing = true;
    try {
      const res = await getWeather('');
      if (res.ok && res.data) {
        const text = ownWeatherSummary(res.data as Record<string, unknown>);
        if (text) {
          ownWeather = { at: Date.now(), key, text };
          ownWeatherNextTryAt = 0;
          return;
        }
      }
      ownWeatherNextTryAt = Date.now() + OWN_WEATHER_RETRY_MS;
    } catch (err) {
      ctxRef?.log.debug(`港区天气刷新失败：${err instanceof Error ? err.message : String(err)}`);
      ownWeatherNextTryAt = Date.now() + OWN_WEATHER_RETRY_MS;
    } finally {
      ownWeatherRefreshing = false;
    }
  }

  /** 按城市名取天气：只在这一层做地名解析，失败就报找不到，绝不往下瞎猜坐标 */
  async function getWeatherByCity(city: string): Promise<ToolResult> {
    // count 必须 >1。「朝阳」「南山」「滨江」在 count=1 时会解析到别的城市，
    // 或者干脆解析不到区县；多取几条交给 pickCity 按名字挑。
    const candidates = await geocodeCity(city, { count: GEOCODE_COUNT });
    if (candidates.length === 0) {
      // geocodeCity 把网络错误也吞成空数组，这里只能记 debug 便于事后区分是断网还是地名不对
      ctxRef?.log.debug(`地名解析没有「${city}」的候选（可能断网，也可能是地名写法）`);
      return { ok: false, error: `找不到城市「${city}」（网络不通时也会这样，等会儿再试）` };
    }
    const place = pickCity(candidates, city);
    if (!place) return { ok: false, error: `找不到城市「${city}」` };
    return await fetchWeatherAt(place.latitude, place.longitude, formatPlace(place));
  }

  /**
   * 天气取值优先级（SETTINGS_PLAN §4.4）：
   *   工具参数 city > 驻地坐标 > config/info.json 的 defaultCity > 明确报错
   */
  async function getWeather(cityArg: string): Promise<ToolResult> {
    // 1. 提督当轮点名的城市：他问"上海天气"时必须以他说的为准
    if (cityArg) return await getWeatherByCity(cityArg);

    // 2. 驻地：存的是坐标，直接用，跳过一次地名解析——这就是"坐标固定 + 热生效"的落点
    const location = currentLocation();
    if (location) {
      const label = formatPlace(location) || '当前位置';
      return await fetchWeatherAt(location.latitude, location.longitude, label);
    }

    // 3. 默认城市：保留 config/info.json 的老语义，没有驻地时兜底
    const fallbackCity = config.defaultCity.trim();
    if (fallbackCity) return await getWeatherByCity(fallbackCity);

    // 4. 都没配：问一句比编一个城市强
    return { ok: false, error: '还不知道对方在哪个城市，问一句或者让我改一下驻地' };
  }

  /**
   * set_location 的整条流程：校验入参 → 解析成坐标 → 交给主程序提案。
   * 解析失败必须"本次作废、不写"：宁可这一轮没改成，也不能把猜出来的坐标存成驻地。
   */
  async function setLocation(city: string, reasonInput: string): Promise<ToolResult> {
    if (!city) {
      return { ok: false, error: 'city 不能为空，要填中文城市名（例如「杭州」）' };
    }
    if (city.length > CITY_MAX_CHARS) {
      return { ok: false, error: `城市名太长了（最多 ${CITY_MAX_CHARS} 字），说个地名就行` };
    }
    if (!reasonInput) {
      return { ok: false, error: 'reason 不能为空，要用一句话写清对方的原话依据（例如「对方说搬到杭州了」）' };
    }
    // 依据超长截断而不是报错：理由长短不该挡住一次合理的修改
    const reason = reasonInput.slice(0, REASON_MAX_CHARS);

    const settings = ctxRef?.settings;
    if (!settings) return { ok: false, error: '设置写入通道不可用' };

    const candidates = await geocodeCity(city, { count: GEOCODE_COUNT });
    if (candidates.length === 0) {
      ctxRef?.log.debug(`set_location 解析「${city}」没有候选`);
      return { ok: false, error: `没有找到「${city}」，${NOT_FOUND_HINT}` };
    }
    const picked = pickCity(candidates, city);
    if (!picked) return { ok: false, error: `没有找到「${city}」，${NOT_FOUND_HINT}` };

    const value: LocationPreference = {
      name: picked.name,
      admin1: picked.admin1,
      latitude: picked.latitude,
      longitude: picked.longitude,
      source: 'model',
      detectedAt: Date.now(),
    };

    // 校验 / 审批 / CAS / 审计全在主程序里，模块这边只负责把口语变成结构化值
    const outcome = await settings.propose({
      key: 'location',
      value,
      reason,
      tool: 'set_location',
    });
    if (!outcome.ok) return { ok: false, error: outcome.error ?? '修改没有成功', declined: outcome.declined };
    return { ok: true, data: outcome.data };
  }

  async function getNews(limit: number): Promise<ToolResult> {
    const cacheMs = Math.max(1, config.news.cacheMinutes) * 60_000;
    if (newsCache && Date.now() - newsCache.at < cacheMs) {
      return { ok: true, data: { 资讯: newsCache.items.slice(0, limit), 缓存: true } };
    }

    const collected: NewsItem[] = [];
    const errors: string[] = [];
    for (const feed of config.news.feeds) {
      try {
        const res = await fetchWithTimeout(feed.url);
        if (!res.ok) {
          errors.push(`${feed.name}: HTTP ${res.status}`);
          continue;
        }
        const xml = await res.text();
        collected.push(...parseFeed(xml, feed.name, limit));
      } catch (err) {
        errors.push(`${feed.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (collected.length >= limit * 2) break;
    }

    if (collected.length === 0) {
      return { ok: false, error: `资讯源暂时都取不到（${errors.join('；')}）` };
    }
    newsCache = { at: Date.now(), items: collected };
    return { ok: true, data: { 资讯: collected.slice(0, limit) } };
  }

  return {
    id: 'info',
    displayName: '信息模块',
    status: 'ready',

    /**
     * 用 getter 而不是固定数组：档位可以在运行中切换，registry 每次调用都会重读 module.tools，
     * 这里就重新求值。off 档选择"不注册"而不是"注册了再拒绝"——模型看不见这个工具，
     * 就不会答应一件它做不到的事，还省掉每轮那段 schema token（SETTINGS_PLAN §5.1）。
     */
    get tools() {
      const list = [...BASE_TOOLS];
      // 通道没注入（比如只跑部分模块的调试形态）时也不暴露：看不见工具 > 看见了却用不了
      if (ctxRef?.settings && ctxRef.settings.tier() !== 'off') list.push(SET_LOCATION_TOOL);
      return list;
    },

    async onInit(ctx) {
      ctxRef = ctx;
      config = await ctx.readConfigJson<InfoConfig>('info.json', DEFAULT_CONFIG);
      const tier = ctx.settings?.tier() ?? '未注入';
      ctx.log.info(
        `默认城市 ${config.defaultCity}（没有驻地时兜底），资讯源 ${config.news.feeds.length} 个` +
          `（天气 Open-Meteo 免 Key，设置档位 ${tier}）`,
      );
      // 预热港区天气缓存（后台，不阻塞启动）
      void refreshOwnWeather();
    },

    async callTool(name, args): Promise<ToolResult> {
      const params = (args ?? {}) as { city?: unknown; limit?: unknown; reason?: unknown };
      try {
        switch (name) {
          case 'get_time': {
            const now = new Date();
            return {
              ok: true,
              data: {
                日期: now.toLocaleDateString('zh-CN'),
                时间: now.toLocaleTimeString('zh-CN', { hour12: false }),
                星期: now.toLocaleDateString('zh-CN', { weekday: 'long' }),
                时区: Intl.DateTimeFormat().resolvedOptions().timeZone,
              },
            };
          }
          case 'get_weather':
            return await getWeather(asText(params.city));
          case 'set_location':
            return await setLocation(asText(params.city), asText(params.reason));
          case 'get_news': {
            const limit = Math.min(
              Math.max(Number(params.limit) || config.news.limit, 1),
              10,
            );
            return await getNews(limit);
          }
          default:
            return { ok: false, error: `信息模块不支持工具 ${name}` };
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctxRef?.log.warn(`工具 ${name} 失败：${message}`);
        return { ok: false, error: message };
      }
    },

    /**
     * 只返回这一行，由主程序拼在每轮消息末尾。
     * 为什么不进 system prompt：那是稳定前缀，改一次驻地就把整段 prompt 缓存打废（§4.5）。
     * 没定位过就返回 null——一个 token 都不花。
     */
    async buildPromptBlock(): Promise<string | null> {
      const location = currentLocation();
      if (!location) return null;
      const lines = [`【对方所在】${formatPlace(location)}`];
      const key = `${location.latitude},${location.longitude}`;
      const cached = ownWeather && ownWeather.key === key ? ownWeather : undefined;
      // 不在对话关键路径上等网络：有缓存就先用，过期/缺失时后台刷新
      if (!cached || Date.now() - cached.at >= OWN_WEATHER_TTL_MS) void refreshOwnWeather();
      if (cached) {
        lines.push(
          `【你那边】港区：${cached.text}。这是你那边港区的天气，直接知道即可，不用查工具。`,
        );
      }
      return lines.join('\n');
    },

    async onTick(now) {
      // 每天 6 点后第一次 tick 主动刷新一次资讯缓存
      const cacheMs = Math.max(1, config.news.cacheMinutes) * 60_000;
      if (now.getHours() >= 6 && (!newsCache || Date.now() - newsCache.at > cacheMs * 6)) {
        void getNews(config.news.limit);
      }
      // 港区天气过期时在后台刷新（记录/工具失败会退避，不会每 tick 都打网络）
      if (currentLocation()) void refreshOwnWeather();
    },

    describe() {
      const location = currentLocation();
      return {
        默认城市: config.defaultCity,
        驻地: location ? formatPlace(location) : '未定位',
        资讯源: config.news.feeds.map((f) => f.name),
        资讯缓存条数: newsCache?.items.length ?? 0,
      };
    },
  };
}
