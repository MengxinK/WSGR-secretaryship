import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { labelOf } from '@secretaryship/shared';
import { activePersonaOf, useAppStore, type SettingsSectionKey } from '../store';
import { generatePersonaConfig, reloadPersonas, switchPersona, ws } from '../ws';
import { ExpeditionSettings } from './ExpeditionSettings';
import { anyHintOpen } from './Hint';
import { LlmSettings } from './LlmSettings';
import { MemorySettings } from './MemorySettings';
import { LocationSettings, SettingsAccess } from './SettingsAccess';
import { PluginSettings } from './PluginSettings';
import { ShortcutSettings } from './ShortcutSettings';
import { StageSizeControl, StageOffsetControl } from './StageLiftControl';
import { WindowSizeControl } from './WindowSizeControl';

/**
 * 标签 = 一组相邻小节。点标签跳到这一组的第一节，滚动时反过来点亮当前组。
 *
 * 分 6 组而不是一节一个：小档窗口只有 360px，2 字标签 6 个刚好放得下，
 * 7 个就要横向滚动、还会把最后一组藏起来。组内顺序必须和下面的 JSX 一致。
 */
const SETTINGS_GROUPS: Array<{
  id: string;
  label: string;
  title: string;
  sections: SettingsSectionKey[];
}> = [
  { id: 'connect', label: '连接', title: '大模型连接', sections: ['llm'] },
  { id: 'memory', label: '记忆', title: '记忆', sections: ['memory'] },
  { id: 'game', label: '游戏', title: '游戏联动（远征）', sections: ['expedition'] },
  { id: 'character', label: '角色', title: '角色：人格 / 能改什么 / 驻地', sections: ['persona', 'access', 'location'] },
  {
    id: 'appearance',
    label: '外观',
    title: '外观：窗口 / 立绘大小与位移 / 立绘测试',
    sections: ['window', 'artSize', 'artOffset', 'artTest'],
  },
  { id: 'other', label: '其他', title: '其他：快捷键 / 最近的提示 / 会话', sections: ['shortcuts', 'notices', 'session'] },
  { id: 'plugins', label: '插件', title: '插件：由本地 plugins/ 目录提供', sections: ['plugins'] },
];

/** 小节 → 所属标签。滚动高亮只认这一张表，不用在每个 section 上再写一遍 */
const SECTION_GROUP = new Map<SettingsSectionKey, string>();
for (const group of SETTINGS_GROUPS) {
  for (const key of group.sections) SECTION_GROUP.set(key, group.id);
}

const DEFAULT_GROUP = SETTINGS_GROUPS[0]?.id ?? 'connect';

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}


export function SettingsDrawer(): JSX.Element | null {
  const open = useAppStore((s) => s.settingsOpen);
  const setOpen = useAppStore((s) => s.setSettingsOpen);
  const llm = useAppStore((s) => s.llm);
  const emotion = useAppStore((s) => s.emotion);
  const personas = useAppStore((s) => s.personas);
  const activePersonaId = useAppStore((s) => s.activePersonaId);
  const setEmotion = useAppStore((s) => s.setEmotion);
  const clearMessages = useAppStore((s) => s.clearMessages);
  const activity = useAppStore((s) => s.activity);
  const settingsTarget = useAppStore((s) => s.settingsTarget);
  const setSettingsTarget = useAppStore((s) => s.setSettingsTarget);
  const [switchingTo, setSwitchingTo] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [configNotice, setConfigNotice] = useState<{ ok: boolean; message: string } | null>(null);

  const [activeGroup, setActiveGroup] = useState(DEFAULT_GROUP);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLElement>(null);
  /**
   * 直达后的「待对齐目标」。
   *
   * 抽屉里的连接/记忆内容要异步读接口，挂载时量到的高度不是最终高度：
   * 上面的节一变高，刚滚到的目标就被顶下去。所以在内容尺寸稳定前保留目标，
   * ResizeObserver 每变一次就重新对齐；用户一动鼠标/滚轮就作废，不去抢滚动。
   */
  const pendingTargetRef = useRef<SettingsSectionKey | null>(null);
  const settleTimerRef = useRef<number>();

  /** 滚到某一节：标签条在滚动区外，section 顶边贴住容器上沿即可 */
  const scrollToSection = useCallback((key: SettingsSectionKey, behavior: ScrollBehavior): boolean => {
    const box = scrollRef.current;
    if (!box) return false;
    const section = box.querySelector<HTMLElement>(`[data-settings-section="${key}"]`);
    if (!section) return false;
    const top = section.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    box.scrollTo({ top: Math.max(0, top - 2), behavior });
    return true;
  }, []);

  /** 一组里第一个真实存在的小节：浏览器里没有「桌宠窗口」，外观组要落到立绘大小 */
  const scrollToGroup = useCallback(
    (group: { sections: SettingsSectionKey[] }, behavior: ScrollBehavior): void => {
      for (const key of group.sections) {
        if (scrollToSection(key, behavior)) return;
      }
    },
    [scrollToSection],
  );

  /*
   * ESC 关闭设置面板，但**焦点在输入框里时不关**：
   * 用户明确要求 —— 在输入时按 ESC 生效又没有反馈，误操作感很强（比如 API Key 输一半）。
   * 判断用事件实际落在哪个元素上，而不是"面板里有没有输入框"。
   *
   * 「?」浮层开着时也不关：浮层自己会先吃掉这次 ESC（见 Hint.tsx），这里再兜一层，
   * 免得哪次事件顺序变了，按一下 ESC 连整个抽屉一起关掉。
   */
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      if (anyHintOpen()) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) {
        return;
      }
      setOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, setOpen]);

  /*
   * 直达目标小节。
   *
   * 必须用 useLayoutEffect + 瞬间滚动：组件是打开后才挂载的，等浏览器画完再滚
   * 会先看到顶部内容闪一下。滚完立刻清掉 target —— 否则抽屉关掉再开时，
   * 旧目标还在 store 里，会莫名其妙又跳一次。
   */
  useLayoutEffect(() => {
    if (!open || !settingsTarget) return;
    pendingTargetRef.current = settingsTarget;
    const group = SECTION_GROUP.get(settingsTarget);
    if (group) setActiveGroup(group);
    scrollToSection(settingsTarget, 'auto');
    setSettingsTarget(null);

    // 异步内容加载完后可能还要再对齐几次；给一个兜底时限，避免一直拽着用户
    if (settleTimerRef.current) window.clearTimeout(settleTimerRef.current);
    settleTimerRef.current = window.setTimeout(() => {
      pendingTargetRef.current = null;
    }, 1500);
  }, [open, settingsTarget, scrollToSection, setSettingsTarget]);

  /*
   * 上面的连接 / 记忆设置是异步读接口的，加载完成后会把目标小节顶下去。
   * 目标还没对齐时，内容每变一次就重新滚一次；用户一旦自己操作（wheel / 键盘 /
   * 点滚动条）就立刻放弃，绝不和手动滚动抢位置。
   */
  useEffect(() => {
    if (!open) return;
    const content = contentRef.current;
    if (!content) return;
    const observer = new ResizeObserver(() => {
      const target = pendingTargetRef.current;
      if (!target) return;
      scrollToSection(target, 'auto');
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [open, scrollToSection]);

  useEffect(() => {
    if (!open) return;
    const box = scrollRef.current;
    const clear = (): void => {
      pendingTargetRef.current = null;
    };
    window.addEventListener('wheel', clear, { passive: true });
    window.addEventListener('keydown', clear);
    window.addEventListener('touchstart', clear, { passive: true });
    box?.addEventListener('pointerdown', clear);
    return () => {
      window.removeEventListener('wheel', clear);
      window.removeEventListener('keydown', clear);
      window.removeEventListener('touchstart', clear);
      box?.removeEventListener('pointerdown', clear);
    };
  }, [open]);

  // 关闭 / 卸载时别把定时器和「待对齐」状态留到下一次打开
  useEffect(() => {
    if (open) return;
    pendingTargetRef.current = null;
    if (settleTimerRef.current) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = undefined;
    }
  }, [open]);

  useEffect(
    () => () => {
      if (settleTimerRef.current) window.clearTimeout(settleTimerRef.current);
    },
    [],
  );

  /*
   * 手动滚动时点亮当前标签。
   *
   * 判据是「顶边已经越过容器上沿 +24px 的最后一节」，比 IntersectionObserver
   * 好推：抽屉里的小节高低差很大，IO 的阈值在这里很难调出稳定结果。
   * 最后几节可能因为内容不够高、永远滚不到顶部，所以到底时直接点亮最后一节。
   */
  useEffect(() => {
    if (!open) return;
    const box = scrollRef.current;
    if (!box) return;

    let frame = 0;
    const update = (): void => {
      frame = 0;
      const sections = box.querySelectorAll<HTMLElement>('[data-settings-section]');
      if (sections.length === 0) return;

      let current = sections[0]?.dataset.settingsSection as SettingsSectionKey | undefined;
      const line = box.getBoundingClientRect().top + 24;
      for (const section of sections) {
        if (section.getBoundingClientRect().top > line) break;
        const key = section.dataset.settingsSection as SettingsSectionKey | undefined;
        if (key) current = key;
      }
      // 只有真的能滚到底才算「到底」，否则内容短于视口时首帧会误判成最后一节
      if (box.scrollHeight > box.clientHeight + 4 && box.scrollTop + box.clientHeight >= box.scrollHeight - 4) {
        const lastKey = sections[sections.length - 1]?.dataset.settingsSection as
          | SettingsSectionKey
          | undefined;
        if (lastKey) current = lastKey;
      }

      const group = current ? SECTION_GROUP.get(current) : undefined;
      if (group) setActiveGroup(group);
    };
    const onScroll = (): void => {
      if (frame) return;
      frame = requestAnimationFrame(update);
    };

    box.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    update();

    return () => {
      box.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [open]);

  // 窄屏下当前标签可能被挤出可视区：只横向挪标签条，不碰整个面板
  useEffect(() => {
    const nav = tabsRef.current;
    const tab = nav?.querySelector<HTMLElement>(`[data-group="${activeGroup}"]`);
    if (!nav || !tab) return;
    const navRect = nav.getBoundingClientRect();
    const tabRect = tab.getBoundingClientRect();
    const behavior: ScrollBehavior = prefersReducedMotion() ? 'auto' : 'smooth';
    if (tabRect.left < navRect.left) {
      nav.scrollBy({ left: tabRect.left - navRect.left - 8, behavior });
    } else if (tabRect.right > navRect.right) {
      nav.scrollBy({ left: tabRect.right - navRect.right + 8, behavior });
    }
  }, [activeGroup]);

  if (!open) return null;

  const isElectron = Boolean(window.secretaryship);
  /** 插件只在桌宠版出现：网页版连接口都不注册，标签也不该显示 */
  const groups = isElectron ? SETTINGS_GROUPS : SETTINGS_GROUPS.filter((group) => group.id !== 'plugins');
  const activePersona = activePersonaOf({ personas, activePersonaId });
  const artCount = activePersona?.emotions.reduce((sum, item) => sum + (item.urls ?? []).length, 0) ?? 0;
  const unregistered = activePersona?.unregistered ?? [];

  /*
   * 「最近的提示」只取 notify（模块通知 / 记忆更新）。这些条目以前没有任何 UI，
   * 胶囊 4~6 秒就消失，错过了就再也看不到；activity 才是可回看的那一份。
   * 取最近 5 条并按新→旧排，最新的在最上面。
   */
  const recentNotices = activity
    // 错误提示已经不在对话区了（见 store 的 assistant.error），「最近的提示」就是它唯一的回看入口
    .filter((entry) => entry.kind === 'notify' || entry.kind === 'error')
    .slice(-5)
    .reverse();

  // 表情集跟着当前角色走
  const emotionOptions = (activePersona?.emotions ?? []).map((item) => ({
    key: item.emotion,
    label: item.label,
    exists: item.exists,
  }));

  /** 切换角色：后端会先把这个角色没整理的对话写成日记，再真正切换 */
  const handleSwitch = async (id: string): Promise<void> => {
    if (!id || id === activePersonaId) return;
    setSwitchingTo(id);
    try {
      await switchPersona(id);
    } finally {
      setSwitchingTo(null);
    }
  };

  /** 把 art/ 里新增的表情补进 persona.json；后端只追加、不覆盖已有设置 */
  const handleGenerate = async (): Promise<void> => {
    if (!activePersonaId) return;
    setGenerating(true);
    setConfigNotice(null);
    const result = await generatePersonaConfig(activePersonaId);
    setGenerating(false);
    if (!result.ok) {
      setConfigNotice({ ok: false, message: `补全失败：${result.error ?? '未知错误'}` });
      return;
    }
    const added = result.added ?? [];
    const migrated = result.migrated ?? [];
    const filled = result.filled ?? [];
    const parts: string[] = [];
    if (added.length > 0) parts.push(`已补全 ${added.length} 个表情：${added.join('、')}`);
    if (migrated.length > 0) {
      parts.push(`已补上 ${migrated.length} 个表情的停顿/系统字段：${migrated.join('、')}`);
    }
    if (filled.length > 0) {
      parts.push(`已补上顶层字段：${filled.join('、')}（description / userTitle / reminderVoice 留空可手填）`);
    }
    setConfigNotice({
      ok: true,
      message: parts.length > 0 ? parts.join('；') : '没有需要补全的表情',
    });
  };

  const testEmotion = (value: string): void => {
    setEmotion(value);
    ws.setEmotion(value);
  };

  return (
    <div className="drawer">
      <div className="drawer__backdrop" onClick={() => setOpen(false)} />
      <aside className="drawer__panel">
        <header className="drawer__header">
          <div>
            <h2>设置</h2>
          </div>
        </header>

        <nav className="drawer__tabs" aria-label="设置分类" ref={tabsRef}>
          {groups.map((group) => (
            <button
              key={group.id}
              type="button"
              data-group={group.id}
              className={`drawer__tab${group.id === activeGroup ? ' is-active' : ''}`}
              aria-current={group.id === activeGroup ? 'true' : undefined}
              aria-label={group.title}
              title={group.title}
              onClick={() => {
                pendingTargetRef.current = null;
                scrollToGroup(group, prefersReducedMotion() ? 'auto' : 'smooth');
              }}
            >
              {group.label}
            </button>
          ))}
        </nav>

        <div className="drawer__scroll" ref={scrollRef}>
          <div ref={contentRef}>
        <section className="drawer__section" data-settings-section="llm">
          <h3>大模型连接</h3>
          <LlmSettings />
          {llm?.mock && (
            <p className="warning">当前离线演示 · 填好地址和 API Key 并保存即可</p>
          )}
        </section>

        <section className="drawer__section" data-settings-section="memory">
          <h3>记忆</h3>
          <MemorySettings />
        </section>

        {/*
          * 远征放在记忆之后：它是「这轮对话之外、程序自己要记的事」，与记忆的定位相邻。
          * 标签上叫「游戏」——用户实际是按游戏去找它的。
          */}
        <section className="drawer__section" data-settings-section="expedition">
          <h3>远征</h3>
          <ExpeditionSettings />
        </section>

        {/*
         * 2026-12-06 调整顺序：先挑角色（人格），再看这个角色被允许改什么，最后是驻地。
         * 原来权限在前、人格在后；用户实际使用时是「先换人，再看权限」。
         */}
        <section className="drawer__section" data-settings-section="persona">
          <label className="field">
            <span>当前角色</span>
            <select
              value={activePersonaId ?? ''}
              disabled={switchingTo !== null}
              onChange={(e) => void handleSwitch(e.target.value)}
            >
              {personas.map((persona) => (
                <option key={persona.id} value={persona.id}>
                  {persona.name}
                  {persona.description ? `　—　${persona.description}` : ''}
                </option>
              ))}
            </select>
          </label>
          {switchingTo !== null && (
            <p className="form-result is-ok">
              正在把「{personas.find((p) => p.id === activePersonaId)?.name ?? '当前角色'}」还没整理的对话
              写成日记，然后切换……
            </p>
          )}
          {activePersona && (
            <p className="muted">
              表情 {activePersona.emotions.length} 个 · 立绘 {artCount} 张
            </p>
          )}
          <div className="preset-row">
            <button type="button" className="btn btn--chip" onClick={() => void reloadPersonas()}>
              重新扫描 models/
            </button>
            <button
              type="button"
              className="btn btn--chip"
              disabled={generating || !activePersonaId}
              onClick={() => void handleGenerate()}
            >
              生成/补全表情配置{unregistered.length > 0 ? `（${unregistered.length}）` : ''}
            </button>
          </div>
          {unregistered.length > 0 && (
            <p className="muted">
              art/ 里还没登记：{unregistered.join('、')}。点「补全」追加到 persona.json，已有设置不会改。
            </p>
          )}
          {configNotice && (
            <p className={`form-result ${configNotice.ok ? 'is-ok' : 'is-bad'}`}>{configNotice.message}</p>
          )}

          {/*
           * 新增角色是一次性教程，塞进「?」放不下（悬浮层只有 280px 宽，超过 6 行就要
           * 在浮层里滚动，很难用）。折叠块关着只占一行，点开才展开，够装步骤和 JSON 示例。
           */}
          <details className="fold">
            <summary>新增角色（展开步骤）</summary>
            <div className="fold__body">
              <ol>
                <li>
                  新建文件夹 <code>models/yukikaze/</code>（英文小写，目录名就是角色 id）。
                  <code>_</code> 或 <code>.</code> 开头的文件夹不会被扫描。
                </li>
                <li>
                  最省事：只写 <code>persona.md</code>，立绘按 <code>art/表情名/图.png</code> 放。
                  文件夹名就是表情键（<code>smile</code> / <code>angry</code> / <code>害羞</code> 都行），
                  <b>不用写 persona.json</b>。
                </li>
                <li>
                  同一个表情想放多张：都丢进同一个文件夹，切换到这个表情时随机抽一张
                  （不会连着抽同一张）。平铺的 <code>art/smile.png</code> 也认。
                </li>
                <li>
                  想调默认表情、中文名、停顿：点下面的「生成/补全表情配置」，程序会生成
                  <code>persona.json</code>，之后可以手改。注意：一旦配置里有了 emotions，
                  art/ 下新加的表情文件夹要再点一次「补全」才会出现；补全只追加，不会覆盖已有设置。
                </li>
                <li>
                  可选字段：<code>defaultEmotion</code> 默认表情、<code>label</code> 中文名、
                  <code>pause</code> / <code>beat</code> 气泡停顿、<code>reminderVoice</code>
                  （远征提醒口吻，≤80 字）、<code>scale</code> / <code>anchor</code> 立绘缩放与贴底。
                </li>
                <li>回到这里点「重新扫描 models/」，不用重启。</li>
              </ol>
            </div>
          </details>
        </section>

        <section className="drawer__section" data-settings-section="access">
          <h3>角色能改什么</h3>
          <SettingsAccess />
        </section>

        {/* 驻地紧跟在权限后面：权限列表里说的「只有这一项」就是它 */}
        <section className="drawer__section" data-settings-section="location">
          <h3>驻地</h3>
          <LocationSettings />
        </section>

        {/* 浏览器里没有窗口可调，整节不渲染（原来那句「npm run desktop」是开发说明） */}
        {isElectron && (
          <section className="drawer__section" data-settings-section="window">
            <h3>桌宠窗口</h3>
            <WindowSizeControl />
          </section>
        )}

        <section className="drawer__section" data-settings-section="artSize">
          <h3>立绘大小</h3>
          <StageSizeControl />
        </section>

        <section className="drawer__section" data-settings-section="artOffset">
          <h3>立绘位移</h3>
          <StageOffsetControl />
        </section>

        <section className="drawer__section" data-settings-section="artTest">
          <h3>立绘测试</h3>
          <p className="muted">当前：{labelOf(emotion, emotionOptions)}</p>
          <div className="emotion-grid">
            {emotionOptions.map((item) => (
              <button
                key={item.key}
                type="button"
                className={`btn btn--chip${item.key === emotion ? ' is-active' : ''}`}
                disabled={!item.exists}
                title={item.exists ? item.label : `${item.label}（缺图）`}
                onClick={() => testEmotion(item.key)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </section>

        <section className="drawer__section" data-settings-section="shortcuts">
          <h3>快捷键</h3>
          <ShortcutSettings />
        </section>

        <section className="drawer__section" data-settings-section="notices">
          <h3>最近的提示</h3>
          {recentNotices.length === 0 ? (
            <p className="muted">还没有提示。记忆写完日记、模块发出通知时会记在这里。</p>
          ) : (
            <ul className="activity-list">
              {recentNotices.map((entry) => (
                <li key={entry.id}>
                  <div className="activity-list__head">
                    <span>{entry.title}</span>
                    <time>{new Date(entry.at).toLocaleTimeString()}</time>
                  </div>
                  {entry.detail && <code>{entry.detail}</code>}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="drawer__section" data-settings-section="session">
          <h3>会话</h3>
          <button
            type="button"
            className="btn btn--danger"
            onClick={() => {
              clearMessages();
              ws.resetSession();
            }}
          >
            清空对话历史
          </button>
        </section>

        {isElectron && (
          <section className="drawer__section" data-settings-section="plugins">
            <h3>插件</h3>
            <PluginSettings />
          </section>
        )}
          </div>
        </div>

        <footer className="drawer__footer">
          <button type="button" className="btn btn--ghost" onClick={() => setOpen(false)}>
            关闭
          </button>
        </footer>
      </aside>
    </div>
  );
}
