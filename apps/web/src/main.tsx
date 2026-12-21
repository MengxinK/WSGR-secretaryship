import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';
import { loadPersonas, ws } from './ws';

const container = document.getElementById('root');
if (!container) throw new Error('缺少 #root 容器');

const params = new URLSearchParams(location.search);

// Electron 桌宠模式：窗口透明，网页背景必须让位给桌面
if (params.has('pet')) {
  document.body.classList.add('is-pet');
}

/*
 * UI 调试台（只在开发模式存在）：
 *   ?ui=all    → 外壳：左边选场景/尺寸，右边 iframe 里跑真应用
 *   ?ui=embed  → 预览区：整页只有 <App/>，供上面那个 iframe 用
 *
 * 两个都走动态 import + `import.meta.env.DEV` 守卫，生产构建时这段会被整块裁掉，
 * 调试台不会进 dist。
 */
const uiMode = import.meta.env.DEV ? params.get('ui') : null;
const root = createRoot(container);

if (uiMode === 'all') {
  void import('./playground/UiPlayground').then(({ UiPlayground }) => {
    root.render(
      <React.StrictMode>
        <UiPlayground />
      </React.StrictMode>,
    );
  });
} else if (uiMode === 'embed') {
  void import('./playground/PlaygroundEmbed').then(({ PlaygroundEmbed }) => {
    root.render(
      <React.StrictMode>
        <PlaygroundEmbed />
      </React.StrictMode>,
    );
  });
  /*
   * 只取人格清单（立绘 URL 要用）；**不连 WebSocket** ——
   * 真实事件会覆盖调试台摆好的状态，那样看到的就不是场景本身了。
   * 后端没起也没关系：立绘会退回"缺图占位"，这本身也是一个要看的状态。
   */
  void loadPersonas();
} else {
  root.render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
  ws.connect();
  void loadPersonas();
}
