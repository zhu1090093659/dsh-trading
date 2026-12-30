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
   - 本仓未禁用且未裁剪 `@deepseek-ai/dsh-client-ui-code-viewer`，自动继承 0.4.1-alpha.1 的侧栏文本代码查看器预览、Markdown 短回复排版优化、错误码本地化与可展开详情、窄标题栏预设标签修复与子智能体按提供方选模。
   - `dsh-client-ui-agent-preset@0.4.1-alpha.1` 将设置侧栏导航名由「Agent 预设」更名为「会话模式」（`Session modes`）；同步更新 `scripts/ui-functional-check.mjs` 的 H3 导航匹配（兼容「会话模式」/ `Session modes` / 旧「Agent 预设」），并要求至少渲染出 1 张 `[class*="cardId"]` 预设卡或报错节点后再结束轮询，杜绝首帧空过。
   - 复核 `@deepseek-ai/dsh-schedule@0.4.1-alpha.1`：peer 集仍含 `@deepseek-ai/dsh-api-session-controller`，`Events` 仍仅声明 `schedule/resolve-agent`、无投递前否决钩子，维持自建调度裁决不变。

## Verification

- **依赖闭包与双 lockfile**：根 `pnpm install --frozen-lockfile --ignore-scripts` 通过（`531 entries` 供应链策略核验通过），`pnpm peers check` 返回 `No peer dependency issues found`；`desktop/runtime/host` 经 `pnpm --dir desktop/runtime/host install --frozen-lockfile --lockfile-only --ignore-scripts` 通过（`740 entries`，精确新增 3 个宿主闭包包，`peers check` 仅余既有上游 `@opentelemetry/api@1.10.0` 告警）。两份 `pnpm-lock.yaml` 均零 `0.4.0-rc.2` 残留。
- **构建、定向单测与桌面载荷**：`pnpm build`（62/62）、11 个定向单测套件（`builtin-policy` / `presets` / `gui-approval` / `tool-gateway` / `tool-gateway-mcp` / `home-history-v040` / `shell-pad-restyle-scope` / `github` / `runtime-overlay-updater` / `updater-pbt` / `updater-service` 共 94/94，含更新 `updater-service.test.ts:526` 未来宿主目标夹具至 `0.4.2-alpha.1`）、`node desktop/scripts/build-runtime.mjs`（`host cohort census: every dsh-* package is @deepseek-ai/dsh@0.4.1-alpha.1`、`14 vendored tarball(s)`、`4 inserted plugin row(s)`、`runtime payload ready: @deepseek-ai/dsh@0.4.1-alpha.1`）、`verify-prune-mygo-payload.mjs`（68 checks ok，`unused DSH builtins` 更新为 `86 mapped`）、`prune-mygo-payload.mjs --dry-run`（`darwin-arm64` 减 `964M` / `win32-x64` 减 `962M`，均移除 `host/node_modules/@deepseek-ai/dsh-tool-cua` `17K`，零 problem；临时 `desktop/resources/runtime` 已清理）与 MyGo `gofmt` / `go vet` / `go test ./...`（16 个含测包全通过）全部通过。
- **本机 `trading-web` profile 与真宿主 GUI/视觉验收**：`scripts/refresh-profile.sh trading-web` 与 `profile-cohort-check.sh trading-web` 验证 9/9 核心包全部 `宿主 symlink`（`0 FAIL / 0 WARN`）；`dsh-trading --profile trading-web --dump-config` 零告警、零 `skippedBundles`（93 处 `@dshtrading/` 匹配）。组件 harness：`global-panel-host.harness.tsx` 3/3 与 `session-rail-default-fold.harness.tsx` 3/3 全绿。真宿主 `DSH_UI_CHROME=google-chrome DSH_HOME=$HOME/.dsh-trading pnpm ui:check` 经适配 H3 后 A / D / D2 / B1 / B2 / C / E / H1 / H2 / H3（`cards=14, badge=0`）/ F1 / F2 共 12 项全绿（`G` 返回 `{"state":"no-card"}` 系本机 `trading-web` 未装私有插件 `@dshtrading/client-ui-special-indicators`，属既知基线）。只读视觉子代理复核 3 张截图：`global-panel-host` 与 `session-rail-default-fold` 均为 `PASS`；真宿主截图 `HomeHistory` 融合边框柔和、无黑色硬边、无报错遮罩（仅记既有遗留瑕疵：左栏窄宽下末尾「期货」标签右缘裁切，非本次引入，未越界改动）。临时截图已清理且无孤儿进程。
- **终态门禁**：`pnpm gates:all && git diff --check` 17 通过 / 0 失败（零 `[无报告]`），无孤儿进程。

## Consequences

- `dsh-trading` 全仓依赖、桌面 `host` 闭包与本机 `trading-web` profile 完整对齐 `@deepseek-ai/dsh@0.4.1-alpha.1`；本机既有 `0.4.1-alpha.1` 宿主 CLI 与 `~/.dsh/profiles/web` 保持不变。
- 本次变更仅本地提交，不 bump `@dshtrading/*` 版本，也不触发发版；桌面安装包将在后续授权发版中重建。
