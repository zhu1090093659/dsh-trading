# Agent Note: SDK cohort 升级与适配到 npm @deepseek-ai 0.2.3-alpha.4

Status: implemented

Partially supersedes [2026-12-01 SDK cohort 0.2.3-alpha.3](2026-12-01-sdk-upgrade-npm-0.2.3-alpha.3.md) on the SDK baseline cohort pin, Cordis core family pin, `ToolCallParent` call parent object shape, `dsh-session-store` / `dsh-session-data-persisted` separation, `ctx.emit` sync-listener error containment, and desktop runtime host closure.

## Problem

官方 DSH 宿主 CLI 已升级到 `@deepseek-ai/dsh@0.2.3-alpha.4`（较 `0.2.3-alpha.3` 新增 `dsh-session-store` / `dsh-session-data` / `dsh-session-data-persisted` 拆包、`tool-call-parent` 与 `ToolDefinition.environment`、`cordis@4.2.0-alpha.3` 同步监听器异常隔离 `AggregateError`、`models/catalog` 远端命名空间迁移及远程 SSH 环境包闭环）。继续沿用 `0.2.3-alpha.3` 会导致以下三类断裂：

1. prerelease exact/floor pin 停留在 `0.2.3-alpha.3` 与 `cordis 4.2.0-alpha.2` / `schemastery 3.20.0-alpha.2` 家族，桌面载荷与 profile 刷新可能产生 cohort 漂移或同构冲突。
2. `@deepseek-ai/dsh-tools@0.2.3-alpha.4` 将 `ToolExecutionInput.parent` 从裸 `ToolExecutionToken` 改为 `ToolCallParent` 对象（`{ token, environment }`），`packages/bot-api/src/tool-gateway.ts` 直接传 `Symbol` 会在 `tsc` 与严格管道校验中不匹配。
3. `@deepseek-ai/dsh-session@0.2.3-alpha.4` 仅保留类型、校验与事件契约，将 `SessionStore` 迁至 `@deepseek-ai/dsh-session-store` 并由 `AgentLoop` 强制注入 `@deepseek-ai/dsh-session-data`（`ctx.sessionData`）；`@dshtrading/bot-api` 的真实宿主组合测试 `packages/bot-api/test/gui-approval.test.ts` 若仍从 `dsh-session` 导入 `SessionStore` 且未挂载 `SessionDataService`，会触发构建/运行失败。此外，`@deepseek-ai/cordis@4.2.0-alpha.3` 对 `ctx.emit()` 改为逐 listener 执行并聚合抛出 `AggregateError`，`packages/base/assets/tool-bootstrap.mjs` 广播 `tools/presentation-changed` 需做异常隔离防止观测者抛错打断会话状态收敛。

## Decision

1. **目标 cohort 整块对齐**：
   - DSH 核心与宿主 CLI：`@deepseek-ai/dsh@0.2.3-alpha.4`（全部 `@deepseek-ai/dsh-*` devDep 钉至 `0.2.3-alpha.4`，全部 peer floor 前移至 `>=0.2.3-alpha.4`；不改动 `@dshtrading/*` 自身发版版本号）。
   - Cordis / Cosmokit / Schemastery 配套家族：`@deepseek-ai/cordis` `~4.2.0-alpha.3`（peer `>=4.2.0-alpha.3`、override `4.2.0-alpha.3`）、`@deepseek-ai/cosmokit` `~1.10.0-alpha.3`（peer `>=1.10.0-alpha.3`、override `1.10.0-alpha.3`）、`@deepseek-ai/schemastery` `~3.20.0-alpha.3`（peer `>=3.20.0-alpha.3`、override `3.20.0-alpha.3`）、`cordis-plugin-{group,include,loader}` `1.2.0-alpha.3`、`cordis-plugin-timer` `1.3.0-alpha.3`。
   - 根 `pnpm-workspace.yaml`、`packages/bot-api/package.json` 与 `desktop/runtime/host/{package.json,pnpm-workspace.yaml}`（补充 `0.2.3-alpha.4` 新增的 `@deepseek-ai/dsh-session-data`、`dsh-session-data-persisted`、`dsh-session-store` 及 `dsh-environment*` / `dsh-client-ui-environment` / `dsh-client-ui-react` / `dsh-fs-env` / `dsh-session-auto-resume` / `dsh-tool-environment` / `dsh-util-bwrap` / `dsh-util-file-operations` 等宿主闭环成员）及 `desktop/scripts/build-runtime.mjs` 的 `REGISTRY_DEPENDENCIES` 全部同步到 `0.2.3-alpha.4`。

2. **工具调用父级结构与会话存储拆分适配**：
   - `packages/bot-api/src/tool-gateway.ts`：定义 `GATEWAY_PARENT: ToolCallParent = { token: GATEWAY_PARENT_TOKEN, environment: undefined }` 并传入 `pipeline.prepare({ ..., parent: GATEWAY_PARENT, signal })`，显式标明网关传输子调用运行在本地环境。
   - `packages/bot-api/test/gui-approval.test.ts`：从 `@deepseek-ai/dsh-session-store` 导入 `SessionStore`、从 `@deepseek-ai/dsh-session-data-persisted` 导入 `PersistedSessionDataService`，在 `bootRuntime()` 中按官方注入序先挂载 `PersistedSessionDataService` 再挂载 `SessionStore` 与 `AgentLoop`。
   - `packages/base/assets/tool-bootstrap.mjs`：`resetToControlled()` 与 `applyPresentation()` 对 `agent.ctx.emit('tools/presentation-changed', ...)` 外层包裹 `try/catch`，隔离观测者同步异常（`cordis-emit-error-isolation`）。

3. **版本契约测试夹具与官方缝复核**：
   - 同步更新 `packages/client-ui-updater/test/{github,updater-service}.test.ts`、`packages/client-ui-updater/harness/updater-panel-notes.harness.tsx` 与 `scripts/pack-update-payload.test.mjs` 中的当前宿主版本夹具到 `0.2.3-alpha.4`。
   - 在 [seam inventory](../../../../docs/design/dsh-seam-inventory.md) §B1 与 [bot-and-auto-trading](../../../../docs/design/bot-and-auto-trading.md) §6 复核 `@deepseek-ai/dsh-schedule@0.2.3-alpha.4`：仍依赖 `dsh-api-session-controller` / web 栈会话层且无投递前否决钩子，维持自建调度的裁决不变。
   - 核实本仓未调用已迁移的 `session/modelCatalog` 与 `session/initializeDefaultModel` 远端方法，且当前工具网关与后端工具运行在本地 `NativeToolRegistry`（未启用远端 SSH 环境），现有 `defineTool` 工具声明兼容。

## Verification

- 工作区安装与同构检查：`pnpm install --ignore-scripts` 与 `pnpm peers check` 通过（`No peer dependency issues found`，根 lockfile 解析 `78` 个 `@deepseek-ai/*` 成员全部对齐 `0.2.3-alpha.4` / `4.2.0-alpha.3` / `1.10.0-alpha.3` / `3.20.0-alpha.3` cohort）；`desktop/runtime/host` 经 `pnpm@11.9.0 --dir desktop/runtime/host install --frozen-lockfile --lockfile-only --ignore-scripts` 校验通过，`386` 个 `@deepseek-ai/*` 目录除核心 `cordis`/`cosmokit`/`schemastery`/`cordis-plugin-*` 与 `libreoffice-kit`/`node-addon-system` 外全部为 `0.2.3-alpha.4`（`peers check` 仅报告上游宿主自带的 `@opentelemetry/api@1.10.0` 传递依赖告警，零 `@deepseek-ai/*` 告警）。
- 全仓 17 项 CI 门禁：`pnpm gates:all` `17 通过 / 0 失败`（`build`、`-r test`、`test:audit`、`test:scripts`、`test:desktop`、`coverage:check`、`patch-id:check`、`connector-dataplane:check`、`tool-contract:check`、`live-order:check`、`live-trading:check`、`i18n:check`、`home-guard:check`、`typecheck-gate`、`repo-boundary:check`、`ci-wiring:check`、`docs-link:check`）；`node scripts/typecheck-gate.mjs` 79 个 tsconfig 总错误数 `354 = 基线 354`（零新增错误）。
- 桌面载荷与 Go 测试：`node desktop/scripts/build-runtime.mjs` 通过（`host cohort census: every dsh-* package is @deepseek-ai/dsh@0.2.3-alpha.4`、`seed patch layer resolves: 4 inserted plugin row(s)`、`runtime payload ready: @deepseek-ai/dsh@0.2.3-alpha.4`）；`node desktop/scripts/verify-prune-mygo-payload.mjs` 与 `--dry-run`（`darwin-arm64` 映射 41 删 29 留 12 / 合计减 888M，`win32-x64` 映射 41 删 31 留 10 / 合计减 887M）零报错；`(cd desktop/mygo && go test ./...)` 全部通过（已清理 gitignore 临时载荷目录）。
