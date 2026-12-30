# Agent Note: 全局面板居中浮层承载与设置页插件管理入口恢复

Status: implemented

## Problem

1. 交易壳的 [shell-pad.css](../../../../packages/client-ui-trading/src/client/shell-pad.css) 将宿主第 2 列（会话与 `[data-global-panel]` 所在轨）在默认折叠对话列（规则 9）或打开任一右缘覆盖页签（规则 11–16）时设为 `display: none !important`，且把官方左侧栏缩为 `0×0`（规则 8）。
2. 在 `@deepseek-ai/dsh@0.2.3-alpha.3` 下，官方设置页里的「插件管理」入口（`PluginsSettingsLink`）点击后关闭设置弹窗并调用 `ctx.layout.selectPanel('plugins')`，由于第 2 列处于 `display: none`，界面上完全看不到插件管理页；而在 `@deepseek-ai/dsh@0.3.0-rc.1` 下，官方进一步移除了设置里的 `PluginsSettingsLink`，只保留被交易壳隐藏的 `sidebar.panellist` 入口，导致交易壳内插件管理彻底不可达（延续了 [2026-11-21 SDK 0.2.2-rc.5 升级记录](../process/2026-11-21-sdk-upgrade-npm-0.2.2-rc.5.md) 记录的已知缺口）。

## Decision

1. **全局面板居中浮层承载与多面板切换（`@dshtrading/client-ui-trading`）**：
   - `client/index.ts` 通过共享 `panelState` / `panelEntries` 桥接 `ctx.layout.panelInfo` 与有序 `sidebar.panellist` 条目（按 `order` 升序去重，监听槽版本与 `locale` 修订），同时注入 `GlobalPanelHost`（`shell.overlay` `dshtrading-global-panel-host`）与 `SessionRail`。
   - `activePanelId !== null` 时，`GlobalPanelHost` 置位 `body[data-dshtrading-global-panel='on']`，经 `createPortal(..., document.body)` 渲染背景遮罩（`z-index: 840`）与浅灰分层顶栏（`z-index: 851`，`--dsw-alias-bg-layer-1` 底色区分内页白底标题区）。存在 2 个及以上全局面板（如 `plugins` 与 `im-bots`）时，顶栏渲染 `role="tablist"` 一键切换标签栏（点击直接调 `selectPanel` 无缝切换）；仅 1 个面板时退回单标题。点击遮罩、点击关闭钮或按 `Escape`（无更高层 `[role="dialog"]` / `[role="alertdialog"]` / `[role="menu"]` 打开时）调用 `selectPanel(null)` 退出并清理状态标志。
   - `shell-pad.css` 规则 17：在 `body[data-dshtrading-global-panel='on']` 下覆盖规则 9 与规则 11–16，使第 2 列和 `[data-global-panel]` 保持 `display: flex !important`，并将 `[data-global-panel]` 几何尺寸扩宽为 `min(1140px, calc(100vw - 48px)) × min(860px, calc(100vh - 2 * max(24px, var(--dsh-frame-overlay-top, 24px))))`（`position: fixed; z-index: 850`），使官方 `PluginManagerPage` 详情宽度突破 740px 紧凑断点以展示双列布局，同时清零 `--dsh-frame-top-clearance` 与 `--dsh-frame-leading-clearance`。
   - 右缘 `SessionRail` 底部新增常驻快捷入口组（`margin-top: auto`，水平分隔线与上方业务页签隔开）：注入 `selectGlobalPanel` 后常驻展示 `plugins`（`IconPlugins`），并在 `panelEntries` 含 `im-bots` 时动态展示机器人入口（`IconImBot`）。激活态使用 `data-active="true"`（不使用 `aria-pressed`，避免命中 `session-rail.module.css` 对按下态 SVG 的水平镜像规则）。
   - 层级定在 `840`–`851`：严格高于交易壳全部浮层（`25`–`200`）与退役侧栏（`100`），同时严格低于官方 `Modal` / `SettingsPanel`（`1000`）与 `Menu` / `Toast` / `Tooltip`（`1100`），官方安装/卸载弹窗、连接器添加菜单与 IM 扫码弹窗天然叠在上方，不需要任何 DOM 抬升或 `MutationObserver`。
2. **设置页插件管理条件入口（`@dshtrading/client-ui-settings`）**：
   - `client/index.ts` 监听 `main` 与 `settings.section` 槽变化：仅当宿主存在 `main` 面板 `'plugins'`（或 `ctx.get('pluginNavigation', false)`）且宿主自身尚未注册 `settings.section` `id='plugins'` 时，动态注册 `id='dshtrading-plugins'`（`order: 15`，标签 `插件管理` / `Plugins`）及对应的 `settings.section.icon`。这样在 `0.3.0-rc.1` 下补回入口，在自带官方入口的旧宿主下绝不重复注册，在无权限访客模式下自动隐藏。
   - `PluginsLauncherSection` 在挂载时检查是否处于 `PluginManagerPage` 的 `[data-plugin-config]` 详情容器内：若被插件管理详情页嵌套渲染则直接返回 `null`（绝不误触 `close()` 踢出详情页）；在设置弹窗内选中时调用 `openPlugins()` 并在成功后 `close()` 关闭设置弹窗，宿主缺席时保留不可用提示与重试按钮。

## Alternatives considered

- **恢复旧版「借壳塞进设置弹层内部」方案（[2026-11-06 归档记录](../../archived/feature/2026-11-06-settings-plugins-section-borrows-official-page.md)）**：需要把 `[data-global-panel]` 抬到 `z-index: 1100` 盖住设置弹层（`1000`），进而反盖官方「添加插件」`Modal`（`1000`），不得不维护 `ResizeObserver` + `MutationObserver` DOM 层级抬升，脆弱且高度耦合宿主内部样式，否决。
- **直接在展开的右侧 380px 对话列里显示插件管理页**：380px 过窄会导致插件管理页卡片与工具栏严重挤压，且需要强行修改用户对话列折叠偏好与关闭右缘业务面板，破坏交易工作区状态，否决。
- **把入口塞进左侧自选底栏（三按钮并排）**：左侧自选栏宽 272px，英文模式下 `Software updates` + `Plugins` + `Settings` 三列会溢出；放在设置导航栏 `order: 15` 符合用户心智且兼容窄栏。

## Consequences

- 从设置点击「插件管理」或经任意官方通道（如动作卡、插件引用、`pluginNavigation.openList/openBundle`）触发全局面板时，无论对话列是否折叠、右缘页签是否开启，官方 `PluginManagerPage` 均以居中宽幅浮层完整呈现，安装/卸载/配置子弹窗与下拉菜单层级自然正常。
- 依赖官方宿主稳定属性 `[data-global-panel]` 与 `[data-plugin-config]` 以及 `ctx.layout` / `ctx.pluginNavigation` 契约，不引入新的 `@deepseek-ai/*` 外部依赖或纯度门禁例外。
- 验证：`packages/client-ui-settings/test/plugins-launcher.test.tsx`（5 例 BDD）、`packages/client-ui-trading/test/global-panel-host.test.tsx`（6 例 BDD）、`packages/client-ui-trading/test/session-rail-global-panels.test.tsx`（2 例 BDD）、`packages/client-ui-trading/harness/global-panel-host.harness.tsx`（3 态 CDP 实渲含折叠态、多面板切换深色态与关闭恢复），以及实时 `trading-web` CDP 实渲 4 图核验（`SessionRail` 双入口、`1140×816` 插件管理弹窗含连接器与零 `@dshtrading/*` 泄漏、连接器 `+` 菜单 `z-index: 1100`、`im-bots` 机器人页无缝切换，零控制台错误与失败请求）。
