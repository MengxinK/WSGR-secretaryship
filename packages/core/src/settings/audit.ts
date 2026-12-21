import type { Logger, SettingsKey, Storage } from '@secretaryship/shared';

/**
 * 设置修改的审计流水（data/audit/settings.jsonl）。
 *
 * 为什么用 JSONL 而不整体重写 JSON 数组：这是只增不改的流水，
 * 追加 O(1)，而且"写到一半进程被杀"最多丢最后一行，不会把历史一起弄坏。
 */

export type AuditDecision = 'approved' | 'denied' | 'timeout' | 'superseded' | 'auto' | 'revert';

/** 一次修改里的一个域。批量修改 = 一条记录多个 items（v1 一次只有一个） */
export interface AuditItem {
  key: SettingsKey;
  before: unknown;
  after: unknown;
}

export interface AuditRecord {
  id: string;
  at: number;
  proposalId?: string;
  origin: 'model' | 'program' | 'user';
  tool?: string;
  key: SettingsKey;
  /**
   * 新格式：一次修改的所有域。
   * 旧记录（2026-11-29 之前）没有它，只有下面的 before/after（驻地对象）。
   */
  items?: AuditItem[];
  /**
   * 旧格式兼容字段：单域记录同时写一份，旧前端与旧回滚逻辑仍能读。
   * 新代码优先读 items，读不到再退到这里。
   */
  before?: unknown;
  after?: unknown;
  decision: AuditDecision;
  reason?: string;
  /** 附加说明，例如"用户保持原值，来源改为手动、记住拒绝过的城市" */
  meta?: Record<string, unknown>;
}

const AUDIT_KEY = 'audit/settings';

/** 时间戳 + 随机后缀：不需要全局唯一，只需要"人能拿去回滚时对得上" */
export function makeId(prefix = ''): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** 一条记录里要回滚 / 展示的域项：新格式优先，旧格式兜底 */
export function auditItems(record: AuditRecord): AuditItem[] {
  if (record.items && record.items.length > 0) return record.items;
  if (record.before !== undefined || record.after !== undefined) {
    return [{ key: record.key, before: record.before, after: record.after }];
  }
  return [];
}

export class SettingsAudit {
  constructor(
    private readonly storage: Storage,
    private readonly log: Logger,
  ) {}

  async append(record: AuditRecord): Promise<void> {
    try {
      await this.storage.appendLine(AUDIT_KEY, record);
    } catch (err) {
      // 审计写不进去不该让"修改本身"失败，但必须留下痕迹
      this.log.error('写审计日志失败', err);
    }
  }

  /** 最近 N 条（旧 → 新），设置面板与回滚都用它 */
  async recent(limit = 20): Promise<AuditRecord[]> {
    const rows = await this.storage.readLines<AuditRecord>(AUDIT_KEY);
    return rows.slice(Math.max(0, rows.length - Math.max(1, limit)));
  }

  async find(id: string): Promise<AuditRecord | undefined> {
    const rows = await this.storage.readLines<AuditRecord>(AUDIT_KEY);
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (rows[i]?.id === id) return rows[i];
    }
    return undefined;
  }
}
