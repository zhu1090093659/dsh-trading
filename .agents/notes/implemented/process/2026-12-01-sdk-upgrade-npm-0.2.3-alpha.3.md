# Agent Note: SDK cohort 升级与适配到 npm @deepseek-ai 0.2.3-alpha.3

Status: implemented

## Problem

官方 DSH 宿主 CLI 已升级到 `@deepseek-ai/dsh@0.2.3-alpha.3`（`engines.node` 升至 `^24.22.3 || >=26.13.1`），而本仓原依赖 cohort 停留在 `0.2.2-rc.5`（cordis `4.1.0` 家族、React `18.3`、Node `22` / 捆绑 `v24.20.0`）。继续沿用旧 cohort 会造成以下四类断裂：

1. prerelease 比较器不跨三元组（`>=0.2.2-rc.5` 不接受 `0.2.3-alpha.3`），profile 刷新会残留旧代阴影拷贝，导致服务与 Symbol 注册表身份分裂。
2. `0.2.3-alpha.3` 在认证栅栏（`dsh-client-connection`）、可组合根工具注册表（`dsh-tools` 取代 `dsh-tool-executor-native`）、`SystemPrompt` 依赖声明（`inject = ["sessionProjections"]`）、React 19 类型与运行时（`19.3.1`）、动态客户端包导出（`dsh-client-ui-{slots,primitives,dockkit}/client`）及单技能 `office` 文档上存在破坏性变更，未适配包会在编译期或运行期直接报错。
3. 仓库运行与桌面载荷构建配置仍指向旧版本（CI Node `22`、`desktop/scripts/fetch-node.mjs` 的 `v24.20.0`、`desktop/runtime/host/package.json` 的 `0.2.2-rc.5`）。
4. `scripts/refresh-profile.sh` 的默认 `DEFAULT_HOST_ROOT` 曾硬编码具体 Node 版本路径，升级宿主 Node 后会指空。

## Decision

1. **目标 cohort 整块对齐**：
   - DSH 核心与宿主 CLI：`@deepseek-ai/dsh@0.2.3-alpha.3`（全部 `@deepseek-ai/dsh-*` devDep 钉至 `0.2.3-alpha.3`，全部 peer floor 前移至 `>=0.2.3-alpha.3`）。
   - Cordis / Cosmokit / Schemastery 配套家族：`@deepseek-ai/cordis` `~4.2.0-alpha.2`（peer `>=4.2.0-alpha.2`）、`@deepseek-ai/cosmokit` `~1.10.0-alpha.2`（peer `>=1.10.0-alpha.2`）、`@deepseek-ai/schemastery` `~3.20.0-alpha.2`（peer `>=3.20.0-alpha.2`）、`cordis-plugin-{group,include,loader}` `1.2.0-alpha.2`、`cordis-plugin-timer` `1.3.0-alpha.2`。
   - Client React 运行时：7 个 React 客户端包及其编译类型统一升至 `react` / `react-dom` `^19.3.1` 与 `@types/react` / `@types/react-dom` `~19.3`。
   - 运行时 Node 下限与桌面载荷：根 `package.json` `engines.node` 设为 `^24.22.3 || >=26.13.1`；CI 工作流（`.github/workflows/{ci.yml,nightly.yml,desktop-release.yml}`）与桌面捆绑 Node（`desktop/scripts/fetch-node.mjs`、`desktop/tests/runtime.test.mjs`、`desktop/mygo/installer/windows.nsh`）统一到 Node `24` / `v24.22.3`。
   - 依赖清理：移除已停发的 `@deepseek-ai/dsh-tool-executor-native`（原见 `base`、`bot-api`、`watchlist`），在根 `pnpm-workspace.yaml` 将其替换为 `@deepseek-ai/dsh-tool-registry-native@0.2.3-alpha.3`，并补齐新增传递成员 `@deepseek-ai/dsh-session-status`。
   - 桌面宿主隔离 lockfile：`desktop/runtime/host/package.json` 钉 `@deepseek-ai/dsh@0.2.3-alpha.3`，其 `pnpm-workspace.yaml` 同步全部 377 个 `@deepseek-ai/*` 成员至 `minimumReleaseAgeExclude`（`desktop/scripts/build-runtime.mjs` 的 `REGISTRY_DEPENDENCIES` 同步升至 `0.2.3-alpha.3`）。
   - 桌面 mygo 载荷平台裁剪（`desktop/scripts/prune-mygo-payload.mjs` 与 `verify-prune-mygo-payload.mjs`）：`0.2.3-alpha.3` 引入了只限 OS、不限 CPU 的 `@deepseek-ai/dsh-cua-macos`（`os: ["darwin"]`）与 `@deepseek-ai/dsh-cua-windows`（`os: ["win32", "linux"]`）；`PLATFORM_PACKAGES` 由单一字符串拓展为「单标签或标签数组」，补充上述两项映射（分别对应 `['darwin-arm64', 'darwin-x64']` 与 `['win32-arm64', 'win32-x64']`）并在 `plan()` 中按 `servesTag` 与 `keepSet` 双向校验；同时 `collectSourceMaps()` 跳过已由 `platform-packages` 标记整包删除的目录，避免诸如 `@deepseek-ai/dsh-cua-windows` 等包内含 `.map` 文件时重复计字节并在 `apply()` 删完目录后再 `lstatSync` 子 `.map` 触发 `ENOENT`，并在 `verify-prune-mygo-payload.mjs` 中以真实 `prune()` 执行覆盖验证。

2. **认证栅栏迁移（`dsh-host-webserver` + `dsh-client-connection`）**：
   - `dsh-host-webserver@0.2.3-alpha.3` 对 `webServer.register(...)` 路由默认按 `auth: 'required'` 在入栈前执行 `webserver/authorize`（完成 Host/Origin 校验、`ConnectionAuthentication` 与存活 Peer 检验），并将已准入的 `PeerScope` 作为第三参数传给 `handler(req, res, peer)`。
   - `@deepseek-ai/dsh-client-connection@0.2.3-alpha.3` 中 `HostConnectionService.admit(req)` 内部读取 `this.authentication`（独立 Cordis 服务 `connection.authentication`）；在 Cordis 4.2 traceable proxy 语义下，仅 `inject: ['webServer', 'connection']` 的插件若在请求处理中直接调用 `connection.admit(req)`，会触发 `cannot get property "connection.authentication" without inject`，被 `dsh-host-webserver` `dispatch().catch()` 捕获并返回空体 `HTTP 400`。
   - `packages/bot-api/src/index.ts`、`packages/client-ui-updater/src/index.ts`（抽出并导出 `createUpdaterRouteHandler`）、`packages/client-ui-bot-gui/src/index.ts`、`packages/client-ui-settings/src/index.ts` 与 `packages/client-ui-special-indicators/src/index.ts` 在注册 `webServer` 路由时显式声明 `auth: 'required'`，并在 handler 入口优先校验第三参数 `peer`（存活 + `principal.kind === 'owner'` 放行，guest 返回 `403`，aborted 返回 `401`）；仅当第三参数未传入（如 `botHttp`/`botFence` 或未走 `webServer` 预认证的测试/兼容路径）时才回退 `connection.admit(req)` / `requestRejection(req)`，能力缺失时 fail-closed 返回 `401`；五处均补齐零 mock BDD 单测。

3. **可组合工具根注册表与安全注册改造（`dsh-tools` & `dsh-ptc-runtime`）**：
   - `@deepseek-ai/dsh-tools@0.2.3-alpha.3` 移除 `schemas()`、`definitions()`、`setExecutor()`、`resolve()`、`executable()`；查询根注册表未挂载 `setRoot()` 时 `get()` / `getAll()` 抛 `TOOL_REGISTRY_UNAVAILABLE`；`ToolExecutionPipeline(ctx, source)` 必填第二参数 `ToolExecutionSource`。
   - `packages/base/src/tool-index.ts`：`schemas()` 迁至 `getAll()`。
   - `packages/base/src/tool-surface.ts`：`schemas()` 迁至 `getAll()`，捕获 `TOOL_REGISTRY_UNAVAILABLE` 并在尚无根注册表时通过一次性 `tools/change` 监听延后收敛 `tools.restrict({ deny })`，防预设先于 root 启动时崩溃。
   - `packages/base/src/tool-batch.ts`：`schemas()` 迁至 `getAll(exec?.agent)`；子调用改为标准 `ToolBatchInput`（`calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(...) }]`、`agent`、`toolStep`、`signal`），并透传嵌套 `additionalContexts` / `concludesTurn`；按 `PtcRunResult` 新字段优先读取 `result.error ?? result.failure`。
   - `packages/base/assets/tool-bootstrap.mjs`（及单测 `packages/base/test/tool-bootstrap-assemble.test.ts`）：对已移除的 `tools.presentAs` 增加函数守卫，在 `registryView()` 中优先接入 `tools.getAll(agent)` 并保留 `TOOL_REGISTRY_UNAVAILABLE` 捕获。
   - `packages/bot-api/src/tool-gateway.ts`：新增 `listGatewaySchemas()` 通过 `tools.getAll(scope)` + `projectToolSchema(def, false)` 投影网关 schema（未挂载 root 时映射为 HTTP 503 `TOOLS_UNAVAILABLE`），并在调用路径构造 `ToolExecutionSource` 传入 `new ToolExecutionPipeline(pipelineCtx, source)`。
   - 5 处使用原 `NativeToolExecutor` 的测试套件（`packages/base/test/output-contract.test.ts`、`packages/watchlist/test/output-contract.test.ts`、`packages/bot-api/test/{tool-gateway,tool-gateway-mcp,gui-approval}.test.ts`）统一迁移至 `NativeToolRegistry`（`@deepseek-ai/dsh-tools/pipeline`）与 `setRoot()`；`tool-gateway.test.ts` 与 `tool-gateway-mcp.test.ts` 按 `dsh-system-prompt@0.2.3-alpha.3` 的 `inject = ["sessionProjections"]` 契约补装 `SessionProjectionRegistry`。
   - 在 `packages/api/src/index.ts` 新增并导出共享辅助函数 `registerToolIfAbsent`（及单测 `packages/api/test/tool-registration.test.ts`），对尚未挂载 root 时的 `TOOL_REGISTRY_UNAVAILABLE` 放行当前作用域图层注册，并捕获同层 `'is already registered'` 竞争回调 `onDuplicate`；全仓 32 处注册点（`base/market-tools`、`bot-api/tasks/tools`、`router`、`holdings`、`indicators`、`knowledge`、`strategies`、`watchlist`、`kit-{cn,crypto,hk,us}` 及 20 个 `connector-*`）收口到该单一实现，对应 7 个缺 `@dshtrading/api` 运行时依赖的包补入 `"@dshtrading/api": "workspace:^"`。

4. **React 19、动态客户端包与 Office 单技能同步**：
   - `packages/client-ui-bot-gui/src/client/{LazyBotGuiView.tsx,blocks.tsx,BotGuiView.tsx}` 将全局消失的 `JSX.Element` 显式改为 `React.JSX.Element`。
   - 按 `0.2.3-alpha.2` 的 `client-packages-dynamic-plugins` 契约，在 `tsdown.client.preset.mjs` 与独立配置 `packages/client-ui-{trading,bot-gui,special-indicators}/tsdown.client.config.mjs` 的 external 白名单补齐 `@deepseek-ai/dsh-client-ui-{slots,primitives,dockkit}/client`；`packages/client-ui-settings/src/client/index.ts` 将运行时值导入切换为 `@deepseek-ai/dsh-client-ui-slots/client`，避免 Node 测试踩空 host 入口。
   - `.agents/skills/content-insight/SKILL.md`（经 `pnpm sync:skills` 同步至 `packages/base/assets/skills/content-insight.md` 与 `packages/base/assets/skills/content-insight/SKILL.md`）与 `packages/base/cordis.patch.yml` 注释中的旧 `office-docx` / `office-pptx` 描述收敛为官方单技能名 `office`；确认仓库未引用已更名的 `dsh-tool-office` 或 `office_*` 工具名。
   - `scripts/sync-profile-overrides.mjs` 与 `scripts/refresh-profile.sh`（及各自单测）：匹配 `dsh` 可执行文件 realpath 时兼容 `/(?:bin|lib)/`（适配 `@deepseek-ai/dsh@0.2.3-alpha.3` 入口落在 `lib/bin.js` 的布局），消除宿主包目录与 Node 次版本路径硬编码。
   - `scripts/ui-functional-check.mjs`：Linux 无头 Chrome 传 `--headless=new --no-sandbox --disable-dev-shm-usage --no-proxy-server --disable-extensions --password-store=basic --use-mock-keychain` 并清理子进程环境的 `DBUS_SESSION_BUS_ADDRESS` 与代理变量，避免 Chrome 156 D-Bus/代理阻塞。

## 官方变更记录（取证方式）

审阅了随包安装的 `0.2.3-alpha.3` upgrade guides（`v0.2.3-alpha.1/node-24-22-3` 与 `v0.2.3-alpha.2/` 下的 `tool-registry-roots`、`react-19-client-runtime`、`client-packages-dynamic-plugins`、`office-tools-renamed-document`、`desktop-channel-convergence`、`bundle-row-package-selection`、`headless-session-preset`、`responsive-standard-props`、`theme-standard-prop` 等）以及宿主实际类型与运行产物（`dsh-tools`、`dsh-client-connection`、`dsh-ptc-runtime`、`dsh-system-prompt`、`dsh-tool-registry-native`、`dsh-agent-tool-presentation`）。

经逐项对照本仓导出与使用面：

- 本仓无手动构造全量 `GlobalStandardProps` 或读取 `window.matchMedia` / 私建 `theme` source 的 Slot 测试/组件，`responsive-standard-props` 与 `theme-standard-prop` 不影响编译与运行。
- 本仓无直接跨 Slot 边界的 `>` / `+` CSS 选择器或 `dsh-client-ui-context-menu` `className` 传参，`hoc-slot-children-outlet`、`factory-content-roots`、`list-item-roots`、`slot-class-name-props` 均零命中。
- 定时任务与权限接缝复核已同步记录于 [seam inventory](../../../../docs/design/dsh-seam-inventory.md) §B1（`dsh-schedule` 传递依赖 `dsh-client-connection` 与缺投递前否决钩子两条硬约束依旧成立）。

## 去重台账（native 为基座）

- 本轮严格遵循 native-first：未复制宿主工具注册、执行管线或认证逻辑，未引入新的重叠实现。
- 工具重复注册防线收敛为 `@dshtrading/api` 唯一导出的 `registerToolIfAbsent`（消除 32 个包内散落的 `if (tools.get(...) === undefined)` 样板）。
- Office 能力继续全部依赖官方 `@deepseek-ai/dsh-skill-office` 随包资产，本仓只同步文档中对单一 `office` 技能名的引用。

## 验收

- 工作区安装与同构检查：`pnpm install --frozen-lockfile --ignore-scripts`、`pnpm peers check`（0 问题）；`desktop/runtime/host` 通过 `pnpm@11.9.0 peers check`（`@deepseek-ai/*` 0 peer 问题，377 个 `@deepseek-ai/*` 成员单一 cohort）。
- 构建与类型棘轮：`pnpm sync:skills && pnpm build` 全量 63 个包通过；`node scripts/typecheck-gate.mjs` 79 个 tsconfig 总错误数 `354 = 基线 354`（零新增错误）。
- 定向包测试：`@dshtrading/api`（4 文件 19 用例，含 `tool-registration.test.ts`）、`@dshtrading/base`（82 文件）、`@dshtrading/bot-api`（37 文件 397 用例）、`@dshtrading/watchlist`（16 文件）、全部 `@dshtrading/client-ui-*` 与 `scripts/refresh-profile.test.mjs`（10 用例）全部通过。
- 桌面运行时载荷装配与裁剪普查：`PATH="/home/zcl/.local/share/pnpm11/node_modules/.bin:$PATH" node desktop/scripts/build-runtime.mjs` 通过（`host cohort census: every dsh-* package is @deepseek-ai/dsh@0.2.3-alpha.3`、`seed patch layer resolves: 4 inserted plugin row(s)`、`runtime payload ready: @deepseek-ai/dsh@0.2.3-alpha.3`）；`node desktop/scripts/verify-prune-mygo-payload.mjs` 全部夹具校验通过；实装 `0.2.3-alpha.3` 载荷上的 `--dry-run`（`darwin-arm64` 映射 41 包删 29 留 12 / 省 882M，`win32-x64` 映射 41 包删 31 留 10 / 省 885M）均为 0 问题通过，已清理临时暂存产物。
- 全仓 17 项 CI 门禁与隔离真实宿主 / CDP GUI 验收以合入前终版重跑与独立临时 `DSH_HOME` 实测为准（见最终交付报告）。
