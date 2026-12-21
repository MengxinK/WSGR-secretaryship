import type {
  EventBus,
  Logger,
  PersonaView,
  SpeakRequest,
  SpeakResult,
} from '@secretaryship/shared';
import type { PersonaRegistry } from '../personas';
import type { ModuleRegistry } from '../registry';
import { canonicalSecretTrigger } from '../secret-trigger';
import type { SecretVault } from '../secret-vault';

/**
 * 当前角色切换的「本轮回复结束后才发生」那一段。
 *
 * 为什么不能只监听 assistant.done 就切：orchestrator 里 `dispatchTurnComplete`
 * 是 void 异步的，记忆模块要在这之后才把这一轮写进 `.pending.jsonl`。
 * 立刻切并 flush，会把这一轮漏掉（SETTINGS_EXPANSION_PLAN §4.2）。
 * 所以这里只保存 pending，真正执行由 handleUserMessage 在 await 完
 * dispatchTurnComplete 之后调用 applyPending()。
 */

export type PersonaIntentStrength = 'strong' | 'weak' | 'mention' | 'none';

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 名字匹配前统一大小写与分隔符：`Z-16` / `Z16` / `z 16` 都当同一个。
 * 不改中文，只去掉空白、连字符、下划线与间隔点。
 */
function normalizeNameKey(text: string): string {
  return text.toLowerCase().replace(/[\s\-_·・]+/g, '');
}

/** 简短肯定回答：只认单独一句，不从长句里抠「好」 */
const AFFIRMATIVE_RE =
  /^(?:好|好的|好呀|好啊|好嘞|嗯+|是|是的|是呀|对|对的|对呀|要|要的|可以|行|行了|去吧|叫她来|叫来吧|麻烦你了|拜托了)[\s。！!，,、～~…]*$/;

/** 上一句必须是在问「要不要把她叫来 / 要不要换过去」，而不是随便一个问句 */
const SWITCH_OFFER_PATTERNS = [
  /(?:要|要不要|需不需要|用不用)[^。！？!?]{0,10}(?:叫|让|喊|请)[^。！？!?]{0,14}(?:来|过来)/,
  /(?:叫|让|喊)[^。！？!?]{0,14}(?:来|过来)[^。！？!?]{0,6}(?:吗|么|？|\?)/,
  /(?:要|要不要)[^。！？!?]{0,10}(?:换|切换|切到|切成)/,
  /(?:换|切换|切到|切成)[^。！？!?]{0,10}(?:吗|么|？|\?)/,
  // 「要她过来吗」这种不带名字、但不带叫/让动词的问法
  /(?:要|要不要)[^。！？!?]{0,10}(?:来|过来)[^。！？!?]{0,6}(?:吗|么|？|\?)/,
  // 角色直接教提督怎么说：「直说『换雪见』」「说一声换X」
  /(?:直说|就说|说一声|说)[^。！？!?]{0,10}(?:换|切换|切到|切成)/,
  // 引号里的切换句：「换雪见」
  /[「『"](?:换|切换|切到|切成)[^」』"]{0,10}[」』"]/,
  // 角色自己确认：「还是雪见吗？」「就是她吗？」——提督答「对」才算数
  /(?:还是|就是|确定是)[^。！？!?]{0,12}(?:吗|么|？|\?)/,
];

export function isShortAffirmative(userText: string): boolean {
  return AFFIRMATIVE_RE.test(userText.trim());
}

/** 用户这句话是不是「叫她 / 让她 / 喊她 / 换她」这种只有代词的切换请求 */
export function isPronounSwitchRequest(userText: string): boolean {
  const text = normalizeNameKey(userText ?? '');
  if (!/(?:她|他|那位|这个人)/.test(text)) return false;
  return (
    /(?:叫|让|喊|请|把|找)(?:她|他|那位|这个人)(?:来|过来)/.test(text) ||
    /(?:换|切换|切到|切成)(?:她|他|那位|这个人)/.test(text)
  );
}

/** 这句话里点到了哪些角色（排除当前角色） */
export function personasMentioned<T extends Pick<PersonaView, 'id' | 'name'>>(
  text: string,
  personas: T[],
  excludeId?: string,
): T[] {
  const normalized = normalizeNameKey(text ?? '');
  return personas.filter((persona) => {
    if (excludeId && persona.id === excludeId) return false;
    const name = normalizeNameKey(persona.name);
    const id = normalizeNameKey(persona.id);
    return normalized.includes(name) || normalized.includes(id);
  });
}

function offersSwitchTo(previousAssistantText: string, names: string[]): boolean {
  const text = normalizeNameKey(previousAssistantText);
  // 必须点名这次要切的角色：别的问句里答「是」不能算
  if (!names.some((name) => text.includes(name))) return false;
  return SWITCH_OFFER_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * 保守的句式匹配（不做语义理解）。
 *
 * strong = auto 档可以直切；weak = ask 档可以弹卡、auto 档退回让模型追问；
 * mention = 只是提到名字；none = 连名字都没有。
 *
 * `previousAssistantText` 只用于一种窄场景：上一句助手明确问「要不要我叫 X 来」，
 * 这一句只答「好 / 是 / 嗯」。两者同时满足才算 strong —— 不认孤立的「好/嗯」。
 */
export function classifyPersonaIntent(
  userText: string,
  aliases: string[],
  previousAssistantText?: string,
): PersonaIntentStrength {
  const text = normalizeNameKey(userText ?? '');
  if (!text) return 'none';
  const names = [...new Set(aliases.map(normalizeNameKey).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  if (names.length === 0) return 'none';

  const alt = names.map(escapeRegExp).join('|');
  const strong = [
    new RegExp(`(?:切换(?:到|成)?|换(?:成|到)?|切(?:到|成))\\s*(?:${alt})`),
    // 「把萤火虫叫来」：把 + 名字 + 叫 + 来，中间的动词也可能在名字后面
    new RegExp(`(?:叫|让|喊|请|把|找)\\s*(?:${alt})\\s*(?:叫|喊|请|让)?\\s*(?:来|过来)`),
    new RegExp(`我要\\s*(?:${alt})\\s*(?:来|过来)`),
  ];
  if (strong.some((pattern) => pattern.test(text))) return 'strong';

  const weak = [
    new RegExp(`(?:跟|和|与)\\s*(?:${alt})\\s*(?:说话|聊聊|聊|说几句)`),
    new RegExp(`找\\s*(?:${alt})\\s*(?:聊|说话|说)`),
    new RegExp(`(?:${alt})\\s*(?:你)?来说`),
  ];
  if (weak.some((pattern) => pattern.test(text))) return 'weak';

  // 跟随确认：上一句明确问了「要不要叫她来 / 换过去」，这一句只答「好/是/嗯」
  if (
    previousAssistantText &&
    isShortAffirmative(userText) &&
    offersSwitchTo(previousAssistantText, names)
  ) {
    return 'strong';
  }

  return names.some((name) => text.includes(name)) ? 'mention' : 'none';
}

/** 被拒时回给模型的话：让它别自己脑补，也别反复重试（用目标角色的真名/id 举例） */
export function personaIntentHint(name: string, strength: PersonaIntentStrength = 'none'): string {
  // mention = 只是提到名字；none = 连要换谁都没点名（例如「再试一次」）
  if (strength === 'mention') {
    return `对方只是提到了${name}，并没有要换人。不要弹卡，也不要问要不要换，正常接着聊就行。`;
  }
  return `对方这句话没有明确说要换${name}（不是出错）。不要自己猜，也不要要求对方说固定句式；如果看起来是想叫人，就用你自己的话确认一句（例如「还是${name}吗？」或「要我叫${name}来吗？」），对方答应后再调用 switch_persona。`;
}

/**
 * 程序侧兜底：从「提督原话 + 紧邻上一句助手回复」里找出唯一确定的切换目标。
 * 只在强句式（或上一句试探后的肯定回答）且只命中一个角色时返回；
 * 命中多个角色一律不猜，交回模型。
 */
export interface SwitchCandidate {
  id: string;
  name: string;
  strength: 'strong' | 'weak';
}

/**
 * 从「提督原话 + 紧邻上一句助手回复」里找出唯一确定的切换目标。
 * 同时提到两个角色时一律不猜；strong 才算明确命令，weak 只用于「先问一句」。
 */
export function detectSwitchCandidate(
  userText: string,
  lastAssistantText: string | undefined,
  personas: Array<Pick<PersonaView, 'id' | 'name'>>,
): SwitchCandidate | undefined {
  // 当前这句话里同时提到两个角色（「换雪见和Z16」）就不猜，交回模型
  const text = normalizeNameKey(userText);
  const mentioned = personas.filter((persona) => {
    const name = normalizeNameKey(persona.name);
    const id = normalizeNameKey(persona.id);
    return text.includes(name) || text.includes(id);
  });
  if (mentioned.length > 1) return undefined;

  const evaluated = personas.map((persona) => ({
    persona,
    strength: classifyPersonaIntent(
      userText,
      [persona.name, persona.id],
      lastAssistantText,
    ),
  }));
  const strong = evaluated.filter((item) => item.strength === 'strong');
  if (strong.length === 1 && strong[0]) {
    return { id: strong[0].persona.id, name: strong[0].persona.name, strength: 'strong' };
  }
  const weak = evaluated.filter((item) => item.strength === 'weak');
  if (weak.length === 1 && weak[0]) {
    return { id: weak[0].persona.id, name: weak[0].persona.name, strength: 'weak' };
  }
  return undefined;
}

/** 只要明确命令（strong）：程序兜底切换用 */
export function detectSwitchIntent(
  userText: string,
  lastAssistantText: string | undefined,
  personas: Array<Pick<PersonaView, 'id' | 'name'>>,
): { id: string; name: string } | undefined {
  const found = detectSwitchCandidate(userText, lastAssistantText, personas);
  return found?.strength === 'strong' ? { id: found.id, name: found.name } : undefined;
}

export interface PendingPersonaSwitch {
  from: string;
  to: string;
  toName: string;
  reason: string;
  userText: string;
  turnId?: string;
  at: number;
}

/** 「先问一句」留下的待确认：用户下一句答好/是的就切，别的回答作废 */
export interface PendingConfirmation {
  sessionId: string;
  from: string;
  targetId: string;
  targetName: string;
  at: number;
}

/** 「问是谁」留下的待回答：用户下一句点名一个角色就算选定 */
export interface PendingClarification {
  sessionId: string;
  from: string;
  at: number;
}

const CONFIRM_TTL_MS = 5 * 60_000;

/** 打招呼的表情只亮这么久，之后回默认（避免「困惑」一直挂着） */
const GREETING_EMOTION_MS = 10_000;

/**
 * 切换后那句招呼的 instruction。
 *
 * 只有「是 / 好 / 对」这种光杆应答时，新角色手上没有任何上下文；
 * 让它自己猜，会把「是」理解成上次聊的任何事（实测：猜成“答应去睡了”）。
 * 这种情况只让它应一声、问一句有什么事；提督这句本身有内容时，才让它接住原话。
 * 不放示例句：模型会照抄示例，失去自己的语气。
 */
export function buildGreetingInstruction(userText: string): string {
  const quoted = userText.trim().slice(0, 120);
  if (quoted && isShortAffirmative(quoted)) {
    return (
      '对方刚刚叫的是你；用一句话应一声，再问一句有什么事。' +
      '不要猜对方上一句在说什么，不要提切换、系统、上一个角色，也不要复述。'
    );
  }
  if (quoted) {
    return (
      `对方刚才说：『${quoted}』。\n` +
      '对方刚刚叫的是你；接住这句话里的意思。\n' +
      '用一句话应一声，不要反过来去叫别人。\n' +
      '不要提切换、系统、上一个角色，也不要复述。'
    );
  }
  return '对方刚刚叫的是你；用一句话应一声，问一句有什么事。\n不要提切换、系统、上一个角色。';
}

export interface PersonaSwitcherDeps {
  personas: PersonaRegistry;
  registry: ModuleRegistry;
  bus: EventBus;
  log: Logger;
  /** 主动开口（orchestrator.speak） */
  speak(request: SpeakRequest): Promise<SpeakResult>;
  /** 切换后让 prompt 缓存失效（orchestrator.invalidatePersona） */
  invalidate(): void;
  /** 可选：白雪彩蛋的封印。没有配置时，口令会按普通消息交给模型 */
  vault?: SecretVault;
}

export class PersonaSwitcher {
  private pending?: PendingPersonaSwitch;
  private confirmation?: PendingConfirmation;
  private clarification?: PendingClarification;
  private switching = false;
  private greetingEmotionTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly deps: PersonaSwitcherDeps) {
    /*
     * 审批期间人手切了角色：pending 作废，以手动结果为准（§4.5）。
     * applyPending 自己发 persona.change 时 pending 已经被 take 掉，不会误伤。
     */
    this.deps.bus.on('persona.change', () => {
      this.clearGreetingEmotionTimer();
      this.pending = undefined;
      this.confirmation = undefined;
      this.clarification = undefined;
    });
  }

  private clearGreetingEmotionTimer(): void {
    if (!this.greetingEmotionTimer) return;
    clearTimeout(this.greetingEmotionTimer);
    this.greetingEmotionTimer = undefined;
  }

  /** auto 档模糊句：只登记"等一下要问"，不切 */
  expectConfirmation(input: Omit<PendingConfirmation, 'at'>): void {
    this.confirmation = { ...input, at: Date.now() };
  }

  /**
   * 下一句用户消息进来时消费待确认：
   * 同一会话、5 分钟内、只是「好/嗯/是的/对/要/可以/行/去吧」这类短肯定，
   * **并且上一句助手确实是在问要不要叫她来**，才返回目标。
   * 其它回答一律作废，避免隔了几轮后一句「好」突然触发切换。
   */
  consumeConfirmation(
    sessionId: string,
    userText: string,
    previousAssistantText?: string,
  ): PendingConfirmation | undefined {
    const pending = this.confirmation;
    if (!pending) return undefined;
    this.confirmation = undefined;
    if (pending.sessionId !== sessionId) return undefined;
    if (Date.now() - pending.at > CONFIRM_TTL_MS) return undefined;
    if (!isShortAffirmative(userText)) return undefined;
    // 助手没问「要不要叫她来 / 谁？基林吗」就不算（例如它把话题岔开了，用户答的"好"是别的事）
    if (!previousAssistantText) return undefined;
    const previous = normalizeNameKey(previousAssistantText);
    const offers = SWITCH_OFFER_PATTERNS.some((pattern) => pattern.test(previous));
    const asksByName =
      previous.includes(normalizeNameKey(pending.targetName)) && /[？?]|吗|么/.test(previous);
    if (!offers && !asksByName) return undefined;
    return pending;
  }

  clearConfirmation(): void {
    this.confirmation = undefined;
  }

  /** 代词指向不明：登记"等提督说名字"，下一句点名一个角色就算选定 */
  expectClarification(input: Omit<PendingClarification, 'at'>): void {
    this.clarification = { ...input, at: Date.now() };
  }

  consumeClarification(sessionId: string, userText: string): { id: string; name: string } | undefined {
    const pending = this.clarification;
    if (!pending) return undefined;
    this.clarification = undefined;
    if (pending.sessionId !== sessionId) return undefined;
    if (Date.now() - pending.at > CONFIRM_TTL_MS) return undefined;
    const mentioned = personasMentioned(userText, this.deps.personas.list(), this.deps.personas.activeId());
    if (mentioned.length !== 1) return undefined;
    const only = mentioned[0];
    return only ? { id: only.id, name: only.name } : undefined;
  }

  hasPending(): boolean {
    return this.pending !== undefined;
  }

  isSwitching(): boolean {
    return this.switching;
  }

  peek(): PendingPersonaSwitch | undefined {
    return this.pending;
  }

  /** 登记一次切换：胶囊只在这一刻弹一句，之后不再弹第二句 */
  schedule(input: Omit<PendingPersonaSwitch, 'at'>): PendingPersonaSwitch {
    const pending: PendingPersonaSwitch = { ...input, at: Date.now() };
    this.pending = pending;
    this.confirmation = undefined;
    this.clarification = undefined;
    this.deps.bus.emit({
      type: 'app.toast',
      level: 'info',
      title: `正在叫${input.toName}来……`,
      ttlMs: 4_000,
      at: Date.now(),
    });
    this.deps.log.info(`已安排切换：${input.from} → ${input.to}（本轮回复结束后执行）`);
    return pending;
  }

  /** 本轮生成失败 / 被打断：取消并说明，不伪造"已切换" */
  cancel(reason?: string): boolean {
    if (!this.pending) return false;
    this.pending = undefined;
    if (reason) {
      this.deps.bus.emit({
        type: 'app.toast',
        level: 'warn',
        title: reason,
        ttlMs: 8_000,
        at: Date.now(),
      });
    }
    return true;
  }

  take(): PendingPersonaSwitch | undefined {
    const pending = this.pending;
    this.pending = undefined;
    return pending;
  }

  /**
   * 真正执行切换（由 handleUserMessage 在 await 完 dispatchTurnComplete 之后调用）：
   * 1) 通知前端禁用输入；2) flush 旧角色记忆；3) 新角色先说一句；
   * 4) setActive + persona.change；5) 补表情；6) 恢复输入。
   */
  async applyPending(): Promise<void> {
    if (this.switching) return;
    this.clearGreetingEmotionTimer();
    const pending = this.take();
    if (!pending) return;
    await this.runSwitch(pending);
  }

  /**
   * 彩蛋入口：当前角色是 fubuki，且这句话是白雪的口令。
   * 返回 true = 已接管这条消息，不再走模型；false = 按普通消息继续。
   */
  trySummonSecret(personaId: string, sessionId: string, userText: string): boolean {
    const vault = this.deps.vault;
    if (!vault) return false;
    if (personaId !== vault.descriptor.from) return false;

    // 自然说法先归一到 canonical；AES Key 用的是 canonical，不是用户原话
    const canonical = canonicalSecretTrigger(userText);
    if (!canonical) return false;

    /*
     * 彩蛋内容没随包带上（没解出角色、也没有封印文件）时，按「没有这个角色」处理：
     * 不接管这句话，交给模型走普通对话。彩蛋不应因为缺文件弹错误。
     */
    if (!vault.isUnlocked() && !vault.hasArchive()) return false;

    if (this.switching || this.hasPending()) {
      this.deps.bus.emit({
        type: 'assistant.error',
        sessionId,
        personaId,
        message: '正在切换角色，稍等…',
        at: Date.now(),
      });
      return true;
    }

    void this.summonSecret(vault, sessionId, userText, canonical);
    return true;
  }

  private async summonSecret(
    vault: SecretVault,
    sessionId: string,
    userText: string,
    canonical: string,
  ): Promise<void> {
    const from = this.deps.personas.activeId();
    const to = vault.descriptor.id;
    const toName = vault.descriptor.name;
    const pending: PendingPersonaSwitch = {
      from,
      to,
      toName,
      reason: '提督叫白雪来',
      userText,
      at: Date.now(),
    };

    this.deps.bus.emit({
      type: 'app.toast',
      level: 'info',
      title: `正在叫${toName}来……`,
      ttlMs: 4_000,
      at: Date.now(),
    });

    await this.runSwitch(pending, {
      sessionId,
      errorTitle: `叫${toName}来的时候出了点问题`,
      before: async () => {
        const result = await vault.unlock(canonical);
        /*
         * 解封出来的是磁盘上的新人格，必须重新扫描注册表。
         * 已经解锁过（result.extracted=false）时，只有注册表里确实没有她才重扫，
         * 避免每次口令都白扫一遍 models/。
         */
        if (result.extracted || !this.deps.personas.get(to)) {
          await this.deps.personas.load();
          this.deps.invalidate();
        }
      },
    });
  }

  private async runSwitch(
    pending: PendingPersonaSwitch,
    options: {
      before?: () => Promise<void>;
      errorTitle?: string;
      /** 彩蛋口令没有走模型回合，失败时要靠 assistant.error 把前端的 busy 清掉 */
      sessionId?: string;
    } = {},
  ): Promise<void> {
    const { from, to, toName } = pending;
    this.clearGreetingEmotionTimer();
    this.switching = true;
    this.deps.bus.emit({
      type: 'persona.switching',
      switching: true,
      from,
      to,
      name: toName,
      at: Date.now(),
    });

    try {
      if (options.before) await options.before();
      await this.performSwitch(pending);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.deps.log.error(options.errorTitle ?? '切换角色失败', err);
      if (options.sessionId) {
        /*
         * 彩蛋口令没有走模型回合，前端还在 busy；用 assistant.error 收尾，
         * 它会同时清掉 busy 并显示红色胶囊。不要再发 app.toast，避免两条提示。
         */
        this.deps.bus.emit({
          type: 'assistant.error',
          sessionId: options.sessionId,
          personaId: from || 'default',
          message: `${options.errorTitle ?? '切换角色失败'}：${message}`,
          at: Date.now(),
        });
      } else {
        this.deps.bus.emit({
          type: 'app.toast',
          level: 'alert',
          title: options.errorTitle ?? '切换角色失败',
          body: message,
          ttlMs: 9_000,
          at: Date.now(),
        });
      }
    } finally {
      this.switching = false;
      this.deps.bus.emit({ type: 'persona.switching', switching: false, at: Date.now() });
    }
  }

  /**
   * 切换的实际步骤：旧角色收尾 → 新角色先说一句 → setActive → persona.change。
   * 不碰 switching 标志和事件，由 applyPending / summonSecret 统一包起来。
   */
  private async performSwitch(pending: PendingPersonaSwitch): Promise<void> {
    const { from, to, toName, userText } = pending;

    // 1) 旧角色收尾：记忆模块在这里写日记；失败也继续切（与手动切换的 flushQuietly 一致）
    if (from && from !== to) {
      try {
        await this.deps.registry.preparePersonaSwitch(from, to);
      } catch (err) {
        this.deps.log.warn('切换前收尾失败，继续切换', err);
      }
    }

    // 2) 新角色先说一句：此时 active 还是旧角色，前端会丢弃这条事件；
    //    内容已经写进新角色的会话，随后 persona.change 拉历史就能看到。
    const greeting = await this.speakGreeting(to, userText);

    // 3) 真正切换
    const view: PersonaView = await this.deps.personas.setActive(to);
    this.deps.invalidate();
    this.deps.bus.emit({
      type: 'persona.change',
      persona: view,
      previousId: from,
      at: Date.now(),
    });
    this.deps.log.info(`已切换：${view.name}（${view.id}）`);

    // 4) 补发新角色那句的表情（前端此时 active 已是新角色）
    if (greeting?.ok && greeting.emotion) {
      const greetingEmotion = greeting.emotion;
      /*
       * 必须排在 art 的 persona.change 微任务之后：art 会在切换完成时补发一次
       * 「该角色当前的自然表情」，同步发出去会被那次恢复立刻覆盖。
       */
      queueMicrotask(() => {
        this.deps.bus.emit({
          type: 'emotion.change',
          emotion: greetingEmotion,
          source: 'persona',
          personaId: to,
          at: Date.now(),
        });
      });
      /*
       * 打招呼的表情只亮一小会儿，然后回默认。
       * 它只是一句见面话，不该像真实情绪那样挂满自然回落的 3 分钟；
       * 之前「换角色后一直困惑」就是这句 puzzled 被挂了三分钟。
       */
      if (greetingEmotion !== view.defaultEmotion) {
        this.greetingEmotionTimer = setTimeout(() => {
          this.greetingEmotionTimer = undefined;
          this.deps.bus.emit({
            type: 'emotion.change',
            emotion: view.defaultEmotion,
            source: 'decay',
            personaId: to,
            from: greetingEmotion,
            at: Date.now(),
          });
        }, GREETING_EMOTION_MS);
        // 测试脚本里不要因为这个 10 秒计时器挂住进程
        (this.greetingEmotionTimer as { unref?: () => void }).unref?.();
      }
    }
    if (!greeting?.ok) {
      this.deps.bus.emit({
        type: 'app.toast',
        level: 'warn',
        title: `已切换到${toName}，她这次没开口`,
        body: '会话还在，下一句会正常回。',
        ttlMs: 8_000,
        at: Date.now(),
      });
    }
  }

  /** 让新角色用一句话接住提督刚才说的话；失败/为空返回 ok:false，不伪造台词 */
  private async speakGreeting(to: string, userText: string): Promise<SpeakResult | undefined> {
    const instruction = buildGreetingInstruction(userText);
    // 短应答不猜上下文，有内容才接住（见 buildGreetingInstruction）
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const result = await this.deps.speak({ instruction, personaId: to, source: 'persona-switch' });
        if (result.ok || result.reason !== 'busy') return result;
      } catch (err) {
        this.deps.log.warn('新角色开口失败', err);
        return { ok: false, reason: 'error' };
      }
      // 新角色正被远征提醒占用：等一拍再试一次，仍 busy 就跳过
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    return { ok: false, reason: 'busy' };
  }
}
