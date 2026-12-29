# desktop — dsh-trading 桌面版

[English](README.md) | 中文

`dsh-trading` 的原生桌面壳（macOS WKWebView 与 Windows Edge WebView2），基于 `mygo`（`v1.0.0-beta.18`，Go + 系统 WebView）构建。安装包内置独立 Node.js 运行时（含 npm 与钉住版本的 pnpm）、`@deepseek-ai/dsh` 宿主闭包与按目标平台裁剪好的 `trading-web` profile，零编程环境的机器开箱即用。

## 功能与身份

- **应用标识**：应用名 `dsh-trading`，identifier `com.dsh-trading.desktop`，交付产物 `dsh-trading-<version>-{arm64,amd64}.dmg`（macOS 13.0+）与 `dsh-trading-setup-<version>-amd64.exe`（Windows）。
- **双击即启**：缺失时自动播种 `~/.dsh-trading/profiles/trading-web`；内置或覆盖层运行时 `VERSION.json` 变化时自动重新播种托管 profile（保留用户 `cordis.patch.yml`），并将 `@deepseek-ai/*` 规范链接到当前活跃运行时；启动第 0 毫秒读取已保存代理配置、静态 OS 系统代理与 `mygo/netproxy.System` PAC/WPAD 回退注入宿主环境；经 `StateKey: "main"` 持久化窗口几何/最大化状态，持有 `mygo.Power.KeepRunning` 防止 macOS App Nap 与 Windows EcoQoS 节流行情 WebView，并为页面启用 `HighRefreshRate` 与 `BackgroundThrottling: ThrottlingOff`；在空闲回环端口启动宿主并加载带 token URL。
- **跨宿主应用内升级**：支持从 `~/.dsh-trading/runtime/active.json` 加载用户目录运行时覆盖层（`host/` + `profile-trading/`），试启失败自动回滚回上一可用覆盖层或安装包内置运行时；安装更新的完整包后自动切换回内置运行时并回收旧覆盖层。
- **Windows 安装、卸载与本地化**：基于 `mygo.json` `i18n`（`locales/{en,zh-Hans}.json`）提供简体中文与英文双语 NSIS 安装器（含本地化关闭应用提示，macOS 同步生成 `zh-Hans.lproj`/`en.lproj` 原生菜单与对话框），按用户装到 `%LOCALAPPDATA%\Programs\dsh-trading`，内置 VC++ 2015-2022 运行库（x64）与 WebView2 Evergreen Bootstrapper；运行期 WebView2 预检统一走 `mygo.WebViewAvailable()` 与后端加载检测同源；支持响应 Windows Restart Manager（`WM_ENDSESSION`/`ENDSESSION_CLOSEAPP`）优雅退出；卸载时弹窗询问是否清除 `~/.dsh-trading` 与 `dsh-trading` 应用数据（默认「否」，静默卸载 `/S` 保留数据，永不触碰 `%USERPROFILE%\.dsh`）。
- **单实例、诊断与进程回收**：采用 `mygo` 原生单实例锁（`RequestSingleInstanceLock` + `OnSecondInstance`），macOS 与 Windows 均支持二次启动聚焦现有窗口（含 Windows `AllowForeground`）并消除 `Relaunch()` 竞态；关窗按进程组（POSIX）/ Job Object + `taskkill /T`（Windows）回收整棵宿主树（5s 宽限）；宿主意外退出按 10 分钟内最多 3 次预算自动恢复，耗尽后展示诊断错误页与日志尾部；渲染进程 warn/error/未捕获异常经原生 `Page.OnConsoleMessage` 转发宿主日志，`RevealLog` 改用 `Shell.RevealItem` 并记录错误，`OnRenderProcessGone`（含 Windows WebView2 `browser-exited`）按 10 分钟内最多 3 次预算自动重载页面，耗尽后展示错误页，`Retry` 同步重置宿主与渲染恢复预算。

## 仓库布局

| 路径 | 内容 |
| --- | --- |
| `mygo/` | Go 桌面壳源码（`main.go`、`mygo.json`、`locales/`、`cmd/{agentctl,drill}`、`internal/{attach,automation,cohort,cookies,hostwait,launch,overlay,policy,preflight,profile,proxy,recovery,renderer,shell}`、`installer/windows.nsh`） |
| `runtime/host/` | 钉定版本的 `@deepseek-ai/dsh` 宿主清单与 hoisted 多平台 pnpm 布局 |
| `runtime/profile-trading/` | profile 种子 patch 层（`cordis.patch.yml`）；清单与 vendor tarball 由 `build-runtime.mjs` 生成 |
| `src/` | 共享载荷工具（`runtime.cjs`）与宿主钩子事实源（`host-*.mjs`，与 `mygo/internal/shell/hooks/` 逐字节同步） |
| `scripts/fetch-node.mjs` | 下载并 SHA-256 校验官方 Node.js 发行版 |
| `scripts/stage-pnpm.mjs` | 将钉定版本 pnpm 装入各平台 Node 发行版 |
| `scripts/build-runtime.mjs` | 打包 workspace 包并暂存 `resources/runtime/{host,profile-trading,VERSION.json}` |
| `scripts/verify-runtime-toolchain.mjs` | 发布闸门：校验 node/npm/npx/pnpm 存在且可执行 |
| `scripts/stage-mygo-payload.mjs` | 映射目标平台 Node 到 `mygo/resources/runtime/node` 并裁剪非目标平台包 |
| `scripts/prune-mygo-payload.mjs` | 按 `os`/`cpu` 清单核对并裁剪非目标平台原生包与 `*.map` |
| `scripts/restore-mygo-dotfiles.mjs` | 校验 `mygo build` 后 macOS `.app` 全树一致，并补拷被跳过的隐藏目录（`v1.0.0-beta.18` 原生打包 `.manifest.json`、`.node-version` 等嵌套点文件，拷贝 0 项时自动跳过重签与重建 DMG） |
| `scripts/stage-mygo-dotfiles.mjs` | 生成 NSIS `RestoreDotfiles` 宏并补拷 Windows 构建目录中被跳过的隐藏目录 |
| `scripts/fetch-webview2.mjs` / `fetch-redist.mjs` | 钉定并拉取 WebView2 引导程序与 VC++ x64 运行库 |
| `scripts/build-mygo-mac.sh` | 打包并校验 macOS `.app` 与 `.dmg`（`darwin/arm64`、`darwin/amd64`，支持 `--version <semver>` 透传 `mygo build -version`） |
| `scripts/build-mygo-win.sh` | 打包并校验 Windows `.exe` 与 NSIS 安装器（`windows/amd64`，支持 `--version <semver>` 透传 `mygo build -version`） |

## 构建

前提：Node `^24.22.3 || >=26.13.1`、pnpm 11、与 `desktop/mygo/go.mod` 对齐的 Go（macOS 交付要求 13.0+），构建 Windows 安装器需 NSIS（`makensis`）与 `7z`。

```sh
cd desktop
npm run prepare-runtime
node scripts/stage-mygo-payload.mjs --platform darwin-arm64
./scripts/build-mygo-mac.sh --platform darwin/arm64 --no-payload
```

Windows（`windows/amd64`）：

```sh
desktop/scripts/build-mygo-win.sh --platform windows/amd64
```

传入 `--version vX.Y.Z`（或 `X.Y.Z`）可通过 `mygo build -version` 覆盖 `desktop/mygo/mygo.json` 版本号，不在工作区原地改写跟踪文件。

## 配置

| 环境变量 | 默认值 | 含义 |
| --- | --- | --- |
| `DSH_HOME` | `~/.dsh-trading` | 与 `dsh-trading` CLI 共享的独立交易 home；继承到的非 `*-trading` 路径一律忽略。 |
| `DSH_DESKTOP_NO_ATTACH` | 未设置 | 跳过已有回环 GUI 移交检查，强制启动内置宿主。 |
| `MYGO_AUTOMATION` | 未设置 | 设置后绑定指定 Unix socket 路径（权限 `0600`，供 `cmd/agentctl` 驱动）并关闭自动发现；桌面发布包（`MYGO_INSPECTOR=1`）未设置时，`mygo` 在用户私有目录（Unix `0700`/`0600`，Windows 私有 DACL，退出即删）发布发现 socket 供 `mygo-automation list` / `open --pid` 连接。 |

## 签名与首启放行

- CI 发布产物在未配置 `MYGO_SIGN_IDENTITY` / `APPLE_*` 时默认 ad-hoc 签名，Windows NSIS 默认未签名。
- macOS 首次打开未签名发布包：`xattr -cr "/Applications/dsh-trading.app" && open "/Applications/dsh-trading.app"`。
- Windows 遇 SmartScreen：更多信息 → 仍要运行。
