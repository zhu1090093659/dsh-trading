# Agent Note: 裁减 DSH 本体不适合交易终端的内置插件与官方组合包

Status: implemented

## Problem

`@deepseek-ai/dsh@0.4.0-rc.1`（最初在 `0.3.0-rc.1` 建立，2026-12-28 随 `0.4.0-rc.1` cohort 同步校准）作为通用编码/办公 Agent 宿主，随 `dsh-base`、`dsh-web-app` 与 `@deepseek-ai/dsh-official-bundles` 带来两类不适合 `dsh-trading` 的内置插件：

1. **默认随 `dsh-base` / `dsh-web-app` 启动的 61 条插件行（16 条 base + 45 条 web）**：包括已被自建替代的官方定时调度（`schedule` / `ui-schedule`）、往系统提示词注入宿主仓库与开发指引的 `harness-dev-context`、5 个官方编码/通用预设（`preset-standard` / `chat` / `ptc` / `minimal` / `cordis`）、引导模型自造页面或推销办公连接器的动作卡套件（`action-cards` / `creation-recommendations` / `plugin-recommendations` 及其前端半）、`entry-customization`、遗留动态 Cordis 运行器（`cordis-host-runner` / `cordis-client-runner` / `ui-cordis`）、编码 IDE / Git / 终端 / 官网闲聊导入 / Electron 专属桥接（`ui-brand-official`、`deepseek-chat-import`、`terminal-controller` / `ui-sidebar-terminal`、`shared-texture`、`open-in-app` / `ui-open-in-app`、`workspace-changes` / `ui-deliverables` / `deliverable-file-references`、`desktop-product-telemetry` / `product-analytics` / `ui-sidebar-browser`）、交易预设未挂载的官方子系统（`agent-team` / `goal` / `plan-mode` / `user-questions` 及其 UI）、0.4.0 新增的自动代码审查模型声明行 `auxiliary-model-auto-review` 与默认 CUA 行 `ui-cua` / `cua-runtime`（保留 `dsh-web-app` 与桌面单槽 `computer-use-cua-driver-native` 不冲突）、官方遥测/反馈/日志回传、局域网扫码配对与官方连接器账号桩。注：0.4.0-rc.1 已移除上游 `workflow-ptc` / `tool-workflow` / `ui-workflow-run`；`ptc-runtime`（`@deepseek-ai/dsh-ptc-runtime-node`）本身不暴露工具或 UI，为 7 个交易预设挂载的 `dsh-trading-tool-batch`（`trading_batch`）提供 `ctx.ptcRuntime` 执行环境，因此保留。
2. **随 `@deepseek-ai/dsh` 附带并在「插件管理」页暴露的 22 个官方可选/按需/连接器组合包**：包括强依赖官方 Electron 共享纹理而在 `mygo` 壳不可用的 `dsh-office-frame-forwarding-bundle`、与保守风控纪律冲突的 `dsh-experimental-auto-review` 和重启自动发回合的 `dsh-session-auto-resume`，以及 10 个纯研发/Git/办公/市场/调试向可选包（0.4.0-rc.1 已退役 `dsh-cua-bundle` 与 `dsh-experimental-ralph-bundle`）、2 个外部编码子代理（`claude-code` / `codex`）和 7 个企业办公官方连接器。

## Decision

1. **按平面分层静态禁用第一类 61 条内置行**：
   - `packages/base/cordis.patch.yml` 以同 id `disabled: true` 关闭 16 条属于 `@deepseek-ai/dsh-base` 的内置行（Web 与 headless/bot 宿主均存在，零告警；保留 `ptc-runtime` 供 `dsh-trading-tool-batch` 消费；0.4.0 移除已删 `workflow-ptc` / `tool-workflow` 并新增 `auxiliary-model-auto-review`）。
   - `packages/gui/cordis.patch.yml` 以同 id `disabled: true` 关闭 45 条仅属于 `@deepseek-ai/dsh-web-app` 的内置行（仅随 GUI profile 挂载，避免 headless/bot 启动输出未命中告警；0.4.0 移除已删 `ui-workflow-run` 并新增 `ui-cua` / `cua-runtime` 以保护桌面单槽 CUA 驱动）。
   - `scripts/patch-id-gate.mjs` 的 R3 规则放行 `gui` 平面覆盖上游非 `dsh-trading-*` 行（市场 bundle 仍严格 insert-only，`gui` 仍禁止覆盖任何 `dsh-trading-*` 契约行），全部 61 条禁用覆盖与 `agent-preset-registry` 共 62 条覆盖登记在 `scripts/patch-id-freeze.json` 的 `overrides` 中。
2. **在宿主 `pluginManager` 边界统一过滤与拦截第二类 22 个官方组合包**：
   - 新增 `@dshtrading/base/builtin-policy`（行 id `dsh-trading-builtin-policy`，插入 `packages/base/cordis.patch.yml`），软注入 `pluginManager`（无 `profileContext` 时静默待机），在卸载或重载时完整恢复原方法描述符。
   - 包装 `listBundles`（过滤 22 个被裁包，使插件页主列表、更多列表、`openBundle` 与 `@` 插件引用同步不可见）、`readBundleDetail`（报结构化 `plugin-manager/unknown-bundle`）、`setBundleEnabled`（拒绝启用被裁包，保留 `enabled: false` 用于清理旧 profile）、`inspect` 与 `installBundle`（按 spec 包名、本地路径与 `inspect` 结果双重拦截）。
   - 保留 6 个对交易研究可用的官方可选包（`session-search`、`session-titles`、`cot-translation`、`voice-input`、`read-aloud`、`timeline`）以及全部 `@dshtrading/*` 组合包。
3. **桌面端载荷同步物理裁剪**：
   - `desktop/scripts/prune-mygo-payload.mjs` 新增默认规则 `unused-dsh-builtins` 与 `UNUSED_DSH_BUILTIN_PACKAGES` 清单（85 个经静态导入核查零活引用者的被裁 `@deepseek-ai/*` 包，保留被活跃包静态引用的 `dsh-device-hub` / `dsh-schedule` / `dsh-user-questions`、`dsh-trading-tool-batch` 依赖的 `dsh-ptc-runtime-node` 与桌面 CUA 依赖的 `dsh-computer-use`；0.4.0 同步剔除上游已删 6 包并补入 `dsh-client-ui-worktree`），在打包阶段从 `host/node_modules` 物理移除，不打入桌面安装包。

## Alternatives considered

- **在 `packages/base/cordis.patch.yml` 里一次性禁用全部 61 条**：会在 `trading-dev` / `trading-bot` 等无 `dsh-web-app` 的 headless profile 每次启动打印 44 条 Loader 未命中告警，否决。
- **一并关闭 `ptc-runtime`**：2026-12-15 实测 `ui-functional-check` H3 触发全部 7 个交易预设加载失败（`dsh-trading-tool-batch: waiting for ptcRuntime`），故保留 `ptc-runtime` 仅禁用其上的 `workflow-ptc` / `tool-workflow` / `ui-workflow-run` / `preset-ptc`。
- **仅靠前端 CSS 隐藏插件管理页里的官方组合包卡片**：空分组标题与「更多」按钮状态失真、直接调用 RPC 或「添加插件」仍可启用/安装，且无法覆盖 `@` 引用与详情接口，否决。
- **直接修改 `@deepseek-ai/dsh` 宿主源码或强删被静态引用的 `dsh-device-hub`**：违反「宿主本体只读」契约且会导致 `dsh-host-authentication-token` 启动 `ERR_MODULE_NOT_FOUND`，否决。

## Consequences

- `trading-web` 与桌面端不再启动 61 条无关 DSH 内置插件，系统提示词与技能目录零 `harness-dev-context` / `personalized-pages` / `official-plugins` / `auxiliary-model-auto-review` 污染，预设名册仅保留 7 个交易角色且零加载失败，插件管理页不再暴露 22 个被裁官方组合包且拒绝经由 UI/RPC 重新启用或安装。
- `desktop/scripts/prune-mygo-payload.mjs` 在平台裁剪之外同步从桌面安装包移除 85 个无关内置包（连同 macOS/Windows 上的 `dsh-cua-macos` / `dsh-cua-windows` 一并移除）。
- 升级 DSH cohort 时需复核 `packages/base/src/builtin-policy.ts` 与 `desktop/scripts/prune-mygo-payload.mjs` 的清单及静态导入边界。
