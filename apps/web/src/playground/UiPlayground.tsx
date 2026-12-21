import { useRef, useState } from 'react';
import { DEFAULT_SCENE, SCENES, isSceneId, type SceneId } from './scenes';
import './playground.css';

interface SizeOption {
  key: string;
  label: string;
  width: number;
  height: number;
}

/** 四档窗口尺寸：330 是桌宠窄档，440 是默认桌宠，660/1040 看桌面宽屏下的表现 */
const SIZES: SizeOption[] = [
  { key: 'narrow', label: '330 × 700（窄）', width: 330, height: 700 },
  { key: 'pet', label: '440 × 780（桌宠）', width: 440, height: 780 },
  { key: 'mid', label: '660 × 900（中）', width: 660, height: 900 },
  { key: 'wide', label: '1040 × 820（宽）', width: 1040, height: 820 },
];

/**
 * UI 调试台外壳：左边选场景与尺寸，右边是真正的应用（放在 iframe 里）。
 *
 * 只在本机开发模式可用（`npm run dev` 跑起来后访问 `http://127.0.0.1:5273/?ui=all`）。
 * 生产构建里这个文件不会被包含：main.tsx 里用 `import.meta.env.DEV` 守卫并动态引入。
 */
export function UiPlayground(): JSX.Element {
  const params = new URLSearchParams(location.search);
  const [sceneId, setSceneId] = useState<SceneId>(() => {
    const wanted = params.get('scene');
    return isSceneId(wanted) ? wanted : DEFAULT_SCENE;
  });
  const [sizeKey, setSizeKey] = useState<string>(() => {
    const wanted = params.get('size');
    return SIZES.some((size) => size.key === wanted) ? (wanted as string) : 'pet';
  });
  const frameRef = useRef<HTMLIFrameElement>(null);

  const scene = SCENES.find((item) => item.id === sceneId) ?? SCENES[0]!;
  const size = SIZES.find((item) => item.key === sizeKey) ?? SIZES[1]!;
  const embedUrl = `${location.pathname}?ui=embed&scene=${sceneId}`;

  const pickScene = (id: SceneId): void => {
    setSceneId(id);
    // 不重载 iframe：让它自己换场景，省一次白屏，也顺便验证"换场景不残留"
    frameRef.current?.contentWindow?.postMessage({ type: 'secretaryship:scene', scene: id }, '*');
  };

  const reload = (): void => {
    const frame = frameRef.current;
    if (frame) frame.src = `${embedUrl}&t=${Date.now()}`;
  };

  return (
    <div className="pg">
      <aside className="pg__side">
        <header className="pg__head">
          <h1>UI 调试台</h1>
          <p className="pg__muted">
            仅开发模式可用（<code>npm run dev</code> → <code>/?ui=all</code>）。场景是纯前端假状态，
            不连后端、不写任何文件。
          </p>
        </header>

        <section className="pg__group">
          <h2>场景</h2>
          <div className="pg__list">
            {SCENES.map((item, index) => (
              <button
                key={item.id}
                type="button"
                className={`pg__item${item.id === sceneId ? ' is-active' : ''}`}
                onClick={() => pickScene(item.id)}
              >
                <span className="pg__item-index">{String(index + 1).padStart(2, '0')}</span>
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </section>

        <section className="pg__group">
          <h2>窗口尺寸</h2>
          <div className="pg__list">
            {SIZES.map((item) => (
              <button
                key={item.key}
                type="button"
                className={`pg__item${item.key === sizeKey ? ' is-active' : ''}`}
                onClick={() => setSizeKey(item.key)}
              >
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </section>

        <section className="pg__group">
          <h2>操作</h2>
          <div className="pg__row">
            <button type="button" className="pg__btn" onClick={reload}>
              重载预览
            </button>
            <button
              type="button"
              className="pg__btn"
              onClick={() => {
                setSceneId(DEFAULT_SCENE);
                frameRef.current?.contentWindow?.postMessage(
                  { type: 'secretaryship:scene', scene: DEFAULT_SCENE },
                  '*',
                );
              }}
            >
              回到默认场景
            </button>
          </div>
          <p className="pg__muted pg__muted--small">
            改组件后再点「重载预览」即可看到新代码（Vite 热更新通常已经自动刷新过了）。
          </p>
        </section>
      </aside>

      <main className="pg__main">
        <div className="pg__frame-wrap">
          <iframe
            ref={frameRef}
            className="pg__frame"
            title={`场景预览：${scene.label}`}
            src={embedUrl}
            width={size.width}
            height={size.height}
          />
        </div>
        <div className="pg__info">
          <strong>{scene.label}</strong>
          <span>{scene.hint}</span>
        </div>
      </main>
    </div>
  );
}
