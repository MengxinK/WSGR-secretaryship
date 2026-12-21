import type {
  SettingsApplyContext,
  SettingsApplyResult,
  SettingsDiffRow,
  SettingsKeyDescriptor,
  SettingsPermissionTier,
} from '@secretaryship/shared';
import type { PersonaRegistry } from '../../personas';
import {
  classifyPersonaIntent,
  isPronounSwitchRequest,
  personaIntentHint,
  type PersonaSwitcher,
} from '../persona-switch';

/**
 * 当前角色域。
 *
 * 只**登记**切换，不立即切：真正切换在本轮回复与 dispatchTurnComplete 之后
 * （见 persona-switch.ts）。所以 revertible=false，卡片结果文案是「已安排」。
 */

export interface PersonaValue {
  target: string;
  targetName: string;
  userText: string;
  /** 上一句助手原话：只用于识别「问要不要切 → 答是」 */
  lastAssistantText?: string;
  /** 程序已经消费掉的待确认目标：提督答「好」时工具凭它放行 */
  confirmedTargetId?: string;
  /** 「问是谁」之后提督点名的那位 */
  clarifiedTargetId?: string;
  /** 最近 8 个用户回合内唯一被点名的角色 */
  focusPersonaId?: string;
  focusPersonaName?: string;
  sessionId?: string;
  turnId?: string;
}

export interface PersonaDescriptorDeps {
  personas: PersonaRegistry;
  switcher: PersonaSwitcher;
}

function findPersona(personas: PersonaRegistry, input: string) {
  const raw = input.trim();
  if (!raw) return undefined;
  const key = raw.toLowerCase().replace(/[\s\-_·・]+/g, '');
  return personas.list().find((item) => {
    const name = item.name.toLowerCase().replace(/[\s\-_·・]+/g, '');
    return item.id.toLowerCase().replace(/[\s\-_·・]+/g, '') === key || name === key;
  });
}

export function createPersonaDescriptor(deps: PersonaDescriptorDeps): SettingsKeyDescriptor {
  const { personas, switcher } = deps;

  return {
    key: 'persona',
    label: '当前角色',
    resultLabel: '已安排',
    revertible: false,
    autoAllowed: true,
    // auto 档由 switcher 自己弹「正在叫雪见来……」，不再弹第二句
    suppressAutoToast: true,

    read(): string {
      return personas.activeId();
    },

    normalize(raw) {
      if (!raw || typeof raw !== 'object') return { ok: false, error: '角色切换参数格式不对' };
      const input = raw as Partial<PersonaValue>;
      if (typeof input.target !== 'string' || !input.target.trim()) {
        return { ok: false, error: '要说明切换到哪个角色' };
      }
      const target = findPersona(personas, input.target);
      if (!target) {
        return {
          ok: false,
          error: `没有找到角色「${input.target}」，现有：${personas
            .list()
            .map((item) => item.name)
            .join('、')}`,
        };
      }
      return {
        ok: true,
        value: {
          target: target.id,
          targetName: target.name,
          userText: typeof input.userText === 'string' ? input.userText : '',
          lastAssistantText:
            typeof input.lastAssistantText === 'string' ? input.lastAssistantText : undefined,
          confirmedTargetId:
            typeof input.confirmedTargetId === 'string' ? input.confirmedTargetId : undefined,
          clarifiedTargetId:
            typeof input.clarifiedTargetId === 'string' ? input.clarifiedTargetId : undefined,
          focusPersonaId:
            typeof input.focusPersonaId === 'string' ? input.focusPersonaId : undefined,
          focusPersonaName:
            typeof input.focusPersonaName === 'string' ? input.focusPersonaName : undefined,
          sessionId: typeof input.sessionId === 'string' ? input.sessionId : undefined,
          turnId: typeof input.turnId === 'string' ? input.turnId : undefined,
        } satisfies PersonaValue,
      };
    },

    precheck(value, tier: SettingsPermissionTier) {
      const request = value as PersonaValue;
      /*
       * 提督上一句答的是「好/是的」，上一轮助手可能用「她」在问、没点名：
       * 程序已经把待确认目标传进来，这里直接放行，不再要求原话里出现名字。
       */
      if (request.confirmedTargetId && request.confirmedTargetId === request.target) {
        return { ok: true };
      }
      if (request.clarifiedTargetId && request.clarifiedTargetId === request.target) {
        return { ok: true };
      }
      const strength = classifyPersonaIntent(
        request.userText,
        [request.targetName, request.target],
        request.lastAssistantText,
      );
      if (strength === 'strong') return { ok: true };

      if (strength === 'weak') {
        // ask 档：模糊句也弹卡（用户自己点）
        if (tier === 'ask') return { ok: true };
        /*
         * auto 档：模糊句不直接切，让模型先自然地问一句「让她来找你吗」。
         * 目标记在 switcher 里，提督下一句答「好 / 嗯 / 是的」就切；
         * 不要求提督说「换X」这种固定句式。
         */
        if (request.sessionId) {
          switcher.expectConfirmation({
            sessionId: request.sessionId,
            from: personas.activeId(),
            targetId: request.target,
            targetName: request.targetName,
          });
        }
        return {
          ok: false,
          error:
            `对方只是提到想找${request.targetName}聊，并没有明确下令。` +
            '请用你自己的话问一句「要不要叫她来找你」，不要要求对方说固定句式，也不要现在切换；' +
            '对方答应后再调用 switch_persona。',
        };
      }

      /*
       * 只有代词的切换请求（「你叫她过来」）：
       *  - 最近唯一话题角色就是模型传的这位 → 放行；
       *  - 是别人 → 让模型自然地问一句「谁？基林吗？」，并记住焦点；
       *  - 焦点已过期 / 没有焦点 → 让模型问是谁，记住"等用户点名"。
       * 程序只校验"最近唯一提到的是谁"，不负责理解代词本身。
       */
      if (isPronounSwitchRequest(request.userText)) {
        if (request.focusPersonaId && request.focusPersonaName) {
          if (request.focusPersonaId === request.target) return { ok: true };
          if (request.sessionId) {
            switcher.expectConfirmation({
              sessionId: request.sessionId,
              from: personas.activeId(),
              targetId: request.focusPersonaId,
              targetName: request.focusPersonaName,
            });
          }
          return {
            ok: false,
            error:
              `对方这句只用了代词，最近提到的是${request.focusPersonaName}。` +
              `请用你自己的话问一句（例如「谁？${request.focusPersonaName}吗？」），不要照抄，也不要现在切换；` +
              '对方答应后再调用 switch_persona。',
          };
        }
        if (request.sessionId) {
          switcher.expectClarification({
            sessionId: request.sessionId,
            from: personas.activeId(),
          });
        }
        return {
          ok: false,
          error:
            '对方这句只用了代词，最近没有明确在说谁。' +
            '请用你自己的话问一句是谁（例如「谁？」，不要照抄），不要现在切换；对方说了名字再调用 switch_persona。',
        };
      }

      /*
       * auto 档只放行高置信度句式；模糊说法退回让模型追问。
       * 纯提名字在任何档位都不发起切换。
       */
      return { ok: false, error: personaIntentHint(request.targetName, strength) };
    },

    async apply(value, ctx: SettingsApplyContext): Promise<SettingsApplyResult> {
      const request = value as PersonaValue;
      const from = personas.activeId();
      if (from === request.target) {
        return { ok: true, value: from, data: { 角色: request.targetName, alreadyActive: true } };
      }
      switcher.schedule({
        from,
        to: request.target,
        toName: request.targetName,
        reason: ctx.reason ?? '',
        userText: request.userText,
        turnId: request.turnId,
      });
      return {
        ok: true,
        value: request.target,
        data: { 角色: request.targetName, 说明: '本轮回复结束后切换' },
      };
    },

    diff(before, after): SettingsDiffRow[] {
      const beforeId = String(before ?? '');
      const afterId =
        after && typeof after === 'object'
          ? String((after as Partial<PersonaValue>).target ?? '')
          : String(after ?? '');
      const fromView = personas.get(beforeId);
      const toView = personas.get(afterId);
      return [
        {
          label: '当前角色',
          from: fromView?.name ?? (beforeId || '未设置'),
          to: toView?.name ?? (afterId || '未设置'),
        },
      ];
    },

    sideEffects(): string[] {
      return ['本轮回复结束后切换；旧角色的会话保留；切换后新角色会说一句'];
    },

    /*
     * 提督没同意时的说明。
     *
     * 角色切换和别的设置不一样：模型在弹卡前已经开口应下来了（「好，我这就叫她」），
     * 被拒后如果只说「拒绝了这次修改」，它会理解成切换失败，回「没换成」「切不过去」，
     * 再往后甚至自己先泄气。所以这里明确三件事：不是出错、别让提督换说法、用一句自然的话收住。
     */
    denialHint(decision, _before, after): string {
      const name =
        after && typeof after === 'object'
          ? String((after as Partial<PersonaValue>).targetName ?? '')
          : '';
      const outcome = name ? `不换${name}` : '不换人';
      if (decision === 'denied') {
        return (
          `对方在确认卡上点了「拒绝」，意思是这次${outcome}。` +
          '不是系统出错，也不是切换失败。不要解释成故障、不要说「切不过去」、不要道歉，也不要让对方换一种说法。' +
          '你刚才已经应下来了，现在用一句自然的话收住——类似「诶？不用了吗？」或「那先不叫了」，按你平时的语气说，不要照抄。'
        );
      }
      return (
        `确认卡等了一会儿没人点，已经自动取消，这次${outcome}。不是出错。` +
        '轻轻问一句对方还在不在（用你平时对他的称呼），类似「还在吗？」，不要重复刚才的请求。'
      );
    },

    equals(a, b): boolean {
      const toId = (value: unknown): string =>
        value && typeof value === 'object'
          ? String((value as Partial<PersonaValue>).target ?? '')
          : String(value ?? '');
      return toId(a) === toId(b);
    },
  };
}
