/**
 * 立绘多变体 / 零配置 / 补全配置回归（离线、临时根目录）。
 *
 * 覆盖：
 *  - 显式 config：file + variants + art/<表情>/ 合并、去重、缺图跳过、mtime 缓存戳；
 *  - 零配置：没有 persona.json，art/ 文件夹自动变表情，平铺图也认，_ 开头跳过；
 *  - 中文目录名直接当 id；
 *  - 补全配置：只追加、保留已有 pause/beat、备份、幂等；
 *  - 前端抽签函数：单张不换、多张不连抽、去重。
 *
 * 用法：npx tsx scripts/art-variants-test.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootApp } from '@secretaryship/preset';
import { formatGapFollowUp, formatSinceLastTurn } from '../packages/core/src/persona';
import { pickArtVariant } from '../apps/web/src/artVariants';
import { systemEmotionKeyOf, useAppStore } from '../apps/web/src/store';

let failures = 0;
function check(name: string, ok: boolean, extra = ''): void {
  console.log((ok ? '  ✅ ' : '  ❌ ') + name + (extra ? ` — ${extra}` : ''));
  if (!ok) failures += 1;
}

/** store 的 autoScroll 在浏览器里用 RAF；Node 下给个空实现 */
if (typeof globalThis.requestAnimationFrame !== 'function') {
  (globalThis as unknown as { requestAnimationFrame: (cb: () => void) => number }).requestAnimationFrame = () => 0;
}

/** 只需要是个真文件；这里不做图片解码 */
const IMG = Buffer.from('89504e470d0a1a0a', 'hex');

const root = path.join(os.tmpdir(), `secretaryship-art-${process.pid}`);
fs.rmSync(root, { recursive: true, force: true });
const models = path.join(root, 'models');

function write(relative: string, content: string | Buffer = IMG): void {
  const file = path.join(models, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/* ------------------------- 1. 显式配置 ------------------------- */
write('explicit/persona.md', '你是显式角色。\n');
write(
  'explicit/persona.json',
  JSON.stringify(
    {
      id: 'explicit',
      name: '显式角色',
      userTitle: '提督',
      defaultEmotion: 'smile',
      emotions: {
        smile: {
          file: 'art/smile.png',
          // 故意重复 + 缺图：应去重、跳过
          variants: ['art/smile_extra.png', 'art/smile.png', 'art/missing.png'],
        },
        angry: { file: 'art/angry.png', pause: true, beat: 300 },
        // 没有 file、也没有同名文件夹：应保留为「缺图」而不是静默消失
        lost: { label: '丢失' },
        // 裸条目：生成时会按规范表补 pause/beat
        bareShy: { label: '害羞' },
        // 平铺图字符串条目：补全时应因 diary 规范字段改写成对象
        写日记: 'art/写日记.png',
      },
    },
    null,
    2,
  ),
);
write('explicit/art/smile.png');
write('explicit/art/smile_extra.png');
write('explicit/art/smile/3.png');
write('explicit/art/angry.png');
write('explicit/art/shy/1.png'); // 未登记的文件夹
write('explicit/art/happy.png'); // 未登记的平铺图
write('explicit/art/写日记.png'); // 字符串条目对应的平铺图

/* ------------------------- 2. 零配置 ------------------------- */
write('zero/persona.md', '你是零配置角色。\n');
write('zero/art/微笑/1.png');
write('zero/art/微笑/2.png');
write('zero/art/生气.png');
write('zero/art/search.png');
write('zero/art/写日记.png');
write('zero/art/_draft/1.png'); // _ 开头应跳过
write('zero/art/.hidden.png'); // . 开头应跳过

/* ------------------------- 3. 中文目录名 ------------------------- */
write('白雪/persona.md', '你是白雪。\n');
write('白雪/art/微笑/1.png');

/* ------------------------- 4. HTTP 接口 ------------------------- */
write('httpgen/persona.md', '你是接口测试角色。\n');
write('httpgen/art/害羞/1.png');
write('httpgen/art/搜索中/1.png');
write('httpgen/art/写日记.png');

const port = 8900 + Math.floor(Math.random() * 80);
const app = await bootApp({ rootDir: root, port, probeLocation: false });

try {
  const ids = app.personas.list().map((item) => item.id);
  check(
    '三个角色都被加载',
    ['explicit', 'zero', '白雪'].every((id) => ids.includes(id)),
    ids.join('、'),
  );

  /* ------------------------- 显式 ------------------------- */
  const explicit = app.personas.get('explicit');
  check('显式角色可读取', explicit !== undefined);

  const smile = explicit?.emotions.find((item) => item.emotion === 'smile');
  check('file + variants + 文件夹合并成 3 张', smile?.urls.length === 3, String(smile?.urls.length));
  check('重复路径已去重', new Set(smile?.urls).size === smile?.urls.length);
  check('缺失变体被跳过', !smile?.urls.some((url) => url.includes('missing')));
  check('每张图都带 mtime 缓存戳', (smile?.urls ?? []).every((url) => url.includes('?v=')));
  check('url 指向列表第一张', smile?.url === smile?.urls[0]);

  const angry = explicit?.emotions.find((item) => item.emotion === 'angry');
  check('pause / beat 解析正常', angry?.pause === true && angry?.beat === 300);

  const lost = explicit?.emotions.find((item) => item.emotion === 'lost');
  check('文件夹消失的条目保留为缺图', lost !== undefined && lost.exists === false && lost.url === '');

  const bareShy = explicit?.emotions.find((item) => item.emotion === 'bareShy');
  check(
    '裸条目运行时按规范表补 pause/beat',
    bareShy?.pause === true && bareShy?.beat === 300,
    `pause=${bareShy?.pause} beat=${bareShy?.beat}`,
  );
  check('带 file 的条目不被规范表改写', smile?.resting === undefined && smile?.beat === undefined);
  check(
    '未登记的表情列在 unregistered',
    (explicit?.unregistered ?? []).join(',') === 'happy,shy',
    (explicit?.unregistered ?? []).join(','),
  );

  /* ------------------------- 零配置 ------------------------- */
  const zero = app.personas.get('zero');
  check('没写 persona.json 也能加载', zero !== undefined);
  check('id / 名字取目录名', zero?.id === 'zero' && zero?.name === 'zero');

  const weixiao = zero?.emotions.find((item) => item.emotion === '微笑');
  check('文件夹里的两张图都算变体', weixiao?.urls.length === 2, String(weixiao?.urls.length));
  check('零配置微笑按规范表设为常驻脸', weixiao?.resting === true);
  const zeroAngry = zero?.emotions.find((item) => item.emotion === '生气');
  check('零配置生气按规范表带 beat 500', zeroAngry?.beat === 500, String(zeroAngry?.beat));
  check('平铺图按文件名当表情', zero?.emotions.some((item) => item.emotion === '生气' && item.exists) === true);
  check('search 自动按系统表情', zero?.emotions.find((item) => item.emotion === 'search')?.system === true);
  check('写日记 自动按系统表情', zero?.emotions.find((item) => item.emotion === '写日记')?.system === true);
  check(
    '英文 search 键能按语义解析',
    zero !== undefined && systemEmotionKeyOf(zero, 'search') === 'search',
  );
  check(
    '中文写日记键能按语义解析',
    zero !== undefined && systemEmotionKeyOf(zero, 'diary') === '写日记',
  );
  check('系统表情不当默认脸', zero?.defaultEmotion !== 'search', String(zero?.defaultEmotion));
  check('_ 开头的目录被跳过', !zero?.emotions.some((item) => item.emotion === '_draft'));
  check('. 开头的文件被跳过', !zero?.emotions.some((item) => item.emotion === '.hidden'));

  /* ------------------------- 中文目录 ------------------------- */
  const cn = app.personas.get('白雪');
  check('中文目录名可以直接当 id', cn?.name === '白雪' && cn?.id === '白雪');
  check('中文角色能读到立绘', cn?.emotions[0]?.exists === true);
  check('中文 id 的 URL 正常生成', (cn?.emotions[0]?.url ?? '').startsWith('/personas/白雪/'));

  /* ------------------------- HTTP 接口 ------------------------- */
  const httpRes = await fetch(`http://127.0.0.1:${port}/api/personas/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'httpgen' }),
  });
  const httpData = (await httpRes.json()) as {
    ok: boolean;
    added?: string[];
    personas?: Array<{ id: string; unregistered?: string[] }>;
  };
  check('HTTP 接口能补全配置', httpData.ok === true && (httpData.added ?? []).includes('害羞'));
  check('接口返回最新人格视图', httpData.personas?.some((item) => item.id === 'httpgen') === true);
  check('接口补全后文件已落盘', fs.existsSync(path.join(models, 'httpgen', 'persona.json')));

  const httpConfig = JSON.parse(
    fs.readFileSync(path.join(models, 'httpgen', 'persona.json'), 'utf8'),
  ) as {
    id?: string;
    description?: string;
    userTitle?: string;
    reminderVoice?: string;
    emotions: Record<string, { pause?: boolean; beat?: number; system?: boolean } | string>;
  };
  check(
    'HTTP 新建配置也带可填顶层字段',
    httpConfig.id === 'httpgen' &&
      httpConfig.description === '' &&
      httpConfig.userTitle === '' &&
      httpConfig.reminderVoice === '',
  );
  check(
    'HTTP 平铺「写日记」自动写成系统表情',
    (httpConfig.emotions['写日记'] as { system?: boolean; file?: string } | undefined)?.system === true,
  );
  const httpPersona = app.personas.get('httpgen');
  check(
    '中文「搜索中」键能按语义解析成 search',
    httpPersona !== undefined && systemEmotionKeyOf(httpPersona, 'search') === '搜索中',
  );

  /* 工具过渡：当前人格用中文键时，也要切到它自己的「搜索中」 */
  if (httpPersona) {
    useAppStore.setState({
      personas: app.personas.list(),
      activePersonaId: 'httpgen',
      emotion: '微笑',
      emotionEpoch: 0,
      emotionChangedInTurn: false,
      emotionBeforeTool: undefined,
      messages: [],
      activity: [],
      toasts: [],
      busy: true,
      quitPhase: null,
    });
    useAppStore.getState().applyEvent({ type: 'tool.call', name: 'get_weather', args: {}, at: Date.now() });
    await new Promise((resolve) => setTimeout(resolve, 260));
    check(
      '工具调用后切到当前人格的「搜索中」键',
      useAppStore.getState().emotion === '搜索中',
      useAppStore.getState().emotion,
    );
    useAppStore.getState().applyEvent({
      type: 'assistant.done',
      sessionId: 'main',
      text: '',
      lastText: '',
      at: Date.now(),
    });
    check(
      '工具结束后还原原表情',
      useAppStore.getState().emotion === '微笑',
      useAppStore.getState().emotion,
    );

    useAppStore.getState().setQuitPhase('working', '写日记中');
    check(
      '退出整理切到当前人格的「写日记」键',
      useAppStore.getState().emotion === '写日记',
      useAppStore.getState().emotion,
    );
    useAppStore.getState().setQuitPhase(null);
  }
  check(
    'HTTP 补全中文「害羞」时写入 pause/beat',
    httpConfig.emotions['害羞'] !== undefined &&
      typeof httpConfig.emotions['害羞'] === 'object' &&
      (httpConfig.emotions['害羞'] as { pause?: boolean }).pause === true &&
      (httpConfig.emotions['害羞'] as { beat?: number }).beat === 300,
  );
  check(
    '中文「搜索中」自动写成系统表情',
    (httpConfig.emotions['搜索中'] as { system?: boolean } | undefined)?.system === true,
  );

  /* ------------------------- 补全配置 ------------------------- */
  const gen1 = await app.personas.generateConfig('explicit');
  check('补全新增两个未登记表情', gen1.added.join(',') === 'happy,shy', gen1.added.join(','));
  check(
    '补全同时迁移裸条目的规范字段',
    gen1.migrated.includes('bareShy'),
    gen1.migrated.join(','),
  );
  check(
    '补全把字符串「写日记」迁移成系统表情',
    gen1.migrated.includes('写日记'),
    gen1.migrated.join(','),
  );
  check(
    '补全顶层缺失的可填字段',
    gen1.filled.includes('description') &&
      gen1.filled.includes('reminderVoice') &&
      !gen1.filled.includes('userTitle'),
    gen1.filled.join(','),
  );
  check('补全前留下备份', Boolean(gen1.backup) && fs.existsSync(gen1.backup as string));

  const configPath = path.join(models, 'explicit', 'persona.json');
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
    id?: string;
    name?: string;
    description?: string;
    userTitle?: string;
    reminderVoice?: string;
    emotions: Record<
      string,
      | {
          pause?: boolean;
          beat?: number;
          label?: string;
          file?: string;
          system?: boolean;
          resting?: boolean;
        }
      | string
    >;
  };
  check(
    '顶层字段写入且空串留白',
    raw.id === 'explicit' &&
      raw.description === '' &&
      raw.reminderVoice === '' &&
      raw.userTitle === '提督',
  );
  const rawAngry = raw.emotions.angry as { pause?: boolean; beat?: number };
  check('已有的 pause / beat 原样保留', rawAngry.pause === true && rawAngry.beat === 300);
  check('已有键的顺序不变', Object.keys(raw.emotions).slice(0, 2).join(',') === 'smile,angry');
  const rawShy = raw.emotions.shy as { label?: string; file?: string; pause?: boolean; beat?: number };
  check(
    '新表情省略 file 并带上规范 pause/beat',
    rawShy.label === 'shy' && rawShy.file === undefined && rawShy.pause === true && rawShy.beat === 300,
  );
  const rawBareShy = raw.emotions.bareShy as { pause?: boolean; beat?: number };
  check('裸条目迁移后写入 pause/beat', rawBareShy.pause === true && rawBareShy.beat === 300);
  const rawDiary = raw.emotions['写日记'] as {
    file?: string;
    label?: string;
    system?: boolean;
  };
  check(
    '字符串写日记迁移为对象并保留 file',
    rawDiary.file === 'art/写日记.png' && rawDiary.label === '写日记' && rawDiary.system === true,
  );
  const rawSmile = raw.emotions.smile as { resting?: boolean };
  check('带 file 的 smile 不被迁移为 resting', rawSmile.resting === undefined);
  check('平铺表情写成字符串路径', raw.emotions.happy === 'art/happy.png');

  await app.personas.load();
  const afterGenerate = app.personas.get('explicit');
  check('补全后立绘立刻可用', afterGenerate?.emotions.find((item) => item.emotion === 'shy')?.exists === true);
  check(
    '迁移后的写日记在运行时是系统表情',
    afterGenerate?.emotions.find((item) => item.emotion === '写日记')?.system === true,
  );
  check(
    '迁移后能按语义解析出写日记键',
    afterGenerate !== undefined && systemEmotionKeyOf(afterGenerate, 'diary') === '写日记',
  );
  check('补全后没有待登记项', (afterGenerate?.unregistered ?? []).length === 0);

  const beforeSecond = fs.readFileSync(configPath, 'utf8');
  const gen2 = await app.personas.generateConfig('explicit');
  const afterSecond = fs.readFileSync(configPath, 'utf8');
  check(
    '重复补全是幂等的',
    gen2.added.length === 0 &&
      gen2.migrated.length === 0 &&
      gen2.filled.length === 0 &&
      beforeSecond === afterSecond,
  );

  /* ------------------------- 零配置生成 ------------------------- */
  const genZero = await app.personas.generateConfig('zero');
  check('零配置能生成 persona.json', fs.existsSync(path.join(models, 'zero', 'persona.json')));
  check(
    '生成时报告新增项',
    genZero.added.length === 4 && genZero.added.includes('写日记'),
    genZero.added.join(','),
  );

  const zeroConfig = JSON.parse(fs.readFileSync(path.join(models, 'zero', 'persona.json'), 'utf8')) as {
    id?: string;
    name?: string;
    description?: string;
    userTitle?: string;
    reminderVoice?: string;
    defaultEmotion?: string;
    emotions: Record<
      string,
      { label?: string; file?: string; system?: boolean; resting?: boolean; pause?: boolean; beat?: number }
    >;
  };
  check(
    '零配置新文件带上可填顶层字段',
    zeroConfig.id === 'zero' &&
      zeroConfig.name === 'zero' &&
      zeroConfig.description === '' &&
      zeroConfig.userTitle === '' &&
      zeroConfig.reminderVoice === '',
  );
  check('生成的文件夹表情省略 file', zeroConfig.emotions['微笑']?.file === undefined);
  check('生成时 search 仍标系统表情', zeroConfig.emotions.search?.system === true);
  check('生成时微笑带 resting', zeroConfig.emotions['微笑']?.resting === true);
  check('生成时生气带 beat 500', zeroConfig.emotions['生气']?.beat === 500);
  check(
    '生成的默认表情不是系统表情',
    zeroConfig.defaultEmotion !== 'search' && Boolean(zeroConfig.emotions[zeroConfig.defaultEmotion ?? '']),
    String(zeroConfig.defaultEmotion),
  );

  await app.personas.load();
  const zeroAfter = app.personas.get('zero');
  check(
    '生成后文件夹变体仍在',
    zeroAfter?.emotions.find((item) => item.emotion === '微笑')?.urls.length === 2,
  );
  check('生成后不再有待登记项', (zeroAfter?.unregistered ?? []).length === 0);

  /* ------------------------- 抽签函数 ------------------------- */
  check('单张池原样返回', pickArtVariant(['a'], 'a') === 'a');
  check('多张时不连抽上一张', pickArtVariant(['a', 'b'], 'a', () => 0) === 'b');
  check('重复 URL 先去重', pickArtVariant(['a', 'a', 'b'], 'a', () => 0) === 'b');
  check('空池返回空串', pickArtVariant([], 'a') === '');

  const epoch = useAppStore.getState().emotionEpoch;
  useAppStore.getState().setEmotion('微笑');
  useAppStore.getState().setEmotion('微笑');
  check(
    '手动重复点同一表情也会触发重抽',
    useAppStore.getState().emotionEpoch === epoch + 2,
    String(useAppStore.getState().emotionEpoch - epoch),
  );

  /* ------------------------- 模型重复同一表情 / 时间提示 ------------------------- */
  useAppStore.setState({
    emotion: 'serious',
    emotionEpoch: 0,
    emotionChangedInTurn: false,
    messages: [],
  });
  useAppStore.getState().applyEvent({
    type: 'assistant.done',
    sessionId: 'main',
    text: '这样？',
    lastText: '这样？',
    emotion: 'serious',
    at: Date.now(),
  });
  check('模型重复同一表情时，收尾补抽一次', useAppStore.getState().emotionEpoch === 1);

  useAppStore.setState({
    emotion: 'smile',
    emotionEpoch: 0,
    emotionChangedInTurn: false,
    messages: [],
  });
  useAppStore.getState().applyEvent({
    type: 'emotion.change',
    emotion: 'serious',
    source: 'tag',
    at: Date.now(),
  });
  useAppStore.getState().applyEvent({
    type: 'assistant.done',
    sessionId: 'main',
    text: '这样？',
    lastText: '这样？',
    emotion: 'serious',
    at: Date.now(),
  });
  check('换脸的回合只抽一次', useAppStore.getState().emotionEpoch === 1);

  const now = new Date('2026-12-10T21:40:00');
  check('两小时内不提示间隔', formatSinceLastTurn(now.getTime() - 90 * 60_000, now) === null);
  const threeHours = formatSinceLastTurn(now.getTime() - 3 * 60 * 60_000, now);
  check(
    '同一天 2–24 小时只说不紧接、不写任何时长',
    Boolean(
      threeHours?.includes('不是紧接着') &&
        !threeHours.includes('小时') &&
        !threeHours.includes('不到一天'),
    ),
    threeHours ?? 'null',
  );

  // 昨晚 23:17 → 今晚 20:51：跨天但不到 24 小时（这次实测踩到的场景）
  const nextEvening = new Date('2026-12-11T20:51:47');
  const overnight = formatSinceLastTurn(nextEvening.getTime() - 21.57 * 60 * 60_000, nextEvening);
  check(
    '跨天且 4h 以上：明确隔了一夜、按新的一天开场',
    Boolean(
      overnight?.includes('隔了一夜') &&
        overnight.includes('昨天') &&
        overnight.includes('重新开场') &&
        !overnight.includes('小时') &&
        !overnight.includes('不到一天'),
    ),
    overnight ?? 'null',
  );

  // 23:00 → 01:30：跨了零点但只隔 2.5h，仍算同一段，不说过夜
  const afterMidnight = new Date('2026-12-11T01:30:00');
  const shortCross = formatSinceLastTurn(afterMidnight.getTime() - 2.5 * 60 * 60_000, afterMidnight);
  check(
    '跨零点但不足 4 小时：仍走短档',
    Boolean(shortCross?.includes('不是紧接着') && !shortCross.includes('隔了一夜')),
    shortCross ?? 'null',
  );

  const twoDays = formatSinceLastTurn(now.getTime() - 2 * 24 * 60 * 60_000, now);
  check(
    '超过一天只给日期并允许好久不见',
    Boolean(
      twoDays?.includes('2026/12/8 21:40') &&
        twoDays.includes('好久不见') &&
        !twoDays.includes('超过一天') &&
        !twoDays.includes('小时'),
    ),
    twoDays ?? 'null',
  );

  const followUp = formatGapFollowUp();
  check(
    '间隔后的第二轮补提示不写时长',
    Boolean(
      followUp.includes('重新开场') &&
        !followUp.includes('小时') &&
        !followUp.includes('不到一天') &&
        !followUp.includes('刚才'),
    ),
    followUp,
  );
} finally {
  await app.server.close();
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? '✅ 全部通过' : `❌ ${failures} 项失败`}`);
process.exit(failures === 0 ? 0 : 1);
