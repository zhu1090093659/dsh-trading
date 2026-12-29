# Agent Note: SDK cohort 升级与适配到 npm @deepseek-ai 0.4.0-rc.2

Status: implemented

Partially supersedes [2026-12-28 SDK cohort 0.4.0-rc.1](2026-12-28-sdk-upgrade-npm-0.4.0-rc.1.md) on the SDK baseline cohort pin, desktop host closure, `shell-pad.css` F.2 style-recalculation scoping & macOS leading clearance reset, and `HomeHistory` `session.searchStream` protocol completeness.

## Problem

官方 DSH 宿主 CLI 已发布 `@deepseek-ai/dsh@0.4.0-rc.2`（tag `dsh-v0.4.0-rc.2`，npm `next` tag，2026-12-29；`latest` 仍为 `0.4.0-rc.1`），配套核心版本保持不变（`cordis@4.3.0` / `cosmokit@1.11.0` / `schemastery@3.21.0` / `cordis-plugin-{group,include,loader}@1.3.0` / `cordis-plugin-timer@1.4.0` / `libreoffice-kit@0.2.5/0.2.4` / `node-addon-system@0.1.2`），`@deepseek-ai/dsh` 直接依赖与内置插件行零增删。`dsh-v0.4.0-rc.1...dsh-v0.4.0-rc.2` 的 27 个提交引入三类实质变化：

1. **新建文本文件权限修正（`7e948e14`）**：POSIX 下 `write`、`apply_patch` 与 `ctx.fs.writeText` 新建文本文件默认权限由 `0600` 调整为 `0644`（受宿主 `umask` 约束）。本仓 `packages/` 无直接 `ctx.fs.writeText` 调用，自动继承宿主工具行为。
2. **对话轮次分叉门控修正（`6e0918fa`）**：`ui-chat` 修复已完成或手动停止且尾部含工具/重试事件的轮次不显示分叉按钮的问题，升级后自动生效。
3. **前端样式重算范围收敛（`3df96e0e` / `37692d7c` / `40a2fc45` / `a6d7cfef` / `56dd8b42`，Core Guideline F.2）**：macOS 交通灯留白 `--dsh-frame-leading-clearance` 仅保留在主面板标题栏并在对话正文与非主列截断；同时要求把自定义属性限制在最小消费元素并在高密度无关子树根部显式重置继承型变量。

此外，`packages/client-ui-trading/src/client/shell-pad.css` 此前仅清零 `--dsh-frame-top-clearance`（未清零 `--dsh-frame-leading-clearance`），且在 `body` 上定义 `--dshtrading-gp-*`、未截断 `--dshtrading-chat-user-w` 等继承型轨道变量；`HomeHistory.tsx` 接入 `sessions.searchStream` 时也尚未对齐官方 500 码元 NUL/代理对裁剪、`expanded/seen/continuation` 分页与 `indexing` 退避续查。

## Decision

1. **全仓 cohort、本机宿主与 profile 整块对齐 `0.4.0-rc.2`**：
   - 本机以并列目录 `/usr/local/lib/nodejs/node-v26.13.1-linux-x64-rc2` 安装 `@deepseek-ai/dsh@0.4.0-rc.2` 并原子切换 `/usr/local/lib/nodejs/current`（保留 `rc1` 目录以便回滚）；同步升级 `~/.dsh/profiles/web`（`dsh-client-ui-sidechat@0.4.0-rc.2` 并 symlink 归一 `dsh-typert-protocol`）与 `~/.dsh-trading/profiles/trading-web`（将旧 `rc1` override 路径改指 `rc2` 并运行 `scripts/refresh-profile.sh trading-web`）。
   - 根 `package.json`、工作区 `packages/*/package.json`、根 `pnpm-workspace.yaml`、`desktop/runtime/host/{package.json,pnpm-workspace.yaml,pnpm-lock.yaml}`、`desktop/scripts/build-runtime.mjs` 及 `packages/{base,gui}/cordis.patch.yml` 头部注释统一对齐至 `0.4.0-rc.2`（保持 `@dshtrading/*` 自身版本号不变，保留 `0.4.0-rc.1` 历史起源描述与 CHANGELOG）。
   - 同步版本夹具（`desktop/mygo/internal/overlay/overlay_test.go`、`packages/base/test/builtin-policy.test.ts`、`packages/client-ui-updater/{harness,test}/*`、`scripts/pack-update-payload.test.mjs`）与基线文档（`docs/README.md`、`docs/design/bot-and-auto-trading.md`、`docs/design/dsh-seam-inventory.md`、`docs/ops/release-checklist.md`、`docs/ops/upstream-upgrade-checklist.md`）。

2. **`shell-pad.css` F.2 样式重算隔离与 macOS 留白清零**：
   - 规则 17 中 `[data-global-panel]` 同步增加 `--dsh-frame-leading-clearance: 0px;`，阻断 macOS 主面板标题栏左留白渗透到居中浮层的插件管理页。
   - 规则 17 将 `--dshtrading-gp-*` 五项几何变量从裸 `body[data-dshtrading-global-panel='on']` 收窄到仅有的两个消费元素：`[data-dshtrading-global-panel-chrome]` 与 `[data-global-panel]`。
   - 新增规则 18，在 `[data-dshtrading-market-dock]`、`[data-dshtrading-quote-pane]` 与 `div:has(> [data-shell-overlay]) > div:nth-child(2)` 三大高密度无关子树根部显式将 `--dshtrading-chat-user-w`、`--dshtrading-chat-w`、`--dshtrading-sidebar-w`、`--dshtrading-details-w` 重置为 `initial`（保留 `[data-dshtrading-rail]` 与 `[data-rightbar-col]` 继承链完整）；新增 `packages/client-ui-trading/test/shell-pad-restyle-scope.test.ts` 3 条 BDD 契约用例锁定该边界。

3. **`HomeHistory` 补齐 `session.searchStream` 完整协议并适配 0.4.0 无 border 卡片描边**：
   - 在 `packages/client-ui-trading/src/client/HomeHistory.tsx` 导出 `SEARCH_QUERY_MAX_CODE_UNITS = 500` 与 `sanitizeSearchQuery`（剥离 `\0` 并按 UTF-16 边界裁剪避免截断代理对），输入框声明 `maxLength={500}`。
   - 增加 `indexing` 状态与退避续查（`600ms → 1200ms → 2400ms → 3000ms`，最多 4 次 `continuation: true`），确保索引未完成时不误报空结果；增加 `hasMore` 分页「加载更多结果」按钮（携带 `expanded: true`、`seen` 与 `continuation: true` 去重追加，失败时保留已有结果），并在 `locales.ts` 同步中英文词条（`browser.search.loadMore` / `browser.search.indexing`）。
   - 适配官方 0.4.0 `InputBar.module.css`（`.card` 使用 `border: 0; --dsw-elevation-stroke-color: var(--dsw-alias-border-l2)`）：`HomeHistory.tsx` 的 `updateColors()` 改为先判 `borderTopStyle !== 'none' && parseFloat(borderTopWidth) > 0`，无实体边框时改读 `--dsw-elevation-stroke-color`（为空或透明则移除 `--dshtrading-fusion-border` 交由 CSS 回退），杜绝误取继承文本色 `rgb(0, 0, 0)` 造成纯黑粗硬边框；`home-history.module.css` 的 `.panel` / `.searchBar` fallback 优先使用 `--dsw-alias-border-l2`。
   - 在 `packages/client-ui-trading/test/home-history-v040.test.tsx` 新增 4 条 BDD 回归用例（超长/代理对裁剪、分页加载、索引续查、无实体 border 描边 token 适配；共 9 条全过）。

4. **官方缝复核**：
   - 复核 `@deepseek-ai/dsh-schedule@0.4.0-rc.2` 与 `0.4.0-rc.1` 一致：依赖闭包零变化，peer 集仍含 `dsh-api-session-controller`，`Events` 仍仅声明 `schedule/resolve-agent`、无投递前否决钩子，维持自建调度裁决不变。

## Alternatives considered

- **仅升级版本号，不落地 F.2 样式重算隔离与 `searchStream` 分页/续查**：虽然构建也能通过，但会保留 macOS 下 `--dsh-frame-leading-clearance` 渗透到全局面板的风险、拖拽调宽时的整树重算开销以及搜索框超长/索引中/多页结果缺口，否决。
- **在规则 18 中连同 `[data-dshtrading-rail]` 或 `[data-rightbar-col]` 一并重置**：右缘固定面板与折叠态文件面板 `[data-sidebar-right-panel='push']` 直接依赖 `--dshtrading-chat-user-w` 与 `--dshtrading-sidebar-w`，重置会破坏面板定位，否决。

## Verification

- **本机宿主与双 profile cohort**：`dsh --version` 与 `dsh-trading --version` 均为 `0.4.0-rc.2`；`~/.dsh/profiles/web` 经 `profile-cohort-check.sh web` 验证 `0 FAIL / 0 WARN`（`dsh-typert-protocol -> 宿主 symlink`），`dsh-web.service` 已用户态重启为 `active` 且未认证 `http://127.0.0.1:8099/` 返回 `401`；`~/.dsh-trading/profiles/trading-web` 经 `refresh-profile.sh trading-web` 与 `profile-cohort-check.sh trading-web` 验证 9 项核心包全部 `宿主 symlink`（`0 FAIL / 0 WARN`），`dsh-trading --profile trading-web --dump-config` 含 `53` 条 `@dshtrading/*` 行、无 `skippedBundles`、无告警。
- **依赖闭包与 lockfile**：根 `pnpm install`、`pnpm install --frozen-lockfile --ignore-scripts`、`pnpm peers check`（`No peer dependency issues found`）均通过；`pnpm-lock.yaml` 解析 80 个 `@deepseek-ai/*`（其中 74 个 `dsh*` 全部 `0.4.0-rc.2`、零 `0.4.0-rc.1`）；`desktop/runtime/host` 经 `pnpm --dir desktop/runtime/host install --frozen-lockfile --lockfile-only --ignore-scripts` 校验通过，解析 401 个 `@deepseek-ai/*`（其中 382 个 `dsh*` 全部 `0.4.0-rc.2`、零 `0.4.0-rc.1`；`peers check` 仅余上游既有的 `@opentelemetry/api@1.10.0` 告警）。
- **桌面载荷、裁剪与 Go 测试**：`pnpm build`（62/62）、定向单测（`home-history-v040.test.tsx` 9/9、`global-panel-host.test.tsx` 4/4、`shell-pad-restyle-scope.test.ts` 3/3）、`node desktop/scripts/build-runtime.mjs`（`host cohort census: every dsh-* package is @deepseek-ai/dsh@0.4.0-rc.2`、`profile seed self-contained: 14 vendored tarball(s)`、`seed patch layer resolves: 4 inserted plugin row(s)`、`runtime payload ready: @deepseek-ai/dsh@0.4.0-rc.2`）、`verify-prune-mygo-payload.mjs`（68 checks ok）、`prune-mygo-payload.mjs --dry-run`（`darwin-arm64` 减 963M / `win32-x64` 减 961M）与 MyGo `gofmt` / `go vet` / `go test ./...`（16 个含测包全通过）全部通过；临时构建产物已清理。
- **全仓 17 项门禁**：`pnpm gates:all` 17 通过 / 0 失败（含 `docs-link:check` 363 个 markdown / 546 条相对链接、零新增断链）。
- **UI 组件与真宿主 CDP 实渲**：`global-panel-host.harness.tsx`（3/3，Light/Dark、`1000x776` 对齐）与 `session-rail-default-fold.harness.tsx`（3/3，折叠 `0px` / 展开 `380px` / 融合对齐）全绿。真宿主 `ui-functional-check.mjs`（`trading-web` port 3095）A / D / D2 / B1 / B2 / C / E / H1 / H2 / H3（预设名册零加载失败项，`badge=0`）/ F1 / F2 共 12 项全绿；G 返回 `{"state":"no-card"}` 系本机 `trading-web` 未安装私有本地插件 `@dshtrading/client-ui-special-indicators`（中栏仅挂载 `行情`/`策略`/`知识库`），非本次升级回归。首轮截图视觉复核发现 `HomeHistory` 面板与搜索框在浅色主题下出现纯黑硬边框（因 0.4.0 `InputBar` 改用 `border: 0` + `--dsw-elevation-stroke-color`）；修复并刷新 `trading-web` 后复截验证 `--dshtrading-fusion-border: #0000001a`、`.panel` 与 `.searchBar` 边框色均为 `rgba(0, 0, 0, 0.1)`，与上方输入框一致（另记既有关联外细节：左栏市场筛选栏在窄宽下末尾「期货」标签右缘裁切，非本次引入，未越界改动）。专项 CDP 核验确认：
  - F.2 截断生效：`body`/`frame`/`rail` 读取 `--dshtrading-chat-user-w` 为 `420px`，`[data-dshtrading-market-dock]`、`[data-dshtrading-quote-pane]` 与 `col2` 读取均为空字符串；
  - `HomeHistory` 搜索框 `maxLength === 500`，输入触发 `session/searchStream` WS 请求，点击清除按钮后输入框恢复为空；
  - 插件管理全局面板 `1000x765`：`--dsh-frame-top-clearance` 与 `--dsh-frame-leading-clearance` 均为 `0px`，`document.body` 的 `--dshtrading-gp-w` 为空字符串，顶栏与面板元素均解析为 `min(1000px, calc(100vw - 48px))`，且不含被裁官方包文案。

## Consequences

- `dsh-trading` 全仓依赖、桌面 `host` 闭包、本机全局 CLI 与 `web` / `trading-web` 两个 profile 完整对齐 `@deepseek-ai/dsh@0.4.0-rc.2`。
- 桌面客户端二进制安装包仍需在后续授权发版流程中基于 `0.4.0-rc.2` 重建发布。
