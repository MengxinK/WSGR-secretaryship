/**
 * 多气泡协议回归测试（不依赖浏览器/网络）。
 *
 * 用法：npx tsx scripts/bubble-test.ts
 *
 * 覆盖三件事：
 *  1. splitBubbles 的纯文本拆分（回放/记忆复用）；
 *  2. 流式装配器：分隔符被切成两半、表情逐条剥离、空段/上限；
 *  3. 前端 store：delta → bubble → delta → done 得到多条气泡，历史回放也拆分。
 */
import { baseEmotionOptions, splitBubbles } from '@secretaryship/shared';
import { BubbleStreamAssembler, type BubblePiece } from '../packages/core/src/bubble';
import { EmotionStreamFilter } from '../packages/core/src/emotion-filter';
import { useAppStore } from '../apps/web/src/store';

let failures = 0;
function check(name: string, ok: boolean, extra = ''): void {
  console.log((ok ? '  ✅ ' : '  ❌ ') + name + (extra ? ' — ' + extra : ''));
  if (!ok) failures += 1;
}

/* store 的 autoScroll 用 requestAnimationFrame + document，Node 里补两个空实现 */
(globalThis as { requestAnimationFrame?: (cb: (time: number) => void) => number }).requestAnimationFrame =
  (cb) => setTimeout(() => cb(Date.now()), 0) as unknown as number;
(globalThis as { document?: { getElementById: (id: string) => null } }).document = {
  getElementById: () => null,
};

/* ------------------------------ 1. 纯函数 ------------------------------ */

console.log('\n[1] splitBubbles');

const cases: Array<[string, string[]]> = [
  ['一[[bubble]]二', ['一', '二']],
  ['  一 [[ bubble ]] 二  ', ['一', '二']],
  ['一', ['一']],
  ['[[bubble]]', []],
  ['一[[bubble]][[bubble]]二', ['一', '二']],
  ['[[BUBBLE]]一[[Bubble]]', ['一']],
];
for (const [input, expected] of cases) {
  const actual = splitBubbles(input);
  check(JSON.stringify(input), JSON.stringify(actual) === JSON.stringify(expected), JSON.stringify(actual));
}

/* --------------------------- 2. 流式装配器 --------------------------- */

console.log('\n[2] BubbleStreamAssembler');

const allowed = baseEmotionOptions();
const plain = new EmotionStreamFilter(allowed);
check('无标签短文本立即放行（不扣着等）', plain.push('嗯') === '嗯');

const leading = new EmotionStreamFilter(allowed);
const leadingText = leading.push('\n') + leading.push('[[emo:smile]]你好');
check(
  '标签前的空白不会让标签漏出来',
  leadingText === '你好' && leading.detected === 'smile',
  `${JSON.stringify(leadingText)} / ${String(leading.detected)}`,
);

const assembler = new BubbleStreamAssembler(allowed);
const texts: string[] = [];
const breaks: Array<{ text: string; emotion?: string; raw: string }> = [];
const emotions: string[] = [];

const feed = (piece: BubblePiece): void => {
  if (piece.kind === 'text') texts.push(piece.text);
  else if (piece.kind === 'emotion') emotions.push(piece.emotion);
  else breaks.push({ text: piece.text, emotion: piece.emotion, raw: piece.raw });
};

const raw = '[[emo:smile]]甲。[[bubble]][[emo:teasing]]乙？';
for (const char of raw) for (const piece of assembler.push(char)) feed(piece);
for (const piece of assembler.flush()) feed(piece);

check('逐字符输入不漏字', texts.join('') === '甲。乙？', JSON.stringify(texts.join('')));
check('分隔符没有漏进正文', texts.join('').includes('[[bubble]]') === false);
check('收尾了一条', breaks.length === 1 && breaks[0]?.text === '甲。', JSON.stringify(breaks));
check('第一条的表情是 smile', breaks[0]?.emotion === 'smile', String(breaks[0]?.emotion));
check('两条表情都识别到了', emotions.join(',') === 'smile,teasing', emotions.join(','));
check('最后一条还在流', assembler.currentText === '乙？', assembler.currentText);
check('已收尾列表正确', JSON.stringify(assembler.closedBubbles) === JSON.stringify(['甲。']));
check('收尾气泡的 raw 保留标记', breaks[0]?.raw === '[[emo:smile]]甲。', String(breaks[0]?.raw));
check('未收尾气泡的 raw 保留标记', assembler.currentRawText === '[[emo:teasing]]乙？', assembler.currentRawText);

const splitFeed = new BubbleStreamAssembler(allowed);
const splitPieces: BubblePiece[] = [];
for (const chunk of ['甲[[bub', 'ble]]乙']) splitPieces.push(...splitFeed.push(chunk));
splitPieces.push(...splitFeed.flush());
const splitBreaks = splitPieces.filter((piece) => piece.kind === 'break');
check(
  '分隔符被切成两半也能识别',
  splitBreaks.length === 1 && splitBreaks[0]?.kind === 'break' && splitBreaks[0].text === '甲',
  JSON.stringify(splitBreaks),
);

/*
 * B 方案的关键区分：模型没写标记时不能补。
 * `emotion` 会沿用上一句/初始表情，拿它反推 raw 会让每条历史都像写过标记。
 */
const inherited = new BubbleStreamAssembler(allowed, 'smile');
inherited.push('没有标记。');
const inheritedBreak = inherited.closeCurrent();
check(
  '没写标记时 raw 不补前缀（即使有初始表情）',
  inheritedBreak?.kind === 'break' && inheritedBreak.raw === '没有标记。',
  JSON.stringify(inheritedBreak),
);

const secondNoTag = new BubbleStreamAssembler(allowed);
const secondNoTagPieces = [...secondNoTag.push('[[emo:smile]]甲。[[bubble]]乙。'), ...secondNoTag.flush()];
const secondNoTagBreak = secondNoTagPieces.find((piece) => piece.kind === 'break');
check(
  '第二条没写标记时不沿用上一条的前缀',
  secondNoTagBreak?.kind === 'break' &&
    secondNoTagBreak.raw === '[[emo:smile]]甲。' &&
    secondNoTag.currentRawText === '乙。',
  `${String(secondNoTagBreak?.kind === 'break' ? secondNoTagBreak.raw : '')} / ${secondNoTag.currentRawText}`,
);

const emptyFeed = new BubbleStreamAssembler(allowed);
const emptyPieces = [
  ...emptyFeed.push('甲[[bubble]][[bubble]]乙'),
  ...emptyFeed.flush(),
];
const emptyBreaks = emptyPieces.filter((piece) => piece.kind === 'break');
check(
  '连续分隔符的空段被忽略',
  emptyBreaks.length === 1 && emptyFeed.currentText === '乙',
  `${emptyBreaks.length} 条 / current=${emptyFeed.currentText}`,
);

const multiline = new BubbleStreamAssembler(allowed);
const multilineText = [
  ...multiline.push('[[emo:smile]]早上好。\n'),
  ...multiline.push('\n您那边才刚起？'),
  ...multiline.push('[[bubble]]第二句\r\n'),
].map((piece) => (piece.kind === 'text' ? piece.text : '')).join('');
const multilineBreak = multiline.closeCurrent();
check(
  '正文里的换行与空行被折叠',
  multilineText === '早上好。您那边才刚起？第二句' && multilineBreak?.kind === 'break' && multilineBreak.text === '第二句',
  `${JSON.stringify(multilineText)} / ${JSON.stringify(multilineBreak)}`,
);

const capped = new BubbleStreamAssembler(allowed);
const cappedPieces = capped.push(Array.from({ length: 8 }, (_, i) => `第${i}句[[bubble]]`).join(''));
const cappedBreaks = cappedPieces.filter((piece) => piece.kind === 'break');
check('单次最多 6 条', cappedBreaks.length === 6, `${cappedBreaks.length} 条`);
check('超出上限后分隔符不再生效', capped.currentText.includes('[[bubble]]') === false, capped.currentText);

/* ------------------------------ 3. store ------------------------------ */

console.log('\n[3] store：多气泡事件与历史回放');

const store = useAppStore.getState();
store.clearMessages();
useAppStore.setState({ busy: true, emotion: 'smile' });

store.applyEvent({ type: 'assistant.delta', sessionId: 'main', text: '第一句', at: 1 });
let messages = useAppStore.getState().messages;
check('第一个 delta 建了一条 streaming 气泡', messages.length === 1 && messages[0]?.streaming === true);

store.applyEvent({
  type: 'assistant.bubble',
  sessionId: 'main',
  text: '第一句',
  at: 2,
});
messages = useAppStore.getState().messages;
check('bubble 事件把第一条收尾', messages.length === 1 && messages[0]?.streaming === false);

store.applyEvent({ type: 'assistant.delta', sessionId: 'main', text: '第二句', at: 3 });
messages = useAppStore.getState().messages;
check('下一个 delta 新建第二条', messages.length === 2 && messages[1]?.text === '第二句');

store.applyEvent({
  type: 'assistant.done',
  sessionId: 'main',
  text: '第一句\n第二句',
  lastText: '第二句',
  bubbles: ['第一句', '第二句'],
  at: 4,
});
messages = useAppStore.getState().messages;
check('done 后保留两条气泡', messages.length === 2, `${messages.length} 条`);
check(
  'done 没有把整轮文本塞回最后一条',
  messages[1]?.text === '第二句',
  JSON.stringify(messages.map((message) => message.text)),
);
check('busy 收尾', useAppStore.getState().busy === false);

/* 以分隔符结尾：最后一条已经被 bubble 收尾，done 的 lastText 是空串，不能重复追加 */
useAppStore.setState({ busy: true });
useAppStore.getState().applyEvent({ type: 'assistant.delta', sessionId: 'main', text: '只有一句', at: 5 });
useAppStore.getState().applyEvent({
  type: 'assistant.bubble',
  sessionId: 'main',
  text: '只有一句',
  at: 6,
});
useAppStore.getState().applyEvent({
  type: 'assistant.done',
  sessionId: 'main',
  text: '只有一句',
  lastText: '',
  at: 7,
});
const trailing = useAppStore.getState().messages;
check(
  '以分隔符结尾不会重复追加',
  trailing.filter((message) => message.text === '只有一句').length === 1,
  `${trailing.length} 条`,
);

useAppStore.getState().setHistory([
  { role: 'user', content: '你好' },
  { role: 'assistant', content: '' },
  { role: 'assistant', content: '一[[bubble]]二' },
]);
messages = useAppStore.getState().messages;
check('历史回放拆成多条', messages.length === 3, `${messages.length} 条`);
check(
  '回放顺序与内容正确',
  messages[1]?.text === '一' && messages[2]?.text === '二',
  JSON.stringify(messages.map((message) => message.text)),
);

console.log(failures === 0 ? '\n全部通过。' : `\n${failures} 项失败。`);
if (failures > 0) process.exitCode = 1;
