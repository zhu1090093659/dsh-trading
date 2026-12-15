# desktop — dsh-trading 桌面版

[English](README.md) | 中文

`dsh-trading` 的原生桌面壳（macOS WKWebView 与 Windows Edge WebView2），基于 `mygo`（Go + 系统 WebView）构建。安装包内置独立 Node.js 运行时（含 npm 与钉住版本的 pnpm）、`@deepseek-ai/dsh` 宿主闭包与按目标平台裁剪好的 `trading-web` profile，零编程环境的机器开箱即用。

## 功能与身份

- **应用标识**：应用名 `dsh-trading`，identifier `com.dsh-trading.desktop`，交付产物 `dsh-trading-<version>-{arm64,amd64}.dmg`（macOS）与 `dsh-trading-setup-<version>-amd64.exe`（Windows）。
- **双击即启**：缺失时自动播种 `~/.dsh-trading/profiles/trading-web`；内置或覆盖层运行时 `VERSION.json` 变化时自动重新播种托管 profile（保留用户 `cordis.patch.yml`），并将 `@deepseek-ai/*` 规范链接到当前活跃运行时；启动第 0 毫秒读取已保存代理配置与 OS 系统代理注入宿主环境；在空闲回环端口启动宿主并加载带 token URL。
- **跨宿主应用内升级**：支持从 `~/.dsh-trading/runtime/active.json` 加载用户目录运行时覆盖层（`host/` + `profile-trading/`），试启失败自动回滚回上一可用覆盖层或安装包内置运行时；安装更新的完整包后自动切换回内置运行时并回收旧覆盖层。
- **Windows 安装与卸载**：按用户装到 `%LOCALAPPDATA%\Programs\dsh-trading`，内置 VC++ 2015-2022 运行库（x64）与 WebView2 Evergreen Bootstrapper；卸载时弹窗询问是否清除 `~/.dsh-trading` 与 `dsh-trading` 应用数据（默认「否」，静默卸载 `/S` 保留数据，永不触碰 `%USERPROFILE%\.dsh`）。
- **单实例与进程回收**：二次启动聚焦现有窗口；关窗按进程组（POSIX）/ Job Object + `taskkill /T`（Windows）回收整棵宿主树（5s 宽限）；宿主意外退出按 10 分钟内最多 3 次预算自动恢复，耗尽后展示诊断错误页与日志尾部。

## 仓库布局

| 路径 | 内容 |
| --- | --- |
| `mygo/` | Go 桌面壳源码（`main.go`、`mygo.json`、`cmd/{agentctl,drill}`、`internal/{attach,automation,cohort,cookies,hostwait,instance,launch,overlay,policy,preflight,profile,proxy,recovery,renderer,shell}`、`installer/windows.nsh`） |
| `runtime/host/` | 钉定版本的 `@deepseek-ai/dsh` 宿主清单与 hoisted 多平台 pnpm 布局 |
| `runtime/profile-trading/` | profile 种子 patch 层（`cordis.patch.yml`）；清单与 vendor tarball 由 `build-runtime.mjs` 生成 |
| `src/` | 共享载荷工具（`runtime.cjs`）与宿主钩子事实源（`host-*.mjs`，与 `mygo/internal/shell/hooks/` 逐字节同步） |
| `scripts/fetch-node.mjs` | 下载并 SHA-256 校验官方 Node.js 发行版 |
| `scripts/stage-pnpm.mjs` | 将钉定版本 pnpm 装入各平台 Node 发行版 |
| `scripts/build-runtime.mjs` | 打包 workspace 包并暂存 `resources/runtime/{host,profile-trading,VERSION.json}` |
| `scripts/verify-runtime-toolchain.mjs` | 发布闸门：校验 node/npm/npx/pnpm 存在且可执行 |
| `scripts/stage-mygo-payload.mjs` | 映射目标平台 Node 到 `mygo/resources/runtime/node` 并裁剪非目标平台包 |
| `scripts/prune-mygo-payload.mjs` | 按 `os`/`cpu` 清单核对并裁剪非目标平台原生包与 `*.map` |
| `scripts/restore-mygo-dotfiles.mjs` | 补拷被 `mygo build` 跳过的点文件进 macOS `.app` 后重签 |
| `scripts/stage-mygo-dotfiles.mjs` | 生成 NSIS `RestoreDotfiles` 宏并补拷 Windows 构建目录点文件 |
| `scripts/fetch-webview2.mjs` / `fetch-redist.mjs` | 钉定并拉取 WebView2 引导程序与 VC++ x64 运行库 |
| `scripts/set-mygo-version.mjs` | CI 中按发布 tag 重写 `mygo/mygo.json` 版本号 |
| `scripts/build-mygo-mac.sh` | 打包并校验 macOS `.app` 与 `.dmg`（`darwin/arm64`、`darwin/amd64`） |
| `scripts/build-mygo-win.sh` | 打包并校验 Windows `.exe` 与 NSIS 安装器（`windows/amd64`） |

## 构建

前提：Node `^24.22.3 || >=26.13.1`、pnpm 11、与 `desktop/mygo/go.mod` 对齐的 Go，构建 Windows 安装器需 NSIS（`makensis`）与 `7z`。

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

## 配置

| 环境变量 | 默认值 | 含义 |
| --- | --- | --- |
| `DSH_HOME` | `~/.dsh-trading` | 与 `dsh-trading` CLI 共享的独立交易 home；继承到的非 `*-trading` 路径一律忽略。 |
| `DSH_DESKTOP_NO_ATTACH` | 未设置 | 跳过已有回环 GUI 移交检查，强制启动内置宿主。 |
| `MYGO_AUTOMATION` | 未设置 | 本地自动化通道 Unix socket 路径（供 `cmd/agentctl` 驱动，权限 `0600`）。 |

## 签名与首启放行

- CI 发布产物在未配置 `MYGO_SIGN_IDENTITY` / `APPLE_*` 时默认 ad-hoc 签名，Windows NSIS 默认未签名。
- macOS 首次打开未签名发布包：`xattr -cr "/Applications/dsh-trading.app" && open "/Applications/dsh-trading.app"`。
- Windows 遇 SmartScreen：更多信息 → 仍要运行。
