import type {
  LocationPreference,
  SettingsApplyContext,
  SettingsApplyResult,
  SettingsDiffRow,
  SettingsKeyDescriptor,
} from '@secretaryship/shared';
import { formatPlace } from '@secretaryship/shared';
import { normalizeLocation, sameLocation, type PreferencesStore } from '../../preferences';

/**
 * 驻地域。
 *
 * 行为与 v1 完全一致：
 *  - read / apply 走 PreferencesStore.writeLocation（CAS 也在那里做）；
 *  - 审批期间被改动 → 返回 conflict，由服务记审计并如实告诉模型；
 *  - 程序发起的提案被拒绝 → source=manual + declinedCity，自动探测停下。
 */
export function createLocationDescriptor(preferences: PreferencesStore): SettingsKeyDescriptor {
  return {
    key: 'location',
    label: '驻地',

    read(): LocationPreference | undefined {
      return preferences.current().location;
    },

    normalize(raw) {
      const value = normalizeLocation(raw);
      if (!value) return { ok: false, error: '驻地数据不合法：城市名或坐标不对' };
      return { ok: true, value };
    },

    async apply(value, ctx: SettingsApplyContext): Promise<SettingsApplyResult> {
      // undefined = 回滚到「还没定位过」，只有回滚路径会走到这里
      const next = value === undefined ? undefined : normalizeLocation(value);
      if (value !== undefined && !next) return { ok: false, error: '驻地数据不合法' };

      const result = await preferences.writeLocation(
        next,
        ctx.cas ? { cas: { before: normalizeLocation(ctx.expectBefore) } } : {},
      );
      if (!result.ok) {
        return { ok: false, error: '审批期间驻地已被改动', current: result.current };
      }
      return {
        ok: true,
        value: result.value,
        data: { 驻地: result.value ? formatPlace(result.value) : '未设置' },
      };
    },

    diff(before, after): SettingsDiffRow[] {
      const from = normalizeLocation(before);
      const to = normalizeLocation(after);
      return [
        {
          label: '驻地',
          from: from ? formatPlace(from) : '未设置',
          to: to ? formatPlace(to) : '未设置',
        },
      ];
    },

    sideEffects(): string[] {
      return ['只影响天气查询与提示词里的一行，其它设置不变'];
    },

    equals(a, b): boolean {
      return sameLocation(normalizeLocation(a), normalizeLocation(b));
    },

    programLabels(before, after) {
      const from = normalizeLocation(before);
      const to = normalizeLocation(after);
      return {
        approve: `改用${to?.name ?? '新驻地'}`,
        deny: `保持${from?.name ?? '原样'}`,
      };
    },

    async onDenied(before, after): Promise<Record<string, unknown>> {
      const current = preferences.current().location;
      const target = normalizeLocation(after);
      if (!target) return {};
      if (current && sameLocation(current, normalizeLocation(before))) {
        await preferences.writeLocation({
          ...current,
          source: 'manual',
          declinedCity: target.name,
        });
      }
      return { kept: true, source: 'manual', declinedCity: target.name };
    },
  };
}
