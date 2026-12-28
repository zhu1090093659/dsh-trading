# Agent Note: SDK cohort 升级与适配到 npm @deepseek-ai 0.4.0-rc.1

Status: implemented

Partially supersedes [2026-12-14 SDK cohort 0.3.0-rc.1](2026-12-14-sdk-upgrade-npm-0.3.0-rc.1.md) on the SDK baseline cohort pin, Cordis core family stable pin (`4.3.0` / `1.11.0` / `3.21.0` / `cordis-plugin-{group,include,loader}@1.3.0` / `cordis-plugin-timer@1.4.0`), removed `dsh-agent-loop` legacy `agentLoop.create` entry (`ctx.agents.create()`), strict top-level-`return` rejection in `dsh-ptc-runtime-node` `scoped-repl`, removed/renamed builtin rows and official bundles, and preset/UI adoption of 0.4.0 capabilities.

## Problem

官方 DSH 宿主 CLI 已发布 `@deepseek-ai/dsh@0.4.0-rc.1`（tag `dsh-v0.4.0-rc.1`；bare `0.4.0` 尚未发布，npm `latest`/`next` 与本机安装 CLI 均为 `0.4.0-rc.1`），配套 `cordis@4.3.0` / `cosmokit@1.11.0` / `schemastery@3.21.0` / `cordis-plugin-{group,include,loader}@1.3.0` / `cordis-plugin-timer@1.4.0`，并引入六项直接影响 `dsh-trading` 的变化：

1. **宿主与依赖闭包版本前移**：`@deepseek-ai/dsh-session-search` 成为新的传递依赖，`desktop/runtime/host` 新增 11 个包（含 `dsh-auxiliary-model`、`dsh-session-search`、`dsh-session-search-sqlite`、`dsh-progress-updates`、`dsh-client-ui-worktree` 等）并移除 9 个已删包（`dsh-agent-tool-presentation`、`dsh-client-ui-workflow-run`、`dsh-cua-bundle`、`dsh-experimental-ralph-bundle`、`dsh-tool-exec-host`、`dsh-tool-ralph`、`dsh-tool-workflow`、`dsh-workflow`、`dsh-workflow-ptc`）。
2. **`dsh-llm` 模块扩充路径收窄与 `agentLoop.create()` 移除**：`@deepseek-ai/dsh-llm@0.4.0-rc.1` 仅从 `@deepseek-ai/dsh-llm/types` 导出 `MessageSourceMap` 声明合并目标；`dsh-agent-loop@0.4.0-rc.1` 移除 `ctx.agentLoop.create()` 入口，统一走 `ctx.agents.create({ sessionId, agentOptions })`。
3. **`dsh-ptc-runtime-node` Strict Scoped REPL 语义变更**：`0.4.0-rc.1` 起代码段不再自动包入函数体，顶层 `return` 直接抛 `SyntaxError`；此外无 `return` 且仅输出 `console.log` 等文本片段时 `value === undefined`、`output: PtcOutput[]`。
4. **内置插件与官方组合包名录演进**：上游移除 `workflow-ptc`、`tool-workflow`、`ui-workflow-run`、`dsh-cua-bundle`、`dsh-experimental-ralph-bundle`，并在 `dsh-base` 新增 `auxiliary-model-auto-review`，在 `dsh-web-app` 新增默认加载的 `ui-cua` / `cua-runtime`（与桌面单槽原生 CUA 驱动互斥且需禁用以避免引用已裁剪的 `dsh-cua*` 与被禁用的 `user-questions`）。
5. **0.4.0 预设层与工作区搜索原生能力未被交易界面消费**：`dsh-web-app` 已将 `compaction-basic` / `command-compact` / `tool-result-pruner` 从宿主机面移入各预设的隔离 `cordis:group`，并新增 `dsh-progress-updates` 与 `dsh-time-context`，此前 7 个交易预设均未挂载；同时 `HomeHistory` 遮蔽了官方侧栏 `WorkspaceBrowser`，使 0.4.0 的 `uiWorkspace.editProject`（多目录工作区编辑弹窗）与 `sessions.searchStream`（SQLite 全文会话检索）在交易界面缺少入口。

## Decision

1. **目标 cohort 整块对齐**：
   - 将根 `package.json`、全部 57 个工作区 `packages/*/package.json`、`pnpm-workspace.yaml`（含 `overrides` 与 `minimumReleaseAgeExclude`，补入传递依赖 `@deepseek-ai/dsh-session-search@0.4.0-rc.1`）、`desktop/runtime/host/{package.json,pnpm-workspace.yaml,pnpm-lock.yaml}` 及 `desktop/scripts/build-runtime.mjs` 统一对齐到 `@deepseek-ai/dsh@0.4.0-rc.1` + `cordis@4.3.0` + `cosmokit@1.11.0` + `schemastery@3.21.0` + `cordis-plugin-{group,include,loader}@1.3.0` + `cordis-plugin-timer@1.4.0`，并保持 `@dshtrading/*` 自身版本号不变。
   - 核实 `desktop/scripts/host-symbol-normalizer.mjs` 继续只规范 `Symbol("dsh.scope")` 与 `Symbol("@deepseek-ai/dsh-tools.scheduler")`（遵循 `desktop/tests/host-symbol-normalizer.test.mjs` 对 per-call `Symbol("dsh.tool.execution")` 的保护契约），以及 `shell-pad.css` 全部宿主 DOM/CSS 锚点在 `0.4.0-rc.1` 完整保留。

2. **破坏性 API 与运行时适配**：
   - `packages/bot-api/src/gui-approval.ts`：`declare module '@deepseek-ai/dsh-llm/types'` 扩充 `MessageSourceMap`，附加 `import type {} from '@deepseek-ai/dsh-llm/types'`。
   - `packages/bot-api/test/gui-approval.test.ts`：迁移至 `await ctx.agents.create({ sessionId, agentOptions })`。
   - `packages/base/src/tool-batch.ts`：导出 `BatchRunResultLike` 与 `formatBatchRunResult(result)`，更新 `trading_batch` 工具描述与示例去除顶层 `return`（改为末行表达式），并在 `value === undefined` 时保留提取自 `PtcOutput[]` 的非空 `output` 与 `outputTruncated` 信息（补齐 4 条 BDD 单测）。

3. **内置插件裁减、CUA 冲突隔离与桌面载荷同步**：
   - 更新 `packages/base/cordis.patch.yml`（移除已删 `workflow-ptc` / `tool-workflow`，新增禁用 `auxiliary-model-auto-review`，共 16 条）、`packages/gui/cordis.patch.yml`（移除已删 `ui-workflow-run`，新增禁用 `ui-cua` / `cua-runtime` 以保护桌面原生单槽 CUA 驱动并避免引用已裁剪/已禁用依赖，共 45 条）、`packages/base/src/builtin-policy.ts`（`22` 个被裁官方组合包）与 `scripts/patch-id-freeze.json`（62 条覆盖）。
   - 同步 `desktop/scripts/prune-mygo-payload.mjs` 与 `desktop/scripts/verify-prune-mygo-payload.mjs` 中的 `UNUSED_DSH_BUILTIN_PACKAGES` 为 85 个（剔除上游已删 6 包，补入 `@deepseek-ai/dsh-client-ui-worktree`）。详见 [官方内置插件裁减记录](../architecture/2026-12-15-prune-unused-dsh-builtin-plugins.md)。

4. **面向 0.4.0-rc.1 的交易终端定向优化**：
   - **7 套交易预设补齐上下文与自动压缩能力**：在 `packages/base/src/presets.ts` 扩展 `PresetRow` 支持嵌套 `cordis:group` 与 `isolate`，通过 `composeRole` 为 4 个角色预设与 3 个委派预设统一挂载 `@deepseek-ai/dsh-progress-updates`、`@deepseek-ai/dsh-time-context` 以及隔离块 `dsh-trading-compaction`（`isolate: { compaction: true, toolResultPruner: true }`，内含 `compaction-basic`、`command-compact` 与 `tool-result-pruner` `8192 / 4096 / 1024`），并放在 `...instructionsRow` 之后、`...batchRow` 之前以维持 `preset-surface-wiring.test.ts` 的行顺序不变量。
   - **`HomeHistory` 原生工作区编辑与全文搜索入口**：在 `packages/client-ui-trading/src/client/index.ts` 将 `uiWorkspace.editProject`（`editWorkspace`）与 `sessions.searchStream`（`searchSessions`）注入 `HomeHistory`；`HomeHistory.tsx` 在工作区 ⋯ 菜单顶部新增「编辑工作区…」调起官方多目录编辑弹窗，在展开的面板顶部新增 180ms 防抖、`AbortController` 取消与请求序防乱序的全文检索框，严格区分 `idle` / `loading` / `ready` / `unavailable` 四态（禁止不可用态或加载态混显空结果提示），并在 `locales.ts` 同步中英文词条与 `home-history-v040.test.tsx` 补齐 5 条 BDD 回归用例。

5. **版本契约夹具、验收脚本与官方缝复核**：
   - 同步 `packages/client-ui-updater/test/*`、`updater-panel-notes.harness.tsx`、`scripts/pack-update-payload.test.mjs` 与 `desktop/mygo/internal/overlay/overlay_test.go` 中的当前宿主版本夹具到 `0.4.0-rc.1`（跨世代升级测试对应前移至 `0.4.1-alpha.1` / `0.4.5` / `0.5.0` / `0.6.0` 以维持语义化版本严格偏序）。
   - `scripts/ui-functional-check.mjs`：`0.4.0-rc.1` 的 `dsh-client-ui-settings-general` `SettingsRoot` 为官方左侧栏退场占位设置按钮加上了 `aria-label="设置"`，导致全页面检索 `[aria-label="设置"]` 先命中位于 `(0,0)`、`1px x 1px` 隐身退场按钮；将 H1 探测器收窄至 `[data-dshtrading-market-dock] button` 且 `width > 10`，精确点击交易壳底栏设置按钮。
   - 在 [seam inventory](../../../../docs/design/dsh-seam-inventory.md) §B1 与 [bot-and-auto-trading](../../../../docs/design/bot-and-auto-trading.md) §6 复核 `@deepseek-ai/dsh-schedule@0.4.0-rc.1`：peer 集仍依赖 `dsh-api-session-controller`，`Events` 仍仅声明 `schedule/resolve-agent`、无投递前否决钩子，维持自建调度裁决不变。

## Alternatives considered

- **继续把 `compaction-basic` / `command-compact` / `tool-result-pruner` 放空或留给宿主默认层**：`dsh-web-app` 在宿主机面显式禁用了这三行并改为 preset-plane 隔离组装，若不在 `composePresets` 内挂载，全部 7 个交易预设均无自动压缩、`/compact` 与大工具输出首尾裁剪能力，否决。
- **把 `ui-cua` 与 `cua-runtime` 留在 `gui` 层启用**：经查 `dsh-web-app/patches/cua.patch.yml`，它们在桌面单槽环境下会与 `computer-use-cua-driver-native` 抢槽位、依赖被裁剪包或被禁用的 `user-questions`，导致运行时冲突或断链，故按单槽原则静态禁用。
- **重开官方 `WorkspaceBrowser` 替代 `HomeHistory`**：`HomeHistory` 承担交易终端首屏 composer 融合面板与精简行内操作（已在 `docs/design/dsh-seam-inventory.md` 既有设计中确立），直接通过 `HomeHistoryInjected` 可选回调桥接官方 `editProject` 弹窗与 `sessions.searchStream` 接口即可在不回退首屏架构的前提下获得完整 0.4.0 能力，否决。

## Verification

- 工作区安装与同构检查：`pnpm install`、`pnpm install --frozen-lockfile --ignore-scripts` 与 `pnpm peers check` 通过（`No peer dependency issues found`，根 lockfile `packages` 段解析 `80` 个 `@deepseek-ai/*` 包全部对齐 `0.4.0-rc.1` / `4.3.0` / `1.11.0` / `3.21.0` / `1.3.0` / `1.4.0` cohort）；`desktop/runtime/host` 经 `pnpm --dir desktop/runtime/host install --frozen-lockfile --lockfile-only --ignore-scripts` 校验通过，lockfile `packages` 段内 `401` 个 `@deepseek-ai/*` 成员中 `382` 个 `dsh*` 包全部为 `0.4.0-rc.1`（`peers check` 仅报告上游宿主自带的 `@opentelemetry/api@1.10.0` 传递依赖告警，零 `@deepseek-ai/*` 告警）。
- 桌面载荷与 Go 测试：`node desktop/scripts/build-runtime.mjs` 通过（`host cohort census: every dsh-* package is @deepseek-ai/dsh@0.4.0-rc.1`、`profile seed self-contained: 14 vendored tarball(s)`、`seed patch layer resolves: 4 inserted plugin row(s)`、`runtime payload ready: @deepseek-ai/dsh@0.4.0-rc.1`）；`node desktop/scripts/verify-prune-mygo-payload.mjs`（68 checks ok）、`--dry-run`（`darwin-arm64` 映射 41 删 29 留 11 缺席 4、删 84/85 内置包，合计减 963M；`win32-x64` 映射 41 删 31 留 9 缺席 4、删 84/85 内置包，合计减 961M）与静态运行时 JS 导入审计（`[]`，零活引用）全部通过；`(cd desktop/mygo && test -z "$(gofmt -l .)" && go vet ./... && go test ./...)` 16 个含测包全通过（已清理 gitignored 临时构建产物）。
- 全仓 17 项 CI 门禁：`pnpm build`（62/62）与 `pnpm gates:all` `17 通过 / 0 失败`（`build`、`-r test`、`test:audit`、`test:scripts`、`test:desktop`、`coverage:check`、`patch-id:check`、`connector-dataplane:check`、`tool-contract:check`、`live-order:check`、`live-trading:check`、`i18n:check`、`home-guard:check`、`typecheck-gate`、`repo-boundary:check`、`ci-wiring:check`、`docs-link:check`）；`node scripts/typecheck-gate.mjs` 79 个 tsconfig 总错误数 `141`（基线 `354`，零新增错误）。修改 `scripts/ui-functional-check.mjs` 与本记录后复跑 `pnpm test:scripts`（27 files / 187 tests passed, 1 skipped）、`pnpm home-guard:check`（1007 files）与 `pnpm docs-link:check`（362 markdown / 545 links）均通过。
- 托管真宿主 GUI 与本机 profile cohort 核验：在独立临时 home 挂载本仓构建产物与宿主 `dsh@0.4.0-rc.1`，`profile-cohort-check.sh` 9 项核心包全部 `宿主 symlink`（0 FAIL），`dsh --profile trading-smoke --dump-config` 解析 `54` 条 `@dshtrading/*` 行且零 `skippedBundles`、`0` 未命中告警；`scripts/ui-functional-check.mjs` 无头 Chrome CDP **12 项断言全绿**（含 H3 7 套交易预设零 broken 行、`F1`/`F2` 零异常零报错；G 特殊指标因无自建上游凭据显式 `SKIP`）；专项 CDP 探针验证 `HomeHistory` 搜索框驱动 `session/searchStream` 检索/清除恢复、「编辑工作区…」打开官方多目录编辑弹窗、`GlobalPanelHost` 挂载 Plugin Manager 零被裁官方组合包泄露及设置页「辅助模型」零 `auto-review` 行。本机空闲的 `~/.dsh-trading/profiles/trading-web` 已通过 `scripts/refresh-profile.sh trading-web` 更新至最新工作区构建与 `rc1` 宿主符号链接，`profile-cohort-check.sh` 0 FAIL / 0 WARN（`trading-web --dump-config` 53 条 `@dshtrading/*` 行，0 `skippedBundles`）。

## Consequences

- `dsh-trading` 全家族依赖、桌面 `host` 运行时闭包、presets 工具与压缩面以及首屏历史面板能力完整对齐 `@deepseek-ai/dsh@0.4.0-rc.1`。
- 后续每次升级 DSH SDK cohort 时，需继续检查 `desktop/runtime/host/pnpm-workspace.yaml`、`packages/base/src/builtin-policy.ts`、`desktop/scripts/prune-mygo-payload.mjs` 与 `dsh-web-app/presets/standard.patch.yml` 的新增/移除行同步演进。
