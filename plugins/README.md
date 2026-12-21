# 插件目录

主程序**只在桌宠版**启动时扫描这个目录；网页版和手机浏览器看不到插件，也不会加载。

## 目录结构

```
plugins/
  <插件 id>/
    plugin.json     清单
    index.mjs       入口，导出 createModule()
    ui/             可选的设置页面
      index.html
```

文件夹名必须和 `plugin.json` 里的 `id` 一致。以 `.` 或 `_` 开头的文件夹会被跳过。

## plugin.json

```json
{
  "id": "hello",
  "name": "示例助手",
  "version": "0.1.0",
  "apiVersion": 1,
  "entry": "index.mjs",
  "ui": "ui/index.html"
}
```

| 字段 | 说明 |
|---|---|
| `id` | 唯一标识，只能用小写字母、数字、点、下划线、短横线 |
| `name` | 设置页里显示的名字 |
| `version` | 插件自己的版本，和接口版本无关 |
| `apiVersion` | 接口版本，当前只支持 `1` |
| `entry` | 入口文件，省略时用 `index.mjs` |
| `ui` | 设置页路径；省略就没有设置页 |

## 入口

```js
export function createModule() {
  return {
    id: 'hello',
    displayName: '示例助手',
    status: 'ready',

    async onInit(ctx) {
      // ctx.runtime.desktop 为 true 才说明是桌宠版
    },

    async onTick(now) {
      // 每 30 秒一次
    },

    onHttp(http) {
      // 注册自己的接口，例如 http.get('/api/hello/status', ...)
    },

    async onDispose() {
      // 停掉自己启动的子进程、落盘
    },
  };
}
```

返回的对象就是主程序的 `RPModule` 接口，可以按需实现 `onInit` / `onTick` / `onEvent` /
`onHttp` / `callTool` / `tools` / `buildPromptBlock` / `onTurnComplete` / `onDispose`。

返回对象的 `id` 是**运行时模块 id**，必须和主程序及其他模块不重复；重复的模块会被忽略。
它可以与插件清单/文件夹的 `id` 不同。例如插件文件夹叫 `hello`，但 `createModule()` 返回的模块 id 用 `hello-extra`，避免和主程序或其他模块重复。

`ctx` 提供：事件总线、日志、存储、路径信息、人格列表、大模型入口、设置、主动开口、读配置。

**插件不能 import 主程序的源代码**，只能用 `ctx` 里的能力。需要新能力时先给主程序加接口。

## 设置页

`ui/` 下的文件通过 `/plugins/<id>/<文件名>` 访问，同源，可以直接 `fetch('/api/...')`。

页面可以给主窗口发两条消息：

```js
parent.postMessage({ type: 'plugin:height', height: 640 }, '*');
parent.postMessage({ type: 'plugin:toast', level: 'info', text: '已保存' }, '*');
```

加载完成后主窗口会发一次主题：

```js
window.addEventListener('message', (e) => {
  if (e.data?.type === 'host:theme') document.documentElement.dataset.theme = e.data.theme;
});
```

## 失败处理

清单损坏、接口版本不符、入口报错、`createModule()` 抛错，都只会跳过这个插件并记一条日志，
主程序照常启动。插件初始化失败也不会影响其他插件。
