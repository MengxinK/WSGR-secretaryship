/**
 * 气泡节奏器回归测试（假时钟，不依赖网络/浏览器）。
 *
 * 覆盖 HANDOFF-20261205 §5.3 里一直没补的几条边界：
 *  1. 第一泡直接流式、收尾时立刻 onBubble；
 *  2. 第二泡缓冲：不提前吐字，按「读完第一泡 / 打完第二泡」的间隔放行（含 250ms 增减）；
 *  3. 慢模型：第二泡迟迟不来，到最早放行时间先吐已有部分，剩余转真流式；
 *  4. 犹豫开头（嗯 / ……）抬高下限到 2.5s；
 *  5. abort：缓冲文字立刻整段吐出，不再等间隔；
 *  6. emitEmotion:false（主动开口 / 切角色）：只更新内部表情，绝不发 emotion。
 *
 * 用法：npx tsx scripts/pacer-test.ts
 */
import { BubblePacer, type PacerEmotionMeta } from '../packages/core/src/bubble-pacer';

let failures = 0;
function check(name: string, ok: boolean, extra = ''): void {
  console.log((ok ? '  ✅ ' : '  ❌ ') + name + (extra ? ' — ' + extra : ''));
  if (!ok) failures += 1;
}

const piece = (text: string, emotion?: string): { kind: 'break'; text: string; emotion?: string; raw: string } => ({
  kind: 'break',
  text,
  emotion,
  raw: text,
});

/** 一次测试用的假时钟 + 回调记录 */
function harness(opts: {
  initialEmotion?: string;
  initialFaceShownAt?: number;
  emitEmotion?: boolean;
  meta?: (emotion: string | undefined) => PacerEmotionMeta | undefined;
} = {}): {
  pacer: BubblePacer;
  deltas: string[];
  emotions: string[];
  bubbles: Array<{ text: string; raw: string; emotion?: string }>;
  waits: number[];
  /** 两条气泡之间的等待（逐字假流式的单字 sleep 都 < 500ms） */
  gaps: () => number[];
  advance: (ms: number) => void;
  now: () => number;
} {
  let clock = 1_000_000;
  const waits: number[] = [];
  const deltas: string[] = [];
  const emotions: string[] = [];
  const bubbles: Array<{ text: string; raw: string; emotion?: string }> = [];

  const pacer = new BubblePacer({
    initialEmotion: opts.initialEmotion,
    initialFaceShownAt: opts.initialFaceShownAt ?? 0,
    meta: opts.meta ?? (() => undefined),
    emitEmotion: opts.emitEmotion !== false,
    now: () => clock,
    sleep: async (ms) => {
      waits.push(ms);
      clock += ms;
    },
    onDelta: (text) => deltas.push(text),
    onEmotion: (emotion) => emotions.push(emotion),
    onBubble: (text, raw, emotion) => bubbles.push({ text, raw, emotion }),
  });

  return {
    pacer,
    deltas,
    emotions,
    bubbles,
    waits,
    gaps: () => waits.filter((ms) => ms >= 500),
    advance: (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
}

async function main(): Promise<void> {
  /* ------------------------------ 1. 第一泡 ------------------------------ */

  console.log('\n[1] 第一泡直接流式');
  {
    const t = harness();
    await t.pacer.text('甲。');
    await t.pacer.break(piece('甲。'));
    await t.pacer.end();

    check('第一泡逐字/成段直接 onDelta', t.deltas.join('') === '甲。', JSON.stringify(t.deltas));
    check('收尾立刻 onBubble，不等间隔', t.bubbles.length === 1 && t.bubbles[0]?.text === '甲。');
    check('没有第二条时不产生间隔等待', t.gaps().length === 0, JSON.stringify(t.gaps()));
  }

  /* ------------------------------ 2. 第二泡缓冲 ------------------------------ */

  console.log('\n[2] 第二泡缓冲与放行间隔');
  {
    const t = harness();
    await t.pacer.break(piece('甲。'));
    t.advance(300);
    await t.pacer.text('乙？');

    check('缓冲期不吐字', t.deltas.length === 0, JSON.stringify(t.deltas));

    await t.pacer.break(piece('乙？'));
    check('完整第二泡按 target 补齐', t.gaps().length === 1 && t.gaps()[0] === 700, JSON.stringify(t.gaps()));
    check('放行后逐字吐完', t.deltas.join('') === '乙？', JSON.stringify(t.deltas));
    check('第二条也 onBubble', t.bubbles.map((b) => b.text).join('|') === '甲。|乙？');
  }

  console.log('\n[2b] 换表情 +300ms（同表情落到 1000ms 下限）');
  {
    const same = harness({ initialEmotion: 'calm' });
    await same.pacer.break(piece('甲。', 'calm'));
    await same.pacer.text('乙？');
    await same.pacer.break(piece('乙？', 'calm'));
    check('同表情：1000ms 下限', same.gaps()[0] === 1000, JSON.stringify(same.gaps()));

    const changed = harness();
    await changed.pacer.emotionPiece('calm');
    await changed.pacer.break(piece('甲。', 'calm'));
    // 生产链路里表情 piece 一定在正文之前（assembler 的顺序），这里照着喂
    await changed.pacer.emotionPiece('smile');
    await changed.pacer.text('乙？');
    await changed.pacer.break(piece('乙？', 'smile'));
    check('换表情：1100 + 300', changed.gaps()[0] === 1400, JSON.stringify(changed.gaps()));
    check(
      '换表情在放行时才通知前端',
      changed.emotions.join('|') === 'calm|smile',
      changed.emotions.join('|'),
    );
  }

  /* ------------------------------ 3. 慢模型早放行 ------------------------------ */

  console.log('\n[3] 慢模型：到最早放行时间先吐已有部分');
  {
    const t = harness();
    await t.pacer.break(piece('甲。'));
    t.advance(1300); // 早放行 1200 已过
    await t.pacer.text('乙');

    check('到点先吐出已缓冲的文字', t.deltas.join('') === '乙', JSON.stringify(t.deltas));
    check('不等完整第二泡', t.gaps().length === 0, JSON.stringify(t.gaps()));

    await t.pacer.text('？');
    await t.pacer.end();
    check('后续文字转真流式接上', t.deltas.join('') === '乙？', JSON.stringify(t.deltas));
  }

  /* ------------------------------ 4. 犹豫下限 ------------------------------ */

  console.log('\n[4] 犹豫开头把最早放行抬到 2.5s');
  {
    const t = harness();
    await t.pacer.break(piece('甲。'));
    await t.pacer.text('嗯'); // 识别为犹豫，holdEarly 抬到 2500
    t.advance(2400);
    await t.pacer.text('……');
    check('2.4s 时仍不放', t.deltas.length === 0, JSON.stringify(t.deltas));

    t.advance(200);
    await t.pacer.text('？');
    await t.pacer.end();
    check('2.6s 时放行', t.deltas.join('') === '嗯……？', JSON.stringify(t.deltas));
    check('已过下限，不再额外等待', t.gaps().length === 0, JSON.stringify(t.gaps()));
  }

  /* ------------------------------ 5. 长第二泡上限 ------------------------------ */

  console.log('\n[5] 长第二泡的间隔封顶');
  {
    const t = harness();
    const long = '长'.repeat(100);
    await t.pacer.break(piece('甲。'));
    await t.pacer.text(long);
    await t.pacer.break(piece(long));
    check('间隔封顶 3250ms（上限 5000）', t.gaps()[0] === 3250, JSON.stringify(t.gaps()));
  }

  /* ------------------------------ 6. abort ------------------------------ */

  console.log('\n[6] abort：缓冲文字立刻整段吐出');
  {
    const t = harness();
    await t.pacer.break(piece('甲。'));
    await t.pacer.emotionPiece('sad');
    await t.pacer.text('嗯……');
    check('缓冲中还没吐', t.deltas.length === 0);

    await t.pacer.abort();
    check('abort 后整段一次吐出', t.deltas.length === 1 && t.deltas[0] === '嗯……', JSON.stringify(t.deltas));
    check('abort 不补间隔', t.gaps().length === 0, JSON.stringify(t.gaps()));
    check('缓冲里的表情仍会换', t.emotions.join('|') === 'sad', t.emotions.join('|'));

    await t.pacer.text('后面');
    check('abort 后恢复真流式', t.deltas.join('') === '嗯……后面', JSON.stringify(t.deltas));
  }

  /* ------------------------------ 7. emitEmotion:false ------------------------------ */

  console.log('\n[7] emitEmotion:false 不发 emotion.change');
  {
    const t = harness({ emitEmotion: false });
    await t.pacer.emotionPiece('smile');
    await t.pacer.break(piece('甲。', 'smile'));
    await t.pacer.text('乙？');
    await t.pacer.emotionPiece('sad');
    await t.pacer.break(piece('乙？', 'sad'));

    check('全程不通知前端换脸', t.emotions.length === 0, t.emotions.join('|'));
    check('内部表情仍然更新', t.pacer.emotion === 'sad', String(t.pacer.emotion));
  }

  /* ------------------------------ 8. 空第二泡 / 三段 ------------------------------ */

  console.log('\n[8] 空第二泡与连续三段');
  {
    const empty = harness();
    await empty.pacer.break(piece('甲。'));
    await empty.pacer.end();
    check('空第二泡被丢弃', empty.deltas.length === 0 && empty.bubbles.length === 1);
    await empty.pacer.text('后');
    check('丢弃后还能正常流式', empty.deltas.join('') === '后');

    const three = harness();
    await three.pacer.break(piece('甲。'));
    await three.pacer.text('乙。');
    await three.pacer.break(piece('乙。'));
    await three.pacer.text('丙。');
    await three.pacer.end();

    check('前两条 onBubble，最后一条留给 done', three.bubbles.map((b) => b.text).join('|') === '甲。|乙。');
    check('三段文字没有丢', three.deltas.join('') === '乙。丙。', JSON.stringify(three.deltas));
    check('每段之间各等一次', three.gaps().length === 2, JSON.stringify(three.gaps()));
  }

  console.log(failures === 0 ? '\n全部通过。' : `\n${failures} 项失败。`);
  if (failures > 0) process.exitCode = 1;
}

await main();
