# Agent Note: 自动更新插件——GitHub Releases 检测与家族增量更新

Status: implemented

## Problem

用户要求：实现一个自动更新功能的插件；界面放进右侧边栏的设置界面作为一级菜单；
自动检测 GitHub 上发布的新版本与新版说明；支持增量更新——用户点击更新后直接升级新版本。

发版事实源（既有管线，本变更不改语义）：desktop-release.yml 推 vX.Y.Z tag → 校验
@dshtrading/* 全家族 package.json 版本与 tag 一致 → 构建桌面安装包（mac dmg/zip
arm64+x64、win nsis/zip x64）→ GitHub Release 附全部安装包 + SHA256SUMS.txt。

## Decision

### D1：包归属——单一双面包 @dshtrading/client-ui-updater，base patch insert 行

- 仿 client-ui-trading 先例：一个包同时承载 node 半（/dshtrading/api/updater 桥 +
  更新引擎）与浏览器半（settings.section「软件更新」一级菜单，order 20，排在官方
  general 0 / 交易 8 / models 10 / plugins 15 之后）。
- 市场无关共享行 → base 拥有（铁律 #1）：base/cordis.patch.yml 追加 insert 行
  `dsh-trading-client-ui-updater`；base package.json 补 workspace 依赖（S3 坑 3：
  包名必须进 profile 安装闭包）。
- build-runtime.mjs DIRECT_TRADING_PACKAGES 补 `@dshtrading/client-ui-updater`
  （与 dsh-i18n 同款处理，保证桌面 runtime profile 直装）。

### D2：检测通道——GitHub /releases/latest，无 token

- 公共仓 + 启动后 15s 首查 + 6h 周期（unauthenticated 60 req/h）；
  /releases/latest 天然排除 draft/prerelease（稳定通道语义）。
- **配额用尽是预期状态，不是故障**：该额度按地址计，且每次启动都会查一次，所以
  「连开几次 / 同网其它 GitHub 调用」就能把它打光（2026-10-15 本机实测：403 +
  `x-ratelimit-remaining: 0`、`x-ratelimit-limit: 60`、`x-ratelimit-reset` 给出
  复位时刻）。`fetchLatestRelease` 把 403(remaining=0)/429 归类为
  `GithubRateLimitError` 并带上复位时刻，`UpdaterService` 据此冷却到那一刻
  （无复位线索时 15 分钟兜底），冷却写进 state.json 因而**跨启动存活**——否则每次
  开应用都会再打一次、每轮日志一条 "check failed"。日志相应写成
  `check rate limited: … next attempt after <ISO>`；显式 force（UI 按钮）不冷却。
- 版本比较 = tag vX.Y.Z vs 家族版本（changesets fixed 组，本包自身 package.json
  版本即家族版本；从 import.meta.url 上溯读自己的 manifest）。不可解析的 tag
  fail-closed 视为「不是新版本」。
- 结果持久化 ~/.dsh/trading-updater/state.json（原子写：tmp + rename），错误时保留
  上一次 good latest（badge 不闪）。

### D3：增量通道——发布资产两件套，payload 是「展开目录」而非 tarball

- `updates-manifest-v<tag>.json`（trust anchor）：payload zip 的 sha256/bytes +
  逐包版本清单；`trading-update-v<tag>.zip`：`packages/@dshtrading/<name>/…`
  **已展开的包内容**。
- 为什么不用 tarball：宿主侧需要解 .tgz = tar 解析器（Node 零内置）；展开目录
  payload 只需 fflate unzip（纯 JS 零原生）。CI 侧（pack-update-payload.mjs）用
  系统 tar 展开 vendor tarballs——复杂度放在 CI，运行时零负担。
- 为什么不逐包资产：changesets fixed 组 = 家族锁步升版，逐包「只下变化的」在版本
  维度上永远全量；单 zip 一次请求 + manifest sha256 校验足够。增量性体现在
  「几 MB payload vs 数百 MB 完整安装包」。
- 作用域：只更新 **live profile 的 @dshtrading/* 插件家族**。Electron/Node/dsh
  宿主闭包属于完整安装包通道（bundled resources 只读、mac 未签名排除
  electron-updater/Squirrel 路线）；完整安装包 reseed 语义天然兜底（新版本 stamp
  → 下次启动 reseed 回捆绑 payload）。

### D4：apply 管线——staging + backup swap + 失败整体回滚

1. apply 时重取 release（资产不持久化 + 顺带「仍是最新」守卫，tag 漂移 →
   UPDATER_STALE_TARGET）；
2. 下载 manifest（trust anchor）→ 下载 payload（content-length 进度）→ sha256 +
   bytes 双校验；
3. fflate unzip → zip-slip 防护（拒绝绝对路径/..）→ 包清单与 manifest 交叉校验
   （双向：manifest 缺包/多包都算 CORRUPT）→ 展开进 profile 内 staging；
4. 逐包版本比对（相同跳过）：target → target.updater-bak rename、staging →
   target rename、回读 package.json 版本验证；Windows EPERM/EBUSY/EACCES/ENOTEMPTY
   按 300ms*n 重试 4 次（AV 短暂占用）；
5. 任一包失败：已换的包从备份逐一回滚；staging 恒清理；phase=error + 带码错误信息。
- 新代码在**宿主重启后**生效（运行中宿主的模块已在内存）。桌面壳 preloaded
  `desktop.relaunch()` → app.relaunch() + 正常 before-quit 宿主收尾；浏览器/无壳
  环境显示「请手动重启」。

### D5：环境发现与降级

- 桌面 seeded profile 判定 = 从本包安装位置上溯找到 `.dsh-desktop-seed.json`
  （desktop seeder 写入 live profile root 的标记）；supported = 标记存在 +
  node_modules/@dshtrading 可写。
- 非桌面环境（dev checkout / headless profile）：auto-check 不启动（supported 门），
  UI 降级为版本信息 + 发布页链接；apply 直接 UPDATER_UNSUPPORTED。

### D6：UI 与联动

- 2026-09-14 方向性调整：更新入口从设置一级菜单迁到左侧自选栏底栏（设置按钮旁），
  面板改为 shell.overlay 对话框，新增「有新版」文案——见
  [2026-09-14-updater-entry-in-sidebar](2026-09-14-updater-entry-in-sidebar.md)。
- 设置一级菜单「软件更新」：版本卡（插件家族版本 + 桌面应用版本）→ 检查/状态行 →
  可用更新卡（版本号、发布日期、结构化 Markdown 更新说明、立即更新/发布页链接、
  payload 缺失时明确提示走完整安装包；无可用更新时若当前已安装版本有发布说明，仍展示「当前版本更新说明」与发布页链接）→ 运行中进度条（下载百分比/校验安装不定态）→
  完成卡（重启应用按钮 / 手动重启提示）→ 错误行。
- 轮询策略：面板挂载期 30s（运行中 1.2s），不引 SSE 依赖（ updater 不 inject
  tradingBridge，避免与 shell 的耦合方向反转）。
- 右缘竖条设置页签红点：SessionRail 挂载 + 30min 轮询 /updater/state；设置面板内
  即时动作经 window CustomEvent `dshtrading-update-available` 同步（跨 client 插件
  用 DOM 事件，不 import 彼此模块——colorMode 已有同款先例）。桥缺席 → 永不亮。

### D8：available 现算，不沿用上一次检查的结论（2026-11-08，owner 报告「已升到 0.7.0 仍显示发现新版本 0.7.0」）

- **判据**：`available` 只回答「发布版比**磁盘上装着的**家族版本新吗」。家族版本取
  `<packagesRoot>/client-ui-updater/package.json` 现读——`env.familyVersion` 是宿主启动那一刻
  的快照，增量 apply（或手动换包、完整安装包 reseed）之后进程里仍是旧值。
- **三处共用同一判据**（`availabilityOf`）：check 写回结论时、`GET /state` 快照、
  `POST /apply` 的前置守卫。快照必须现算，否则持久化的 `available: true` 会在宿主重启后
  被原样端出来，面板与右缘红点一直挂着「发现新版本」，直到 TTL（30min）或自动检查（6h）
  才自己纠正；点「立即更新」则白下载一次几 MB 的 payload、再把每个包比一遍全跳过。
- **启动对账**：`start()` 读到的持久化结论与磁盘版本对不上时，就地改写 state.json
  （`reconcilePersistedAvailability`），让「有新版本」这个事实在落盘面上也不残留。
- **验证**：`test/updater-service.test.ts` 4 例——已是最新时快照报 false（latest 仍保留）、
  升级完成后 TTL 内的非强制检查报 false 且不多发 GitHub 请求、已是最新时点立即更新按
  `UPDATER_NO_UPDATE` 拒绝且一次 payload 请求都不发、启动对账把 state.json 改写为 false；
  改动前 4 例全红、改动后绿。

### D9：宿主世代兼容门控与 schema v2 清单隔离（2026-12-01）

- **问题根因**：增量更新只替换 live profile 内 `node_modules/@dshtrading/*`，不更新桌面壳自带 `@deepseek-ai/dsh` 宿主与 Node 运行时。当 `v0.10.1` 将插件依赖升到 `@deepseek-ai/dsh@0.2.3-alpha.3` 时，`<=0.9.1` 桌面壳内置 `0.2.2-rc.5` 在点击增量更新后把全部 `@dshtrading/*` 插件换到 `0.10.1` 并重启，宿主启动时因 peer 不满足而跳过全部交易插件，界面退回原生 DSH。
- **双层防御契约**：
  1. **旧版隔离（资产命名 + schema 2）**：`scripts/pack-update-payload.mjs` 从 `desktop/runtime/host/package.json` 读取精确 `@deepseek-ai/dsh` 版本（并与 `desktop/resources/runtime/VERSION.json` 一致性校验），输出 `updates-manifest-v2-<tag>.json`（`schema: 2` + `host: "@deepseek-ai/dsh@<version>"`）。所有 `<=0.9.1` 旧客户端只认 `updates-manifest-<tag>.json`（`schema: 1`），不会跨宿主世代误拉后续增量包。
  2. **宿主世代校验（`check()` + `snapshot()` + `apply()`/`runApply()`）**：`discoverEnvironmentFrom` 从 `.dsh-desktop-seed.json` 的 `stamp` 解析当前桌面内置宿主版本 `hostVersion`；`UpdaterService` 在 `check()` 抓到 v2 manifest 后即比对 `manifest.host` 与 `env.hostVersion`（任一缺失或不一致即 fail-closed 置 `payloadAvailable: false`、`hostUpgradeRequired: true`、`requiredHostVersion`），UI 提示下载完整安装包而非增量更新；`apply()` 与 `runApply()` 在下载 payload zip 前再次强校验，不匹配即抛 `UPDATER_HOST_UPGRADE_REQUIRED`。
- **验证**：`packages/client-ui-updater/test/{github,updater-service}.test.ts` 与 `scripts/pack-update-payload.test.mjs` 覆盖 manifest schema 2 校验、`stamp` 解析、跨宿主世代阻断、缺失 stamp 降级、apply 二次漂移拦截及打包漂移拒收。

### D10：真实更新说明生成与客户端结构化渲染（2026-12-01）

- **问题根因**：原 `github-release` 仅拼接 `.github/release-preamble.md`（macOS `xattr -cr` 与 Windows SmartScreen 放行提示）和 `--generate-notes` 产出的一行 `Full Changelog` 链接，`packages/*/CHANGELOG.md` 的真实改动没有进入 GitHub Release正文；客户端面板则将 `release.body` 原文当成 `notes` `pre-wrap` 直出，导致用户点击检查更新看到的始终是「怎么绕过签名报错」而不是版本变更说明，跨多版本升级时也无法汇总中间跳过的版本说明。
- **双端管线与标记隔离契约**：
  1. **构建期生成（`scripts/build-release-notes.mjs` + `.github/workflows/desktop-release.yml`）**：`github-release` job 开启 `fetch-depth: 0` 解析上一发布 tag `PREV_TAG` 并执行 `node scripts/build-release-notes.mjs`，在 `(prevTag, tag]` 提交窗口内扫描各包 `packages/*/CHANGELOG.md` 与根 `CHANGELOG.md`，按条目正文跨包去重、剥离 Changesets 模板噪声（`Major/Minor/Patch Changes`、`Updated dependencies`、`@dshtrading/*@x.y.z`），并对反引号外的裸 `@org` 做反引号转义；无 CHANGELOG 条目时降级按类型分组渲染 Conventional Commits（排除 `chore(release)` / `Version Packages`）。输出用 HTML 注释标记清晰分区：发布变更正文包裹于 `<!-- dsh-release-notes:start -->` ... `<!-- dsh-release-notes:end -->`，安装放行提示（`.github/release-preamble.md`）包裹于 `<!-- dsh-install-notes:start -->` ... `<!-- dsh-install-notes:end -->`，底部附 `Full Changelog` 比较链接。
  2. **服务端清洗与全区间跨版本聚合（`packages/client-ui-updater/src/{notes.ts,github.ts,updater-service.ts}`）**：`extractReleaseNotes` 优先裁剪 `dsh-release-notes` 标记区间，对无标记的历史 Release 原样剥除 `dsh-install-notes` 区间、macOS `xattr` / Windows SmartScreen 提示块与 `**Full Changelog**` 尾巴。`github.ts` 的 `fetchRecentReleases` 默认 `per_page=100`，支持按 `maxPages`（默认 5，无 `stopAtVersion` 时为 1）与 `stopAtVersion`（进程当前运行家族版本）有界翻页——命中当前版本以下、单页 raw 记录数不足 `perPage` 或翻页零新增时立即停止。`UpdaterService` 通过 `pickLatestRelease` 选定最高语义版本目标；`buildChangelog` 以运行中版本 `env.familyVersion` 为基线（避免未重启期间多轮后台自动安装覆盖磁盘后丢失中间版本说明），无数量截断地按严格语义版本降序去重聚合 `(env.familyVersion, targetVersion]` 全部有效更新说明；`reconcileLatest` 在启动/读取 `state.json` 时原地清洗历史遗留含安装告警或缺失/过期 `changelog` 的持久化记录，面板「已是最新版本」状态也通过 `notes` 展示当前安装版本的更新说明。
  3. **前端结构化渲染与 KFL 合规（`packages/client-ui-updater/src/client/{ReleaseNotesView.tsx,UpdaterPanel.tsx,updater-panel.module.css,contract.ts,locales.ts}`）**：`ReleaseNotesView` 为零依赖安全 Markdown 渲染器，支持标题、两级无序列表、段落、行内加粗（含嵌套行内代码 pill）、`code` 与 `http(s)` 外链，全程不使用 `dangerouslySetInnerHTML`。`UpdaterPanel` 只要 `changelogEntries.length > 0` 即渲染聚合清单（即使仅剩 1 条非最新中间版本说明也不丢弃），在跨越多版本或展示非最新中间版本时标题渲染 `更新说明（{from} → {to}）`（`notesRangeTitle`），`.notesBox` `max-height` 调至 `340px`；空正文降级提示前往发布页，在已是最新版本且存在当前版本说明时显示「当前版本更新说明」。同步修复客户端 CSS 的全部 5 项 KFL `fail`（`--upd-on-primary`、`--upd-primary-hover`、进度条 `scaleX` + `@keyframes upd-slide` 水平位移与 `prefers-reduced-motion` 兜底）。
- **验证**：`scripts/build-release-notes.test.mjs`（4 例，含 `v0.10.1` CHANGELOG 提取与 commit 回退）、`packages/client-ui-updater/test/notes.test.ts`（3 例）与 `updater-service.test.ts`（19 例含多版本 `changelog`、旧版无标记正文、遗留 `state.json` 清洗）、`kfl scan`（0 `fail`）以及 `harness/updater-panel-notes.harness.tsx`（4 态 CDP 渲染与截图审查：`01-01-available-light`、`02-02-available-dark`、`03-03-host-upgrade`、`04-04-uptodate-notes`）全部通过。

### D11：后台静默自动下载安装与一键重启就绪（2026-12-01）

- **目标与交互升级**：桌面 seeded 环境下检测通过且兼容当前宿主世代的新版时，后端自动下载、校验并安装增量更新包到 live profile，面板与左侧栏直接进入「新版本已就绪，点一下重启即可生效」态；用户无需经历「点更新 → 等下载 → 再点重启」两步打断，同时保留更新面板内的开关与手动通道（禁用自动安装或宿主跨世代需完整安装包时自动退回显式引导）。
- **状态机与持久化契约（`packages/client-ui-updater`）**：
  1. **开关默认值与持久化（`autoInstall`）**：`UpdaterService` 默认 `autoInstall: true`，允许持久化读取/覆盖与构造注入（`UpdaterServiceOptions.autoInstall`）；新增 `POST /dshtrading/api/updater/settings`（JSON `{ autoInstall: boolean }`，越界/非布尔回 `400 UPDATER_INVALID_SETTINGS`）与 `setAutoInstall`，写入 `state.json` 跨重启生效，关闭后立即停用后台触发，重新开启时清零失败记忆并立刻补装当前已检出的兼容新版。
  2. **自动触发与防御边界**：`maybeAutoApply()` 在 `check(false)` / `check(true)` 命中且 `env.supported && autoInstall && !hostUpgradeRequired && payloadAvailable` 时通过共享入口 `beginApply()` 自动拉起 `runApply()`；通过 `autoApplyAttemptedVersion` 守卫防止同一失败版本在周期检查中反复重试死循环（手动 `apply()` 与后续更高版本仍可触发），且跨宿主世代门控（D9）保持一票否决（绝不下载 zip）。
  3. **重启待激活判定与说明保留**：`snapshot()` 导出 `settings.autoInstall`、`restartRequired`（`apply.phase === 'done'` 或磁盘 `installedFamilyVersion()` 新于启动快照 `env.familyVersion`）与 `pendingVersion`；`runApply()` 完成后立即调用 `reconcilePersistedAvailability()` 把 `state.json` 的 `available` 落盘清为 `false`；`reconcileLatest()` 在待重启期改用进程启动版本 `env.familyVersion` 过滤 `changelog`，使重装就绪面板与侧栏打开对话框时依然保留刚刚安装版本的更新说明直到重启完成。
- **双面板联动与侧栏一键重启（`UpdaterPanel` + `packages/client-ui-trading`）**：
  1. `UpdaterPanel` 在版本卡下方提供原生无障碍 `<input role="switch">` 控制 `autoInstall`；在 `running` 态同步保留更新说明；在 `restartRequired` 态渲染绿色 `.doneCard`（「新版本 X.Y.Z 已安装就绪」、更新说明与主按钮「重启应用」）；经 `UPDATE_AVAILABLE_EVENT` 向侧栏广播完整四态（`idle | available | updating | ready`）。
  2. `MarketDock` 将更新角标轮询升级为四态 `UpdateBadgeState`（挂载即查 + 25s 启动首轮补查 + 更新中 2s 高频 + 空闲 5min + `visibilitychange` 节流刷新）；`MarketSidebar` 在就绪态贴底渲染 `.updateReadyBar`（「新版本 X.Y.Z 已就绪」+ 一键「重启」按钮），更新中显示「更新中…」，仅需手动/跨宿主升级时保持红色「有新版」。
- **验证**：`packages/client-ui-updater/test/{updater-service,route-handler}.test.ts` 新增 5 例 BDD 测试（默认自动安装、宿主不匹配阻断、失败防重试死循环、开关持久化与开启补装、`POST /settings` 权限与参数校验）、`packages/client-ui-trading/test/updater-badge-api.test.ts` 4 例、KFL `scan` 与双套件 CDP 10 态实渲（updater 6 态 + sidebar 4 态）全部通过。

### D12：首屏状态置顶、本地时区时间与显式检查/错误反馈（2026-12-15）

- **问题根因**：跨宿主世代阻断（D9）时，`.availableCard` 原先将最高 `340px` 的更新说明框排在操作区与 `hostUpgradeRequired` 提示上方，在 `640px` 弹窗内把关键提示与下载链接整体顶出可视区；`上次检查` 直接对 UTC ISO 字符串切片展示导致东八区落后 8 小时；手动点击「检查更新」命中跨世代新版后既无显式反馈也没有启动下载，且 `actionError` 文本从未在 JSX 中渲染。
- **UI 契约调整（`packages/client-ui-updater`）**：
  1. **首屏置顶与内框控高**：`.availableCard` 与 `.doneCard` 将告警横幅（`.manualNotice`）和操作区（`立即更新` / `前往 GitHub 下载完整安装包` / `重启应用`）置于 `NotesSection` 上方；`.notesBox` `max-height` 收敛至 `168px`（跨宿主人工引导态 `.availableCardManual` 下为 `108px`），确保整个卡片四边圆角与关键操作全部留在 640px 弹窗首屏内，滚动严格限制在更新说明框内部。
  2. **本地时区格式化**：新增纯模块 `src/client/format-time.ts`（`formatLocalDateTime` / `formatLocalDay`），将 `check.at` 与 `publishedAt` 按本地时区格式化为 `YYYY-MM-DD HH:mm:ss` / `YYYY-MM-DD`。
  3. **检查反馈与错误显式呈现**：手动触发 `requestUpdaterCheck(true)` 成功后按结果展示 `checkedManualRequired` / `checkedAvailable` 状态文案；桥请求失败时通过 `role="alert"` 渲染 `actionError` 正文，隐去陈旧「已是最新版本。」并将原检查按钮就地切换为「重试」避免双按钮并列。
- **验证**：`packages/client-ui-updater/test/format-time.test.ts`（3 例 BDD）+ `harness/updater-panel-notes.harness.tsx`（7 态 CDP 实渲含 `cardFits` 断言与 `07-action-error` 校验，并经逐图核检）。

### D13：跨宿主世代运行时覆盖层自动升级（2026-12-15）

- **问题根因**：`@deepseek-ai/dsh` 宿主闭包频繁迭代时，桌面壳（Electron 与 mygo）此前只从安装包只读目录 `resources/runtime/` 加载 `host/` 与 `profile-trading/`，增量更新只换 live profile 的 `@dshtrading/*`，遇到宿主世代变化只能阻断并要求用户手动去 GitHub Releases 重新下载完整安装包。
- **用户目录运行时覆盖层架构（不动 `.app` / `$INSTDIR`）**：
  1. **状态目录与原子指针（`<dshHome>/runtime/`）**：覆盖层落在 `~/.dsh-trading/runtime/releases/<tag>/`（含按平台裁剪的 `host/`、`profile-trading/` 与重算 `profileHash` 的 `VERSION.json`），由原子写入的 `active.json`（`schema: 1`，含 `version`/`tag`/`host`/`nodeMajor`/`minNode`/`runtimeDir`/`status: pending|verified`/`bootAttempts` 与单层 `previous` 备援指针）驱动。不修改已安装的 `.app` 或安装目录，因此不触发 macOS Gatekeeper 弹窗、不破坏本机签名包的 macOS TCC（辅助功能/屏幕录制）授权、不触发 Windows SmartScreen/UAC。
  2. **桌面壳加载、能力握手与试启自动回滚（mygo `desktop/mygo/internal/overlay/overlay.go` + `launch/hostcmd.go` + `shell/shell.go`）**：
     - 桌面壳在派生宿主进程时注入 `DSH_DESKTOP_RUNTIME_OVERLAY=1`、`DSH_DESKTOP_RUNTIME_OVERLAY_DIR=<home>/runtime`、`DSH_DESKTOP_SHELL_KIND=mygo` 与 `DSH_DESKTOP_SHELL_VERSION=<appVersion>`；旧版壳（`<=0.12.4`）未注入该握手，更新器自动 fail-closed 引导做最后一次完整包安装，避免无限重启循环。
     - 启动选路：若安装包自身 `appVersion >= active.version`（用户安装了更新的完整安装包），内置运行时直接接管并清理旧覆盖层；校验 Node 主版本与 `minNode`、路径防穿越（必须严格落在 `releases/` 下）、`hostBin`/`profile-trading/package.json` 与 `VERSION.json` `host` 一致性。
     - 试启健康守卫：`status === 'pending'` 启动前原子递增 `bootAttempts`（上限 2）；在 GUI 就绪前若发生启动失败、超时或进程早退，壳直接回滚至已验证的 `previous` 覆盖层或内置运行时（由 `VERSION.json` stamp 变化触发 `profileAction = reseed` 自动恢复 profile）并立即重试启动，不消耗异常重启预算、不砖机；GUI 就绪后置 `status = 'verified'` 并清理 `releases/` 下历史淘汰目录。
  3. **向后兼容清单扩展与 CI 打包管线（`scripts/pack-runtime-payload.mjs` + `scripts/merge-runtime-manifests.mjs` + `.github/workflows/desktop-release.yml`）**：
     - `updates-manifest-v2-<tag>.json` 维持 `schema: 2`（旧客户端忽略未知字段，继续安全拦截跨宿主升级），新增可选 `runtime: { nodeVersion, nodeMajor, minNode, targets }`。
     - `build-desktop-mac` 复用 `desktop/scripts/prune-mygo-payload.mjs` 打包 `darwin-arm64` / `darwin-x64`、`build-desktop-win` 打包 `win32-x64` 的 `runtime-update-<tag>-<platform>.tar.gz`（macOS 置 `COPYFILE_DISABLE=1` 避免 `._*` 污染）与 sidecar `runtime-meta-*.json`；`github-release` 在生成 `SHA256SUMS.txt` 前由 `merge-runtime-manifests.mjs` 复核磁盘字节数与 SHA-256、强制校验三平台齐全并合入清单，再删除临时 meta 文件。
  4. **更新器流式安装与界面分级引导（`packages/client-ui-updater`）**：
     - 宿主世代相同继续走 ~3.6 MB 轻量 `trading-update-<tag>.zip`；跨宿主世代且满足壳能力握手、平台目标齐全与 Node 兼容时，进入 `updateMode: 'runtime'`，跟随 `autoInstall` 开关自动后台流式落盘下载（不占整包内存）+ SHA-256 校验 + `tar -tzf` 路径白名单拦截 tar-slip + 解压无符号链接与 `VERSION.json` 校验 + 原子写入 `active.json`；`pendingRestartVersion` 与 `availabilityOf` 同步读取 `active.json` 防止重启前重复下载。
     - 仅在旧壳缺握手、Node 跨主版本升级或无平台目标时退回人工完整包，并根据平台匹配精准安装包直链（`dsh-trading-<ver>-{arm64,amd64}.dmg` / `dsh-trading-setup-<ver>-amd64.exe`）。
- **验证**：`desktop/mygo/internal/overlay/overlay_test.go` + `launch/hostcmd_test.go`（含 Go 交叉编译 `darwin/arm64`、`darwin/amd64` 与 `windows/amd64`）、`scripts/pack-runtime-payload.test.mjs`、`packages/client-ui-updater/test/runtime-overlay-updater.test.ts` 与 `harness/updater-panel-notes.harness.tsx`（10 态 CDP 实渲含跨宿主可更新、运行时流式下载字节进度、旧壳精准直链回退三态，并经独立视觉逐图核验）全部通过。

### D14：同宿主运行时兼容性指纹（`runtimeCompat`）与同版本运行时自愈（2026-12-31）

- **问题根因**：`v0.13.5` 与 `v0.14.0` 打包的 `@deepseek-ai/dsh` 版本号同为 `0.4.1-alpha.1`，但 `v0.14.0`（`fdff237c`）移出了 5 个宿主裁剪包（`dsh-client-ui-connectors`、`dsh-mcp-account`、`dsh-client-ui-connector-account`、`dsh-cli-account`、`dsh-upstream-skills`）并在 `profile-trading` 新增了 `@deepseek-ai/dsh-im-bundle`。更新器此前仅凭 `manifest.host === env.hostVersion` 判断通道，导致 `v0.13.5 → v0.14.0` 走轻量 `plugins` 通道（仅替换 `@dshtrading/*`），漏补宿主包与 `dsh-im-bundle`，用户在插件管理页看不到「连接器」分组与「IM 机器人」。
- **平台无关兼容性指纹（`computeRuntimeCompat`）**：
  - `desktop/src/runtime.cjs` 导出 `computeRuntimeCompat({ host, profileDir, prunedBuiltins })`，对 `{ schema: 1, host, prunedBuiltins, profileBundles, profileExternalDeps, tradingExternalDeps }`（剔除 `@dshtrading/*` 自身版本、源码与内部互引，仅覆盖宿主版本号、排序去重的物理裁剪清单、`dsh.profile.bundles`、`profile-trading` 非 `@dshtrading/*` 依赖及各 `@dshtrading/*` 包的非 `@dshtrading/*` `dependencies` / `optionalDependencies`）做 SHA-256，与构建平台和 `@dshtrading/*` 代码迭代解耦。
  - `desktop/scripts/build-runtime.mjs` 将 `runtimeCompat` 写入 `VERSION.json`（随 `stage-mygo-payload.mjs` 原样带入安装包，不改 Go 壳二进制，旧壳 `json.Unmarshal` 自动忽略未知字段）；`scripts/pack-update-payload.mjs` 维持 `schema: 2`（DP-23 增量演进）写入可选 `runtimeCompat`；`scripts/pack-runtime-payload.mjs` 在按平台裁剪后重算并校验 `sourceStamp.runtimeCompat` 零漂移，写入包内 `VERSION.json` 与 `runtime-meta-*.json`；`scripts/merge-runtime-manifests.mjs` 保持零外部依赖，强校验三平台 `runtimeCompat` 一致且与基础清单匹配后再合入 `updates-manifest-v2-<tag>.json`。
- **更新器判定、防覆盖守卫与同版本自愈（`packages/client-ui-updater`）**：
  - `discoverEnvironmentFrom` 经 `hostEntrypoint`（缺省 `process.argv[1]`，同时断言目录含 `VERSION.json` 与 `host/node_modules/@deepseek-ai/dsh/lib/bin.js`）解析运行中 `runtimeCompat`，并从 `DSH_DESKTOP_SHELL_VERSION` 或 `.dsh-desktop-seed.json` 提取 `shellVersion`。
  - `parseUpdateManifest` 校验可选 64 位十六进制 `runtimeCompat`；`extractAndVerifyRuntimeArchive` 在清单携带 `runtimeCompat` 时复核压缩包内 `VERSION.json` 一致性，`activateStagedRuntimeOverlay` 将 `runtimeCompat` 持久化到 `active.json`（含 `previous`）。
  - `UpdaterService.runtimeCompatibility` 同时要求 `host` 与 `runtimeCompat`（当清单声明时）一致才允许走 `plugins` 通道；否则切换 `updateMode: 'runtime'` 或 fail-closed 降级人工引导（区分 `host_upgrade`、`runtime_upgrade`、`shell_unsupported`、`node_upgrade`）。
  - `canOverlayVersion` 对齐 `desktop/mygo/internal/overlay/overlay.go` 的 `bundled >= active` 覆盖规则：目标版本不高于 `shellVersion` 时不暂存会被启动即丢弃的覆盖层。
  - **同版本自愈与旧 TTL 一次性绕过**：`v0.13.5` 壳已通过旧增量更新把 `@dshtrading/*` 升到新版但 `VERSION.json` 仍缺 `runtimeCompat` 时，`checkFresh()` 在 `env.runtimeCompat === undefined && latest.runtimeCompatChecked !== true && canOverlayVersion(latest.version)` 下一次性绕过旧 TTL 重查；`availabilityOf` 与 `pendingRestartVersion` 支持 `runtimeUpgradeRequired === true && latest.version === installed && shellVersion < latest.version` 的同版本覆盖层自动修复、重启前 `pendingOverlaySatisfies` 防重复下载，以及重启进入 verified 新运行时后清零状态收敛；`UpdaterPanel` 新增 `runtimeRepairAvailable`、`runtimeChangeNotice`、`runtimeUpgradeRequired`、`runtimeShellUnsupported` 四条 `zh`/`en`（及 `zh-CN`）文案。

### D7：i18n 与门禁

- 新命名空间 dshtrading.updater：本包 locales.ts zh/en 单一来源（typed register）；
  i18n-audit PACKAGES 加行；dsh-i18n 中心包 import + PACKAGES 映射（zh-CN ≡ zh
  零拷贝）。client 文件零 CJK 字符串（全部走词典）。

## 影响面 / 风险

- live profile node_modules 原地换目录：运行中宿主的已加载模块不受影响（inode 级）；
  失败可回滚；最坏情况 = 完整安装包重装覆盖。
- reseed 交互：updater 只动 node_modules/@dshtrading/*，不动 manifests/patch 文件，
  .dsh-desktop-seed.json 保持原 stamp → 不会诱发 reseed（reseed 只由完整安装包
  stamp 变更触发，且发生时 updater 增量被覆盖为更新版本，语义正确）。
- payload 与安装包同源（CI 从 prepare-runtime 的 vendor tarballs 打包），不存在
  「增量版本与安装包版本漂移」。

## 验证

- pnpm --filter @dshtrading/client-ui-updater test：20 用例全绿（semver、GitHub
  manifest 解析、check TTL/错误保留、apply 全管线——假 profile + 真实 zip + stub
  fetch：换包/装新包/跳过同版/备份清理、锁定目录失败回滚、stale-target 守卫；
  2026-10-15 增 4 例覆盖配额面：403+remaining=0 归类并带复位时刻、无配额线索的
  403 仍是普通失败、进程内冷却（含 force 绕过）、冷却跨重启存活与无复位线索时的
  兜底冷却）。
- 配额面真机实测（2026-10-15，无头宿主 + 隔离 home）：宿主 stdout 打出
  `[dshtrading-updater] check rate limited: GitHub API 403 rate limit for
  zhu1090093659/dsh-trading releases/latest, next attempt after
  2026-10-15T13:22:37.000Z`，该时刻与同一分钟用 curl 实测的 `x-ratelimit-reset`
  （1792070557）逐秒一致；再用本地 403 stub（`DSH_TRADING_UPDATE_API_BASE`）连起
  两次宿主：第一轮一条 rate-limited 行，第二轮零探测、零日志。
- scripts/pack-update-payload.mjs 本地实跑（v0.1.1 + base 包）：manifest sha256/
  包清单正确，zip 布局 packages/@dshtrading/base/…。
- pnpm -r build 全绿；pnpm -r test 全绿；pnpm i18n:check 全绿；typecheck-gate 不升。

## 未竟事项（后续候选）

- 更新通道稳定性设置（检查频率/仅 Wi-Fi 类策略）——目前固定 6h，无持久化设置项。
- 随包 Node 主版本与原生壳二进制的跨世代升级——当前覆盖层覆盖 `@deepseek-ai/dsh` 宿主与插件闭包，Node 跨主版本仍通过精准直链完整安装包完成。


## Alternatives considered

<!-- agent-note-format: alternatives-not-recorded (pre-format Agent Note) -->


## Consequences

- 用户可一键获取最新版本并自动校验 sha256 签名更新；
- 增量更新机制保障了本地用户数据与配置在升级过程中的完整留存。
