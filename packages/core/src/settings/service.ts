import type {
  EventBus,
  LocationPreference,
  Logger,
  SettingsApplyResult,
  SettingsChangeOutcome,
  SettingsChangeRequest,
  SettingsDiffRow,
  SettingsKey,
  SettingsKeyDescriptor,
  SettingsPermissionTier,
  SettingsProposalView,
} from '@secretaryship/shared';
import { formatPlace, geocodeCity, pickCity } from '@secretaryship/shared';
import { auditItems, makeId, type AuditDecision, type SettingsAudit } from './audit';
import { normalizeLocation, type PreferencesStore } from '../preferences';
import { createLocationDescriptor } from './keys/location';

/**
 * 设置写入的审批服务。
 *
 * 分工（见 SETTINGS_PLAN §6 / SETTINGS_EXPANSION_PLAN §2）：
 *  - 域描述符（descriptor）只描述"怎么读、怎么校验、怎么写、怎么显示"，
 *  - 这里统一负责档位、提案、CAS、限次、审计、回滚，
 *  - 前端只能回 `{id, decision}`，**值永远留在服务端**（否则"确认"本身就能被改成改别的值）。
 */

const PROPOSAL_TTL_MS = 30_000;
/** 「每轮 ≤3」用 60 秒窗口近似：服务不知道对话轮边界，而工具调用本来就集中在几十秒内 */
const AUTO_WINDOW_MS = 60_000;
const AUTO_LIMIT_PER_WINDOW = 3;
const AUTO_LIMIT_PER_HOUR = 20;

type ProposalOrigin = 'model' | 'program';
type ProposalDecision = 'approve' | 'deny';

/**
 * 提督没同意时回给模型的默认说明（四个域共用）。
 * 刻意不用「失败 / 拒绝 / 超时」这类词：模型会把它们读成"工具坏了"，
 * 于是回复「没换成」「切不过去」，甚至自己先泄气。
 */
function defaultDenialHint(decision: 'denied' | 'timeout'): string {
  if (decision === 'denied') {
    /*
     * 只陈述事实不够：模型会照着「没有改动」自己补一句「没调成。您再点一下。」，
     * 所以这里要像 persona 域一样教它怎么收尾——不许报错、不许让提督重来、用一句自然的话带过。
     */
    return (
      '对方在确认卡上点了「拒绝」，这次没有改动，保持原样。不是系统出错，也不是改不动。' +
      '不要解释成故障、不要道歉，也不要让对方再试一次或换一种说法。' +
      '用一句自然的话收住——类似「那就不改了」「还是原来的」，按你平时的语气说，不要照抄。'
    );
  }
  return (
    '确认卡等了一会儿没人点，已经自动取消，这次没有改动。不是出错。' +
    '轻轻问一句对方还在不在（用你平时对他的称呼），不要重复刚才的请求。'
  );
}

interface PendingProposal {
  id: string;
  createdAt: number;
  expiresAt: number;
  origin: ProposalOrigin;
  tool?: string;
  descriptor: SettingsKeyDescriptor;
  before: unknown;
  after: unknown;
  reason?: string;
  approveLabel: string;
  denyLabel: string;
  timer: NodeJS.Timeout;
  settle: (outcome: SettingsChangeOutcome) => void;
}

export interface SettingsServiceDeps {
  preferences: PreferencesStore;
  audit: SettingsAudit;
  bus: EventBus;
  log: Logger;
  /** 提案超时（默认 30 秒）；测试用小值，免得等半分钟 */
  proposalTtlMs?: number;
}

/** 默认深比较：域描述符没给 equals 时用它判断"值有没有变" */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

export class SettingsService {
  private pending?: PendingProposal;
  /** auto 档的写入时间戳，用来限次（N4） */
  private autoStamps: number[] = [];
  private readonly descriptors = new Map<SettingsKey, SettingsKeyDescriptor>();

  constructor(private readonly deps: SettingsServiceDeps) {
    // 驻地是核心域，永远存在；其它域由模块在 onInit 里注册
    this.register(createLocationDescriptor(deps.preferences));
  }

  /* ----------------------------- 域注册 ----------------------------- */

  register(descriptor: SettingsKeyDescriptor): void {
    this.descriptors.set(descriptor.key, descriptor);
  }

  descriptor(key: SettingsKey): SettingsKeyDescriptor | undefined {
    return this.descriptors.get(key);
  }

  /* ----------------------------- 读 ----------------------------- */

  tier(): SettingsPermissionTier {
    return this.deps.preferences.current().permissions.settings;
  }

  currentLocation(): LocationPreference | undefined {
    return this.deps.preferences.current().location;
  }

  /** 刷新页面/重连后补显示（N9）；只给视图，不给 before/after 的值 */
  pendingView(): SettingsProposalView | null {
    return this.pending ? this.toView(this.pending) : null;
  }

  /* --------------------------- 写：入口 --------------------------- */

  /** 模型发起（经各域工具） */
  async propose(request: SettingsChangeRequest): Promise<SettingsChangeOutcome> {
    const descriptor = this.descriptors.get(request.key);
    if (!descriptor) return { ok: false, error: `不支持修改「${request.key}」` };

    const reason = typeof request.reason === 'string' ? request.reason.trim().slice(0, 200) : '';
    if (!reason) return { ok: false, error: '缺少修改依据（reason）' };

    const normalized = descriptor.normalize(request.value);
    if (!normalized.ok) return { ok: false, error: normalized.error };

    const tier = this.tier();
    if (tier === 'off') return { ok: false, error: '设置修改权限已关闭' };

    // 域自己的边界校验（persona：模型转述不算数，必须看提督原话）
    const pre = descriptor.precheck?.(normalized.value, tier);
    if (pre && !pre.ok) return { ok: false, error: pre.error };

    return this.submit({
      origin: 'model',
      descriptor,
      tool: request.tool ?? `set_${descriptor.key}`,
      after: normalized.value,
      reason,
      allowAuto: tier === 'auto' && descriptor.autoAllowed !== false,
    });
  }

  /** 程序发起（IP 探测结果变了）：不管档位，一律问一句 */
  async proposeFromProgram(input: {
    value: LocationPreference;
    reason: string;
  }): Promise<SettingsChangeOutcome> {
    const descriptor = this.descriptors.get('location');
    if (!descriptor) return { ok: false, error: '驻地设置没有注册' };
    const normalized = descriptor.normalize(input.value);
    if (!normalized.ok) return { ok: false, error: '驻地数据不合法' };
    return this.submit({
      origin: 'program',
      descriptor,
      after: normalized.value,
      reason: input.reason.trim().slice(0, 200),
      allowAuto: false,
    });
  }

  /**
   * 静默写入（首次自动定位）：不弹卡、只发一条胶囊。
   * 首次就弹确认卡会让"第一次打开程序"变成一次审问（§4.2 / N12）。
   */
  async applySilently(input: { value: LocationPreference; reason: string }): Promise<SettingsChangeOutcome> {
    const descriptor = this.descriptors.get('location');
    if (!descriptor) return { ok: false, error: '驻地设置没有注册' };
    const normalized = descriptor.normalize(input.value);
    if (!normalized.ok) return { ok: false, error: '驻地数据不合法' };
    const after = normalized.value as LocationPreference;

    const applied = await this.apply({
      origin: 'program',
      descriptor,
      before: descriptor.read(),
      after,
      reason: input.reason,
      decision: 'auto',
    });
    if (!applied.ok) return { ok: false, error: '写入驻地失败' };
    this.deps.bus.emit({
      type: 'app.toast',
      level: 'info',
      title: `按 IP 猜你在${after.name}`,
      body: '不对的话，跟角色说一句「我住在上海」就行。',
      ttlMs: 8_000,
      at: Date.now(),
    });
    return {
      ok: true,
      appliedBy: 'auto',
      data: { 驻地: formatPlace(after), 来源: 'IP 探测' },
    };
  }

  /**
   * 探测结果和已存的一致：只更新 `detectedAt`。
   * 不弹胶囊、不记审计——值根本没变，审计流水只记"改了什么"。
   * （`declinedCity` 原样保留，否则用户拒绝过的结果会在下一次探测时又冒出来。）
   */
  async markDetected(value: LocationPreference): Promise<void> {
    const current = this.currentLocation();
    if (!current) return;
    await this.deps.preferences.writeLocation({
      ...current,
      detectedAt: Date.now(),
      admin1: current.admin1 ?? value.admin1,
      latitude: current.latitude,
      longitude: current.longitude,
    });
  }

  private async submit(input: {
    origin: ProposalOrigin;
    descriptor: SettingsKeyDescriptor;
    after: unknown;
    reason: string;
    tool?: string;
    allowAuto: boolean;
  }): Promise<SettingsChangeOutcome> {
    const { descriptor } = input;
    const before = descriptor.read();
    const equals = descriptor.equals ?? deepEqual;

    // 值一模一样就不要打扰人：模型说"改好了"在这里是实话
    if (equals(before, input.after)) {
      const row = descriptor.diff(before, input.after)[0];
      return {
        ok: true,
        data: {
          [descriptor.label]: row?.to ?? '',
          说明: `${descriptor.label}本来就是这样，没有改动`,
        },
      };
    }

    if (input.allowAuto && this.allowAuto()) {
      return this.applyAuto({
        descriptor,
        before,
        after: input.after,
        reason: input.reason,
        tool: input.tool,
      });
    }

    return this.waitForDecision({
      origin: input.origin,
      descriptor,
      tool: input.tool,
      before,
      after: input.after,
      reason: input.reason,
    });
  }

  /* --------------------------- 写：auto --------------------------- */

  private allowAuto(): boolean {
    const now = Date.now();
    this.autoStamps = this.autoStamps.filter((stamp) => now - stamp < 3_600_000);
    const inWindow = this.autoStamps.filter((stamp) => now - stamp < AUTO_WINDOW_MS).length;
    if (inWindow >= AUTO_LIMIT_PER_WINDOW) return false;
    if (this.autoStamps.length >= AUTO_LIMIT_PER_HOUR) return false;
    return true;
  }

  private async applyAuto(input: {
    descriptor: SettingsKeyDescriptor;
    before: unknown;
    after: unknown;
    reason: string;
    tool?: string;
  }): Promise<SettingsChangeOutcome> {
    const { descriptor } = input;
    const applied = await this.apply({
      origin: 'model',
      descriptor,
      tool: input.tool,
      before: input.before,
      after: input.after,
      reason: input.reason,
      decision: 'auto',
    });
    if (!applied.ok) return { ok: false, error: applied.error ?? '写入失败' };

    this.autoStamps.push(Date.now());
    const rows = descriptor.diff(input.before, input.after);
    const title =
      rows.length === 1
        ? `${rows[0]!.label} ${rows[0]!.from} → ${rows[0]!.to}`
        : `${descriptor.label} ${rows.map((row) => `${row.label} ${row.from} → ${row.to}`).join('；')}`;
    if (descriptor.suppressAutoToast !== true) {
      this.deps.bus.emit({
        type: 'app.toast',
        level: 'info',
        title,
        // 3 秒内可撤销：胶囊消失后就点不到了，这是"直接改"档唯一能立刻救回写错的机会（§7.2）
        ttlMs: 3_000,
        // 同一波连续修改合并成「本次共修改 N 项」；不可撤销的 UI 改动也走这条
        group: 'settings-auto',
        action:
          applied.auditId && descriptor.revertible !== false
            ? { kind: 'undo', id: applied.auditId, label: '撤销' }
            : undefined,
        at: Date.now(),
      });
    }
    return {
      ok: true,
      appliedBy: 'auto',
      data: { ...(applied.data ?? {}), 来源: '直接修改' },
    };
  }

  /* -------------------------- 提案与决定 -------------------------- */

  private waitForDecision(input: {
    origin: ProposalOrigin;
    descriptor: SettingsKeyDescriptor;
    tool?: string;
    before: unknown;
    after: unknown;
    reason: string;
  }): Promise<SettingsChangeOutcome> {
    // 同一时刻只允许一个 pending（工具调用是顺序 await 的，正常不会撞上；这里是防御）
    this.supersede();

    const now = Date.now();
    const id = makeId('prop_');
    const ttl = this.deps.proposalTtlMs ?? PROPOSAL_TTL_MS;
    const isProgram = input.origin === 'program';
    const programLabels = isProgram ? input.descriptor.programLabels?.(input.before, input.after) : undefined;
    const rows = input.descriptor.diff(input.before, input.after);

    return new Promise<SettingsChangeOutcome>((resolve) => {
      const timer = setTimeout(() => {
        void this.expire(id);
      }, ttl);
      // 进程退出时不该被这个定时器拖着不走（提案本来就"进程退出即丢"，§6.2）
      timer.unref?.();

      const proposal: PendingProposal = {
        id,
        createdAt: now,
        expiresAt: now + ttl,
        origin: input.origin,
        tool: input.tool,
        descriptor: input.descriptor,
        before: input.before,
        after: input.after,
        reason: input.reason,
        approveLabel: programLabels?.approve ?? '允许',
        denyLabel: programLabels?.deny ?? '拒绝',
        timer,
        settle: resolve,
      };
      this.pending = proposal;

      this.deps.bus.emit({ type: 'settings.pending', proposal: this.toView(proposal), at: now });
      this.deps.log.info(
        `等待确认：${input.descriptor.label} ${rows
          .map((row) => `${row.from} → ${row.to}`)
          .join('；')}（${id}，30 秒后自动取消）`,
      );
    });
  }

  /** 用户点了卡片（只认 id + 决定，值不接受前端传） */
  async decide(
    id: string,
    decision: ProposalDecision,
  ): Promise<{ ok: boolean; error?: string; location?: LocationPreference }> {
    const proposal = this.pending;
    if (!proposal || proposal.id !== id) {
      return { ok: false, error: '这张确认卡已经失效了（可能超时或被新的请求顶掉了）' };
    }
    this.pending = undefined;
    clearTimeout(proposal.timer);

    if (decision === 'approve') {
      const applied = await this.apply({
        origin: proposal.origin,
        descriptor: proposal.descriptor,
        tool: proposal.tool,
        proposalId: proposal.id,
        before: proposal.before,
        after: proposal.after,
        reason: proposal.reason,
        decision: 'approved',
        cas: true,
      });
      if (!applied.ok) {
        const current = applied.current;
        this.emitResolved(proposal.id, 'conflict', false, proposal.descriptor, current);
        /*
         * 卡片上的「已生效」是点击时的乐观文案（等 200ms 就会消失），
         * 所以冲突必须**另给一条胶囊**说明它其实没写进去，否则人以为自己批准成功了。
         */
        this.deps.bus.emit({
          type: 'app.toast',
          level: 'warn',
          title: `${proposal.descriptor.label}已经是${describeValue(proposal.descriptor, current)}，这次修改没生效`,
          body: '审批期间这项设置被人改过了。要改的话再说一次就行。',
          ttlMs: 8_000,
          at: Date.now(),
        });
        proposal.settle({
          ok: false,
          error: `审批期间${proposal.descriptor.label}已经被改成${describeValue(
            proposal.descriptor,
            current,
          )}了，这次修改没有生效。要改的话再说一次。`,
        });
        return { ok: false, error: '审批期间设置已被改动，这次修改作废' };
      }

      this.emitResolved(proposal.id, 'approve', true, proposal.descriptor, proposal.after);
      proposal.settle({
        ok: true,
        appliedBy: 'approve',
        data: { ...(applied.data ?? {}), 来源: '提督确认' },
      });
      return {
        ok: true,
        ...(proposal.descriptor.key === 'location'
          ? { location: proposal.after as LocationPreference }
          : {}),
      };
    }

    await this.settleDenied(proposal, 'denied');
    return { ok: true };
  }

  private async expire(id: string): Promise<void> {
    const proposal = this.pending;
    if (!proposal || proposal.id !== id) return;
    this.pending = undefined;
    clearTimeout(proposal.timer);
    // 超时一律按"没答应"处理（fail closed）；不因为"没人看"就默默生效
    await this.settleDenied(proposal, 'timeout');
    this.deps.log.info(`确认超时，已取消：${id}`);
  }

  private async settleDenied(proposal: PendingProposal, decision: 'denied' | 'timeout'): Promise<void> {
    const now = Date.now();
    let meta: Record<string, unknown> = {};

    /*
     * 程序发起的提案被拒 = 用户说「保持原值」：域自己决定怎么收尾
     * （驻地会记下 source=manual 与 declinedCity，之后自动探测就此停下）。
     * 超时不算表态，**不调** onDenied——人只是不在电脑前，不该因此永久关掉定位。
     */
    if (proposal.origin === 'program' && decision === 'denied' && proposal.descriptor.onDenied) {
      meta = (await proposal.descriptor.onDenied(proposal.before, proposal.after)) ?? {};
    }

    if (proposal.descriptor.audit !== false) {
      await this.deps.audit.append({
        id: makeId('audit_'),
        at: now,
        proposalId: proposal.id,
        origin: proposal.origin,
        tool: proposal.tool,
        key: proposal.descriptor.key,
        items: [{ key: proposal.descriptor.key, before: proposal.before, after: proposal.before }],
        before: proposal.before,
        after: proposal.before,
        decision: decision === 'denied' ? 'denied' : 'timeout',
        reason: proposal.reason,
        meta,
      });
    }

    this.emitResolved(
      proposal.id,
      decision === 'denied' ? 'deny' : 'timeout',
      false,
      proposal.descriptor,
      proposal.descriptor.read(),
    );
    /*
     * 模型发起的提案被拒/超时：回给它的不是"失败"，而是"人没同意"。
     * 文案由域自己给（角色切换需要教它怎么收尾），其它域用通用说法。
     * 程序发起的提案没有模型在等，保留原来那两句。
     */
    const fromModel = proposal.origin === 'model';
    const hint = fromModel
      ? proposal.descriptor.denialHint?.(decision, proposal.before, proposal.after) ??
        defaultDenialHint(decision)
      : decision === 'denied'
        ? `对方选择保持原来的${proposal.descriptor.label}`
        : '等待确认超时，已取消';

    proposal.settle({
      ok: false,
      declined: fromModel,
      error: hint,
    });
  }

  /**
   * 作废当前待确认的提案（换档时调用，§11 N10）。
   * 典型场景：角色发了一张卡，人还没点就"关掉角色改设置"——那张卡不该再能批准。
   */
  supersedePending(): boolean {
    if (!this.pending) return false;
    this.supersede();
    return true;
  }

  private supersede(): void {
    const proposal = this.pending;
    if (!proposal) return;
    this.pending = undefined;
    clearTimeout(proposal.timer);
    this.emitResolved(proposal.id, 'superseded', false, proposal.descriptor, proposal.descriptor.read());
    proposal.settle({ ok: false, error: '又有新的修改请求，这次作废了' });
    this.deps.log.warn(`提案被顶掉：${proposal.id}`);
  }

  /* ---------------------------- 落盘 ---------------------------- */

  private async apply(input: {
    origin: 'model' | 'program' | 'user';
    descriptor: SettingsKeyDescriptor;
    tool?: string;
    proposalId?: string;
    before: unknown;
    after: unknown;
    reason?: string;
    decision: AuditDecision;
    cas?: boolean;
  }): Promise<
    | { ok: true; auditId?: string; value: unknown; data?: Record<string, unknown> }
    | { ok: false; error?: string; current?: unknown }
  > {
    const { descriptor } = input;
    const result: SettingsApplyResult = await descriptor.apply(input.after, {
      cas: input.cas,
      expectBefore: input.before,
      tool: input.tool,
      reason: input.reason,
      now: Date.now(),
    });

    if (!result.ok) {
      if (input.cas && descriptor.audit !== false) {
        // 审批期间被别人改了：不写，但留一条痕迹，方便事后看懂发生了什么
        await this.deps.audit.append({
          id: makeId('audit_'),
          at: Date.now(),
          proposalId: input.proposalId,
          origin: input.origin,
          tool: input.tool,
          key: descriptor.key,
          items: [{ key: descriptor.key, before: input.before, after: result.current }],
          before: input.before,
          after: result.current,
          decision: 'denied',
          reason: input.reason,
          meta: { conflict: true },
        });
        return { ok: false, error: '审批期间设置已被改动', current: result.current };
      }
      return { ok: false, error: result.error ?? '写入失败' };
    }

    const written = result.value ?? input.after;
    if (descriptor.audit === false) {
      // UI 这类值在客户端的域不记服务端审计（计划 §5.4）
      return { ok: true, value: written, data: result.data };
    }
    const auditId = makeId('audit_');
    await this.deps.audit.append({
      id: auditId,
      at: Date.now(),
      proposalId: input.proposalId,
      origin: input.origin,
      tool: input.tool,
      key: descriptor.key,
      items: [{ key: descriptor.key, before: input.before, after: written }],
      before: input.before,
      after: written,
      decision: input.decision,
      reason: input.reason,
    });
    return { ok: true, auditId, value: written, data: result.data };
  }

  /* ------------------------- 用户自己填驻地 ------------------------- */

  /**
   * 设置面板里手填驻地（origin=user）。
   * 不弹确认卡——这就是人自己点的；但必须记审计，否则"改过什么"就查不到了。
   * 也不受三档权限约束：那三档管的是**模型发起**的写入。
   */
  async applyUserLocation(
    city: string,
  ): Promise<{ ok: boolean; location?: LocationPreference; error?: string }> {
    const query = city.trim();
    if (!query) return { ok: false, error: '城市名不能为空' };
    if (query.length > 40) return { ok: false, error: '城市名太长了（最多 40 字）' };

    const candidates = await geocodeCity(query, { count: 5 });
    if (candidates.length === 0) {
      return { ok: false, error: `找不到城市「${query}」（网络不通时也会这样，等会儿再试）` };
    }
    const place = pickCity(candidates, query);
    if (!place) return { ok: false, error: `找不到城市「${query}」` };

    const descriptor = this.descriptors.get('location');
    if (!descriptor) return { ok: false, error: '驻地设置没有注册' };

    const after = normalizeLocation({
      name: place.name,
      admin1: place.admin1,
      latitude: place.latitude,
      longitude: place.longitude,
      // 手填就是"用户说了算"：自动探测从此停下，直到点「重新定位」
      source: 'manual',
      detectedAt: Date.now(),
    });
    if (!after) return { ok: false, error: '解析出来的坐标不合法' };

    const applied = await this.apply({
      origin: 'user',
      descriptor,
      before: descriptor.read(),
      after,
      reason: `设置面板手填：${query}`,
      decision: 'approved',
    });
    if (!applied.ok) return { ok: false, error: applied.error ?? '写入失败' };
    return { ok: true, location: after };
  }

  /* ---------------------------- 回滚 ---------------------------- */
  /**
   * 用一条审计记录里的 `before` 再写一次（§8）。
   * 回滚不审批（用户主动点的），但**必须也记一条审计**，否则历史会被改写得不可信。
   */
  async revert(
    auditId: string,
  ): Promise<{ ok: boolean; error?: string; location?: LocationPreference }> {
    const record = await this.deps.audit.find(auditId);
    if (!record) return { ok: false, error: '找不到这条修改记录' };
    if (record.decision === 'revert') return { ok: false, error: '这条记录本身就是回滚' };

    const items = auditItems(record);
    if (items.length === 0) return { ok: false, error: '这条记录没有可回滚的值' };
    if (items.length > 1) return { ok: false, error: '批量修改暂不支持逐条回滚' };

    const item = items[0];
    if (!item) return { ok: false, error: '这条记录没有可回滚的值' };
    const descriptor = this.descriptors.get(item.key);
    if (!descriptor) return { ok: false, error: `「${item.key}」不支持回滚` };
    if (descriptor.revertible === false) return { ok: false, error: `「${descriptor.label}」不支持回滚` };

    const before = descriptor.read();
    const equals = descriptor.equals ?? deepEqual;
    if (equals(before, item.before)) return { ok: true };

    const applied = await this.apply({
      origin: 'user',
      descriptor,
      before,
      after: item.before,
      reason: `回滚 ${auditId}`,
      decision: 'revert',
    });
    if (!applied.ok) return { ok: false, error: applied.error ?? '回滚失败' };

    const rows = descriptor.diff(before, item.before);
    this.deps.bus.emit({
      type: 'app.toast',
      level: 'info',
      title: `已撤销：${descriptor.label} ${rows.map((row) => `${row.from} → ${row.to}`).join('；')}`,
      ttlMs: 6_000,
      at: Date.now(),
    });
    return {
      ok: true,
      ...(item.key === 'location' ? { location: item.before as LocationPreference } : {}),
    };
  }

  async recentAudit(limit = 20) {
    return this.deps.audit.recent(limit);
  }

  /* ---------------------------- 视图 ---------------------------- */

  private toView(proposal: PendingProposal): SettingsProposalView {
    const { descriptor } = proposal;
    const diff: SettingsDiffRow[] = descriptor.diff(proposal.before, proposal.after);
    return {
      id: proposal.id,
      createdAt: proposal.createdAt,
      expiresAt: proposal.expiresAt,
      origin: proposal.origin,
      tool: proposal.tool,
      key: descriptor.key,
      label: descriptor.label,
      diff,
      // 卡片上固定一行「副作用」：没有也写「无」，让人知道这次改动不会牵动别的
      sideEffects: descriptor.sideEffects(proposal.before, proposal.after),
      reason: proposal.reason,
      approveLabel: proposal.approveLabel,
      denyLabel: proposal.denyLabel,
      resultLabel: descriptor.resultLabel ?? '已生效',
      revertible: descriptor.revertible !== false,
    };
  }

  private emitResolved(
    id: string,
    decision: 'approve' | 'deny' | 'timeout' | 'superseded' | 'conflict',
    applied: boolean,
    descriptor: SettingsKeyDescriptor,
    value: unknown,
  ): void {
    this.deps.bus.emit({
      type: 'settings.resolved',
      id,
      decision,
      applied,
      ...(descriptor.key === 'location' ? { location: value as LocationPreference | undefined } : {}),
      at: Date.now(),
    });
  }
}

/** 冲突提示里怎么称呼当前值：交给域自己的 diff 文案，避免这里堆 if */
function describeValue(descriptor: SettingsKeyDescriptor, value: unknown): string {
  const row = descriptor.diff(value, value)[0];
  return row?.to || '别的值';
}
