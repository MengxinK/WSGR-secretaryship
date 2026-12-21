/**
 * 前端 store 的事件处理回归测试（不依赖浏览器）。
 *
 * 用法：npx tsx scripts/store-test.ts
 *
 * 为什么单独测 store：这几条都是"事件进 → 界面状态出"的规则，用真机触发很麻烦
 * （错误要真报错、搜索中要真等工具），但它们又最容易在重构时被悄悄改坏。
 * store 本身只依赖 zustand 与 shared 类型，Node 里可以直接跑。
 */
import { DEFAULT_EMOTION, type PersonaView } from '@secretaryship/shared';
import { artFocusOffset, useAppStore } from '../apps/web/src/store';

/*
 * store 里的 autoScroll 用的是 requestAnimationFrame；Node 里没有这个全局函数。
 * 补一个同步版即可 —— 这里测的是"事件 → 状态"，跟滚动动画无关。
 */
(globalThis as { requestAnimationFrame?: (cb: (time: number) => void) => number }).requestAnimationFrame =
  (cb) => setTimeout(() => cb(Date.now()), 0) as unknown as number;

let failures = 0;

function check(name: string, condition: boolean, extra = ''): void {
  if (condition) console.log(`  ✅ ${name}${extra ? ` — ${extra}` : ''}`);
  else {
    failures += 1;
    console.log(`  ❌ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const AT = Date.now();

/* ---------------------------- 1. 错误 → 胶囊 ---------------------------- */

console.log('\n[1] assistant.error 不再进对话列表');
useAppStore.setState({
  messages: [{ id: 'u1', role: 'user', text: '你好', at: AT }],
  activity: [],
  toasts: [],
  busy: true,
});
useAppStore.getState().applyEvent({
  type: 'assistant.error',
  sessionId: 'main',
  message: '出错了：接口返回 401',
  at: AT,
});
let state = useAppStore.getState();
check('对话列表没有新增气泡', state.messages.length === 1, `${state.messages.length} 条`);
check('busy 已复位', state.busy === false);
check('弹了一条 alert 胶囊', state.toasts.length === 1 && state.toasts[0]?.level === 'alert', state.toasts[0]?.title);
check('胶囊活 9 秒（不止 4 秒）', state.toasts[0]?.ttlMs === 9000, String(state.toasts[0]?.ttlMs));
check(
  '写进了「最近的提示」（kind=error）',
  state.activity.at(-1)?.kind === 'error',
  state.activity.at(-1)?.kind,
);

/* --------------------- 2. 工具调用 → 搜索中（延迟 200ms） --------------------- */

console.log('\n[2] tool.call 触发「搜索中」过渡（延迟 200ms）');
const persona: PersonaView = {
  id: 'pg',
  name: '测试',
  medium: 'screen',
  defaultEmotion: 'smile',
  scale: 1,
  anchor: 'bottom',
  emotions: [
    { emotion: 'smile', label: '微笑', url: '/x/smile.png', exists: true },
    { emotion: 'search', label: '搜索中', url: '/x/search.png', exists: true, system: true },
  ],
  hasPrompt: true,
};
useAppStore.setState({
  personas: [persona],
  activePersonaId: 'pg',
  emotion: DEFAULT_EMOTION,
  emotionBeforeTool: undefined,
  toasts: [],
  activity: [],
  busy: true,
});
useAppStore.getState().applyEvent({ type: 'tool.call', name: 'get_weather', args: {}, at: AT });
check('200ms 内不切图（避免快查询闪一下）', useAppStore.getState().emotion === DEFAULT_EMOTION);
await sleep(260);
state = useAppStore.getState();
check('200ms 后切到搜索中', state.emotion === 'search', state.emotion);
check('记住了原来的表情', state.emotionBeforeTool === DEFAULT_EMOTION, String(state.emotionBeforeTool));

/* ------------------------- 3. 模型开口 → 恢复表情 ------------------------- */

console.log('\n[3] 模型开口 / 收尾时恢复');
useAppStore.getState().applyEvent({
  type: 'assistant.delta',
  sessionId: 'main',
  personaId: 'pg',
  text: '提督，',
  at: AT,
});
check(
  '第一个 delta 之后仍是搜索中（等模型自己的表情标记来覆盖）',
  useAppStore.getState().emotion === 'search',
  useAppStore.getState().emotion,
);
useAppStore.getState().applyEvent({
  type: 'assistant.done',
  sessionId: 'main',
  personaId: 'pg',
  text: '提督，今天晴。',
  at: AT,
});
state = useAppStore.getState();
check('done 之后恢复原表情', state.emotion === DEFAULT_EMOTION, state.emotion);
check('过渡记忆已清空', state.emotionBeforeTool === undefined);

/* ---------------------- 4. 胶囊上限与"撤销"归类 ---------------------- */

console.log('\n[4] 胶囊：上限 3 条、带 action 的归输入框上方');
useAppStore.setState({ toasts: [] });
for (let i = 0; i < 5; i += 1) {
  useAppStore.getState().pushToast({ level: 'info', title: `提示 ${i}`, ttlMs: 4000 });
}
check('最多留 3 条', useAppStore.getState().toasts.length === 3, `${useAppStore.getState().toasts.length} 条`);
useAppStore.getState().pushToast({
  level: 'info',
  title: '驻地 北京 → 杭州',
  ttlMs: 3000,
  action: { kind: 'undo', id: 'a1', label: '撤销' },
});
state = useAppStore.getState();
check(
  '带 action 的那条能被挑出来（顶部栈只画没有 action 的）',
  state.toasts.filter((toast) => toast.action).length === 1,
);
check(
  '顶部栈只会渲染剩下 2 条',
  state.toasts.filter((toast) => !toast.action).length === 2,
  `${state.toasts.filter((toast) => !toast.action).length} 条`,
);

/* --------------------- 4b. 可撤销胶囊合并与逐条撤销 --------------------- */

console.log('\n[4b] 设置修改合并成「本次共修改 N 项」，撤销一条后自动降级');
useAppStore.setState({ toasts: [] });
const undoToast = (id: string, title: string): void =>
  useAppStore.getState().pushToast({
    level: 'info',
    title,
    ttlMs: 3000,
    group: 'settings-auto',
    action: { kind: 'undo', id, label: '撤销' },
  });

undoToast('a1', '驻地 北京 → 杭州');
undoToast('a2', '气泡底色 0.8 → 0.9');
state = useAppStore.getState();
check('两条合并成一条', state.toasts.length === 1, `${state.toasts.length} 条`);
check('标题变成「本次共修改 2 项」', state.toasts[0]?.title === '本次共修改 2 项', state.toasts[0]?.title);
check('明细保留两条', state.toasts[0]?.items?.length === 2, `${state.toasts[0]?.items?.length} 条`);
check('合并后不再单独挂 action', state.toasts[0]?.action === undefined);

undoToast('a3', '窗口尺寸 medium → large');
check('第三条继续并入', useAppStore.getState().toasts[0]?.items?.length === 3);
check('标题变成 3 项', useAppStore.getState().toasts[0]?.title === '本次共修改 3 项');

const mergedId = useAppStore.getState().toasts[0]!.id;
const firstItem = useAppStore.getState().toasts[0]!.items![0]!;
useAppStore.getState().removeToastItem(mergedId, firstItem.id);
check('撤掉一条后还剩 2 条明细', useAppStore.getState().toasts[0]?.items?.length === 2);

const nextItem = useAppStore.getState().toasts[0]!.items![0]!;
useAppStore.getState().removeToastItem(mergedId, nextItem.id);
state = useAppStore.getState();
check('只剩一条时恢复成普通胶囊', state.toasts[0]?.items === undefined);
check('标题恢复成那一项的标题', state.toasts[0]?.title === '窗口尺寸 medium → large', state.toasts[0]?.title);
check('撤销按钮跟着恢复', state.toasts[0]?.action?.id === 'a3');

useAppStore.setState({ toasts: [] });

/* ------------------- 4c. 不可撤销的界面改动也合并 ------------------- */

console.log('\n[4c] set_ui 这类不可撤销的改动同样合并（只是没有撤销按钮）');
useAppStore.getState().pushToast({
  level: 'info',
  title: '气泡 100% → 80%',
  ttlMs: 3000,
  group: 'settings-auto',
});
useAppStore.getState().pushToast({
  level: 'info',
  title: '立绘大小 100% → 110%',
  ttlMs: 3000,
  group: 'settings-auto',
});
state = useAppStore.getState();
check('两条合并成一条', state.toasts.length === 1, `${state.toasts.length} 条`);
check('标题是「本次共修改 2 项」', state.toasts[0]?.title === '本次共修改 2 项', state.toasts[0]?.title);
check('明细两条都没有 action', state.toasts[0]?.items?.every((item) => !item.action) === true);
check('整条也没有 action（会留在顶部栈）', state.toasts[0]?.action === undefined);

useAppStore.setState({ toasts: [] });

/* ------------------ 5. 历史回放：空 assistant 不画成气泡 ------------------ */

console.log('\n[5] 历史回放过滤「只调工具、没说话」的那一轮');
useAppStore.getState().setHistory([
  { role: 'user', content: '明天天气咋样？' },
  // 模型这一轮只发了 tool_calls，content 为空（必须留在磁盘上给模型配对，但不该显示）
  { role: 'assistant', content: '' },
  { role: 'tool', content: '{"ok":true}' },
  // 只有空白字符的也算"没内容"
  { role: 'assistant', content: '   ' },
  { role: 'assistant', content: '明天西安晴，早晚凉。' },
]);
state = useAppStore.getState();
check('只剩用户那句 + 真正有内容的回复', state.messages.length === 2, `${state.messages.length} 条`);
check(
  '顺序与内容正确',
  state.messages[0]?.role === 'user' && state.messages[1]?.text === '明天西安晴，早晚凉。',
  JSON.stringify(state.messages.map((message) => `${message.role}:${message.text.slice(0, 8)}`)),
);
check(
  '没有渲染出空气泡',
  state.messages.every((message) => message.text.trim().length > 0),
);

/* ------------------ 6. 对话区高度：只用 null 表示"自动" ------------------ */

console.log('\n[6] setDialogueHeight 的最小夹与"自动"语义');
useAppStore.getState().setDialogueHeight(10);
check('低于 60 会被夹到 60', useAppStore.getState().dialogueHeight === 60, String(useAppStore.getState().dialogueHeight));
useAppStore.getState().setDialogueHeight(320);
check('正常值原样存下', useAppStore.getState().dialogueHeight === 320);
useAppStore.getState().setDialogueHeight(null);
check('null = 恢复自动', useAppStore.getState().dialogueHeight === null);

/* ---------------------------- 7. app.ui ---------------------------- */

console.log('\n[7] app.ui 应用气泡 / 立绘（窗口大小交给主进程）');
useAppStore.setState({ bubbleOpacity: 1, artZoom: 100, artX: 0, artY: 0, switchingPersona: false });
useAppStore.getState().applyEvent({
  type: 'app.ui',
  windowSize: 'large',
  bubbleOpacity: 0.5,
  artZoom: 150,
  artX: -30,
  artY: 40,
  at: AT,
});
const uiState = useAppStore.getState();
check('气泡透明度已应用', uiState.bubbleOpacity === 0.5, String(uiState.bubbleOpacity));
check('立绘大小已应用', uiState.artZoom === 150, String(uiState.artZoom));
check('左右位移已应用', uiState.artX === -30, String(uiState.artX));
check(
  '上下位移已应用（合成值）',
  uiState.artY + artFocusOffset(uiState.artZoom) === 40,
  `${uiState.artY} + ${artFocusOffset(uiState.artZoom)}`,
);
check('大小联动量始终向下', artFocusOffset(150) < 0 && artFocusOffset(50) < 0);

// 模型「靠近一点」只传 artZoom：事件里没有 artY 时，不能把旧位置当成"保持不动"，
// 手动基准要原样保留，让大小联动量单独生效（和拖滑条的结果一致）。
useAppStore.setState({ artZoom: 100, artY: 0 });
useAppStore.getState().applyEvent({ type: 'app.ui', artZoom: 150, at: AT });
const zoomOnly = useAppStore.getState();
check(
  '只改大小时手动基准不动、联动量生效',
  zoomOnly.artZoom === 150 && zoomOnly.artY === 0 && zoomOnly.artY + artFocusOffset(150) === artFocusOffset(150),
  `${zoomOnly.artZoom}% / ${zoomOnly.artY} + ${artFocusOffset(150)}`,
);

console.log('\n[8] persona.switching 状态');
useAppStore.getState().applyEvent({
  type: 'persona.switching',
  switching: true,
  from: 'shirayuki',
  to: 'xuejian',
  name: '雪见',
  at: AT,
});
check(
  '切换中标记',
  useAppStore.getState().switchingPersona === true && useAppStore.getState().switchingTo === '雪见',
);
useAppStore.getState().applyEvent({ type: 'persona.switching', switching: false, at: AT });
check('切换结束清除标记', useAppStore.getState().switchingPersona === false);

console.log(`\n=== 结果：${failures === 0 ? '全部通过 🎉' : `${failures} 项失败`} ===\n`);
process.exit(failures === 0 ? 0 : 1);
