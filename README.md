# t3-thought-translate

English | [简体中文](./README.zh-CN.md)

**In-place multi-language translator for [T3 Code](https://github.com/pingdotgg/t3code) reasoning & thinking traces (Thought / Reasoning blocks).**

Translate model thinking traces from **any source language into your preferred target language** (`English`, `简体中文`, `繁體中文`, `日本語`, `한국어`, `Español`, `Français`, `Deutsch`, `Русский`, `Português`, or any custom language). Built with **zero third-party dependencies**, working both as a **T3 Code Desktop patch** (with a loopback CORS-free relay proxy and auto-repatch launcher) and as a **Tampermonkey browser userscript**, plus a **built-in OpenAI API usage & cost tracker**.

## Preview

### Bilingual In-Place Translation (Real T3 Code UI · React-Safe)

![Bilingual Thought Translation in T3 Code](./docs/demo-bilingual.png)

### Settings Modal & Built-in OpenAI Usage / Cost Tracker (`Alt + Shift + T`)

<p align="center">
  <img src="./docs/demo-settings-en.png" alt="Settings Modal and Built-in OpenAI Cost Tracker (English UI)" width="480" />
</p>

## Key Features

- **Any Language → Target Language**: Supports 10 built-in target languages plus custom language input. Includes zero-cost local language detection (CJK/Cyrillic script ratios + Latin stopword heuristics) so thoughts already in your target language are automatically skipped without wasting API tokens.
- **Independent Bilingual UI (Auto / 中文 / English)**: Switch the settings dialog, inline hover controls (`Tr / Orig / Retry / Settings` ↔ `译 / 原文 / 重译 / 设置`), and error diagnostics between `Auto` (follows OS/browser locale), `中文`, and `English` independently from your translation target language.
- **Zero React DOM Mutation**: Never edits or removes React-managed nodes. Translations are injected as sibling DOM nodes and toggled via CSS `:has()`, so original reasoning text automatically stays safe and recoverable.
- **Incremental Streaming Translation & Local LRU Cache**: Translates thought blocks segment-by-segment as the model streams, diffs blocks to avoid flicker, preserves native syntax-highlighted code blocks, and caches translations per target language in `localStorage` (~1.5 MB LRU cap).
- **Replace & Bilingual Modes**: Switch seamlessly between replacing original reasoning inline or viewing bilingual blocks side-by-side. Collapsed reasoning rows and live status lines also map to translated titles automatically.
- **Loopback CORS-Free Relay Proxy**: T3 Code Desktop strips `Origin` headers on renderer requests, causing direct calls to OpenAI to fail CORS checks. The bundled `t3-thought-cn-proxy.mjs` hooks the local T3 Code backend at `/__t3cn/chat`, respects `HTTPS_PROXY` / `ALL_PROXY` / `HTTP_PROXY` / `NO_PROXY` and Windows system proxy (HTTP & SOCKS5), and enforces strict loopback security checks.
- **Built-in OpenAI Usage & Cost Tracker**: Press `Alt + Shift + T` to view **Today / Month / Total** request counts, input / prompt-cache / output tokens, and estimated USD spend per model using OpenAI standard rates—no Admin API key required, with automatic fallback if a compatible relay rejects `stream_options.include_usage`.
- **Pure Node.js Safe `server.asar` Patcher & Smart Launcher**: No external `asar` CLI required. Automatically backs up the original `server.asar`, checks the Electron ASAR integrity fuse, verifies full SHA-256 read-back integrity before atomic rename, and includes a Windows launcher (`<10ms` overhead) that auto-repatches after T3 Code updates.

## File Layout

> Note: Internal filenames (`t3-thought-cn.js`, `t3-thought-cn-proxy.mjs`) and `localStorage` prefix (`t3cn:*`) are preserved for 100% backwards-compatible upgrades from earlier versions.

| File | Description |
| :--- | :--- |
| `t3-thought-cn.js` | Frontend core script (also a standalone Tampermonkey userscript) |
| `t3-thought-cn-proxy.mjs` | Local CORS-free relay module injected into T3 Code's backend server |
| `patch-t3-nightly.cjs` | Pure Node.js (22+) `server.asar` `install` / `restore` / `status` tool |
| `launch-t3-thought-cn.cjs` | Windows zero-background smart launcher (detects updates & auto-repatches) |
| `Launch-T3-ThoughtCN.vbs` | Windowless VBS wrapper for creating a Windows Desktop/Start Menu shortcut |
| `Install-ThoughtCN.cmd` | One-click Windows installer |
| `Restore-ThoughtCN.cmd` | One-click Windows uninstaller / restore tool |

## Installation

### Option 1: T3 Code Desktop App (Recommended, CORS-Free)

Prerequisites: **Node.js 22+** and T3 Code completely closed (including the system tray icon).

#### Windows Quick Install
1. Download and extract the latest release archive from [Releases](https://github.com/Xie-free/t3-thought-translate/releases) (or clone this repo) to a local folder such as `D:\Tools\t3-thought-translate`.
2. Double-click `Install-ThoughtCN.cmd`, or run in a terminal:
   ```bash
   node patch-t3-nightly.cjs install
   ```
   If T3 Code is installed in a custom directory, pass the path explicitly:
   ```bash
   node patch-t3-nightly.cjs install "D:\Apps\t3code"
   ```
3. Launch T3 Code, press `Alt + Shift + T` (or right-click any `Tr` / `译` button), select your **Target language**, enter your OpenAI-compatible API Key / Base URL / Model, and click **Test** (测试连接).

#### Status & Clean Restore
```bash
node patch-t3-nightly.cjs status
node patch-t3-nightly.cjs restore
```
(On Windows, you can also double-click `Restore-ThoughtCN.cmd` to restore the exact original `server.asar` backup.)

#### Optional: Auto-Repatch Launcher After Updates (Windows)
T3 Code replaces `server.asar` whenever it auto-updates. Create a Desktop or Start Menu shortcut pointing to `Launch-T3-ThoughtCN.vbs` (requires `node` in `PATH`):
- You can set the shortcut icon directly from your local `T3 Code (Nightly).exe` via **Properties → Change Icon**.
- When already patched, startup checks finish in `~5ms` and launch T3 Code immediately; after an update, it automatically re-patches (or prompts to close, re-patch, and relaunch if already running).

#### macOS / Linux Manual Patch
Pass the directory containing `server.asar` directly (process detection is currently Windows-only, so make sure T3 Code is closed first):
```bash
node patch-t3-nightly.cjs install "/Applications/T3 Code.app/Contents/Resources"
```

### Option 2: Browser Userscript (Tampermonkey)

If you use T3 Code in a browser (or on a build with Electron ASAR integrity validation enabled):
1. Install [Tampermonkey](https://www.tampermonkey.net/).
2. Create a new userscript and paste the entire contents of `t3-thought-cn.js`.
3. Default `@match` rules cover `http://localhost:3773/*`, `http://127.0.0.1:3773/*`, and `https://app.t3.codes/*` (add extra `@match` entries if you host T3 Code elsewhere).
4. Note: Direct browser mode requires your configured API endpoint to allow CORS.

## Shortcuts, Settings & Cost Tracking

- **`Alt + Shift + T`**: Open / close the translation settings dialog (right-clicking any `Tr` / `译` button also opens it).
- **Target Language**: Auto-detected from browser/OS locale on fresh installs; existing users default to `简体中文`. Switch to any preset or choose **Custom** to enter any language.
- **Any OpenAI-Compatible Endpoint**: Defaults to `https://api.openai.com/v1` with `gpt-6-luna`; works with OpenAI, custom relays, DeepSeek, OpenRouter, or local Ollama (`/v1/chat/completions`).
- **Built-in OpenAI Cost Estimation**: Automatically tracks token usage (`stream_options.include_usage`) for OpenAI endpoints and built-in OpenAI models (`gpt-6-luna`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6.3-astra`, `gpt-5*`, `gpt-4.1*`, `gpt-4o*`, `o3*`, `o4-mini`, etc.), factoring in Prompt Caching discounts. All stats stay in local `localStorage`; click **Billing ↗** inside the panel to open `https://platform.openai.com/usage`.
- **Custom Glossary / Instructions**: Use the **Advanced** section to specify domain terminology or style preferences.

## Privacy & Security

- **Local-Only Credentials**: Your API Key is stored solely in local `localStorage` and sent only to the Base URL you configure.
- **Hardened Loopback Proxy**: `t3-thought-cn-proxy.mjs` only handles `/__t3cn/chat`, strictly validating loopback peer address, `Host`, `Origin` allowlist, custom header `x-t3cn-proxy: 1`, 2 MB payload cap, and `/chat/completions` target path to block cross-site abuse and DNS rebinding.
- **No `innerHTML`**: Translated Markdown is parsed and mounted exclusively via DOM APIs to prevent XSS.

## Disclaimer

This is an unofficial community enhancement for T3 Code and is not affiliated with the T3 Code team. Desktop mode modifies your local `server.asar` (an automatic backup is created first and can be restored cleanly at any time via `restore`). Use at your own discretion.

## License

[MIT](./LICENSE)
