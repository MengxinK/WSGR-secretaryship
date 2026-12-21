import { useEffect, useRef, useState } from 'react';
import { useAppStore } from '../store';

/**
 * 插件设置区。
 *
 * 主程序只负责扫描 plugins/ 并把清单发过来；每个插件长什么样由它自己的 ui/ 页面决定，
 * 这里只管三件事：加载、按页面报告的高度撑开、把主题和提示转发过去。
 */

interface PluginInfo {
  id: string;
  name: string;
  url: string;
}

export function PluginSettings(): JSX.Element {
  const [plugins, setPlugins] = useState<PluginInfo[] | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await fetch('/api/plugins');
        if (!res.ok) throw new Error(String(res.status));
        const data = (await res.json()) as { plugins?: PluginInfo[] };
        if (alive) setPlugins(Array.isArray(data.plugins) ? data.plugins : []);
      } catch {
        if (alive) setPlugins([]);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  if (plugins === null) return <p className="muted">读取中…</p>;
  if (plugins.length === 0) {
    return (
      <p className="muted">
        还没有插件。把插件文件夹放进程序目录的 <code>plugins/</code> 下，重启桌宠即可。
      </p>
    );
  }

  return (
    <>
      {plugins.map((plugin) => (
        <PluginFrame key={plugin.id} plugin={plugin} />
      ))}
    </>
  );
}

function PluginFrame({ plugin }: { plugin: PluginInfo }): JSX.Element {
  const ref = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(320);

  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      if (event.source !== ref.current?.contentWindow) return;
      const data = event.data as { type?: string; height?: number; level?: string; text?: string };
      if (data?.type === 'plugin:height' && typeof data.height === 'number') {
        // 插件自己报高度：夹在合理范围内，避免一条错误消息把抽屉撑爆
        setHeight(Math.max(160, Math.min(1000, Math.round(data.height))));
        return;
      }
      if (data?.type === 'plugin:toast') {
        useAppStore.getState().pushToast({
          level: data.level === 'error' ? 'alert' : 'info',
          title: plugin.name,
          body: String(data.text ?? ''),
          ttlMs: 4_000,
        });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [plugin.name]);

  const sendTheme = (): void => {
    ref.current?.contentWindow?.postMessage({ type: 'host:theme', theme: 'dark' }, '*');
  };

  return (
    <div className="plugin-frame">
      <div className="plugin-frame__head">{plugin.name}</div>
      <iframe
        ref={ref}
        src={plugin.url}
        title={plugin.name}
        style={{ height }}
        sandbox="allow-scripts allow-same-origin allow-forms"
        referrerPolicy="no-referrer"
        onLoad={sendTheme}
      />
    </div>
  );
}
