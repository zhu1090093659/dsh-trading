# Agent Note: SDK cohort 升级与适配到 npm @deepseek-ai 0.3.0-rc.1

Status: implemented

Partially supersedes [2026-12-06 SDK cohort 0.2.3-alpha.4](2026-12-06-sdk-upgrade-npm-0.2.3-alpha.4.md) on the SDK baseline cohort pin, Cordis core family stable pin (`4.2.0` / `1.10.0` / `3.20.0`), `ToolCallParent.host` rename (`exec-host-rename`), `SessionProjectionRegistry` mandatory `sessionData` injection (`session-state-map`), and desktop runtime host closure.

## Problem

官方 DSH 宿主 CLI 已升级到 `@deepseek-ai/dsh@0.3.0-rc.1`（较 `0.2.3-alpha.4` 正式发布 `cordis@4.2.0` / `cosmokit@1.10.0` / `schemastery@3.20.0` / `cordis-plugin-{group,include,loader}@1.2.0` / `cordis-plugin-timer@1.3.0` 配套家族，并将执行环境包与 `ToolCallParent` 字段更名为 `exec-host` / `host`、把会话状态表迁入 `ctx.sessionData` 并由 `SessionProjectionRegistry` 强制注入 `sessionData`、移除 `dsh-agent-loop` 声明式 `agents` 配置与工厂方法、拆分 `dsh-working-directory-context`、升级 `@deepseek-ai/libreoffice-kit` 至 `0.2.5`）。继续沿用 `0.2.3-alpha.4` 会导致三类断裂：

1. prerelease exact/floor pin 停留在 `0.2.3-alpha.4` 与 `cordis 4.2.0-alpha.3` / `cosmokit 1.10.0-alpha.3` / `schemastery 3.20.0-alpha.3` 家族，桌面载荷与 profile 刷新会产生 cohort 漂移或同构冲突。
2. `@deepseek-ai/dsh-tools@0.3.0-rc.1` 在 `exec-host-rename` 变更中将 `ToolCallParent.environment` 更名为 `ToolCallParent.host`，`packages/bot-api/src/tool-gateway.ts` 继续传 `{ token, environment: undefined }` 会在类型校验与执行管道中失配。
3. `@deepseek-ai/dsh-session-projection@0.3.0-rc.1` 在 `session-state-map` 变更中将 `SessionProjectionRegistry` 改为强制 `inject: ['sessionData']`；`packages/bot-api/test/tool-gateway.test.ts` 与 `packages/bot-api/test/tool-gateway-mcp.test.ts` 仅挂载 `SessionProjectionRegistry` 而未先挂载 `PersistedSessionDataService`，会导致 `SessionProjectionRegistry -> SystemPrompt -> ToolRuntime` 整条注入链无法激活；`packages/bot-api/test/gui-approval.test.ts` 也需调整挂载序使 `PersistedSessionDataService` 先于 `SessionProjectionRegistry`。

## Decision

1. **目标 cohort 整块对齐**：
   - DSH 核心与宿主 CLI：`@deepseek-ai/dsh@0.3.0-rc.1`（全部 `@deepseek-ai/dsh-*` devDep 钉至 `0.3.0-rc.1`，全部 peer floor 前移至 `>=0.3.0-rc.1`；不改动 `@dshtrading/*` 自身发版版本号）。
   - Cordis / Cosmokit / Schemastery 配套家族：`@deepseek-ai/cordis` `~4.2.0`（peer `>=4.2.0`、override `4.2.0`）、`@deepseek-ai/cosmokit` `~1.10.0`（peer `>=1.10.0`、override `1.10.0`）、`@deepseek-ai/schemastery` `~3.20.0`（peer `>=3.20.0`、override `3.20.0`）、`cordis-plugin-{group,include,loader}` `1.2.0`、`cordis-plugin-timer` `1.3.0`。
   - 根 `pnpm-workspace.yaml`（补齐 `dsh-session-projection-cache`、`dsh-fs-patch`、`dsh-official-bundles`）、`desktop/runtime/host/{package.json,pnpm-workspace.yaml,pnpm-lock.yaml}`（按 `0.3.0-rc.1` 宿主闭环替换 `dsh-environment*` / `dsh-fs-env` / `dsh-client-ui-environment` / `dsh-tool-environment` 为 `dsh-exec-host*` / `dsh-fs-exec-host` / `dsh-client-ui-exec-host` / `dsh-tool-exec-host`，补入 `dsh-app-cast` / `dsh-client-ui-device-info` / `dsh-client-ui-slot-inspector` / `dsh-cua-animations` / `dsh-device-hub` / `dsh-host-environment` / `dsh-latest-reminder` / `dsh-sdk-preset` / `dsh-working-directory-context`，并将 `@deepseek-ai/libreoffice-kit` 放行至 `0.2.5`）及 `desktop/scripts/build-runtime.mjs` 的 `REGISTRY_DEPENDENCIES` 全部同步到 `0.3.0-rc.1`。

2. **工具调用父级结构与会话投影注入序适配**：
   - `packages/bot-api/src/tool-gateway.ts`：将 `GATEWAY_PARENT` 由 `{ token, environment: undefined }` 改为 `{ token, host: undefined }`，显式标明网关传输子调用运行在本地执行宿主。
   - `packages/bot-api/test/tool-gateway.test.ts` 与 `packages/bot-api/test/tool-gateway-mcp.test.ts`：导入 `@deepseek-ai/dsh-session-data-persisted` 的 `PersistedSessionDataService` 并在 `SessionProjectionRegistry` 之前挂载。
   - `packages/bot-api/test/gui-approval.test.ts`：调整 `bootRuntime()` 挂载序，先挂 `PersistedSessionDataService` 再挂 `SessionProjectionRegistry`、`SystemPrompt` 与 `SessionStore`。

3. **版本契约测试夹具、寄生 UI 面与官方缝复核**：
   - 同步更新 `packages/client-ui-updater/test/{github,updater-service,updater-pbt}.test.ts`、`packages/client-ui-updater/harness/updater-panel-notes.harness.tsx` 与 `scripts/pack-update-payload.test.mjs` 中的当前宿主版本夹具到 `0.3.0-rc.1`（跨世代阻断目标版本同步前移至 `0.3.1-alpha.1`）。
   - 复核宿主 `0.3.0-rc.1` 寄生 UI 契约（`data-shell-overlay`、`data-sidebar-collapsed`、`data-rightbar-collapsed`、`shell.overlay`、`sidebar.workspaces`、`sidebar.settings`、`data-composer-seat`）均完整保留；上游 `packages/client/tsdown.client.ts` 仅新增 `dsh-session-reference/grammar` 到 `INLINE_SAFE`，本仓无引用。
   - 在 [seam inventory](../../../../docs/design/dsh-seam-inventory.md) §B1 与 [bot-and-auto-trading](../../../../docs/design/bot-and-auto-trading.md) §6 复核 `@deepseek-ai/dsh-schedule@0.3.0-rc.1`：peer 仍含 `dsh-api-session-controller` 且无投递前否决钩子，维持自建调度的裁决不变；同步注明 §B6 / §6 中 `dsh-agent-loop` 已移除声明式 `Config.agents` 配置，统一经 `ctx.agents` 创建/恢复。
   - 核实全仓零引用已移除的 `@deepseek-ai/dsh-client-ui-rewind`、`ctx.sessionActivities`、`ArraySessionData`、`evaluateState`、`cachedPredecessorTitle`、`createAgent`、`agentLoop.resume` 及 `dsh-agent-loop` 声明式 `agents:` 配置。

## Verification

- 工作区安装与同构检查：`pnpm install`、`pnpm install --frozen-lockfile --ignore-scripts` 与 `pnpm peers check` 通过（`No peer dependency issues found`，根 lockfile 解析 `79` 个 `@deepseek-ai/*` 成员全部对齐 `0.3.0-rc.1` / `4.2.0` / `1.10.0` / `3.20.0` / `1.2.0` cohort）；`desktop/runtime/host` 经 `pnpm@11.9.0 --dir desktop/runtime/host install --frozen-lockfile --lockfile-only --ignore-scripts` 校验通过，lockfile 内 `399` 个 `@deepseek-ai/*` 成员中 `380` 个 `dsh*` 包全部为 `0.3.0-rc.1`（`peers check` 仅报告上游宿主自带的 `@opentelemetry/api@1.10.0` 传递依赖告警，零 `@deepseek-ai/*` 告警）。
- 桌面载荷与 Go 测试：`node desktop/scripts/build-runtime.mjs` 通过（`host cohort census: every dsh-* package is @deepseek-ai/dsh@0.3.0-rc.1`、`profile seed self-contained: 14 vendored tarball(s)`、`seed patch layer resolves: 4 inserted plugin row(s)`、`runtime payload ready: @deepseek-ai/dsh@0.3.0-rc.1`）；`node desktop/scripts/verify-prune-mygo-payload.mjs`（62 checks ok）与 `--dry-run`（`darwin-arm64` 映射 41 删 29 留 12 / 合计减 892M，`win32-x64` 映射 41 删 31 留 10 / 合计减 893M）零报错；`(cd desktop/mygo && go test ./...)` 全部通过（已清理 gitignore 临时载荷目录）。
- 全仓 17 项 CI 门禁：`pnpm gates:all` `17 通过 / 0 失败`（`build`、`-r test`、`test:audit`、`test:scripts`、`test:desktop`、`coverage:check`、`patch-id:check`、`connector-dataplane:check`、`tool-contract:check`、`live-order:check`、`live-trading:check`、`i18n:check`、`home-guard:check`、`typecheck-gate`、`repo-boundary:check`、`ci-wiring:check`、`docs-link:check`）；`node scripts/typecheck-gate.mjs` 79 个 tsconfig 总错误数 `140`（基线 `354`，零新增错误）。
- 托管真宿主 GUI 与 profile cohort 核验：在独立临时 home 挂载本仓构建产物与宿主 `dsh@0.3.0-rc.1`，`profile-cohort-check.sh` 零 FAIL，`dsh --profile trading-smoke --dump-config` 解析 `62` 条 `@dshtrading/*` 行且零 skippedBundles，`scripts/ui-functional-check.mjs` 无头 Chrome CDP `12 项断言全绿`（认证栅栏 401、交易面挂载与 28 行自选、启动默认折叠会话列、composer 可用无 `SessionCreateError`、工具详情列 0 宽无死区、工作区菜单可开、`openSettings` `store` 路径打开含「交易」分区官方设置弹层、Agent 预设名册零 failed 行、零未捕获异常与零 error 控制台输出；特殊指标因临时 home 未配凭据跳过），并复检截图与孤儿进程清零。
