import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import type { Dirent } from 'node:fs';
import {
  DEFAULT_EMOTION,
  EMOTION_LABELS,
  emotionDefaults,
  resolveEmotion,
  type Emotion,
  type EmotionOption,
  type Logger,
  type PersonaEmotionView,
  type PersonaMedium,
  type PersonaSource,
  type PersonaView,
} from '@secretaryship/shared';
import type { PreferencesStore } from './preferences';

/** models/<id>/persona.json 的结构 */
interface PersonaFile {
  id?: string;
  name?: string;
  description?: string;
  defaultEmotion?: string;
  scale?: number;
  anchor?: 'bottom' | 'center';
  /** 表情键 → 图片相对路径；也可以写成 { file, variants, label, system, resting, pause, beat } 自定义中文名 */
  emotions?: Record<
    string,
    | string
    | {
        file?: string;
        /** 手写的额外变体（一般不用写：art/<表情>/ 里的图会自动收进来） */
        variants?: string[];
        label?: string;
        system?: boolean;
        resting?: boolean;
        pause?: boolean;
        beat?: number;
      }
  >;
  /** 可选：程序发起的提醒（远征到点）用什么口吻，一句话即可；留空 = 不额外约束 */
  reminderVoice?: string;
  /** 可选：摘要等第三人称叙述里怎么称呼对方；留空 = 「提督」 */
  userTitle?: string;
  /** 可选：交流媒介预设；目前只有 screen，省略或未知按 screen */
  medium?: PersonaMedium;
}

/** 以 _ 或 . 开头的目录不当作人格（_template 就是这么被跳过的） */
const SKIP_PREFIX = /^[_.]/;

/** 认哪些立绘文件；同一表情的多张图就靠这些扩展名区分 */
const IMAGE_EXT = /\.(png|jpe?g|webp)$/i;

interface ArtScan {
  /** 文件夹名 → 文件夹内所有图片（相对人格目录的路径） */
  folders: Map<string, string[]>;
  /** 平铺图片的文件名（去扩展名）→ 路径 */
  flat: Map<string, string>;
}

/** 构建视图时的中间结构：一个表情 + 它的全部候选图 */
interface EmotionMeta {
  key: string;
  label: string;
  system: boolean;
  resting: boolean;
  pause: boolean;
  beat: number;
  paths: string[];
}

/** 列一个目录里的图片名（不递归、跳过 _ / . 开头） */
function listImages(dir: string): string[] {
  let entries: Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && !SKIP_PREFIX.test(entry.name) && IMAGE_EXT.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

/**
 * 扫 art/：
 *  - art/<表情>/ 里的所有图片 = 该表情的变体；
 *  - art/<表情>.png 这种平铺图也算一张，键取文件名（去扩展名）。
 *
 * 这就是「零配置」模式的全部信息来源：文件夹名就是表情键。
 */
function scanArt(dir: string): ArtScan {
  const folders = new Map<string, string[]>();
  const flat = new Map<string, string>();

  let entries: Dirent[];
  try {
    entries = fs.readdirSync(path.join(dir, 'art'), { withFileTypes: true });
  } catch {
    return { folders, flat };
  }
  entries = [...entries].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));

  for (const entry of entries) {
    if (SKIP_PREFIX.test(entry.name)) continue;
    if (entry.isDirectory()) {
      const images = listImages(path.join(dir, 'art', entry.name));
      if (images.length > 0) {
        folders.set(
          entry.name,
          images.map((name) => `art/${entry.name}/${name}`),
        );
      }
      continue;
    }
    if (entry.isFile() && IMAGE_EXT.test(entry.name)) {
      const key = entry.name.replace(IMAGE_EXT, '');
      if (key && !flat.has(key)) flat.set(key, `art/${entry.name}`);
    }
  }

  return { folders, flat };
}

function backupStamp(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const FALLBACK_PROMPT = (name: string): string =>
  `你是「${name}」，请始终以这个身份与用户对话。\n称呼用户为「你」，回复简短自然，每次 1~3 句。`;

export interface PersonaRegistryOptions {
  modelsDir: string;
  /** 应用设置（当前人格记在这里，避免多个模块各写一份） */
  preferences: PreferencesStore;
  log: Logger;
}

/**
 * 人格注册表。
 *
 * 目录约定（一个角色一个文件夹，可整体复制/备份）：
 *   models/<id>/persona.json   元信息（显示名、默认表情、立绘映射）
 *   models/<id>/persona.md     人设正文（system prompt 主体）
 *   models/<id>/art/*.png      立绘
 *   models/<id>/memory/        该人格的长期记忆（记忆模块的数据落在这里）
 */
export class PersonaRegistry implements PersonaSource {
  private views: PersonaView[] = [];
  private readonly dirs = new Map<string, string>();
  private activeIdValue = '';

  constructor(private readonly options: PersonaRegistryOptions) {}

  /* ------------------------------ 扫描 ------------------------------ */

  async load(): Promise<void> {
    await fsp.mkdir(this.options.modelsDir, { recursive: true });

    // 显式标注 Dirent[]，否则 catch 兜底会把类型退化成 string | Dirent
    const entries: Dirent[] = await fsp
      .readdir(this.options.modelsDir, { withFileTypes: true })
      .catch(() => [] as Dirent[]);

    const views: PersonaView[] = [];
    this.dirs.clear();

    for (const entry of entries) {
      if (!entry.isDirectory() || SKIP_PREFIX.test(entry.name)) continue;

      const dir = path.join(this.options.modelsDir, entry.name);
      const configPath = path.join(dir, 'persona.json');

      let file: PersonaFile | undefined;
      try {
        const raw = await fsp.readFile(configPath, 'utf8');
        const parsed = JSON.parse(String(raw)) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          this.options.log.warn(`人格「${entry.name}」的 persona.json 顶层不是对象，已跳过`);
          continue;
        }
        file = parsed as PersonaFile;
      } catch (err) {
        // 文件存在但解析失败 ≠ 没写配置：前者说明用户写坏了，跳过并报错，别静默走零配置
        if (fs.existsSync(configPath)) {
          this.options.log.warn(`人格「${entry.name}」的 persona.json 无法解析，已跳过`, err);
          continue;
        }
      }

      // 不写 persona.json 也能用：只要有人设正文，表情由 art/ 自动发现
      if (!file) {
        if (!fs.existsSync(path.join(dir, 'persona.md'))) {
          this.options.log.warn(`人格「${entry.name}」缺少 persona.json 和 persona.md，已跳过`);
          continue;
        }
        file = {};
      }

      const id = (file.id ?? entry.name).trim() || entry.name;
      if (this.dirs.has(id)) {
        this.options.log.warn(`人格 id「${id}」重复，${entry.name} 已被忽略`);
        continue;
      }

      const view = this.buildView(id, dir, file);
      views.push(view);
      this.dirs.set(id, dir);

      // 记忆目录随人格自动就位（现在还没有内容，先把位置占好）
      await fsp.mkdir(path.join(dir, 'memory'), { recursive: true });
    }

    if (views.length === 0) {
      this.options.log.warn('models/ 下没有可用人格，正在生成一个默认人格占位');
      const created = await this.createFallbackPersona();
      views.push(created.view);
      this.dirs.set(created.view.id, created.dir);
    }

    views.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    this.views = views;

    // 恢复上次选择的人格
    const remembered = this.options.preferences.current().activePersona;
    this.activeIdValue =
      remembered && views.some((view) => view.id === remembered) ? remembered : (views[0] as PersonaView).id;

    this.options.log.info(
      `人格 ${views.length} 个：${views.map((v) => v.name).join('、')}（当前：${this.active()?.name ?? '无'}）`,
    );
  }

  private buildView(id: string, dir: string, file: PersonaFile): PersonaView {
    const scan = scanArt(dir);
    const declaredEntries = Object.entries(file.emotions ?? {});
    /** 没有写 emotions（或写成空的）= 零配置模式：art/ 里有什么就用什么 */
    const autoMode = declaredEntries.length === 0;

    const metas: EmotionMeta[] = [];
    const seenKeys = new Set<string>();
    const seenPaths = new Map<string, Set<string>>();

    const addPaths = (meta: EmotionMeta, paths: string[]): void => {
      let seen = seenPaths.get(meta.key);
      if (!seen) {
        seen = new Set<string>();
        seenPaths.set(meta.key, seen);
      }
      for (const raw of paths) {
        const relative = String(raw ?? '')
          .trim()
          .replace(/\\/g, '/');
        if (!relative) continue;
        const normalized = relative.toLowerCase();
        if (seen.has(normalized)) continue;
        seen.add(normalized);
        meta.paths.push(relative);
      }
    };

    if (autoMode) {
      // 文件夹名 / 文件名就是表情键；art/ 里有什么就排什么（按名字排，保证每次启动顺序一致）
      const keys = [...new Set([...scan.folders.keys(), ...scan.flat.keys()])].sort((a, b) =>
        a.localeCompare(b, 'zh-CN'),
      );
      for (const key of keys) {
        const defaults = emotionDefaults(key);
        const meta: EmotionMeta = {
          key,
          label: EMOTION_LABELS[key] ?? key,
          system: defaults?.system === true,
          resting: defaults?.resting === true,
          pause: defaults?.pause === true,
          beat: defaults?.beat ?? 0,
          paths: [],
        };
        addPaths(meta, [...(scan.folders.get(key) ?? []), ...(scan.flat.get(key) ? [scan.flat.get(key) as string] : [])]);
        metas.push(meta);
      }
    } else {
      for (const [rawKey, value] of declaredEntries) {
        const key = rawKey.trim();
        if (!key || seenKeys.has(key)) continue;

        let relative = '';
        let label = '';
        let system = false;
        let resting = false;
        let pause = false;
        let beat = 0;
        const variants: string[] = [];
        if (typeof value === 'string') {
          relative = value.trim();
        } else if (value && typeof value === 'object') {
          relative = String(value.file ?? '').trim();
          if (Array.isArray(value.variants)) {
            for (const item of value.variants) {
              const path = String(item ?? '').trim();
              if (path) variants.push(path);
            }
          }
          label = String(value.label ?? '').trim();
          system = value.system === true;
          resting = value.resting === true;
          pause = value.pause === true;
          beat =
            typeof value.beat === 'number' && Number.isFinite(value.beat)
              ? Math.max(0, Math.min(2000, Math.round(value.beat)))
              : 0;
        }

        /*
         * 文件夹生成的裸条目（只有 label，没有 file / variants / 手动字段）
         * 先按规范表套上 pause / beat / system / resting；手写过的条目一律不动。
         */
        const declaredMeta =
          typeof value === 'object' &&
          value !== null &&
          ('pause' in value || 'beat' in value || 'system' in value || 'resting' in value);
        if (!relative && variants.length === 0 && !declaredMeta) {
          const defaults = emotionDefaults(key) ?? (label ? emotionDefaults(label) : undefined);
          if (defaults) {
            system = defaults.system === true;
            resting = defaults.resting === true;
            pause = defaults.pause === true;
            beat = defaults.beat ?? 0;
          }
        }

        /*
         * 显示池 = 显式 file + 显式 variants + art/<key>/ 里的全部图。
         * 只有没写 file 时才收平铺的 art/<key>.png：写了 file 就说明用户
         * 明确指定了图，别把旁边同名草稿也塞进来。
         */
        const paths = [...(relative ? [relative] : []), ...variants, ...(scan.folders.get(key) ?? [])];
        if (!relative) {
          const flat = scan.flat.get(key);
          if (flat) paths.push(flat);
        }

        const meta: EmotionMeta = {
          key,
          label: label || EMOTION_LABELS[key] || key,
          system,
          resting,
          pause,
          beat,
          paths: [],
        };
        addPaths(meta, paths);

        // 没有图也保留（例如文件夹整个被移走）：设置面板会标「缺图」，文件夹放回来自动恢复
        seenKeys.add(key);
        metas.push(meta);
      }
    }

    const declaredOptions: EmotionOption[] = metas.map((meta) => ({ key: meta.key, label: meta.label }));
    const declaredDefault = resolveEmotion(file.defaultEmotion, declaredOptions);
    let defaultEmotion: Emotion;
    if (declaredDefault) {
      defaultEmotion = declaredDefault;
    } else if (autoMode) {
      // 零配置时优先微笑，其次平静，再不行就排序第一张；系统表情（搜索中）不当默认脸。
      // 中文文件夹名也是合法键，所以标签「微笑 / 平静」同样认。
      const visible = metas.filter((meta) => !meta.system);
      const smile = visible.find((meta) => meta.key === DEFAULT_EMOTION || meta.label === '微笑');
      const calm = visible.find((meta) => meta.key === 'calm' || meta.label === '平静');
      defaultEmotion = smile?.key ?? calm?.key ?? visible[0]?.key ?? DEFAULT_EMOTION;
    } else {
      defaultEmotion = metas[0]?.key ?? DEFAULT_EMOTION;
    }

    const emotions: PersonaEmotionView[] = metas.map((meta) => {
      /*
       * 用文件的 mtime 当版本号拼在 URL 上。
       * 为什么：立绘 URL 一直是 `/personas/<id>/art/xxx.png`，用户换图后 URL 不变，
       * 而静态路由给了 `max-age=300` —— Electron 会直接用缓存里的旧图，
       * 连重启窗口都刷不出来（重启不会清 Chromium 的磁盘缓存）。
       * 带上 mtime 之后，换图就等于换 URL，缓存自然失效。
       */
      const urls: string[] = [];
      for (const relative of meta.paths) {
        let mtime = 0;
        try {
          const stat = fs.statSync(path.join(dir, relative));
          if (stat.isFile()) mtime = stat.mtimeMs;
        } catch {
          mtime = 0;
        }
        if (mtime > 0) {
          urls.push(`/personas/${id}/${relative}?v=${Math.round(mtime)}`);
        } else {
          this.options.log.warn(`人格「${id}」的立绘缺失：${relative}（表情 ${meta.label}）`);
        }
      }

      const exists = urls.length > 0;
      if (!exists) this.options.log.warn(`人格「${id}」的表情「${meta.key}」没有可用立绘`);

      return {
        emotion: meta.key,
        label: meta.label,
        url: urls[0] ?? '',
        urls,
        exists,
        ...(meta.system ? { system: true } : {}),
        ...(meta.resting ? { resting: true } : {}),
        ...(meta.pause ? { pause: true } : {}),
        ...(meta.beat ? { beat: meta.beat } : {}),
      };
    });

    if (emotions.length === 0) {
      this.options.log.warn(`人格「${id}」没有配置任何表情，立绘将显示占位提示`);
    }

    // 显式模式下，art/ 里多出来的键先只做提示，等用户点「补全表情配置」再写进 JSON
    let unregistered: string[] = [];
    if (!autoMode) {
      // 已经被某个表情的 file / variants 引用的图，不再当成独立表情
      const claimedPaths = new Set<string>();
      for (const paths of seenPaths.values()) {
        for (const relative of paths) claimedPaths.add(relative.toLowerCase());
      }
      unregistered = [...new Set([...scan.folders.keys(), ...scan.flat.keys()])]
        .filter((key) => !seenKeys.has(key))
        .filter((key) => {
          const paths = [
            ...(scan.folders.get(key) ?? []),
            ...(scan.flat.get(key) ? [scan.flat.get(key) as string] : []),
          ];
          return paths.some((relative) => !claimedPaths.has(relative.toLowerCase()));
        })
        .sort((a, b) => a.localeCompare(b, 'zh-CN'));
    }

    // 截到 80 字：口吻是「调味」不是台词，太长会挤占模型对事实注意力
    const reminderVoice = typeof file.reminderVoice === 'string' ? file.reminderVoice.trim().slice(0, 80) : '';
    const userTitle = typeof file.userTitle === 'string' ? file.userTitle.trim().slice(0, 12) : '';
    const declaredMedium = typeof file.medium === 'string' ? file.medium.trim() : '';
    if (declaredMedium && declaredMedium !== 'screen') {
      this.options.log.warn(`人格「${id}」的 medium「${declaredMedium}」暂不支持，按 screen 处理`);
    }
    const medium: PersonaMedium = 'screen';

    return {
      id,
      name: (file.name ?? id).trim() || id,
      description: file.description?.trim() || undefined,
      medium,
      defaultEmotion,
      scale: typeof file.scale === 'number' && file.scale > 0 ? file.scale : 1,
      anchor: file.anchor === 'center' ? 'center' : 'bottom',
      emotions,
      hasPrompt: fs.existsSync(path.join(dir, 'persona.md')),
      ...(unregistered.length > 0 ? { unregistered } : {}),
      ...(reminderVoice ? { reminderVoice } : {}),
      ...(userTitle ? { userTitle } : {}),
    };
  }

  /**
   * 把 art/ 里还没登记的表情补进 persona.json。
   *
   * 铁律：只增不改、只补不删。
   *  - 已有键的 label / pause / beat / system / file / variants 原样保留，顺序也不动；
   *  - 只在末尾追加 art/ 里有、配置里没有的键；
   *  - 不做删除和重命名，配置里有但磁盘上没有的键留给设置面板标「缺图」；
   *  - 有改动才写盘，写前备份 `persona.json.bak-<时间戳>`，临时文件 + 改名。
   *
   * 没有 persona.json 时会新建一个最小的：name / defaultEmotion / emotions，
   * 不写 id（目录名就是 id）。
   */
  async generateConfig(
    id: string,
  ): Promise<{ added: string[]; migrated: string[]; filled: string[]; path: string; backup?: string }> {
    const dir = this.dirs.get(id);
    const view = this.get(id);
    if (!dir || !view) throw new Error(`没有找到人格「${id}」`);

    const configPath = path.join(dir, 'persona.json');
    const exists = fs.existsSync(configPath);
    let file: PersonaFile = {};
    if (exists) {
      const raw = await fsp.readFile(configPath, 'utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(raw));
      } catch {
        throw new Error('persona.json 不是合法 JSON，已中止（原文件未改动）');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('persona.json 顶层不是对象，已中止（原文件未改动）');
      }
      file = parsed as PersonaFile;
    }

    // 缺失的顶层可填字段：id 写实（目录名），其余留空串方便手填
    const filled: string[] = [];
    if (exists) {
      if (typeof file.id !== 'string' || !file.id.trim()) filled.push('id');
      if (typeof file.description !== 'string') filled.push('description');
      if (typeof file.userTitle !== 'string') filled.push('userTitle');
      if (typeof file.reminderVoice !== 'string') filled.push('reminderVoice');
    }

    const rawEmotions = file.emotions;
    if (rawEmotions !== undefined && (rawEmotions === null || typeof rawEmotions !== 'object' || Array.isArray(rawEmotions))) {
      throw new Error('persona.json 的 emotions 不是对象，已中止（原文件未改动）');
    }
    const emotions: NonNullable<PersonaFile['emotions']> = {
      ...((rawEmotions ?? {}) as NonNullable<PersonaFile['emotions']>),
    };
    const declared = new Set(Object.keys(emotions).map((key) => key.trim()));

    /*
     * 已经生成过的裸条目补上规范表里的 pause / beat / system / resting。
     *  - 只有 label 的对象：原地补字段；
     *  - 平铺图生成的字符串条目（"写日记": "art/写日记.png"）：该键在规范表里需要
     *    system/pause 等字段时，改写成对象，file 原样保留。
     * 手改过的对象条目（带 file / variants / 手写字段）一律不碰。
     */
    const migrated: string[] = [];
    for (const [key, value] of Object.entries(emotions)) {
      if (typeof value === 'string') {
        const relative = value.trim();
        if (!relative) continue;
        const defaults = emotionDefaults(key);
        if (!defaults) continue;
        const hasMetadata =
          defaults.system === true ||
          defaults.resting === true ||
          defaults.pause === true ||
          (typeof defaults.beat === 'number' && defaults.beat > 0);
        if (!hasMetadata) continue;

        const entry: {
          file: string;
          label: string;
          system?: boolean;
          resting?: boolean;
          pause?: boolean;
          beat?: number;
        } = { file: relative, label: EMOTION_LABELS[key] ?? key };
        if (defaults.system) entry.system = true;
        if (defaults.resting) entry.resting = true;
        if (defaults.pause) entry.pause = true;
        if (typeof defaults.beat === 'number' && defaults.beat > 0) entry.beat = defaults.beat;
        emotions[key] = entry;
        migrated.push(key);
        continue;
      }

      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const entry = value as {
        file?: string;
        variants?: string[];
        label?: string;
        pause?: boolean;
        beat?: number;
        system?: boolean;
        resting?: boolean;
      };
      if (entry.file || (Array.isArray(entry.variants) && entry.variants.length > 0)) continue;
      if ('pause' in entry || 'beat' in entry || 'system' in entry || 'resting' in entry) continue;

      const label = String(entry.label ?? '').trim();
      const defaults = emotionDefaults(key) ?? (label ? emotionDefaults(label) : undefined);
      if (!defaults) continue;

      let changed = false;
      if (defaults.system) {
        entry.system = true;
        changed = true;
      }
      if (defaults.resting) {
        entry.resting = true;
        changed = true;
      }
      if (defaults.pause) {
        entry.pause = true;
        changed = true;
      }
      if (typeof defaults.beat === 'number' && defaults.beat > 0) {
        entry.beat = defaults.beat;
        changed = true;
      }
      if (changed) migrated.push(key);
    }

    // file / variants 里已经点过名的图，不再单独当成一个表情
    const claimedPaths = new Set<string>();
    const claim = (raw: unknown): void => {
      const relative = String(raw ?? '')
        .trim()
        .replace(/\\/g, '/')
        .toLowerCase();
      if (relative) claimedPaths.add(relative);
    };
    for (const value of Object.values(emotions)) {
      if (typeof value === 'string') {
        claim(value);
      } else if (value && typeof value === 'object') {
        claim(value.file);
        if (Array.isArray(value.variants)) {
          for (const item of value.variants) claim(item);
        }
      }
    }

    const scan = scanArt(dir);
    const keys = [...new Set([...scan.folders.keys(), ...scan.flat.keys()])]
      .filter((key) => !declared.has(key))
      .filter((key) => {
        const paths = [
          ...(scan.folders.get(key) ?? []),
          ...(scan.flat.get(key) ? [scan.flat.get(key) as string] : []),
        ];
        return paths.some((relative) => !claimedPaths.has(relative.toLowerCase()));
      })
      .sort((a, b) => a.localeCompare(b, 'zh-CN'));

    const added: string[] = [];
    for (const key of keys) {
      const folder = scan.folders.get(key);
      const flat = scan.flat.get(key);
      const defaults = emotionDefaults(key) ?? {};
      const entry: {
        label: string;
        system?: boolean;
        resting?: boolean;
        pause?: boolean;
        beat?: number;
      } = { label: EMOTION_LABELS[key] ?? key };
      if (defaults.system) entry.system = true;
      if (defaults.resting) entry.resting = true;
      if (defaults.pause) entry.pause = true;
      if (typeof defaults.beat === 'number' && defaults.beat > 0) entry.beat = defaults.beat;

      if (folder && folder.length > 0) {
        // 文件夹出图不写死路径：以后往文件夹里加图/换图都不用再生成配置
        emotions[key] = entry;
      } else if (flat) {
        // 只有基础字段时继续写字符串，保持配置干净；带 pause/beat/system 才写对象
        emotions[key] = Object.keys(entry).length > 1 ? { file: flat, ...entry } : flat;
      } else {
        continue;
      }
      added.push(key);
    }

    // 没有改动就不写盘：连点两次「补全」第二次不会碰文件
    if (exists && added.length === 0 && migrated.length === 0 && filled.length === 0) {
      return { added, migrated, filled, path: configPath };
    }

    if (!exists) {
      const fallback = view.emotions.some((item) => item.emotion === view.defaultEmotion)
        ? view.defaultEmotion
        : (added[0] ?? view.defaultEmotion);
      file = {
        id: view.id,
        name: view.name,
        description: '',
        userTitle: '',
        reminderVoice: '',
        defaultEmotion: fallback,
        emotions,
      };
    } else {
      /*
       * 顶层字段按固定顺序整理：id / name / description / userTitle / reminderVoice
       * 在前，其余字段（defaultEmotion、scale、anchor…）保持原值跟在后面。
       * 缺的 id 写目录名；description / userTitle / reminderVoice 留空串方便手填。
       */
      const next: PersonaFile = {
        id: typeof file.id === 'string' && file.id.trim() ? file.id : view.id,
        name: typeof file.name === 'string' && file.name.trim() ? file.name : view.name,
        description: typeof file.description === 'string' ? file.description : '',
        userTitle: typeof file.userTitle === 'string' ? file.userTitle : '',
        reminderVoice: typeof file.reminderVoice === 'string' ? file.reminderVoice : '',
        ...file,
        emotions,
      };
      if (typeof next.id !== 'string' || !next.id.trim()) next.id = view.id;
      if (typeof next.name !== 'string' || !next.name.trim()) next.name = view.name;
      if (typeof next.description !== 'string') next.description = '';
      if (typeof next.userTitle !== 'string') next.userTitle = '';
      if (typeof next.reminderVoice !== 'string') next.reminderVoice = '';
      file = next;
    }

    const output = `${JSON.stringify(file, null, 2)}\n`;
    let backup: string | undefined;
    if (exists) {
      backup = `${configPath}.bak-${backupStamp()}`;
      await fsp.copyFile(configPath, backup);
    }

    const temp = `${configPath}.tmp-${process.pid}-${Date.now()}`;
    try {
      await fsp.writeFile(temp, output, 'utf8');
      await fsp.rename(temp, configPath);
    } finally {
      await fsp.rm(temp, { force: true }).catch(() => undefined);
    }

    return { added, migrated, filled, path: configPath, ...(backup ? { backup } : {}) };
  }

  /** models/ 空空如也时兜底，保证程序仍能启动 */
  private async createFallbackPersona(): Promise<{ view: PersonaView; dir: string }> {
    const dir = path.join(this.options.modelsDir, 'default');
    await fsp.mkdir(path.join(dir, 'art'), { recursive: true });
    const file: PersonaFile = {
      id: 'default',
      name: '默认人格',
      description: '系统自动生成的占位人格，请把 models/_template 复制成你想要的角色',
      defaultEmotion: 'smile',
      emotions: {},
    };
    await fsp.writeFile(path.join(dir, 'persona.json'), `${JSON.stringify(file, null, 2)}\n`, 'utf8');
    await fsp.writeFile(
      path.join(dir, 'persona.md'),
      `你是「默认人格」。\n\n（这是系统自动生成的占位人设，请编辑 models/default/persona.md 改成你想要的角色。）\n`,
      'utf8',
    );
    return { view: this.buildView('default', dir, file), dir };
  }

  /* ------------------------------ 查询 ------------------------------ */

  list(): PersonaView[] {
    return this.views;
  }

  get(id: string): PersonaView | undefined {
    return this.views.find((view) => view.id === id);
  }

  active(): PersonaView | undefined {
    return this.get(this.activeIdValue) ?? this.views[0];
  }

  activeId(): string {
    return this.active()?.id ?? '';
  }

  dirOf(id?: string): string | undefined {
    const target = id ?? this.activeId();
    return this.dirs.get(target);
  }

  /** 记忆目录：就在人格自己的文件夹里，跟着角色走 */
  memoryDirOf(id?: string): string {
    const target = id ?? this.activeId();
    const dir = this.dirs.get(target);
    return dir ? path.join(dir, 'memory') : path.join(this.options.modelsDir, target, 'memory');
  }

  /* ------------------------------ 切换 ------------------------------ */

  async setActive(id: string): Promise<PersonaView> {
    const view = this.get(id);
    if (!view) throw new Error(`没有找到人格「${id}」`);
    this.activeIdValue = view.id;
    await this.options.preferences.update({ activePersona: view.id });
    return view;
  }

  /* ------------------------------ 人设 ------------------------------ */

  async loadPrompt(id?: string): Promise<string> {
    const view = id ? this.get(id) : this.active();
    if (!view) return FALLBACK_PROMPT('助手');
    const dir = this.dirs.get(view.id);
    if (!dir) return FALLBACK_PROMPT(view.name);

    try {
      const raw = await fsp.readFile(path.join(dir, 'persona.md'), 'utf8');
      const cleaned = String(raw).replace(/<!--[\s\S]*?-->/g, '').trim();
      return cleaned || FALLBACK_PROMPT(view.name);
    } catch {
      return FALLBACK_PROMPT(view.name);
    }
  }
}
