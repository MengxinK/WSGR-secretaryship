import { useCallback, useEffect, useRef, useState } from 'react';
import { pickArtVariant } from '../artVariants';
import { activePersonaOf, useAppStore } from '../store';
import { useWindowDrag } from '../useWindowDrag';

interface Layer {
  url: string;
  label: string;
}

const FADE_MS = 420;

/** 掩码降采样后的长边上限：判定精度够用，建一次只花几毫秒 */
const MASK_MAX_EDGE = 512;
/** alpha 低于这个值算透明（0–255）；半透明的发丝/光晕按不透明处理，免得出小洞 */
const MASK_ALPHA_THRESHOLD = 12;
/** 掩码膨胀半径（掩码像素）：轮廓外留一点缓冲，抵消「移回人物身上」的一帧延迟 */
const MASK_DILATE = 2;

interface ArtMask {
  width: number;
  height: number;
  /** 1 = 不透明（含膨胀区），0 = 透明 */
  opaque: Uint8Array;
}

/** 横向、纵向各做一次最大值滤波，等价于半径为 r 的方形膨胀 */
function dilateOpaque(src: Uint8Array, width: number, height: number, r: number): Uint8Array {
  const horizontal = new Uint8Array(src.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const from = Math.max(0, x - r);
      const to = Math.min(width - 1, x + r);
      const row = y * width;
      for (let xx = from; xx <= to; xx += 1) {
        if (src[row + xx]) {
          horizontal[row + x] = 1;
          break;
        }
      }
    }
  }
  const out = new Uint8Array(src.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const from = Math.max(0, y - r);
      const to = Math.min(height - 1, y + r);
      for (let yy = from; yy <= to; yy += 1) {
        if (horizontal[yy * width + x]) {
          out[y * width + x] = 1;
          break;
        }
      }
    }
  }
  return out;
}

/**
 * 把立绘的 alpha 通道压成一张小掩码。
 *
 * 4.5MB 的 PNG 解码后能到 70MB，但画到 512 的离屏 canvas 上只取 alpha，
 * 内存和时间都可忽略；之后每次鼠标移动只是查一个字节数组。
 * 失败（图没解码好 / canvas 被污染）就返回 null，调用方会退回「保持可点」。
 */
function buildArtMask(img: HTMLImageElement): ArtMask | null {
  const naturalWidth = img.naturalWidth;
  const naturalHeight = img.naturalHeight;
  if (!naturalWidth || !naturalHeight) return null;

  const scale = Math.min(1, MASK_MAX_EDGE / Math.max(naturalWidth, naturalHeight));
  const width = Math.max(1, Math.round(naturalWidth * scale));
  const height = Math.max(1, Math.round(naturalHeight * scale));

  try {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, width, height);
    const { data } = ctx.getImageData(0, 0, width, height);
    const raw = new Uint8Array(width * height);
    for (let i = 0; i < raw.length; i += 1) {
      raw[i] = (data[i * 4 + 3] ?? 0) >= MASK_ALPHA_THRESHOLD ? 1 : 0;
    }
    return { width, height, opaque: dilateOpaque(raw, width, height, MASK_DILATE) };
  } catch {
    return null;
  }
}

/**
 * 视口坐标是否落在人物本体上。
 *
 * 用 `getBoundingClientRect()` 而不是缓存的矩形：呼吸动画（±8px）和
 * 「立绘位移 / 缩放」都会实时改变位置，缓存的矩形转眼就过期。
 * 元素本身按自然宽高比排布，`object-fit: contain` 下再按 contain 的规则算一次
 * 绘制矩形，`object-position: bottom center` 决定垂直方向贴底。
 */
function isArtOpaqueAt(mask: ArtMask, img: HTMLImageElement, x: number, y: number): boolean {
  const rect = img.getBoundingClientRect();
  const naturalWidth = img.naturalWidth;
  const naturalHeight = img.naturalHeight;
  if (!naturalWidth || !naturalHeight || rect.width < 1 || rect.height < 1) return true;

  const fit = Math.min(rect.width / naturalWidth, rect.height / naturalHeight);
  const drawWidth = naturalWidth * fit;
  const drawHeight = naturalHeight * fit;
  const left = rect.left + (rect.width - drawWidth) / 2;
  const top = rect.top + (rect.height - drawHeight);

  if (x < left || x > left + drawWidth || y < top || y > top + drawHeight) return false;

  const col = Math.min(mask.width - 1, Math.max(0, Math.floor(((x - left) / drawWidth) * mask.width)));
  const row = Math.min(mask.height - 1, Math.max(0, Math.floor(((y - top) / drawHeight) * mask.height)));
  return mask.opaque[row * mask.width + col] === 1;
}

/**
 * 立绘舞台。
 *
 * 立绘来自当前人格（models/<id>/art/*），切人格时整组图会换掉。
 * 性能：原图单张解码后可达 70MB，所以只保留「当前帧 + 上一帧」两层做交叉淡入，
 * 淡入结束立刻卸载旧帧。
 *
 * 立绘本身就是最大的拖动区：按住人物任意位置都能拖窗口（2026-11-14 恢复）。
 * 曾经为了"点按钮别把窗口拖走"把立绘排除在拖动区之外，但立绘上如今没有任何可点元素，
 * 手一直往输入行护轨上找反而别扭；按钮/输入框仍由 useWindowDrag 的白名单放行。
 *
 * 透明区穿透：Electron 的窗口只能整块吞鼠标或整块放掉，所以这里用 PNG 的 alpha
 * 做命中判定 —— 光标落在舞台且不在人物本体上时，通知主进程 setIgnoreMouseEvents，
 * 点击就落到桌面上；人物本体、气泡、输入行等交互区保持可点。
 */
export function CharacterStage(): JSX.Element {
  const personas = useAppStore((s) => s.personas);
  const activePersonaId = useAppStore((s) => s.activePersonaId);
  const emotion = useAppStore((s) => s.emotion);
  /** 手动换表情时 +1：重复点同一个表情也要重新抽变体 */
  const emotionEpoch = useAppStore((s) => s.emotionEpoch);

  const persona = activePersonaOf({ personas, activePersonaId });
  const available = persona?.emotions.filter((item) => item.exists) ?? [];
  const current = available.find((item) => item.emotion === emotion) ?? available[0];
  // 立绘区也当拖动区：按住人物就能拖窗口（按钮/输入框由 hook 的白名单放行）
  const onMouseDown = useWindowDrag();

  const [shown, setShown] = useState<Layer | null>(null);
  const [previous, setPrevious] = useState<Layer | null>(null);
  const lastRef = useRef<Layer | null>(null);

  /** 当前正在显示（entering）的那张图：掩码和命中测试都以它为准 */
  const artRef = useRef<HTMLImageElement>(null);
  const maskRef = useRef<ArtMask | null>(null);
  /** 上次上报给主进程的命中结果；null = 未知，下一次移动强制上报 */
  const lastHitRef = useRef<boolean | null>(null);
  const pointerRef = useRef<{ x: number; y: number } | null>(null);
  const rafRef = useRef<number>();
  /** 换图/换尺寸后主动重判一次（光标没动时也要把状态纠正过来） */
  const recheckRef = useRef<() => void>(() => undefined);

  /*
   * 透明区穿透：判定在这里做，主进程只负责切 setIgnoreMouseEvents。
   * 只在「命中状态翻转」时上报，移动过程中不会产生 IPC 洪水。
   */
  useEffect(() => {
    const api = window.secretaryship;
    if (!api) return;

    const send = (hit: boolean): void => {
      if (lastHitRef.current === hit) return;
      lastHitRef.current = hit;
      api.setStageHit(hit);
    };

    const evaluate = (): void => {
      rafRef.current = undefined;
      const point = pointerRef.current;
      if (!point) return;
      // 拖窗口期间一概不切：一旦 ignore，mouseup 收不到（主进程有同样的守卫）
      if (document.body.classList.contains('is-dragging')) return;
      /*
       * 拖设置里的立绘滑条期间必须保持可点（哪怕人物已经移出了指针位置）。
       *
       * 拖动时设置面板会淡出并让出点击（.is-art-dragging），此时 elementFromPoint
       * 落回舞台；立绘一被抬高/挪走，底下就是透明区，这里会误判成「可以穿透」，
       * 窗口一 ignore，range 的 mouseup 就再也收不到 —— 面板永远停在透明+不可点，
       * 只能靠 Esc 关掉设置才能恢复（真实 bug）。
       */
      if (document.body.classList.contains('is-art-dragging')) {
        send(true);
        return;
      }
      // 穿透模式下窗口已经是「除按钮外全放行」，别跟它抢开关
      if (document.body.classList.contains('is-passthrough')) return;

      const el = document.elementFromPoint(point.x, point.y);
      // 气泡、输入行、底栏、抽屉这类交互区：窗口必须保持可点
      if (!el || !(el as HTMLElement).closest('.stage')) {
        send(true);
        return;
      }
      const img = artRef.current;
      const mask = maskRef.current;
      // 掩码还没建好（图在解码 / 取 alpha 失败）：先当人物，别让它变成按不到
      send(!img || !mask ? true : isArtOpaqueAt(mask, img, point.x, point.y));
    };

    const schedule = (): void => {
      if (rafRef.current !== undefined) return;
      rafRef.current = requestAnimationFrame(evaluate);
    };

    const onMove = (event: MouseEvent): void => {
      pointerRef.current = { x: event.clientX, y: event.clientY };
      schedule();
    };

    const onLeave = (): void => {
      pointerRef.current = null;
      // 光标离开窗口时恢复可点；主进程还有 300ms 的兜底轮询
      send(true);
    };

    /** 窗口尺寸 / 穿透状态 / 表情变了：清缓存，下一次移动重新上报 */
    const reset = (): void => {
      lastHitRef.current = null;
    };

    recheckRef.current = (): void => {
      lastHitRef.current = null;
      if (pointerRef.current) schedule();
    };

    window.addEventListener('mousemove', onMove, { passive: true });
    document.addEventListener('mouseleave', onLeave);
    window.addEventListener('blur', onLeave);
    window.addEventListener('resize', reset);
    const offState = api.onState(reset);

    return () => {
      window.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseleave', onLeave);
      window.removeEventListener('blur', onLeave);
      window.removeEventListener('resize', reset);
      offState();
      if (rafRef.current !== undefined) cancelAnimationFrame(rafRef.current);
      recheckRef.current = () => undefined;
      // 卸载时恢复可点，别把「穿透」状态留给下一个界面
      api.setStageHit(true);
    };
  }, []);

  const rebuildMask = useCallback((): void => {
    const img = artRef.current;
    if (!img || !img.complete || !img.naturalWidth) return;
    maskRef.current = buildArtMask(img);
    recheckRef.current();
  }, []);

  useEffect(() => {
    // 换图：旧掩码立即作废，等新图的 onLoad（缓存命中时这里可能已经能建）
    maskRef.current = null;
    lastHitRef.current = null;
    if (artRef.current?.complete) rebuildMask();
    else recheckRef.current();
  }, [shown?.url, rebuildMask]);

  /*
   * 同一表情可能有多张立绘：每次切到该表情（或换人格）时随机抽一张，
   * 表情不变就一直保持。抽签逻辑在 artVariants.ts，池子 >1 时不连抽同一张。
   */
  const variantKey = current?.urls?.join('|') ?? '';

  useEffect(() => {
    if (!current) return;
    const pool = current.urls?.length ? current.urls : [current.url].filter(Boolean);
    const url = pickArtVariant(pool, lastRef.current?.url);
    if (!url) return;
    if (lastRef.current?.url === url) return;

    const last = lastRef.current;
    lastRef.current = { url, label: current.label };
    setPrevious(last);
    setShown({ url, label: current.label });

    const timer = setTimeout(() => setPrevious(null), FADE_MS);
    return () => clearTimeout(timer);
  }, [persona?.id, current?.emotion, variantKey, emotionEpoch]);

  if (!persona || available.length === 0) {
    return (
      <div className="stage" onMouseDown={onMouseDown}>
        <div className="stage__placeholder">
          <div className="stage__placeholder-face">(・_・?)</div>
          <p>还没有可用的立绘</p>
          <p className="muted">
            把立绘放进 <code>models/&lt;人格&gt;/art/</code>，
            <br />
            并在该人格的 <code>persona.json</code> 里登记表情映射。
          </p>
          <p className="muted">
            可以直接复制 <code>models/_template/</code> 起一个新角色。
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className={`stage stage--${persona.anchor}`} onMouseDown={onMouseDown}>
      <div className="stage__glow" />
      <div className="stage__inner">
        {previous && (
          <img
            className="stage__art stage__art--leaving"
            src={previous.url}
            alt={previous.label}
            draggable={false}
          />
        )}
        {shown && (
          <img
            ref={artRef}
            className="stage__art stage__art--entering"
            src={shown.url}
            alt={shown.label}
            draggable={false}
            decoding="async"
            onLoad={rebuildMask}
          />
        )}
      </div>
      <div className="stage__caption">
        <span className="stage__name">{persona.name}</span>
        <span className="stage__emotion">{current?.label ?? '未知表情'}</span>
      </div>
    </div>
  );
}
