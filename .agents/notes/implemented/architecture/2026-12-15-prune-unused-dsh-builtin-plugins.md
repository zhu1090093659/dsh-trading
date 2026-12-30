# Agent Note: 裁减 DSH 本体不适合交易终端的内置插件与官方组合包

Status: implemented

## Problem

`@deepseek-ai/dsh@0.4.1-alpha.1`（最初在 `0.3.0-rc.1` 建立，2026-12-30 随 `0.4.1-alpha.1` 校准并恢复官方 MCP 连接器与 IM 机器人通道）作为通用编码/办公 Agent 宿主，随 `dsh-base`、`dsh-web-app` 与 `@deepseek-ai/dsh-official-bundles` 带来两类不适合 `dsh-trading` 的内置插件，以及需在插件管理页隐藏并保护的系统核心组合包：

1. **默认随 `dsh-base` / `dsh-web-app` 启动但被裁减的 56 条插件行（14 条 base + 42 条 web）**：包括已被自建替代的官方定时调度（`schedule` / `ui-schedule`）、往系统提示词注入宿主仓库与开发指引的 `harness-dev-context`、官方编码/通用预设（`preset-standard` / `chat` / `ptc` / `minimal`）、引导模型自造页面或推销办公连接器的动作卡套件（`action-cards` / `creation-recommendations` / `plugin-recommendations` 及其前端半）、`entry-customization`、遗留动态 Cordis 运行器（`cordis-host-runner` / `cordis-client-runner` / `ui-cordis`）、编码 IDE / Git / 终端 / 官网闲聊导入 / Electron 专属桥接（`ui-brand-official`、`deepseek-chat-import`、`terminal-controller` / `ui-sidebar-terminal`、`shared-texture`、`open-in-app` / `ui-open-in-app`、`workspace-changes` / `ui-deliverables` / `deliverable-file-references`、`desktop-product-telemetry` / `product-analytics` / `ui-sidebar-browser`）、交易预设未挂载的官方子系统（`agent-team` / `goal` / `plan-mode` / `user-questions` 及其 UI）、自动代码审查模型声明行 `auxiliary-model-auto-review` 与默认 CUA 行 `ui-cua` / `cua-runtime`（保留 `dsh-web-app` 与桌面单槽 `computer-use-cua-driver-native` 不冲突）、官方遥测/反馈/日志回传与局域网扫码配对。`ptc-runtime`（`@deepseek-ai/dsh-ptc-runtime-node`）保留供 `dsh-trading-tool-batch` 消费；`cli-account`、`upstream-skills`（base）与 `mcp-account`、`ui-connector-account`（gui）已恢复以支撑官方办公连接器与自定义 OAuth MCP 服务器。
2. **随 `@deepseek-ai/dsh` 附带并在「插件管理」页暴露的 14 个官方可选/按需组合包**：包括强依赖官方 Electron 共享纹理而在 `mygo` 壳不可用的 `dsh-office-frame-forwarding-bundle`、与保守风控纪律冲突的 `dsh-experimental-auto-review` 和重启自动发回合的 `dsh-session-auto-resume`，以及 9 个纯研发/Git/办公/市场/调试向可选包与 2 个外部编码子代理（`claude-code` / `codex`）。`@deepseek-ai/dsh-client-ui-connectors`、7 个官方办公连接器（`feishu` / `wecom` / `dingtalk` / `tencent-meeting` / `notion` / `tencent-docs` / `linear`）与独立官方包 `@deepseek-ai/dsh-im-bundle`（随 GUI profile 及桌面种子分发）不再被裁减。

## Decision

1. **按平面分层静态禁用第一类 56 条内置行并挂载连接器界面**：
   - `packages/base/cordis.patch.yml` 以同 id `disabled: true` 关闭 14 条属于 `@deepseek-ai/dsh-base` 的内置行（Web 与 headless/bot 宿主均存在，零告警；保留 `ptc-runtime` 供 `dsh-trading-tool-batch` 消费，保留 `cli-account` / `upstream-skills` 供官方办公连接器消费）。
   - `packages/gui/cordis.patch.yml` 以同 id `disabled: true` 关闭 42 条仅属于 `@deepseek-ai/dsh-web-app` 的内置行（保留 `mcp-account` / `ui-connector-account`），并沿用官方行 id `client-ui-connectors` 插入 `@deepseek-ai/dsh-client-ui-connectors`（`disabled: !!js "!ctx.get('profileContext')"`），从宿主安装树解析（同 `skill-office`）。
   - `scripts/patch-id-gate.mjs` 的 R3 规则放行 `gui` 平面覆盖上游非 `dsh-trading-*` 行（市场 bundle 仍严格 insert-only，`gui` 仍禁止覆盖任何 `dsh-trading-*` 契约行），全部 56 条禁用覆盖与 `agent-preset-registry`、`workspace-controller` 共 58 处覆盖登记在 `scripts/patch-id-freeze.json` 的 `overrides` 中。
2. **在宿主 `pluginManager` 边界统一过滤与保护官方/系统组合包**：
   - `@dshtrading/base/builtin-policy`（行 id `dsh-trading-builtin-policy`，插入 `packages/base/cordis.patch.yml`）软注入 `pluginManager`（无 `profileContext` 时静默待机），在卸载或重载时完整恢复原方法描述符。
   - 包装 `listBundles`（恒过滤 14 个被裁官方包；仅在未显式传 `options.names` 的全量枚举中隐藏 11 个 `HIDDEN_SYSTEM_BUNDLES`，即 10 个核心 `@dshtrading/*` 组合包 + `@deepseek-ai/dsh-client-ui-connectors`，保留显式 `names` 查询与未来可选 `@dshtrading/*` 扩展包可见性）、`readBundleDetail`（对被裁官方包报 `plugin-manager/unknown-bundle`）、`setBundleEnabled`（拒绝启用被裁官方包并拒绝禁用 10 个 `PROTECTED_SYSTEM_BUNDLES`，返回 `code: 'management-required'`；保留 `enabled: true` 修复与被裁包 `enabled: false` 清理）、`removeBundle`（拒绝卸载 10 个核心 `@dshtrading/*` 组合包，返回 `code: 'management-required'`）、`inspect` 与 `installBundle`（按 spec 包名、本地路径与 `inspect` 结果双重拦截被裁官方包）。
   - 保留 6 个通用研究可用官方可选包（`session-search`、`session-titles`、`cot-translation`、`voice-input`、`read-aloud`、`timeline`）、`@deepseek-ai/dsh-client-ui-connectors` 与 7 个官方办公连接器，以及随 `desktop/scripts/build-runtime.mjs` 独立分发的 `@deepseek-ai/dsh-im-bundle@0.4.1-alpha.1`（不放入 `base` / `bot-api` 以维持无 GUI 的 bot 安装闭包）。
3. **桌面端载荷同步物理裁剪**：
   - `desktop/scripts/prune-mygo-payload.mjs` 维护 `UNUSED_DSH_BUILTIN_PACKAGES` 清单（81 个经静态导入核查零活引用者的被裁 `@deepseek-ai/*` 包；已移出恢复的 `dsh-cli-account`、`dsh-upstream-skills`、`dsh-mcp-account`、`dsh-client-ui-connector-account`、`dsh-client-ui-connectors` 5 个包），在打包阶段从 `host/node_modules` 物理移除，不打入桌面安装包。

## Alternatives considered

- **在 `packages/base/cordis.patch.yml` 里一次性禁用全部 61 条**：会在 `trading-dev` / `trading-bot` 等无 `dsh-web-app` 的 headless profile 每次启动打印 44 条 Loader 未命中告警，否决。
- **一并关闭 `ptc-runtime`**：2026-12-15 实测 `ui-functional-check` H3 触发全部 7 个交易预设加载失败（`dsh-trading-tool-batch: waiting for ptcRuntime`），故保留 `ptc-runtime` 仅禁用其上的 `workflow-ptc` / `tool-workflow` / `ui-workflow-run` / `preset-ptc`。
- **仅靠前端 CSS 隐藏插件管理页里的官方组合包卡片**：空分组标题与「更多」按钮状态失真、直接调用 RPC 或「添加插件」仍可启用/安装，且无法覆盖 `@` 引用与详情接口，否决。
- **直接修改 `@deepseek-ai/dsh` 宿主源码或强删被静态引用的 `dsh-device-hub`**：违反「宿主本体只读」契约且会导致 `dsh-host-authentication-token` 启动 `ERR_MODULE_NOT_FOUND`，否决。

## Consequences

- `trading-web` 与桌面端不再启动 56 条无关 DSH 内置插件，插件管理页隐藏 11 个系统核心/内嵌界面组合包并保护 10 个核心 `@dshtrading/*` 包不被误禁用或卸载，不再暴露 14 个被裁官方组合包；同时开箱提供「连接器」（自定义 MCP 服务器添加/导入 + 7 个官方办公连接器）与官方「IM 机器人」（飞书/Lark 与 QQ 机器人，会话仍经过 `dsh-trading-base-gate` 审批闸门）。
- `desktop/scripts/prune-mygo-payload.mjs` 在平台裁剪之外同步从桌面安装包移除 81 个无关内置包（5 个连接器/账号包完整保留）。
- 升级 DSH cohort 时需复核 `packages/base/src/builtin-policy.ts`、`desktop/scripts/build-runtime.mjs` 的 `REGISTRY_DEPENDENCIES` / `PROFILE_MIN_RELEASE_AGE_EXCLUDE` 与 `desktop/scripts/prune-mygo-payload.mjs` 的清单及静态导入边界。
