# 你的秘书舰（secretaryship）

一个跑在 Windows 桌面上的角色扮演对话程序：透明置顶的桌宠窗口 + 一套可插拔的功能模块，
计划有手机APP版本（尚未开工）。

本项目是免费、非官方、非商业同人作品。公开版内置《战舰少女R》同人角色**吹雪、Z16（芙蕾德莉卡）、萤火虫、基林**，以及原创测试模板角色**雪见**（不是游戏内角色，专门用来示范人设和立绘格式）。全新安装默认显示吹雪，可在「设置 → 人格」或底栏角色名胶囊切换。

- 桌宠：透明无边框、置顶、可拖动、鼠标穿透、系统托盘
- 对话：任何 OpenAI 兼容接口（DeepSeek / OpenAI / 通义 / Kimi / 智谱 / 本地 Ollama）
- 人格：每个角色一个文件夹，人设、立绘、记忆都跟着角色走，随时切换
- 模块：立绘、天气新闻、长期记忆、远征提醒、设置、语音（接口已留，尚未实现）

GitHub 仓库：<https://github.com/MengxinK/WSGR-secretaryship>

---

## 下载即用（Windows 10 / 11 x64）

普通用户不需要克隆仓库，也不用安装 Node.js。到
[GitHub Releases](https://github.com/MengxinK/WSGR-secretaryship/releases/latest) 下载任一版本：

- **安装版** `SecretaryShip-Setup-<版本>.exe`：双击按向导安装，桌面和开始菜单会有「你的秘书舰」快捷方式。
- **免安装版** `SecretaryShip-<版本>-win-x64.zip`：把**整个文件夹**解压到可写目录（例如桌面或文档，不要只拿出 exe，也不要放进 `Program Files`），双击 `你的秘书舰.exe`。

第一次启动是离线演示模式，不填 API Key 也能体验。接大模型的方法见下文。
安装版的数据保存在安装目录，免安装版的数据保存在解压目录，都在 `data/` 和各角色自己的 `memory/` 目录里，升级或卸载前请先备份。
当前发布包未做代码签名，Windows SmartScreen 可能提示「未知发布者」。

## 配置大模型

推荐在界面里配：桌宠右上角「设置」→「大模型连接」，选服务商后会带出地址和模型名，
点「测试连接」确认通了，再「保存并应用」，立即生效不用重启。

从源码运行时，也可以直接改 `.env`（任何 OpenAI 兼容接口都行）：

```ini
LLM_PROVIDER=openai
LLM_BASE_URL=https://api.deepseek.com/v1
LLM_API_KEY=sk-xxxx
LLM_MODEL=deepseek-chat
```

Key 只写在后端 `.env` 里，前端和浏览器拿不到。`.env` 不会进入版本库。

## 桌宠常用操作

| 操作 | 方式 |
|---|---|
| 拖动窗口 | 按住人物本体、气泡空白处或输入行边框拖动 |
| 收起 / 找回 | `Ctrl+Alt+H`，或底栏「收起」，或托盘图标 |
| 鼠标穿透 | `Ctrl+Alt+P`，或底栏「穿透」按钮 |
| 切换人格 | 右键菜单，或底栏中间的角色名胶囊 |
| 设置 | 底栏齿轮 |
| 退出 | 底栏 `✕`，或托盘右键「退出」（「收起」不是退出） |

快捷键可以在设置 →「其他」里改或禁用。
桌宠日志在 `data/logs/desktop.log`；8787 被占用时会自动顺延到 8788。

## 数据与隐私

`data/` 中除随仓库分发的封印素材外，其余运行时文件与 `.env`、各角色的 `memory/` 都不会进入版本库。换一台机器时，
把 `models/<角色>/` 整个文件夹拷过去，人设、立绘和记忆就一起迁移了。

---

> 以下内容面向从源码运行、二次开发和打包发布的人；只使用安装版 / 免安装版的用户不需要看。

## 从源码运行（开发）

下载发布版的用户不需要 Node.js。只有克隆源码运行或开发时才需要：

- Windows 10 / 11
- Node.js **20 或更高**

## 跑起来（仅源码运行需要；安装版 / 免安装版跳过本节。）

```powershell
# 1) 安装依赖（会顺带下载 Electron，约 180MB）
npm install

# 2) 准备配置
copy .env.example .env

# 3a) 开发模式：前端 5273，后端 8787，改代码即时生效
npm run dev

# 3b) 正式模式：构建前端后由后端统一托管，只需访问 8787
npm run build:web
npm start

# 3c) 桌宠模式：透明置顶窗口 + 系统托盘
npm run desktop
```

不想看控制台窗口时，双击根目录的 `启动桌宠.cmd`（内部用 `launch-hidden.vbs` 隐藏启动）；
需要看启动输出时用 `启动桌宠.cmd --debug`。

**不填 API Key 也能跑**：程序会自动进入离线演示模式，界面、立绘、工具调用都能体验，只是回复是固定的。

## 目录结构

```
apps/
  server/     后端入口，把核心与模块装配起来
  web/        前端（React + Vite）
  desktop/    Electron 壳（透明窗口、托盘、快捷键）

packages/
  shared/     共享类型
  core/       主程序：会话编排、LLM 调用、存储、记忆、设置
  modules/    可插拔模块，见下
  preset/     装配层，决定启用哪些模块、按什么顺序

models/       人格（每个文件夹一个角色）
config/       运行配置（信息模块的城市与新闻源等）
data/         运行时数据（会话、日志、缓存）—— 不会提交到仓库
scripts/      素材、构建、打包与调试工具
```

### 内置模块

| 模块 | 作用 |
|---|---|
| `art` | 立绘与表情，按对话情绪切换差分 |
| `info` | 天气与新闻 |
| `memory` | 长期记忆：角色画像、日记 |
| `expedition` | 手动记录远征时间，到点三层提醒（胶囊 / 系统通知 / 角色开口） |
| `settings` | 把模型的口语参数转换成受控的设置改动 |
| `tts` | 语音输出，占位（接口已定义） |
| `voice-input` | 语音输入，占位（接口已定义） |

模块统一实现 `RPModule` 接口（`onInit` / `onTick` / `onEvent` / `callTool` / `onHttp`），
在 `packages/preset/src/index.ts` 的 `createAllModules()` 里加一行即可启用，主程序不用改。

---

## 加一个角色

1. 复制 `models/_template/` 到 `models/<id>/`，文件夹名就是角色 id（建议小写英文、数字、连字符）；
2. 在 `persona.json` 里填 `name`、`description`、`userTitle`。**不用手写 `emotions`**：把立绘放进 `art/`，文件名或子文件夹名就是表情名；
3. 按 `models/_template/persona.md` 的薄骨架写 `persona.md`。方法和微调见 [`models/人设写作说明.md`](models/人设写作说明.md)；
4. 刷新页面或重启服务，在设置 →「人格」或右键菜单「切换人格」里就能看到。

完整示例是 [`models/xuejian/persona.md`](models/xuejian/persona.md)：原创舰娘「雪见」，**不是《战舰少女R》实际存在的角色**，只用来示范人设写法。立绘数量不受限，缺图不会报错，对应按钮会置灰，模型用到时会回退到默认表情。想自定义表情 key、中文标签和节奏，或查看全部字段，见 [`models/README.md`](models/README.md)。

> 让 AI 助手帮你创建或修改角色时，让它先读 [`models/AGENTS.md`](models/AGENTS.md)。
> 仓库还附带吹雪、萤火虫、基林、Z16（芙蕾德莉卡）四套《战舰少女R》同人立绘；这些同人素材不适用 MIT 或 CC BY-NC-SA 许可，详见 [`ASSETS.md`](ASSETS.md)。雪见是本项目的原创测试模板角色，不是游戏内角色。

## 打包发布

```powershell
npm run package            # 同时生成安装版、免安装 zip 和 SHA256SUMS.txt
npm run package:installer  # 只生成 NSIS 安装版
npm run package:portable   # 只生成免安装 zip
```

产物在 `release/`：安装版为 `SecretaryShip-Setup-<版本>.exe`，免安装版为
`SecretaryShip-<版本>-win-x64.zip`（解压整个版本文件夹后运行 `你的秘书舰.exe`）。
打包脚本按公开白名单组装运行资源，包括雪见和四套官方同人角色；不会把本地 `.env`、个人记忆、开发日志或插件打进发布包。
窗口和安装包的图标来自根目录的 `图标.png`，替换后重新打包即可。
发布产物和校验值不入库，作为 GitHub Release 附件上传。

---

## 许可

- 程序源码、构建与发布脚本、通用模板、文档和项目原创 UI 资源：**MIT**，见 [`LICENSE`](LICENSE)。
- 原创测试模板角色雪见的人设与 13 张立绘：**CC BY-NC-SA 4.0**，见 [`models/xuejian/LICENSE.md`](models/xuejian/LICENSE.md)。
- 吹雪、Z16（芙蕾德莉卡）、萤火虫、基林等《战舰少女R》同人素材：**不纳入上述许可**，角色与相关权利属于原权利人，详见 [`ASSETS.md`](ASSETS.md)。
- 第三方依赖遵守各自原有许可证，见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。

## 声明

- 本项目是免费、非官方、非商业的同人作品，与上海幻萌网络科技有限公司及《战舰少女R》官方无任何关联。
- 《战舰少女R》相关的名称、角色形象与游戏素材，著作权归原权利人所有，本项目不主张任何相关权利。
- 本项目不提供游戏本体、账号或任何付费内容，也不含自动操作游戏的功能。
- 如权利人认为本项目内容侵犯其权益，请联系删除，会在收到通知后立即处理。
