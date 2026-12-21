import type {
  ModuleContext,
  RPModule,
  ToolCallContext,
  ToolResult,
  ToolSpec,
} from '@secretaryship/shared';

/**
 * 设置工具（薄工具层）。
 *
 * 只负责「把模型的口语参数变成域内 patch」，校验 / 边界 / 审批 / 审计全在 core；
 * 远征的 set_expedition 留在远征模块（状态在那），这里只管跨角色的设置。
 */

const SWITCH_PERSONA_TOOL: ToolSpec = {
  name: 'switch_persona',
  description:
    '切换当前对话的角色。只有对方**明确要求换人**时才调用，例如「换雪见」「叫雪见来」「叫雪见来找我」「我要雪见来」。' +
    '只是提到名字（「跟雪见说话」「雪见在吗」）不要调用，先问一句。' +
    '切换在本轮回复说完之后才发生；只有本工具返回成功才能说"马上叫她来"。',
  parameters: {
    type: 'object',
    properties: {
      persona: {
        type: 'string',
        description: '切换到的角色：写名字（雪见）或 id（xuejian）都可以',
      },
      reason: {
        type: 'string',
        description: '对方原话的依据，一句话，例如"对方说换雪见"',
      },
    },
    required: ['persona', 'reason'],
    additionalProperties: false,
  },
};

const SET_UI_TOOL: ToolSpec = {
  name: 'set_ui',
  description:
    '调整窗口与立绘：窗口大小、气泡透明度、立绘大小与左右/上下位移。' +
    '只影响当前设备；窗口大小只有桌宠版有效（浏览器/手机会被拒绝）。' +
    '对方说「窗口大一点」「气泡淡一点」「你往右站一点」「靠近一点」「离远一点」时调用；' +
    '注意 artZoom 是「立绘大小百分比」：100 = 原图，50–200；「靠近/近一点/放大/大一点」= artZoom 增大（可超过 100），' +
    '「离远/远一点/缩小/小一点」= artZoom 减小（小于 100 时底边会一起抬高）。' +
    '只有本工具返回成功才能说改好了。',
  parameters: {
    type: 'object',
    properties: {
      windowSize: {
        type: 'string',
        enum: ['small', 'medium', 'large'],
        description: '窗口大小：小 / 中 / 大（仅桌宠）',
      },
      bubbleOpacity: { type: 'number', minimum: 0, maximum: 1, description: '气泡底色不透明度 0–1' },
      artZoom: {
        type: 'number',
        minimum: 50,
        maximum: 200,
        description: '立绘大小百分比：100 = 原图；靠近/放大 = 增大（最大 200），离远/缩小 = 减小（最小 50）',
      },
      artX: { type: 'number', minimum: -250, maximum: 250, description: '左右位移，正数向右' },
      artY: { type: 'number', minimum: -250, maximum: 250, description: '上下位移，正数向上' },
      reason: { type: 'string', description: '对方原话的依据，一句话' },
    },
    required: ['reason'],
    additionalProperties: false,
  },
};

function findPersona(ctx: ModuleContext, input: string) {
  const raw = input.trim();
  if (!raw) return undefined;
  const key = raw.toLowerCase().replace(/[\s\-_·・]+/g, '');
  return ctx.personas.list().find((item) => {
    const name = item.name.toLowerCase().replace(/[\s\-_·・]+/g, '');
    return item.id.toLowerCase().replace(/[\s\-_·・]+/g, '') === key || name === key;
  });
}

export function createSettingsModule(): RPModule {
  let ctxRef: ModuleContext | undefined;

  return {
    id: 'settings',
    displayName: '角色设置',
    status: 'ready',

    /** off 档整个工具消失；只有一个角色时也不该让模型"切换" */
    get tools(): ToolSpec[] {
      const ctx = ctxRef;
      if (!ctx?.settings) return [];
      if (ctx.settings.tier() === 'off') return [];
      const tools: ToolSpec[] = [];
      if (ctx.personas.list().length > 1) tools.push(SWITCH_PERSONA_TOOL);
      tools.push(SET_UI_TOOL);
      return tools;
    },

    async onInit(ctx) {
      ctxRef = ctx;
    },

    async callTool(name: string, args: unknown, context?: ToolCallContext): Promise<ToolResult> {
      const ctx = ctxRef;
      if (!ctx?.settings) return { ok: false, error: '设置写入端口不可用' };
      const params = (args ?? {}) as Record<string, unknown>;

      if (name === 'set_ui') {
        const value: Record<string, unknown> = {};
        for (const key of ['windowSize', 'bubbleOpacity', 'artZoom', 'artX', 'artY'] as const) {
          if (params[key] !== undefined) value[key] = params[key];
        }
        if (Object.keys(value).length === 0) {
          return { ok: false, error: '没有要改的界面项' };
        }
        const outcome = await ctx.settings.propose({
          key: 'ui',
          value,
          reason: typeof params.reason === 'string' ? params.reason : '',
          tool: 'set_ui',
        });
        return { ok: outcome.ok, data: outcome.data, error: outcome.error, declined: outcome.declined };
      }

      if (name !== 'switch_persona') {
        return { ok: false, error: `设置模块不支持工具 ${name}` };
      }

      const raw = typeof params.persona === 'string' ? params.persona.trim() : '';
      if (!raw) return { ok: false, error: '要说明切换到哪个角色' };
      const target = findPersona(ctx, raw);
      if (!target) {
        return {
          ok: false,
          error: `没有找到角色「${raw}」，现有：${ctx.personas.list().map((item) => item.name).join('、')}`,
        };
      }

      // 目标就是当前角色：角色自己回「我就在这儿」，不弹卡 / 胶囊 / 审计
      if (target.id === ctx.personas.activeId()) {
        return {
          ok: true,
          data: { 角色: target.name, alreadyActive: true, 说明: '对方叫的就是当前角色，直接应一声' },
        };
      }

      const outcome = await ctx.settings.propose({
        key: 'persona',
        value: {
          target: target.id,
          targetName: target.name,
          userText: context?.userText ?? '',
          lastAssistantText: context?.lastAssistantText,
          confirmedTargetId: context?.confirmedTargetId,
          clarifiedTargetId: context?.clarifiedTargetId,
          focusPersonaId: context?.focusPersonaId,
          focusPersonaName: context?.focusPersonaName,
          sessionId: context?.sessionId,
          turnId: context?.turnId,
        },
        reason: typeof params.reason === 'string' ? params.reason : '',
        tool: 'switch_persona',
        evidence: { userText: context?.userText ?? '', turnId: context?.turnId },
      });
      return { ok: outcome.ok, data: outcome.data, error: outcome.error, declined: outcome.declined };
    },

    /**
     * 只在工具可用时注入一行角色清单；不塞进 system prompt（那会破坏前缀缓存）。
     * 每轮都注入也没关系：这一行是稳定的短文本。
     */
    async buildPromptBlock(): Promise<string | null> {
      const ctx = ctxRef;
      if (!ctx?.settings || ctx.settings.tier() === 'off') return null;
      const lines: string[] = [];
      const list = ctx.personas.list();
      if (list.length > 1) {
        const names = list.map((item) => `${item.name}（${item.id}）`).join('、');
        lines.push(
          `【可切换角色】${names}。` +
            '只有对方明确说「换雪见」「叫雪见来」「叫雪见来找我」「我要雪见来」时才调用 switch_persona；' +
            '只是提到名字（「跟雪见说话」「雪见在吗」）不用切。',
        );
      }
      // 立绘方向的自然说法：模型不用猜「靠近」是放大还是缩小
      lines.push(
        '【窗口与立绘】artZoom 是立绘大小百分比（100 = 原图，范围 50–200）：「靠近一点 / 近一点 / 放大 / 大一点」= artZoom 增大（可超过 100），「离远一点 / 远一点 / 缩小 / 小一点」= artZoom 减小；' +
          '「往右/往左站」= artX；「往上/往下」= artY；「窗口大/小一点」= windowSize。',
      );
      return lines.join('\n');
    },
  };
}
