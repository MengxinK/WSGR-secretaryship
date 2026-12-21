import {
  baseEmotionOptions,
  EMOTIONS,
  EMOTION_LABELS,
  labelOf,
  optionsFromPersona,
  resolveEmotion,
  type Emotion,
  type EmotionStateView,
  type ModuleContext,
  type PersonaView,
  type RPModule,
  type RpEvent,
  type ToolResult,
} from '@secretaryship/shared';
import {
  isCoolingEmotion,
  isRestingEmotion,
  planFor,
  positionAt,
  type DecayPosition,
  type DecayStage,
} from './decay';

export const ART_TOOL_SET_EMOTION = 'set_emotion';

/** 落盘只存「自然计划」和冷却回执；手动钉住不落盘 */
interface StoredState {
  /** 非基线表情的自然计划起点 */
  startEmotion?: Emotion;
  startedAt?: number;
  /** 自然停留在哪张基线脸（defaultEmotion 或 resting:true 的表情） */
  restingEmotion?: Emotion;
  cooledFrom?: Emotion;
  cooledAt?: number;
}

interface PersonaEmotionState extends StoredState {
  personaId: string;
  /** 右键/菜单手动钉住：只活在内存里，跨人格和重启都不保留 */
  pinned?: Emotion;
  /** 最近一次发给前端的自然阶段，用来填 decay 事件的 from */
  lastStage?: Emotion;
  dirty?: boolean;
}

interface PersistedEmotionFile {
  version: number;
  states?: Record<string, StoredState>;
}

const STORAGE_KEY = 'emotion-state';

type EmotionChangeEvent = Extract<RpEvent, { type: 'emotion.change' }>;
type PersonaChangeEvent = Extract<RpEvent, { type: 'persona.change' }>;
type AssistantDoneEvent = Extract<RpEvent, { type: 'assistant.done' }>;

/**
 * 立绘模块。
 *
 * 人格与立绘资源由主程序的 PersonaRegistry 统一管理（models/<id>/art/*），
 * 本模块负责：
 *  - 启动时体检：哪些人格、哪些表情缺图；
 *  - 提供 set_emotion 工具，让大模型可以主动换表情；
 *  - 按人格维护「表情余温」：非基线表情按分级计划自然回落；
 *  - 手动钉住（右键/菜单）只覆盖当前显示，不改自然计划，也不跨人格/重启保留；
 *  - 负性情绪自然冷却后，下一轮给模型一句冷却回执。
 *
 * 状态全部按绝对时间（startedAt）计算，所以刷新前端、重启程序都不会把
 * 「已经气到一半」误当成「重新开始生气」。
 */
export function createArtModule(): RPModule {
  let ctxRef: ModuleContext | undefined;
  const states = new Map<string, PersonaEmotionState>();
  let activePersonaId = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** 每次改状态就 +1，让已经排队但过期的计时器回调自己退出 */
  let epoch = 0;
  const offs: Array<() => void> = [];

  const personaById = (id: string): PersonaView | undefined =>
    ctxRef?.personas.list().find((item) => item.id === id);

  const activeId = (): string => activePersonaId || ctxRef?.personas.activeId() || '';

  function stateFor(id: string): PersonaEmotionState {
    let state = states.get(id);
    if (!state) {
      state = { personaId: id };
      states.set(id, state);
    }
    return state;
  }

  function clearTimer(): void {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    epoch += 1;
  }

  function clearNatural(state: PersonaEmotionState): void {
    state.startEmotion = undefined;
    state.startedAt = undefined;
  }

  async function doSave(): Promise<void> {
    const ctx = ctxRef;
    if (!ctx) return;

    const out: Record<string, StoredState> = {};
    for (const [id, state] of states) {
      const entry: StoredState = {};
      if (state.startEmotion && typeof state.startedAt === 'number') {
        entry.startEmotion = state.startEmotion;
        entry.startedAt = state.startedAt;
      }
      if (state.restingEmotion) {
        entry.restingEmotion = state.restingEmotion;
      }
      if (state.cooledFrom && typeof state.cooledAt === 'number') {
        entry.cooledFrom = state.cooledFrom;
        entry.cooledAt = state.cooledAt;
      }
      if (entry.startEmotion || entry.restingEmotion || entry.cooledFrom) out[id] = entry;
      state.dirty = false;
    }

    try {
      await ctx.storage.writeJson<PersistedEmotionFile>(STORAGE_KEY, { version: 1, states: out });
    } catch (err) {
      ctx.log.warn('表情状态写入失败', err);
    }
  }

  /**
   * 保存要排队：arm / refresh / handleDone / onDispose 里都是 `void save()`，
   * 不串行的话后发起的写会拿旧快照覆盖先发起的（表情状态回退）。
   */
  let saveChain: Promise<void> = Promise.resolve();
  function save(): Promise<void> {
    const next = saveChain.then(doSave, doSave);
    saveChain = next.catch(() => undefined);
    return next;
  }

  /**
   * 把持久化/内存里的「起始表情 + 起始时间」换算成此刻的阶段。
   * 结束时会顺手置 cooledFrom/cooledAt，供下一轮提示词使用。
   */
  function refresh(id: string, now: number): {
    persona: PersonaView;
    state: PersonaEmotionState;
    position: DecayPosition | null;
  } | undefined {
    const persona = personaById(id);
    if (!persona) return undefined;
    const state = stateFor(id);

    // 人格被改过之后，存下来的 resting 脸可能已经不存在了
    if (state.restingEmotion && !isRestingEmotion(persona, state.restingEmotion)) {
      state.restingEmotion = undefined;
    }

    if (!state.startEmotion || typeof state.startedAt !== 'number') {
      return { persona, state, position: null };
    }

    const item = persona.emotions.find((entry) => entry.emotion === state.startEmotion);
    if (!item || item.system) {
      state.restingEmotion = persona.defaultEmotion;
      clearNatural(state);
      return { persona, state, position: null };
    }
    if (isRestingEmotion(persona, state.startEmotion)) {
      // 兼容旧数据：如果 startEmotion 本身就是基线，把它转成 resting 状态
      state.restingEmotion = state.startEmotion;
      clearNatural(state);
      return { persona, state, position: null };
    }

    const stages: DecayStage[] = planFor(persona, state.startEmotion);
    if (stages.length === 0) {
      state.restingEmotion = persona.defaultEmotion;
      clearNatural(state);
      return { persona, state, position: null };
    }

    const position = positionAt(stages, state.startedAt, now);
    if (!position.emotion) {
      if (isCoolingEmotion(state.startEmotion) && !state.cooledAt) {
        state.cooledFrom = state.startEmotion;
        state.cooledAt = position.planEndsAt;
        state.dirty = true;
      }
      state.restingEmotion = persona.defaultEmotion;
      clearNatural(state);
      return { persona, state, position: null };
    }

    return { persona, state, position };
  }

  function emitDecay(id: string, emotion: Emotion, from: Emotion): void {
    ctxRef?.bus.emit({
      type: 'emotion.change',
      emotion,
      source: 'decay',
      personaId: id,
      from,
      at: Date.now(),
    });
  }

  function scheduleActive(now: number): void {
    clearTimer();
    const id = activeId();
    if (!id) return;

    const state = states.get(id);
    if (!state || state.pinned) return;

    const refreshed = refresh(id, now);
    if (!refreshed) return;
    if (refreshed.state.dirty) void save();

    const position = refreshed.position;
    if (!position?.emotion) return;

    const delay = Math.max(50, Math.min(position.remainingMs + 30, 2_147_000_000));
    const myEpoch = epoch;
    timer = setTimeout(() => fire(id, myEpoch), delay);
  }

  function fire(id: string, myEpoch: number): void {
    if (myEpoch !== epoch || id !== activeId()) return;
    const state = states.get(id);
    if (!state || state.pinned) return;

    const now = Date.now();
    const refreshed = refresh(id, now);
    if (!refreshed) return;
    if (refreshed.state.dirty) void save();

    const position = refreshed.position;
    if (!position?.emotion) {
      const fallback = refreshed.persona.defaultEmotion;
      const from = state.lastStage ?? fallback;
      state.lastStage = fallback;
      if (from !== fallback) emitDecay(id, fallback, from);
      return;
    }

    if (position.emotion !== state.lastStage) {
      const from = state.lastStage ?? refreshed.persona.defaultEmotion;
      state.lastStage = position.emotion;
      emitDecay(id, position.emotion, from);
    }
    scheduleActive(now);
  }

  /** 自动表情（tag/tool）开始一段新的自然计划，并清掉手动钉住 */
  function arm(id: string, start: Emotion, at: number): void {
    const persona = personaById(id);
    if (!persona) return;

    const item = persona.emotions.find((entry) => entry.emotion === start);
    if (item?.system) return;

    const state = stateFor(id);
    state.pinned = undefined;
    state.cooledFrom = undefined;
    state.cooledAt = undefined;

    if (isRestingEmotion(persona, start)) {
      clearNatural(state);
      state.restingEmotion = start;
      state.lastStage = start;
      state.dirty = true;
      void save();
      if (id === activeId()) clearTimer();
      return;
    }

    state.restingEmotion = undefined;
    state.startEmotion = start;
    state.startedAt = at;
    state.lastStage = start;
    state.dirty = true;
    void save();
    if (id === activeId()) scheduleActive(Date.now());
  }

  /** 右键/菜单手动选择：只覆盖显示，不动自然计划，也不落盘 */
  function pin(id: string, emotion: Emotion): void {
    if (id !== activeId()) return;
    const persona = personaById(id);
    if (!persona) return;
    if (persona.emotions.find((entry) => entry.emotion === emotion)?.system) return;

    stateFor(id).pinned = emotion;
    clearTimer();
    ctxRef?.log.debug(`表情手动钉住 → ${EMOTION_LABELS[emotion] ?? emotion}（不自动回落）`);
  }

  function handleEmotionChange(event: EmotionChangeEvent): void {
    // decay/persona 是本模块自己发的，别把回落的下一阶段当成新触发
    if (event.source === 'decay' || event.source === 'persona') return;

    const id = event.personaId ?? activeId();
    const persona = personaById(id);
    if (!persona) return;
    if (persona.emotions.find((entry) => entry.emotion === event.emotion)?.system) return;

    if (event.source === 'ui') {
      pin(id, event.emotion);
      return;
    }

    arm(id, event.emotion, event.at || Date.now());
  }

  function handlePersonaChange(event: PersonaChangeEvent): void {
    const now = Date.now();
    const previous = event.previousId ?? activePersonaId;

    // 手动钉住不跨人格保留；自然计划留在 states 里，切回来按绝对时间续上
    if (previous && previous !== event.persona.id) {
      const prev = states.get(previous);
      if (prev) prev.pinned = undefined;
    }

    activePersonaId = event.persona.id;
    clearTimer();

    const state = stateFor(activePersonaId);
    state.pinned = undefined;
    const refreshed = refresh(activePersonaId, now);
    if (refreshed?.state.dirty) void save();

    const display =
      refreshed?.position?.emotion ?? state.restingEmotion ?? event.persona.defaultEmotion;
    state.lastStage = display;

    /*
     * 这里必须延后一拍再发 emotion.change。
     *
     * bus 先跑具体事件处理器（本模块），再跑 onAny（server 往 WS 广播）。
     * 如果在这里同步 emit，嵌套的 emotion.change 会先于外层的 persona.change
     * 发到前端；前端此时 activePersonaId 还是旧人格，会把恢复事件当成"别人"丢掉，
     * 随后 persona.change 又把脸设回默认。
     *
     * queueMicrotask 让外层 persona.change 先广播完，再发恢复事件。
     */
    const target = event.persona.id;
    queueMicrotask(() => {
      if (activePersonaId !== target) return;
      const current = currentEmotionState();
      ctxRef?.bus.emit({
        type: 'emotion.change',
        emotion: current?.emotion ?? event.persona.defaultEmotion,
        source: 'persona',
        personaId: target,
        at: Date.now(),
      });
    });
    scheduleActive(now);
  }

  function handleDone(event: AssistantDoneEvent): void {
    const id = event.personaId ?? activeId();
    const state = states.get(id);
    if (!state) return;
    // 冷却回执只给下一轮用一次；失败/超时轮不走到这里，会保留到下次
    if (state.cooledFrom || state.cooledAt) {
      state.cooledFrom = undefined;
      state.cooledAt = undefined;
      void save();
    }
  }

  function currentEmotionState(id = activeId()): EmotionStateView | undefined {
    const persona = personaById(id);
    if (!persona) return undefined;

    const refreshed = refresh(id, Date.now());
    const state = stateFor(id);
    if (refreshed?.state.dirty) void save();

    const position = refreshed?.position ?? null;
    const display =
      state.pinned ?? position?.emotion ?? state.restingEmotion ?? persona.defaultEmotion;
    if (!state.pinned && position?.emotion) state.lastStage = position.emotion;

    return {
      personaId: id,
      emotion: display,
      pinned: Boolean(state.pinned),
      ...(state.pinned || !position?.emotion ? {} : { expiresAt: position.stageEndsAt }),
    };
  }

  return {
    id: 'art',
    displayName: '立绘模块',
    status: 'ready',

    tools: [
      {
        name: ART_TOOL_SET_EMOTION,
        description:
          '切换自己的立绘表情。当情绪发生明显变化（比如被逗笑、生气、担心对方）时主动调用，比文字描述更直观。可用表情见系统提示词里的表情约定。',
        parameters: {
          type: 'object',
          properties: {
            emotion: {
              type: 'string',
              description: '表情键，必须是系统提示词里列出的可用表情之一（每个角色的表情集不同）',
            },
          },
          required: ['emotion'],
          additionalProperties: false,
        },
      },
    ],

    async onInit(ctx) {
      ctxRef = ctx;
      activePersonaId = ctx.personas.activeId() || ctx.personas.list()[0]?.id || '';

      const list = ctx.personas.list();
      for (const persona of list) {
        const ready = persona.emotions.filter((item) => item.exists).length;
        ctx.log.info(`人格「${persona.name}」可用立绘 ${ready}/${persona.emotions.length} 张`);
      }
      ctx.log.info(`当前人格：${personaById(activePersonaId)?.name ?? '（无）'}`);

      // 先读盘，再把每份「起始表情 + 绝对时间」换算成此刻的阶段
      const stored = await ctx.storage.readJson<PersistedEmotionFile>(STORAGE_KEY, {
        version: 1,
        states: {},
      });
      if (stored?.version === 1 && stored.states && typeof stored.states === 'object') {
        for (const [id, entry] of Object.entries(stored.states)) {
          if (!personaById(id)) continue;
          if (!entry || typeof entry !== 'object') continue;
          const state = stateFor(id);
          if (
            typeof entry.startEmotion === 'string' &&
            typeof entry.startedAt === 'number' &&
            Number.isFinite(entry.startedAt)
          ) {
            state.startEmotion = entry.startEmotion;
            state.startedAt = entry.startedAt;
          }
          if (typeof entry.restingEmotion === 'string' && entry.restingEmotion.trim()) {
            state.restingEmotion = entry.restingEmotion;
          }
          if (
            typeof entry.cooledFrom === 'string' &&
            typeof entry.cooledAt === 'number' &&
            Number.isFinite(entry.cooledAt)
          ) {
            state.cooledFrom = entry.cooledFrom;
            state.cooledAt = entry.cooledAt;
          }
        }
      }

      const now = Date.now();
      for (const persona of list) refresh(persona.id, now);
      const active = states.get(activePersonaId);
      const refreshed = refresh(activePersonaId, now);
      if (active) {
        active.lastStage =
          refreshed?.position?.emotion ??
          active.restingEmotion ??
          personaById(activePersonaId)?.defaultEmotion;
      }
      await save();
      scheduleActive(now);

      offs.push(
        ctx.bus.on('emotion.change', handleEmotionChange),
        ctx.bus.on('persona.change', handlePersonaChange),
        ctx.bus.on('assistant.done', handleDone),
      );

      if (refreshed?.position?.emotion) {
        ctx.log.info(
          `表情状态恢复：${personaById(activePersonaId)?.name ?? activePersonaId} → ${refreshed.position.emotion}（还剩 ${Math.round(refreshed.position.remainingMs / 60000)} 分钟）`,
        );
      }
    },

    async callTool(name, args): Promise<ToolResult> {
      if (name !== ART_TOOL_SET_EMOTION) return { ok: false, error: `立绘模块不支持工具 ${name}` };

      const persona = personaById(activeId());
      // 系统表情（如「搜索中」）只有界面能用；模型走 set_emotion 时不许选它
      const options = optionsFromPersona((persona?.emotions ?? []).filter((item) => !item.system));
      const wanted = (args as { emotion?: string } | undefined)?.emotion;
      const emotion = resolveEmotion(wanted, options.length > 0 ? options : baseEmotionOptions());
      if (!emotion) {
        return {
          ok: false,
          error: `无法识别的表情「${wanted ?? ''}」，当前角色可用：${options.map((o) => `${o.key}(${o.label})`).join('、') || EMOTIONS.join('/')}`,
        };
      }

      const available = persona?.emotions.find((item) => item.emotion === emotion && item.exists);
      const id = activeId();
      ctxRef?.bus.emit({
        type: 'emotion.change',
        emotion,
        source: 'tool',
        ...(id ? { personaId: id } : {}),
        at: Date.now(),
      });
      return {
        ok: true,
        data: {
          emotion,
          label: labelOf(emotion, options),
          ...(available ? {} : { note: '该表情没有专属立绘，已回退到默认表情图' }),
        },
      };
    },

    async buildPromptBlock(ctx) {
      const refreshed = refresh(ctx.personaId, ctx.now.getTime());
      if (refreshed?.state.dirty) await save();

      const parts: string[] = [];
      /*
       * 把「现在脸上是哪张」交给模型。
       *
       * 没有这一块时，模型只能猜"和上一条一样吗"，于是干脆整轮不写 [[emo:]]，
       * 立绘就停在上一张上（实测：拒绝纳豆时还挂着微笑）。有了这个值，
       * 「一样才省略」才有意义，剩下交给它自己比。
       */
      const current = currentEmotionState(ctx.personaId);
      if (current) parts.push(`【当前立绘】${current.emotion}`);

      const state = states.get(ctx.personaId);
      if (state?.cooledFrom && typeof state.cooledAt === 'number') {
        // 不写具体分钟，也不说「距上次说话」：模型可能把数字/时长顺口复述出来，
        // 而如果它上一轮没打表情标记，时间点也未必等于上一轮。只陈述情绪已平复。
        parts.push(
          '之前那点情绪已经过去一阵子了。你现在是平常的心情，按平常的样子说话就好，不用解释这件事。',
        );
      }
      return parts.length > 0 ? parts.join('\n\n') : null;
    },

    async onDispose() {
      for (const off of offs.splice(0)) off();
      clearTimer();
      await save();
    },

    describe() {
      const persona = personaById(activeId());
      const emotionState = currentEmotionState();
      const state = emotionState ? states.get(emotionState.personaId) : undefined;

      return {
        当前人格: persona?.name ?? '（无）',
        人格总数: ctxRef?.personas.list().length ?? 0,
        可用表情: persona?.emotions.filter((item) => item.exists).map((item) => item.emotion) ?? [],
        缺图表情: persona?.emotions.filter((item) => !item.exists).map((item) => item.emotion) ?? [],
        当前表情: emotionState?.emotion,
        是否手动钉住: Boolean(state?.pinned),
        ...(emotionState ? { emotionState } : {}),
      };
    },
  };
}
