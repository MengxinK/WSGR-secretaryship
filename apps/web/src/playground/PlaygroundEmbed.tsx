import { useEffect, useState } from 'react';
import App from '../App';
import { DEFAULT_SCENE, SCENES, isSceneId, type SceneId } from './scenes';

/**
 * 调试台的「预览区」：整页只渲染真正的 <App/>，没有调试台的侧栏。
 *
 * 为什么单独一个页面、而不是把 <App/> 塞进外层页面的一个 div 里：
 * 立绘、抽屉、审批卡都依赖 vh/vw 或 position: fixed —— 只有放进真实的视口
 * （这里是 iframe 的视口）才会按桌宠窗口的大小正确排版。塞进 div 里会量到外层
 * 浏览器窗口的尺寸，竖屏桌宠会变成横屏布局，验收结论就不可信了。
 */
export function PlaygroundEmbed(): JSX.Element {
  const [sceneId, setSceneId] = useState<SceneId>(() => {
    const wanted = new URLSearchParams(location.search).get('scene');
    return isSceneId(wanted) ? wanted : DEFAULT_SCENE;
  });

  // 摆状态：放在 effect 里而不是 render 里，避免每次渲染都重写 store
  useEffect(() => {
    SCENES.find((scene) => scene.id === sceneId)?.apply();
  }, [sceneId]);

  // 外层调试台切换场景时不重载 iframe，只发一条消息，这里接住
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      const data = event.data as { type?: string; scene?: string } | null;
      if (data?.type === 'secretaryship:scene' && isSceneId(data.scene ?? null)) {
        setSceneId(data.scene as SceneId);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // 换场景时把对话滚回顶部，否则上一个场景的滚动位置会留着
  useEffect(() => {
    document.getElementById('message-scroll')?.scrollTo({ top: 0 });
  }, [sceneId]);

  return <App />;
}
