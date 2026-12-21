/**
 * 当前角色切换专项测试（SETTINGS_EXPANSION_PLAN §4.7）。
 *
 * 用法：npx tsx scripts/persona-switch-test.ts
 *
 * 纪律：跑在系统临时目录里，models/ 只复制两个角色的 persona.json / persona.md，
 * 不碰真实记忆与会话；LLM 用脚本客户端，不联网。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootApp, type BootedApp } from '@secretaryship/preset';
import type { ChatMessage, LlmChatOptions, LlmChunk, LlmClient, RpEvent } from '@secretaryship/shared';
import {
  buildGreetingInstruction,
  classifyPersonaIntent,
  detectSwitchCandidate,
  detectSwitchIntent,
  isPronounSwitchRequest,
} from '../packages/core/src/settings/persona-switch';
import { findFocus } from '../packages/core/src/orchestrator';

let failures = 0;

function check(name: string, ok: boolean, extra = ''): void {
  if (ok) console.log(`  ✅ ${name}${extra ? ` — ${extra}` : ''}`);
  else {
    failures += 1;
    console.log(`  ❌ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 4000): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value !== undefined) return value;
    await sleep(30);
  }
  return undefined;
}

/** 脚本 LLM：第一轮吐 switch_persona 工具调用，工具结果回来后说一句话；speak 时直接打招呼 */
class ScriptedLlm implements LlmClient {
  readonly provider = 'scripted';
  readonly model = 'scripted';
  readonly label = '脚本模型';

  toolArgs?: Record<string, unknown>;
  finalText = '好。';
  greetingText = '我在。';
  failAfterTool = false;
  /** 每次 chat 收到的 tools 数量，用来确认 speak 不带工具 */
  calls: Array<{ tools: number; hasToolMessage: boolean }> = [];
  /** tools=0 的请求（主动开口/打招呼），用来确认招呼没带上旧会话 */
  greetingCalls: ChatMessage[][] = [];

  async *chat(messages: ChatMessage[], opts?: LlmChatOptions): AsyncGenerator<LlmChunk, void, unknown> {
    /*
     * 只看最后一条：同一会话换到下一轮时，历史里还留着上一轮的工具消息，
     * 用 some() 会让这一轮永远不敢调工具。
     */
    const lastIsTool = messages[messages.length - 1]?.role === 'tool';
    const toolCount = opts?.tools?.length ?? 0;
    this.calls.push({ tools: toolCount, hasToolMessage: lastIsTool });
    if (toolCount === 0) this.greetingCalls.push([...messages]);

    if (toolCount > 0 && !lastIsTool && this.toolArgs) {
      yield {
        toolCallDelta: {
          index: 0,
          id: 'call_switch',
          name: 'switch_persona',
          argumentsText: JSON.stringify(this.toolArgs),
        },
      };
      return;
    }
    if (this.failAfterTool && lastIsTool) throw new Error('模拟生成失败');
    yield { text: toolCount > 0 ? this.finalText : this.greetingText };
  }
}

/* ==================== 1. 句式边界（纯函数） ==================== */

console.log('\n[1] 边界分类：强 / 模糊 / 纯提及 / 没提');

const ALIASES = ['雪见', 'xuejian'];
check('「换雪见」= strong', classifyPersonaIntent('换雪见', ALIASES) === 'strong');
check('「换成雪见」= strong', classifyPersonaIntent('换成雪见吧', ALIASES) === 'strong');
check('「切换到雪见」= strong', classifyPersonaIntent('切换到雪见', ALIASES) === 'strong');
check('「切到雪见」= strong', classifyPersonaIntent('切到雪见', ALIASES) === 'strong');
check('「叫雪见来」= strong', classifyPersonaIntent('叫雪见来', ALIASES) === 'strong');
check('「让雪见过来」= strong', classifyPersonaIntent('让雪见过来', ALIASES) === 'strong');
check('「把雪见叫来」= strong', classifyPersonaIntent('把雪见叫来', ALIASES) === 'strong');
check('「把雪见叫过来」= strong', classifyPersonaIntent('把雪见叫过来', ALIASES) === 'strong');
check('「请雪见过来」= strong', classifyPersonaIntent('请雪见过来', ALIASES) === 'strong');
check('「我要雪见来」= strong', classifyPersonaIntent('我要雪见来', ALIASES) === 'strong');
check('「跟雪见说话」= weak', classifyPersonaIntent('跟雪见说话', ALIASES) === 'weak');
check('「和雪见聊聊」= weak', classifyPersonaIntent('和雪见聊聊', ALIASES) === 'weak');
check('「找雪见聊」= weak', classifyPersonaIntent('找雪见聊', ALIASES) === 'weak');
check('「雪见你来说」= weak', classifyPersonaIntent('雪见你来说', ALIASES) === 'weak');
check('「雪见今天怎么样」= mention', classifyPersonaIntent('雪见今天怎么样', ALIASES) === 'mention');
check('「雪见在吗」= mention', classifyPersonaIntent('雪见在吗', ALIASES) === 'mention');
check('「你觉得雪见会怎么想」= mention', classifyPersonaIntent('你觉得雪见会怎么想', ALIASES) === 'mention');
check('没提名字 = none', classifyPersonaIntent('今天天气不错', ALIASES) === 'none');

// 角色 id 带连字符时，提督常写成连着的（Z-16 → Z16）
const Z16 = ['芙蕾德莉卡', 'Z-16'];
check('「换z16」认得出（id Z-16）', classifyPersonaIntent('换z16', Z16) === 'strong');
check('「叫Z16来找我」认得出', classifyPersonaIntent('叫Z16来找我', Z16) === 'strong');
check('「切换到 Z 16」认得出', classifyPersonaIntent('切换到 Z 16', Z16) === 'strong');

// 跟随确认：只认「上一句明确问要不要切 + 这一句单独答是」
const OFFER = '提督，Z16就是芙蕾德莉卡啊。要吹雪去喊她过来吗？';
check(
  '上一句问要不要叫，答「是的」= strong',
  classifyPersonaIntent('是的', Z16, OFFER) === 'strong',
);
check('上一句问要不要叫，答「好」= strong', classifyPersonaIntent('好', Z16, OFFER) === 'strong');
check('答「不要」不算', classifyPersonaIntent('不要', Z16, OFFER) === 'none');
check(
  '上一句问的是别的角色 → 不算',
  classifyPersonaIntent('是的', Z16, '要我去叫雪见来吗？') === 'none',
);
check(
  '上一句不是切换邀请 → 不算',
  classifyPersonaIntent('是的', Z16, '今天天气不错，要出去走走吗？') === 'none',
);
check('孤立的「是的」仍不认', classifyPersonaIntent('是的', Z16) === 'none');

// 角色自己确认一句（不再教提督说固定句式），提督答「对」也要算数
check(
  '答「对」确认「还是雪见吗？」= strong',
  classifyPersonaIntent('对', ALIASES, '还是雪见吗？') === 'strong',
);
check(
  '答「对」确认「要我叫雪见来吗？」= strong',
  classifyPersonaIntent('对', ALIASES, '要我叫雪见来吗？') === 'strong',
);
check(
  '上一句问的是别人 → 答「对」不算',
  classifyPersonaIntent('对', ALIASES, '还是Z16吗？') === 'none',
);

const PEOPLE = [
  { id: 'Z-16', name: '芙蕾德莉卡' },
  { id: 'xuejian', name: '雪见' },
];
check(
  '兜底能定位唯一目标',
  detectSwitchIntent('换z16', undefined, PEOPLE)?.id === 'Z-16',
);
check(
  '兜底认「上一句问 → 答是的」',
  detectSwitchIntent('是的', OFFER, PEOPLE)?.id === 'Z-16',
);
check(
  '同时提到两个角色时不猜',
  detectSwitchIntent('换雪见和Z16', undefined, PEOPLE) === undefined,
);
check(
  '模糊句被识别成 weak 候选',
  detectSwitchCandidate('和Z16聊聊', undefined, PEOPLE)?.strength === 'weak',
);
check('「你叫她过来」= 代词切换', isPronounSwitchRequest('你叫她过来，我问问训练进度'));
check('「她今天怎么样」不算切换', !isPronounSwitchRequest('她今天怎么样'));
check('「你找她来一趟」= 代词切换', isPronounSwitchRequest('嗯，你找她来一趟'));

const GEARING = ['基林', 'USS Gearing'];
check('「找基林来一趟」= strong', classifyPersonaIntent('找基林来一趟', GEARING) === 'strong');
check('「找基林聊」仍是 weak', classifyPersonaIntent('找基林聊', GEARING) === 'weak');

// 切换后的招呼：光杆应答不猜上下文，有内容才接住
const shortGreeting = buildGreetingInstruction('是');
check(
  '光杆应答：只应声 + 问有什么事',
  shortGreeting.includes('有什么事') && shortGreeting.includes('不要猜'),
  shortGreeting,
);
check('光杆应答：不复述那句「是」', !shortGreeting.includes('『'), shortGreeting);
const longGreeting = buildGreetingInstruction('找Z16来一趟，我有事问她');
check(
  '有内容：仍接住原话',
  longGreeting.includes('找Z16来一趟') && longGreeting.includes('接住这句话里的意思'),
  longGreeting,
);
check(
  '有内容：说清“叫的是你”，不让她去叫人',
  longGreeting.includes('对方刚刚叫的是你') && longGreeting.includes('不要反过来去叫别人'),
  longGreeting,
);

const FOCUS_PEOPLE = [
  { id: 'USS Gearing', name: '基林' },
  { id: 'Z-16', name: '芙蕾德莉卡' },
];
const focusHistory: ChatMessage[] = [
  { role: 'user', content: '今天基林有没有去训练？' },
  { role: 'assistant', content: '基林啊，早上就去了。' },
];
for (let i = 0; i < 8; i += 1) {
  focusHistory.push({ role: 'user', content: '嗯' }, { role: 'assistant', content: '……' });
}
check('焦点：8 轮内仍认基林', findFocus(focusHistory, FOCUS_PEOPLE, 'fubuki')?.id === 'USS Gearing');
focusHistory.push({ role: 'user', content: '嗯' }, { role: 'assistant', content: '……' });
check('焦点：超过 8 轮作废', findFocus(focusHistory, FOCUS_PEOPLE, 'fubuki') === undefined);
check(
  '焦点：同一句点名两个角色不猜',
  findFocus(
    [
      { role: 'user', content: '基林今天怎么样' },
      { role: 'user', content: '基林和芙蕾德莉卡谁更靠谱' },
    ],
    FOCUS_PEOPLE,
    'fubuki',
  ) === undefined,
);

/* ==================== 2. 真实编排 ==================== */

console.log('\n[2] ask 弹卡 → 本轮回复结束后切换 → 新角色开口');

const root = path.join(os.tmpdir(), 'secretaryship-persona-switch-' + process.pid);
fs.mkdirSync(path.join(root, 'models'), { recursive: true });
for (const id of ['shirayuki', 'xuejian', 'Z-16', 'USS Gearing']) {
  const dst = path.join(root, 'models', id);
  fs.mkdirSync(dst, { recursive: true });
  for (const file of ['persona.json', 'persona.md']) {
    fs.copyFileSync(path.join(process.cwd(), 'models', id, file), path.join(dst, file));
  }
}

const app: BootedApp = await bootApp({
  rootDir: root,
  port: 8300 + Math.floor(Math.random() * 300),
  provider: 'mock',
  modules: ['settings'],
  probeLocation: false,
});

try {
  await app.personas.setActive('shirayuki');
  app.orchestrator.invalidatePersona();

  const llm = new ScriptedLlm();
  llm.toolArgs = { persona: 'xuejian', reason: '提督说换雪见' };
  llm.finalText = '好，我这就叫她。';
  llm.greetingText = '我在，提督。';
  app.orchestrator.setLlm(llm);

  const events: RpEvent[] = [];
  app.bus.onAny((event) => events.push(event));
  const switchEvents = (): RpEvent[] => events.filter((event) => event.type === 'persona.switching');

  /** 记录记忆收尾完成的时刻，验证切换在它之后 */
  let turnCompleteAt = 0;
  const originalComplete = app.registry.dispatchTurnComplete.bind(app.registry);
  app.registry.dispatchTurnComplete = async (ctx) => {
    await sleep(90);
    const result = await originalComplete(ctx);
    turnCompleteAt = Date.now();
    return result;
  };

  /** 模拟 flush 有一点耗时，好让"切换中输入被拦"可测 */
  const originalPrepare = app.registry.preparePersonaSwitch.bind(app.registry);
  app.registry.preparePersonaSwitch = async (from, to) => {
    await sleep(140);
    return originalPrepare(from, to);
  };

  let greetingRequest: { instruction: string; personaId?: string } | undefined;
  const originalSpeak = app.orchestrator.speak.bind(app.orchestrator);
  app.orchestrator.speak = async (request) => {
    if (request.source === 'persona-switch') greetingRequest = request;
    return originalSpeak(request);
  };

  const turn = app.orchestrator.handleUserMessage('main', '换雪见');
  const card = await waitFor(() => app.settings.pendingView() ?? undefined);
  check('ask 档弹卡', Boolean(card), card?.id);
  check('卡是「当前角色」域', card?.key === 'persona' && card?.label === '当前角色');
  check(
    '卡面 白雪 → 雪见',
    card?.diff?.[0]?.from === '白雪' && card?.diff?.[0]?.to === '雪见',
    JSON.stringify(card?.diff),
  );
  check('结果文案是「已安排」', card?.resultLabel === '已安排');
  check('不提供撤销', card?.revertible === false);
  check(
    '副作用说明了后置切换',
    (card?.sideEffects ?? []).some((line) => line.includes('本轮回复结束后')),
  );

  const approved = await app.settings.decide(card!.id, 'approve');
  check('批准成功', approved.ok === true);

  // 切换中：后端拦新消息
  await waitFor(() => (switchEvents().some((event: any) => event.switching) ? true : undefined));
  check('发了 persona.switching(true)', switchEvents().some((event: any) => event.switching));
  let blocked = '';
  app.bus.on('assistant.error', (event) => {
    if (event.message.includes('正在切换')) blocked = event.message;
  });
  await app.orchestrator.handleUserMessage('main', '在吗');
  check('切换中后端拦下新消息', blocked.includes('正在切换'), blocked);

  await turn;
  check('切换完成', app.personas.activeId() === 'xuejian', app.personas.activeId());
  check('切换在 dispatchTurnComplete 之后', turnCompleteAt > 0 && Boolean(switchEvents().length));
  const switchStart = switchEvents().find((event: any) => event.switching) as any;
  check('persona.switching 晚于记忆收尾', switchStart.at >= turnCompleteAt, `${switchStart.at} / ${turnCompleteAt}`);

  check('新角色开口带提督原话', Boolean(greetingRequest?.instruction.includes('换雪见')), greetingRequest?.instruction);
  check('开口不带旧角色那句回复', !greetingRequest?.instruction.includes('我这就叫她'));
  check('开口由新角色说', greetingRequest?.personaId === 'xuejian');

  const history = await app.orchestrator.getHistory('main');
  check(
    '新角色历史里已有那句问候',
    history.length === 1 && history[0]?.role === 'assistant' && history[0]?.content === '我在，提督。',
    JSON.stringify(history),
  );
  check('persona.change 在 assistant.done 之后', (() => {
    const doneIndex = events.findIndex((event) => event.type === 'assistant.done' && (event as any).personaId === 'xuejian');
    const changeIndex = events.findIndex((event) => event.type === 'persona.change');
    return doneIndex >= 0 && changeIndex > doneIndex;
  })());
  check('最后恢复输入', switchEvents().some((event: any) => event.switching === false));

  const audit = await app.settings.recentAudit(5);
  const lastAudit = audit.at(-1);
  check('审计记了 persona', lastAudit?.key === 'persona' && lastAudit?.decision === 'approved');

  /* ==================== 3. auto：强句直切，模糊退回 ==================== */

  console.log('\n[3] auto 档：强句直切 / 模糊与纯提名字不切');

  await app.preferences.setPermissionTier('auto');
  await app.personas.setActive('shirayuki');
  app.orchestrator.invalidatePersona();

  llm.toolArgs = { persona: 'xuejian', reason: '提督说换雪见' };
  llm.finalText = '好。';
  llm.greetingText = '来了。';

  const beforeAuto = events.length;
  await app.orchestrator.handleUserMessage('auto', '换雪见');
  check('auto 强句直接切', app.personas.activeId() === 'xuejian');
  check('auto 不弹卡', app.settings.pendingView() === null);
  const autoToasts = events.slice(beforeAuto).filter((event) => event.type === 'app.toast');
  check(
    'auto 只弹一句胶囊',
    autoToasts.length === 1,
    JSON.stringify(autoToasts.map((event) => (event as any).title)),
  );

  await app.personas.setActive('shirayuki');
  app.orchestrator.invalidatePersona();

  llm.toolArgs = { persona: 'xuejian', reason: '提督只是提到雪见' };
  const beforeWeak = events.length;
  await app.orchestrator.handleUserMessage('weak', '跟雪见说话');
  check('auto 模糊句不切', app.personas.activeId() === 'shirayuki');
  check(
    'auto 模糊句把话回给模型',
    events
      .slice(beforeWeak)
      .some((event) => event.type === 'tool.result' && String((event as any).preview).includes('没有明确')),
  );

  const beforeMention = events.length;
  await app.orchestrator.handleUserMessage('mention', '雪见今天怎么样');
  check('纯提名字不切', app.personas.activeId() === 'shirayuki');
  check(
    '纯提名字也不弹任何东西',
    events.slice(beforeMention).every((event) => event.type !== 'persona.switching' && event.type !== 'settings.pending'),
  );

  /* ==================== 4. 目标=当前角色 ==================== */

  console.log('\n[4] 目标就是当前角色：角色自己回，不弹卡');

  llm.toolArgs = { persona: 'shirayuki', reason: '提督叫的是白雪' };
  const beforeSelf = events.length;
  await app.orchestrator.handleUserMessage('self', '叫白雪来');
  check(
    'alreadyActive 直接返回',
    events
      .slice(beforeSelf)
      .some((event) => event.type === 'tool.result' && String((event as any).preview).includes('alreadyActive')),
  );
  check('没有弹卡', app.settings.pendingView() === null);
  check('没有切换', app.personas.activeId() === 'shirayuki');
  check(
    '没有 persona.switching',
    events.slice(beforeSelf).every((event) => event.type !== 'persona.switching'),
  );

  /* ==================== 4b. 别名 id：Z16 → Z-16 ==================== */

  console.log('\n[4b] 提督写「Z16」，工具能对上 Z-16');
  await app.preferences.setPermissionTier('ask');
  const aliasCall = app.registry.callTool(
    'switch_persona',
    { persona: 'Z16', reason: '提督说换z16' },
    { userText: '换z16', personaId: 'shirayuki', sessionId: 'alias' },
  );
  const aliasCard = await waitFor(() => app.settings.pendingView() ?? undefined);
  check('别名解析成 Z-16', Boolean(aliasCard), JSON.stringify(aliasCard?.diff));
  check('卡面是「白雪 → 芙蕾德莉卡」', aliasCard?.diff?.[0]?.to === '芙蕾德莉卡', JSON.stringify(aliasCard?.diff));
  await app.settings.decide(aliasCard!.id, 'deny');
  await aliasCall;
  check('拒绝后不切', app.personas.activeId() === 'shirayuki');
  await app.preferences.setPermissionTier('auto');

  /* ==================== 4c. 跟随确认：问「要不要叫」→ 答「是的」 ==================== */

  console.log('\n[4c] 上一句问要不要叫来，下一句答「是的」');
  await app.personas.setActive('shirayuki');
  app.orchestrator.invalidatePersona();
  await app.preferences.setPermissionTier('auto');

  llm.toolArgs = undefined;
  llm.finalText = OFFER;
  await app.orchestrator.handleUserMessage('confirm', 'Z16今天怎么样');
  check('先由角色问出「要不要叫」', app.personas.activeId() === 'shirayuki');

  llm.toolArgs = { persona: 'Z16', reason: '提督上一句答应了' };
  llm.finalText = '好。';
  await app.orchestrator.handleUserMessage('confirm', '是的');
  check('答「是的」后自动切换', app.personas.activeId() === 'Z-16', app.personas.activeId());
  await app.personas.setActive('shirayuki');
  app.orchestrator.invalidatePersona();

  /* ==================== 4d. 模型不调工具时的程序兜底 ==================== */

  console.log('\n[4d] 模型漏调工具时，auto 档仍执行明确切换');
  await app.personas.setActive('shirayuki');
  app.orchestrator.invalidatePersona();
  await app.preferences.setPermissionTier('auto');

  // 脚本模型故意不调任何工具，只回一句话
  llm.toolArgs = undefined;
  llm.finalText = '好。';
  await app.orchestrator.handleUserMessage('fallback', '换Z16');
  check('强句式兜底切到 Z-16', app.personas.activeId() === 'Z-16', app.personas.activeId());

  await app.personas.setActive('shirayuki');
  app.orchestrator.invalidatePersona();
  llm.finalText = OFFER;
  await app.orchestrator.handleUserMessage('fallback2', 'Z16今天怎么样');
  llm.finalText = '好。';
  await app.orchestrator.handleUserMessage('fallback2', '是的');
  check('确认句兜底切到 Z-16', app.personas.activeId() === 'Z-16', app.personas.activeId());
  await app.personas.setActive('shirayuki');
  app.orchestrator.invalidatePersona();

  /* ==================== 4e. auto 模糊句：先问一句，答好再切 ==================== */

  console.log('\n[4e] auto 模糊句 → 角色问一句 → 答「好」切换');
  await app.personas.setActive('shirayuki');
  app.orchestrator.invalidatePersona();
  await app.preferences.setPermissionTier('auto');

  // 脚本模型不调工具，只问一句（模拟"用你自己的话问"）
  llm.toolArgs = undefined;
  llm.finalText = '要我叫芙蕾德莉卡来找你吗？';
  await app.orchestrator.handleUserMessage('weakflow', '和Z16聊聊');
  check('模糊句先不切', app.personas.activeId() === 'shirayuki', app.personas.activeId());

  llm.finalText = '好。';
  await app.orchestrator.handleUserMessage('weakflow', '好');
  check('答「好」后切换', app.personas.activeId() === 'Z-16', app.personas.activeId());

  // 助手用「她」提问、没点名：工具仍要放行
  await app.personas.setActive('shirayuki');
  app.orchestrator.invalidatePersona();
  llm.toolArgs = undefined;
  llm.finalText = '要不要叫她过来？';
  await app.orchestrator.handleUserMessage('weakpronoun', '找Z16说话');
  const pronounEvents: RpEvent[] = [];
  app.bus.on('tool.result', (event) => pronounEvents.push(event));
  llm.toolArgs = { persona: 'Z-16', reason: '提督答应了' };
  llm.finalText = '好，我叫她来。';
  await app.orchestrator.handleUserMessage('weakpronoun', '好');
  check('用「她」提问也能切', app.personas.activeId() === 'Z-16', app.personas.activeId());
  check(
    '工具这次没有报失败',
    pronounEvents.every((event: any) => event.ok === true),
    JSON.stringify(pronounEvents.map((event: any) => event.ok)),
  );
  await app.personas.setActive('shirayuki');
  app.orchestrator.invalidatePersona();

  // 助手把话题岔开时，用户答「好」不能误切
  await app.personas.setActive('shirayuki');
  app.orchestrator.invalidatePersona();
  llm.toolArgs = undefined;
  llm.finalText = '下午的事还去吗？';
  await app.orchestrator.handleUserMessage('weakwrong', '和Z16聊聊');
  llm.finalText = '好。';
  await app.orchestrator.handleUserMessage('weakwrong', '好');
  check('助手没问就不切', app.personas.activeId() === 'shirayuki', app.personas.activeId());

  // ask 档不变：模糊句照样弹卡
  await app.preferences.setPermissionTier('ask');
  await app.personas.setActive('shirayuki');
  app.orchestrator.invalidatePersona();
  llm.toolArgs = { persona: 'Z-16', reason: '提督说和Z16聊聊' };
  const weakAskCall = app.orchestrator.handleUserMessage('weakask', '和Z16聊聊');
  const weakAskCard = await waitFor(() => app.settings.pendingView() ?? undefined);
  check('ask 档模糊句仍弹卡', weakAskCard?.key === 'persona', JSON.stringify(weakAskCard?.diff));
  await app.settings.decide(weakAskCard!.id, 'deny');
  await weakAskCall;
  check('ask 档拒绝后不切', app.personas.activeId() === 'shirayuki');

  /* --- 4g. 拒绝说明：说“人没同意”，不是“失败”；「再试一次」→ 自己确认一句 --- */

  console.log('\n[4g] 拒绝说明 / 「再试一次」');

  const toolResultOf = (events: RpEvent[]): string => {
    const hits = events.filter((event) => (event as any).name === 'switch_persona');
    const last = hits[hits.length - 1];
    return String((last as any)?.preview ?? '');
  };

  await app.preferences.setPermissionTier('ask');
  await app.personas.setActive('shirayuki');
  app.orchestrator.invalidatePersona();
  llm.toolArgs = { persona: 'xuejian', reason: '提督说换雪见' };
  llm.finalText = '是，马上叫她来。';

  const denyEvents: RpEvent[] = [];
  const offDeny = app.bus.on('tool.result', (event) => denyEvents.push(event));
  const denyTurn = app.orchestrator.handleUserMessage('denyhint', '换雪见');
  const denyCard = await waitFor(() => app.settings.pendingView() ?? undefined);
  check('拒绝前弹了卡', denyCard?.key === 'persona', String(denyCard?.id));
  await app.settings.decide(denyCard!.id, 'deny');
  await denyTurn;

  const deniedPreview = toolResultOf(denyEvents);
  check('回给模型的不再是「失败」开头', !deniedPreview.startsWith('失败'), deniedPreview);
  check('说明里点明不是出错', deniedPreview.includes('不是系统出错'), deniedPreview);
  check('说明里给了自然收尾', deniedPreview.includes('不用了吗'), deniedPreview);
  check('拒绝后仍是原角色', app.personas.activeId() === 'shirayuki');

  // 「再试一次」：不教提督说「换X」，而是让角色自己确认一句
  llm.toolArgs = { persona: 'xuejian', reason: '提督说再试一次' };
  llm.finalText = '要我叫雪见来吗？';
  const retryEvents: RpEvent[] = [];
  const offRetry = app.bus.on('tool.result', (event) => retryEvents.push(event));
  await app.orchestrator.handleUserMessage('denyhint', '再试一次');
  const retryPreview = toolResultOf(retryEvents);
  check('不再教提督说固定句式', !retryPreview.includes('要切请说'), retryPreview);
  check('让角色自己确认一句', retryPreview.includes('要我叫雪见来吗'), retryPreview);
  check('「再试一次」不直接切', app.personas.activeId() === 'shirayuki');
  check('「再试一次」不弹卡', app.settings.pendingView() === null);

  // 提督答「对」：上一句是角色自己的确认问句，应当重新弹卡并切换
  llm.toolArgs = { persona: 'xuejian', reason: '提督答对' };
  llm.finalText = '好。';
  const confirmTurn = app.orchestrator.handleUserMessage('denyhint', '对');
  const confirmCard = await waitFor(() => app.settings.pendingView() ?? undefined);
  check('答「对」后重新弹卡', confirmCard?.key === 'persona', String(confirmCard?.id));
  if (confirmCard) await app.settings.decide(confirmCard.id, 'approve');
  await confirmTurn;
  check('答「对」后切到雪见', app.personas.activeId() === 'xuejian', app.personas.activeId());

  offDeny();
  offRetry();
  await app.personas.setActive('shirayuki');
  app.orchestrator.invalidatePersona();
  await app.preferences.setPermissionTier('auto');

  /* --- 4h. 打招呼不继承新角色的旧会话 --- */

  console.log('\n[4h] 打招呼不带新角色的旧会话');

  await app.preferences.setPermissionTier('ask');
  await app.personas.setActive('xuejian');
  app.orchestrator.invalidatePersona();
  llm.toolArgs = undefined;
  llm.finalText = '好，去吃饭。';
  await app.orchestrator.handleUserMessage('stale', '我们去吃饭吧');

  await app.personas.setActive('shirayuki');
  app.orchestrator.invalidatePersona();
  llm.greetingCalls = [];
  llm.toolArgs = { persona: 'xuejian', reason: '提督说换雪见' };
  llm.finalText = '好。';
  const backCall = app.orchestrator.handleUserMessage('stale', '换雪见');
  const backCard = await waitFor(() => app.settings.pendingView() ?? undefined);
  if (backCard) await app.settings.decide(backCard.id, 'approve');
  await backCall;

  const greetingMsgs = llm.greetingCalls[llm.greetingCalls.length - 1] ?? [];
  const spoken = greetingMsgs.filter((m) => m.role !== 'system');
  check('招呼只带这一轮的指令', spoken.length === 1, JSON.stringify(spoken.map((m) => m.role)));
  check(
    '招呼不拼往事/驻地等上下文',
    greetingMsgs.filter((m) => m.role === 'system').length === 1,
    JSON.stringify(greetingMsgs.map((m) => m.role)),
  );
  check(
    '招呼仍说明叫的是她',
    spoken.some((m) => String(m.content).includes('对方刚刚叫的是你')),
    JSON.stringify(spoken.map((m) => String(m.content).slice(0, 40))),
  );

  await app.personas.setActive('shirayuki');
  app.orchestrator.invalidatePersona();
  await app.preferences.setPermissionTier('auto');

  // 先测模型传对目标：Z-16 在任，聊的是基林
  await app.personas.setActive('Z-16');
  app.orchestrator.invalidatePersona();
  llm.toolArgs = undefined;
  llm.finalText = '去了，我看了她的排班表。';
  await app.orchestrator.handleUserMessage('pronounright', '今天基林有没有去训练？');
  llm.toolArgs = { persona: 'USS Gearing', reason: '提督让我把基林叫过来' };
  llm.finalText = '好，我去叫她。';
  const rightCall = app.orchestrator.handleUserMessage('pronounright', '你叫她过来，我问问训练进度');
  // auto 写入限流时可能退回卡片：有卡就批准，继续验证代词放行
  const rightCard = await waitFor(() => app.settings.pendingView() ?? undefined, 500);
  if (rightCard) await app.settings.decide(rightCard.id, 'approve');
  await rightCall;
  check('焦点正确时直接切', app.personas.activeId() === 'USS Gearing', app.personas.activeId());
  await app.personas.setActive('shirayuki');
  app.orchestrator.invalidatePersona();

  /* ==================== 4f. 代词：最近聊基林，模型却传 Z-16 ==================== */

  console.log('\n[4f] 代词按最近焦点校验（模型传错目标）');
  await app.preferences.setPermissionTier('auto');
  await app.personas.setActive('shirayuki');
  app.orchestrator.invalidatePersona();

  llm.toolArgs = undefined;
  llm.finalText = '基林啊，早上就去了。';
  await app.orchestrator.handleUserMessage('pronoun', '今天基林有没有去训练？');
  check('先聊基林，仍是吹雪', app.personas.activeId() === 'shirayuki');

  const focusEvents: RpEvent[] = [];
  app.bus.on('tool.result', (event) => focusEvents.push(event));
  llm.toolArgs = { persona: 'Z-16', reason: '提督说叫她过来' };
  llm.finalText = '谁？基林吗？';
  await app.orchestrator.handleUserMessage('pronoun', '你叫她过来，我问问训练进度');
  check('模型传 Z-16 被挡下', app.personas.activeId() === 'shirayuki', app.personas.activeId());
  check(
    '错误里指出最近说的是基林',
    focusEvents.some(
      (event: any) => event.ok === false && String(event.preview).includes('最近提到的是基林'),
    ),
    JSON.stringify(focusEvents.map((event: any) => event.preview)),
  );

  llm.toolArgs = undefined;
  llm.finalText = '好。';
  await app.orchestrator.handleUserMessage('pronoun', '对');
  check('答「对」后切到基林', app.personas.activeId() === 'USS Gearing', app.personas.activeId());
  await app.personas.setActive('shirayuki');
  app.orchestrator.invalidatePersona();
  await app.preferences.setPermissionTier('auto');

  /* ==================== 5. 本轮失败：取消切换 ==================== */

  console.log('\n[5] 本轮生成失败 → 不切换');

  llm.toolArgs = { persona: 'xuejian', reason: '提督说换雪见' };
  llm.failAfterTool = true;
  const beforeFail = events.length;
  const failCall = app.orchestrator.handleUserMessage('fail', '换雪见');
  // auto 档写入太频繁时会退回卡片（既有速率限制）：有卡就批准，继续测"生成失败"
  const failCard = await waitFor(() => app.settings.pendingView() ?? undefined, 600);
  if (failCard) await app.settings.decide(failCard.id, 'approve');
  await failCall;
  check('失败后仍是原角色', app.personas.activeId() === 'shirayuki');
  check('pending 已取消', app.personaSwitcher.hasPending() === false);
  check(
    '发了「没有切换」的提示',
    events
      .slice(beforeFail)
      .some((event) => event.type === 'app.toast' && String((event as any).title).includes('没有切换')),
  );

  /* ==================== 6. off：工具不注册 ==================== */

  console.log('\n[6] off 档不注册 switch_persona');

  await app.preferences.setPermissionTier('off');
  const tools = (app.registry.get('settings')?.tools ?? []).map((tool) => tool.name);
  check('off 档工具消失', !tools.includes('switch_persona'), tools.join(','));
  await app.preferences.setPermissionTier('ask');
} finally {
  await app.server.close();
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* 临时目录会被系统清 */
  }
}

console.log('\n--- 结论 ---');
if (failures === 0) {
  console.log('✅ 全部通过');
  process.exit(0);
} else {
  console.log(`❌ 失败 ${failures} 项`);
  process.exit(1);
}
