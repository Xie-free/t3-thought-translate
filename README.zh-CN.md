# t3-thought-translate

[English](./README.md) | 简体中文

将 [T3 Code](https://github.com/pingdotgg/t3code) 中模型的思考过程（Thought / Reasoning）从**任意源语言原位翻译为指定目标语言**的轻量插件。

内置 **10 种常用目标语言**（简体中文、繁體中文、English、日本語、한국어、Español、Français、Deutsch、Русский、Português）并支持**自定义任意目标语言**；**零第三方依赖**，同时支持 **T3 Code 桌面端注入（含本机无 CORS 转发）** 与 **浏览器 Tampermonkey 油猴脚本**，并内置 **OpenAI 用量与估算花费统计面板**。

## 效果预览

### 双语对照原位翻译（真实 T3 Code 界面 · 不改 React 节点）

![T3 Code 双语对照思考翻译效果](./docs/demo-bilingual.png)

### 设置面板与内置 OpenAI 花费统计（`Alt + Shift + T`）

<p align="center">
  <img src="./docs/demo-settings-zh.png" alt="设置面板与 OpenAI 翻译花费统计（中文界面）" width="480" />
</p>

## 核心特性

- **任意语言 → 自定义目标语言**：支持 10 种预置目标语言及自由输入任意语言；内置零成本本地语种判断（中日韩/西里尔字符占比 + 拉丁停用词启发式检测），已是目标语言的思考自动跳过，避免白花 Token；简体中文继续保留专属精调工程师口语提示词。
- **界面语言独立可调（自动 / 中文 / English）**：设置面板、悬停按钮（`译 / 原文 / 重译 / 设置` ↔ `Tr / Orig / Retry / Settings`）与报错提示均支持中英双语，可与翻译目标语言完全解耦，自由选择跟随系统语言、强制中文或强制英文。
- **不破坏 React DOM**：从不修改或删除 React 管理的节点，译文以兄弟节点插入，通过 CSS `:has()` 控制原文显隐；译文异常时原文自动恢复可见。
- **流式增量翻译 + 按语种隔离缓存**：模型边思考边按段增量翻译，逐块比对渲染不闪烁；原生代码块高亮自动复用，译文按目标语言隔离存入本地 LRU 缓存（约 1.5 MB 上限）。
- **两种阅读模式**：支持「无缝替换原文」与「双语对照」，历史折叠行与流式状态行也会自动映射目标语言标题。
- **本机无 CORS 转发代理**：解决桌面端请求去除 `Origin` 导致直连 OpenAI 被跨域拦截的问题；自动读取环境变量代理（`HTTPS_PROXY` / `ALL_PROXY` / `HTTP_PROXY` / `NO_PROXY`）与 Windows 系统代理（支持 HTTP / SOCKS5）。
- **内置 OpenAI 用量与估算花费面板**：按 `Alt + Shift + T` 即可查看本插件发出的 OpenAI 翻译请求的 **今日 / 本月 / 累计** Token 数与美元估算花费（区分输入、Prompt Cache 缓存输入与输出单价，支持按模型查看明细，并附 OpenAI 官方账单直达入口；无需 Admin Key）。
- **纯 Node.js 安全注入与秒开启动器**：不依赖外部 `asar` 包，注入前自动备份原始 `server.asar`、检测 Electron ASAR 完整性校验开关、写入临时文件并全量 SHA-256 读回校验后原子替换；附带 Windows 智能启动器，已注入时 `<10ms` 秒开，检测到 T3 Code 自动更新后自动重新注入。

## 文件说明

> 为保证旧版本无缝升级（不丢本机 API Key、缓存、费用统计与快捷方式），内部脚本文件名 `t3-thought-cn.js` / `t3-thought-cn-proxy.mjs` 与存储前缀 `t3cn:*` 保持向下兼容。

| 文件 | 说明 |
| :--- | :--- |
| `t3-thought-cn.js` | 前端核心脚本（同时带有完整的 Tampermonkey Userscript 头部） |
| `t3-thought-cn-proxy.mjs` | 注入到 T3 Code 后端的本机同源转发模块（绕开 CORS） |
| `patch-t3-nightly.cjs` | 纯 Node.js（22+）`server.asar` 注入 / 还原 / 状态查看工具 |
| `launch-t3-thought-cn.cjs` | Windows 零后台智能启动器（自动检测版本更新并重注入） |
| `Launch-T3-ThoughtCN.vbs` | 无黑窗调用启动器的 VBS 包装脚本（适合做成桌面快捷方式） |
| `Install-ThoughtCN.cmd` | Windows 一键注入脚本 |
| `Restore-ThoughtCN.cmd` | Windows 一键还原脚本 |

## 安装方式

### 方式一：T3 Code 桌面端注入（推荐）

前置要求：**Node.js 22 或更高版本**，且已完全退出 T3 Code（含系统托盘图标）。

#### Windows 一键安装
1. 前往 [Releases](https://github.com/Xie-free/t3-thought-translate/releases) 下载最新压缩包（或克隆本仓库）解压到本地目录（例如 `D:\Tools\t3-thought-translate`）。
2. 双击运行 `Install-ThoughtCN.cmd`（或手动运行命令行）：
   ```bash
   node patch-t3-nightly.cjs install
   ```
   若 T3 Code 安装在自定义路径，可在末尾传入安装目录：
   ```bash
   node patch-t3-nightly.cjs install "D:\Apps\t3code"
   ```
3. 启动 T3 Code，按 `Alt + Shift + T`（或右键点击任意「译」按钮）打开设置面板，选择目标语言并填入你的 OpenAI 兼容 API Key、Base URL 与模型名称，点击「测试连接」验证。

#### 查看状态与一键还原
```bash
node patch-t3-nightly.cjs status
node patch-t3-nightly.cjs restore
```
（Windows 也可直接双击 `Restore-ThoughtCN.cmd` 还原为原始 `server.asar`。）

#### 可选：配置更新后自动重注入启动器（Windows）
T3 Code 自动更新后会替换 `server.asar`。你可以为 `Launch-T3-ThoughtCN.vbs` 创建桌面或开始菜单快捷方式，平时通过它打开 T3 Code：
- 快捷方式目标指向 `Launch-T3-ThoughtCN.vbs`（要求系统 `PATH` 中有 `node`）。
- 快捷方式图标可在「属性 → 更改图标」中直接选择你本机 `T3 Code (Nightly).exe` 的图标。
- 已注入时约 `5ms` 完成检查并直接拉起 T3 Code；检测到刚更新完时自动静默重新注入（若正在运行会弹窗询问是否自动关闭、注入并重开）。

#### macOS / Linux 手动注入
命令行传入包含 `server.asar` 的安装目录或 `resources` 目录即可（进程检测目前仅针对 Windows，运行前请确保已手动退出 T3 Code）：
```bash
node patch-t3-nightly.cjs install "/Applications/T3 Code.app/Contents/Resources"
```

### 方式二：浏览器 Tampermonkey 油猴脚本

如果你通过浏览器访问 T3 Code（或某版本开启了 Electron ASAR 完整性校验）：
1. 在浏览器安装 [Tampermonkey](https://www.tampermonkey.net/) 扩展。
2. 新建脚本，将 `t3-thought-cn.js` 全部内容粘贴保存。
3. 默认匹配 `http://localhost:3773/*`、`http://127.0.0.1:3773/*`、`https://app.t3.codes/*`；若使用其他地址或端口，在头部增加对应的 `@match` 规则即可。
4. 注意：浏览器直连模式需要你填写的 API 接口支持跨域（CORS）。

## 快捷键与设置

- **`Alt + Shift + T`**：打开 / 关闭翻译设置面板（右键任意「译」/ `Tr` 按钮亦可打开）。
- **目标语言**：首次安装自动跟随系统语言，已有配置的老用户默认保留 `简体中文`；可随时切换为任意预置或自定义语言。
- **支持任意 OpenAI 兼容接口**：默认 Base URL 为 `https://api.openai.com/v1`，默认模型为 `gpt-6-luna`，可自由切换为其他兼容 `/v1/chat/completions` 的服务或本地 Ollama。
- **OpenAI 翻译花费统计**：对 OpenAI 接口或内置价目表中的 OpenAI 模型（如 `gpt-6-luna`、`gpt-6.1-terra`、`gpt-6.1-sol`、`gpt-6.3-astra`、`gpt-5-mini`、`gpt-4.1-mini`、`gpt-4o-mini` 等）自动附带 `stream_options.include_usage` 统计实际返回 Token 并按官方标准单价本地估算（遇到不支持 `stream_options` 的兼容代理会自动降级回退）。所有统计数据仅存在本机 `localStorage`，真实扣费请以设置面板中的「官方账单 ↗」为准。
- **高级选项**：可补充自定义术语表或翻译风格要求，例如 `worktree 译作「工作树」`。

## 隐私与安全说明

- **凭据仅留本机**：API Key 保存在本机 `localStorage` 中，仅在发起翻译请求时发往你自己配置的 Base URL，不经过任何第三方中转服务。
- **本机代理严格限流与鉴权**：`t3-thought-cn-proxy.mjs` 仅接管 `/__t3cn/chat`，强制校验本机回环地址（loopback）、`Origin` 白名单、`Host`、自定义请求头 `x-t3cn-proxy: 1`、请求体大小上限（2 MB）及目标路径 `/chat/completions`，防止跨站与 DNS 重绑定滥用。
- **无 `innerHTML` 渲染**：译文 Markdown 解析后全部通过原生 DOM API 构造节点，避免 XSS 风险。

## 免责声明

本项目为非官方社区增强插件，与 T3 Code 官方团队无关联。桌面端注入模式会修改本地安装的 `server.asar`（修改前会自动创建原始备份，随时可 `restore` 完整恢复），请自行评估后使用。

## License

[MIT](./LICENSE)
