# 第三方组件声明

本项目使用或随发布包分发下列第三方开源组件。它们分别适用自身的许可证，本项目根目录的 MIT 许可和雪见的 CC BY-NC-SA 4.0 许可不适用于这些组件，也不改变其原有许可。

完整依赖版本以 [`package.json`](package.json) 和 [`package-lock.json`](package-lock.json) 为准。

## 主要直接依赖

| 组件 | 用途 | 许可证 |
|---|---|---|
| [Electron](https://www.electronjs.org/) | Windows 桌面壳、Chromium 与 Node.js 运行时 | MIT；其中 Chromium 等组件另带各自的开源许可 |
| [fastify](https://fastify.dev/) | 本地 HTTP 服务 | MIT |
| [ws](https://github.com/websockets/ws) | WebSocket 通信 | MIT |
| [React](https://react.dev/) / React DOM | Web 界面 | MIT |
| [zustand](https://zustand.docs.pmnd.rs/) | Web 状态管理 | MIT |
| [Vite](https://vite.dev/) / @vitejs/plugin-react | Web 开发与构建（开发工具） | MIT |
| [esbuild](https://esbuild.github.io/) | Electron 主进程构建（开发工具） | MIT |
| [TypeScript](https://www.typescriptlang.org/) | 类型检查与编译（开发工具） | Apache-2.0 |
| [tsx](https://tsx.is/) | TypeScript 运行器（开发/源码运行） | MIT |
| [concurrently](https://github.com/open-cli-tools/concurrently) / cross-env | 开发脚本（开发工具） | MIT |
| [electron-builder](https://www.electron.build/) | Windows 安装包与压缩包构建（开发工具） | MIT |

除上表列出的直接依赖外，`package-lock.json` 中的各传递依赖保留各自作者与许可证。发布安装包内含 Electron 及其运行时组件时，应一并保留 Electron 和 Chromium 随附的许可文件。

源码依赖可在安装后的 `node_modules/<包名>/` 中查看各自的 `LICENSE`、`LICENCE`、`COPYING` 或包清单里的 `license` 字段。本声明不会修改任何第三方许可证的条款。
