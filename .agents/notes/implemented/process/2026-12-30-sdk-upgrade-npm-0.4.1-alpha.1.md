# Agent Note: SDK cohort 升级与适配到 npm @deepseek-ai 0.4.1-alpha.1

Status: implemented

Partially supersedes [2026-12-29 SDK cohort 0.4.0-rc.2](2026-12-29-sdk-upgrade-npm-0.4.0-rc.2.md) on the SDK baseline cohort pin, desktop host closure, `preset-cordis` override removal, `ctx.use()` migration, and `@deepseek-ai/dsh-tool-cua` payload pruning.

## Problem

官方 DSH 宿主 CLI 已发布并安装 `@deepseek-ai/dsh@0.4.1-alpha.1`（tag `dsh-v0.4.1-alpha.1`，npm `alpha` tag，2026-12-29；配套 `cordis@4.3.1-alpha.1` / `cosmokit@1.11.1-alpha.1` / `schemastery@3.21.1-alpha.1` / `cordis-plugin-{group,include,loader}@1.3.1-alpha.1` / `cordis-plugin-timer@1.4.1-alpha.1`；`libreoffice-kit@0.2.5/0.2.4`、`node-addon-system@0.1.2` 与 Node engine `^24.22.3 || >=26.13.1` 保持不变）。对照 `dsh-v0.4.0-rc.2...dsh-v0.4.1-alpha.1` 全部 17 份升级指南与发布包 diff，对本仓产生四类实质影响：

1. **移除 `preset-cordis` 行（`dsh-web-app`）**：`dsh-web-app@0.4.1-alpha.1` 删除 `presets/cordis.patch.yml` 与 `preset-cordis` 行，并将默认预设改为 `ptc`。保留 `- id: preset-cordis` 覆盖会在启动时产生 Loader 未命中告警。
2. **Cordis `ctx.plugin()` 弃用（`cordis@4.3.1-alpha.1`）**：官方推荐使用 `ctx.use()` 替代 `ctx.plugin()`。本仓 5 个测试文件含 27 处 `.plugin(` 调用。
3. **新宿主闭包包（`@deepseek-ai/dsh` / `dsh-web-app`）**：新增 `@deepseek-ai/dsh-deepseek-account-notifications`（承接账号通知 host 半）、`@deepseek-ai/dsh-shell-local`（`bash-local`/`pwsh-local` 共享 peer）与 `@deepseek-ai/dsh-tool-cua`（CUA 按预设挂载工具包，无静态运行引用）。
4. **未命中的破坏性 API**：全仓零消费 `CordisError` / `fiber.uid` / `fiber.state` / `fiber.signal` / `assertActive` / `ctx.bail` / `ctx.serial` / `isBailed` / `agentPresets.recompose` / `writeText` / `writeBytes` / `deepseekAccount` / `SessionSnapshot.pendingSubmissions` / `IWorkspaces` / `sidebar.right.tab.document`。

## Decision

1. **全仓 cohort 与桌面 Host 闭包整块对齐 `0.4.1-alpha.1`**：
   - 根 `package.json`、57 个工作区 `packages/*/package.json`（连同 `desktop/runtime/host/package.json` 共 59 份 manifest；仅改 `@deepseek-ai/*` 的 `peerDependencies`/`devDependencies`，不改 `@dshtrading/*` 自身版本 `0.13.4`）、根 `pnpm-workspace.yaml`、`desktop/runtime/host/{package.json,pnpm-workspace.yaml,pnpm-lock.yaml}`、`desktop/scripts/build-runtime.mjs` 统一对齐至 `0.4.1-alpha.1`（核心包 `4.3.1-alpha.1` / `1.11.1-alpha.1` / `3.21.1-alpha.1` / `1.3.1-alpha.1` / `1.4.1-alpha.1`）。
   - `desktop/runtime/host/pnpm-workspace.yaml` 按字母序补入 `@deepseek-ai/dsh-deepseek-account-notifications@0.4.1-alpha.1`、`@deepseek-ai/dsh-shell-local@0.4.1-alpha.1`、`@deepseek-ai/dsh-tool-cua@0.4.1-alpha.1`。
   - 两份 `pnpm-lock.yaml` 均在临时兼容旧 `0.4.0-rc.2` 冷却条目后于默认 `minimumReleaseAge=1440` 下由 pnpm 重新解析生成（确保无关传递包如 `json-schema-traverse` 维持 `1.0.0`），随后移除旧条目并经 `--frozen-lockfile --ignore-scripts` 严格核验。
   - 同步版本夹具（`desktop/mygo/internal/overlay/overlay_test.go`、`packages/base/test/builtin-policy.test.ts`、`packages/client-ui-updater/{harness,test}/*`、`scripts/pack-update-payload.test.mjs`）与基线文档（`docs/README.md`、`docs/design/bot-and-auto-trading.md`、`docs/design/dsh-seam-inventory.md`、`docs/ops/release-checklist.md`、`docs/ops/upstream-upgrade-checklist.md`）。

2. **移除 `preset-cordis` 覆盖与裁剪 `@deepseek-ai/dsh-tool-cua`**：
   - 从 `packages/gui/cordis.patch.yml`、`packages/base/src/builtin-policy.ts`、`packages/base/test/builtin-policy.test.ts` 与 `scripts/patch-id-freeze.json` 移除 `preset-cordis`（`dsh-web-app` 禁用行 `45 -> 44`，总计 `61 -> 60`），同步 `packages/base/cordis.patch.yml` 注释。
   - 在 `desktop/scripts/prune-mygo-payload.mjs` 的 `UNUSED_DSH_BUILTIN_PACKAGES` Category 2 加入 `@deepseek-ai/dsh-tool-cua`（本仓不挂载，且已确认无静态运行引用）。`@deepseek-ai/dsh-deepseek-account-notifications` 与 `@deepseek-ai/dsh-shell-local` 保留在宿主闭包内。

3. **迁移 `ctx.plugin()` 至 `ctx.use()`**：
   - 迁移 5 个测试文件（`packages/base/test/builtin-policy.test.ts`、`packages/base/test/presets.test.ts`、`packages/bot-api/test/gui-approval.test.ts`、`packages/bot-api/test/tool-gateway-mcp.test.ts`、`packages/bot-api/test/tool-gateway.test.ts`）中全部 27 处 `.plugin(` 调用至 `.use(`。

4. **官方能力继承、验收脚本适配与官方缝复核**：
   - 本仓未禁用且未裁剪 `@deepseek-ai/dsh-client-ui-code-viewer`，自动继承 0.4.1-alpha.1 的侧栏文本代码查看器预览、Markdown 短回复排版优化、错误码本地化与可展开详情、窄标题栏预设标签修复（子智能体按提供方选模不自动继承，见第 5 条）。
   - `dsh-client-ui-agent-preset@0.4.1-alpha.1` 将设置侧栏导航名由「Agent 预设」更名为「会话模式」（`Session modes`）；同步更新 `scripts/ui-functional-check.mjs` 的 H3 导航匹配（兼容「会话模式」/ `Session modes` / 旧「Agent 预设」），并要求至少渲染出 1 张 `[class*="cardId"]` 预设卡或报错节点后再结束轮询，杜绝首帧空过。
   - 复核 `@deepseek-ai/dsh-schedule@0.4.1-alpha.1`：peer 集仍含 `@deepseek-ai/dsh-api-session-controller`，`Events` 仍仅声明 `schedule/resolve-agent`、无投递前否决钩子，维持自建调度裁决不变。

5. **补齐 6 项 P0 0.4.1-alpha.1 特性与契约适配**：
   - **Master 子智能体按提供方选模与 `send_message` 闭环**：`packages/base/src/presets.ts` 在 3 个委派行启用 `modelSelection: true`（仅首个 `researcher_subagent` 开 `modelDiscovery: true`，避免重复注册 `list_subagent_models`），移除已删除的死键 `backgroundMode: 'one-shot'`，并挂载 `dsh-trading-master-subagent-control`（`@deepseek-ai/dsh-tool-subagent-control`，`{ interrupt: false }`）。
   - **隐藏委派专用预设**：3 个 `DELEGATE_PRESETS` 声明 `availability: 'hidden'`，从设置选择器与 `agentPresets/list.presets` 隐去，同时保持 `tool-subagent`（`retain(id)`）与历史任务正常执行；`packages/bot-api/src/tasks/runner.ts` 中 `listAgentPresets()` 维持返回 `presets ?? []`，`launch()` 回退检索 `unavailable[task.agentPreset]`（使用 `Object.hasOwn` 并保持 `broken`/缺失 fail-closed）。
   - **补齐 4 个 preset 平面内置工具**：在 `packages/base/src/presets.ts` 的 `toolRows` 补挂 `@deepseek-ai/dsh-tool-fs-search`（`{ sampleOverCapGlobResults: false }`）、`@deepseek-ai/dsh-tool-web`（`{ fetch: true, searchTimeoutMs: 60000 }`）、`@deepseek-ai/dsh-tool-document` 与 `@deepseek-ai/dsh-tool-todo`（`{ allowParallelInProgress: true }`），配置与官方 `standard.patch.yml` 一致。
   - **Windows MyGo `installationDirectory` 保护**：`desktop/mygo/internal/launch/hostcmd.go` 新增 `InstallationDirectoryEnv` 与 `HostSpec.InstallationDirectory`，仅在 `goos == "windows"` 且非空时注入；`desktop/mygo/internal/shell/shell.go` 仅在 Windows 解析可执行文件目录填入；`packages/gui/cordis.patch.yml` 覆盖 `workspace-controller` 以匹配 `profileContext?.name === 'trading-web'` 且存在 `DSH_DESKTOP_INSTALLATION_DIRECTORY`（同步登记 `scripts/patch-id-freeze.json`）。
   - **修复 7 个幻影 `--dsw-alias-*` 令牌与 32 处 `corner-shape: round`**：在 5 个 CSS module 将 `text-primary` / `text-secondary` / `text-muted` / `bg-l1` / `fill-hover` / `primary` / `primary-bg` 替换为上游真实令牌 `label-primary` / `label-secondary` / `label-tertiary` / `bg-layer-1` / `interactive-bg-hover` / `state-business-primary` / `interactive-bg-active`；在 14 个 CSS module 的 30 处圆形/胶囊规则与 `updater-panel.module.css` 的 2 处开关规则补齐 `corner-shape: round;`；新增回归单测 `packages/client-ui-trading/test/css-theme-tokens.test.ts`。
   - **动态宿主 cohort symlink 归一**：`scripts/refresh-profile.sh` 移除静态 `CORE_PKGS`，改为与 `desktop/mygo/internal/cohort/cohort.go` 同契约的递归扫描（最大深度 6、不穿非 `@deepseek-ai` 符号链接），自动覆盖 `cordis`、`cordis-plugin-loader` 及后续新增宿主包；同步扩展 `scripts/profile-and-skills.pbt.test.mjs`。

## Verification

- **依赖闭包与双 lockfile**：根 `pnpm install --frozen-lockfile --ignore-scripts` 通过（`531 entries` 供应链策略核验通过），`pnpm peers check` 返回 `No peer dependency issues found`；`desktop/runtime/host` 经 `pnpm --dir desktop/runtime/host install --frozen-lockfile --lockfile-only --ignore-scripts` 通过（`740 entries`，精确新增 3 个宿主闭包包，`peers check` 仅余既有上游 `@opentelemetry/api@1.10.0` 告警）。两份 `pnpm-lock.yaml` 均零 `0.4.0-rc.2` 残留。
- **构建、定向单测与桌面载荷**：`pnpm build`（62/62）、11 个定向单测套件（`builtin-policy` / `presets` / `gui-approval` / `tool-gateway` / `tool-gateway-mcp` / `home-history-v040` / `shell-pad-restyle-scope` / `github` / `runtime-overlay-updater` / `updater-pbt` / `updater-service` 共 94/94，含更新 `updater-service.test.ts:526` 未来宿主目标夹具至 `0.4.2-alpha.1`）、`node desktop/scripts/build-runtime.mjs`（`host cohort census: every dsh-* package is @deepseek-ai/dsh@0.4.1-alpha.1`、`14 vendored tarball(s)`、`4 inserted plugin row(s)`、`runtime payload ready: @deepseek-ai/dsh@0.4.1-alpha.1`）、`verify-prune-mygo-payload.mjs`（68 checks ok，`unused DSH builtins` 更新为 `86 mapped`）、`prune-mygo-payload.mjs --dry-run`（`darwin-arm64` 减 `964M` / `win32-x64` 减 `962M`，均移除 `host/node_modules/@deepseek-ai/dsh-tool-cua` `17K`，零 problem；临时 `desktop/resources/runtime` 已清理）与 MyGo `gofmt` / `go vet` / `go test ./...`（16 个含测包全通过）全部通过。
- **6 项 P0 适配复验**：`pnpm build`（62 包：19 built / 43 cached）、定向单测（`base` 13/13、`bot-api` 25/25、`client-ui-trading` 14/14 含 `css-theme-tokens.test.ts`）、`pnpm test:scripts`（27 passed / 1 skipped，187 passed / 8 skipped，含 `refresh-profile.test.mjs` 10/10 与 `profile-and-skills.pbt.test.mjs` 7/7）、MyGo `gofmt`（已修复 `hostcmd.go` 对齐）/`go vet`/`go test ./...`（16 个含测包全绿）。刷新 `trading-web` 后 `node_modules/@deepseek-ai/` 全部 11/11 条目均为宿主 symlink（含 `cordis` 与 `cordis-plugin-loader`，零实体目录），`profile-cohort-check.sh trading-web` 9/9 OK（`OK: 无 FAIL`），`--dump-config` 退出 0 且无告警、`workspace-controller` 覆盖生效。两份组件 harness 均 3/3 通过；真宿主 `DSH_UI_CHROME=google-chrome DSH_HOME=$HOME/.dsh-trading pnpm ui:check` 非特指项 12/12 全绿（H3 `cards=8, badge=0`，3 个隐藏委派 preset 已隐去且无 failed 角标；`G` 仍为已知基线 `no-card`）。只读视觉子代理复核 4 张刷新截图（亮/暗插件弹窗、会话列展开、真宿主主页）整体 `PASS`，真实 `--dsw-alias-*` 配色与 `corner-shape: round` 圆角正常、无新增回归（仅留既有左栏「期货」裁切）；临时截图已清理。
- **终态门禁**：`pnpm gates:all && git diff --check` 17 通过 / 0 失败（零 `[无报告]`），无孤儿进程。

## Consequences

- `dsh-trading` 全仓依赖、桌面 `host` 闭包与本机 `trading-web` profile 完整对齐 `@deepseek-ai/dsh@0.4.1-alpha.1`；本机既有 `0.4.1-alpha.1` 宿主 CLI 与 `~/.dsh/profiles/web` 保持不变。
- 本次变更仅本地提交，不 bump `@dshtrading/*` 版本，也不触发发版；桌面安装包将在后续授权发版中重建。
