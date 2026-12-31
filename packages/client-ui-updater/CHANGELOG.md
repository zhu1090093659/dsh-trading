# @dshtrading/client-ui-updater

## 0.14.1

### Patch Changes

- **图表策略信号接入 Host SSOT 与 Agent 投屏联动**：移除 `QuoteStage` 硬编码 EMA(12/26) 占位信号，在 `@dshtrading/strategies` 新增持久化 `ChartSignalStore` 与 `strategy_activate` / `strategy_deactivate` 工具（`strategy_list` 同步返回激活状态），在 `@dshtrading/bot-api` 提供 `GET / PUT / DELETE /chart/signals` 与 `'chart'` SSE 失效同步，前端以 `SignalPicker` 支持全名册单选策略、浮点步进参数编辑与按标的覆盖/恢复全局。
- **同宿主运行时兼容性指纹（`runtimeCompat`）与同版本运行时自愈**：在桌面构建、运行时覆盖包打包与清单合并阶段计算并校验平台无关的 `runtimeCompat` 指纹；更新器同时校验宿主版本与 `runtimeCompat`，当同宿主下内置裁剪清单或外部依赖变化时自动切换至运行时覆盖层，并支持已通过旧增量升至同版本但缺失新运行时包的客户端自动自愈。
- **内置交易技能整合与插件隔离（15 → 9）**：将全部交易运行时技能收敛至插件包内（`@dshtrading/base` 8 项 + `@dshtrading/kit-crypto` 1 项），移除仓库 `.agents/skills/` 中的交易技能避免泄漏至其它 harness，合并 6 份市场风控清单为统一的 `trading-risk-checklist` + 分市场参考文档，清理过时脚本与重复副本并补齐完整性与防泄漏测试门禁。
- **测试稳定性与跨平台兼容修复**：放宽指标 `BUG-139` 真实 VM PBT 超时下限并修复 `kit-helpers` 技能路径断言在 Windows 路径分隔符下的兼容性问题。
  - @dshtrading/dsh-home@0.14.1

## 0.14.0

### Patch Changes

- @dshtrading/dsh-home@0.14.0

## 0.13.5

### Patch Changes

- **升级 DSH 宿主与 SDK 世代至 `0.4.1-alpha.1`**：全家族 `@deepseek-ai/*` 依赖闭包与桌面运行时对齐 `0.4.1-alpha.1`，移除上游已删除的 `preset-cordis` 覆盖，裁剪未挂载的 `@deepseek-ai/dsh-tool-cua`，完成 `ctx.use()` 迁移并适配「会话模式」设置入口。
- **完善 Windows 安装目录保护与 0.4.1 主题圆角适配**：Windows MyGo 壳向宿主注入 `DSH_DESKTOP_INSTALLATION_DIRECTORY` 并在 `workspace-controller` 覆盖中匹配 `trading-web` profile；修复 5 个样式模块中的 7 个幻影 `--dsw-alias-*` 令牌，并为 15 个样式模块的 32 处圆形、胶囊与开关规则补齐 `corner-shape: round`。
  - @dshtrading/dsh-home@0.13.5

## 0.13.4

### Patch Changes

- @dshtrading/dsh-home@0.13.4

## 0.13.3

### Patch Changes

- @dshtrading/dsh-home@0.13.3

## 0.13.2

### Patch Changes

- @dshtrading/dsh-home@0.13.2

## 0.13.1

### Patch Changes

- @dshtrading/dsh-home@0.13.1

## 0.13.0

### Patch Changes

- @dshtrading/dsh-home@0.13.0

## 0.12.8

### Patch Changes

- @dshtrading/dsh-home@0.12.8

## 0.12.7

### Patch Changes

- @dshtrading/dsh-home@0.12.7

## 0.12.6

### Patch Changes

- @dshtrading/dsh-home@0.12.6

## 0.12.5

### Patch Changes

- **应用内跨宿主运行时覆层自动升级（`@dshtrading/client-ui-updater`）**：支持在检测到跨宿主世代升级时自动下载并解压对应平台的 `runtime-update-<tag>-<platform>.tar.gz` 到用户可写目录 `~/.dsh-trading/runtime/`，遵循「自动下载安装」开关并在下次启动由桌面壳自动切换；同时兼容新旧安装包命名直链下载。
- **全面切换原生 MyGo 桌面壳并统一命名为 `dsh-trading`**：移除旧 Electron 壳实现，macOS（arm64/amd64）与 Windows（amd64）安装包与应用名统一为 `dsh-trading`（去除 `Mygo` 后缀），并在 Go 壳内建 0ms 系统代理引导。
- **MyGo 升级至 `v1.0.0-beta.13` 与原生特性优化**：采用原生单实例锁与 Windows 二次唤醒、系统代理 PAC/WPAD 兜底、原生 WebView2 预检、防休眠锁（`Power.KeepRunning`）、窗口尺寸位置记忆（`StateKey`）、中英双语安装向导，以及构建期 `-version` 注入。
  - @dshtrading/dsh-home@0.12.5

## 0.12.4

### Patch Changes

- **软件更新面板优化（`@dshtrading/client-ui-updater`）**：将跨宿主世代升级告警与操作按钮（立即更新 / 前往 GitHub 下载完整安装包 / 重启应用）置顶到更新说明上方并收紧说明框高度，确保 640px 弹窗首屏可见；「上次检查」与发布日期改为本地时区格式化；手动点击检查更新增加显式状态反馈并渲染 `actionError` 错误提示。
- **插件管理入口恢复与全局面板浮层呈现（`@dshtrading/client-ui-trading` / `@dshtrading/client-ui-settings`）**：新增 `GlobalPanelHost` 与 `shell-pad.css` 规则 17，在对话列折叠或右缘页签开启时仍以居中宽幅浮层完整呈现官方插件管理页（层级低于官方安装/卸载弹窗与下拉菜单）；在设置页按宿主能力条件注册「插件管理」入口，并隔离插件详情页嵌套渲染避免误关闭。
  - @dshtrading/dsh-home@0.12.4

## 0.12.3

### Patch Changes

- @dshtrading/dsh-home@0.12.3

## 0.12.2

### Patch Changes

- @dshtrading/dsh-home@0.12.2

## 0.12.1

### Patch Changes

- @dshtrading/dsh-home@0.12.1

## 0.12.0

### Patch Changes

- @dshtrading/dsh-home@0.12.0

## 0.11.0

### Minor Changes

- 0.11.0 新增多股同列跨市场同屏监控视图，升级 DV-ZScore 盘中触价模式并完善跨版本更新日志聚合：

  - **多股同列同屏监控视图与宿主持久化**：中栏新增「多股同列」页签，支持 `1x2` / `2x2` / `3x2` / `3x3` 布局，同屏展示跨市场实时分时、VWAP 均价线、昨收对称三色双轴与成交量副图；支持单格独立切换 K 线周期与指标、搜索换股、拖拽换位、单格放大、跨格十字线联动及自选分组分页载入；布局状态持久化至宿主 `dsh-home` 并在重启后自动恢复，分时 `1m` 取数异常时按市场自动降级 `5m`，QMT 非日线网关离线严格 fail-closed。
  - **DV-ZScore 盘中触价与未收盘 K 线处理**：主图预置指标新增「盘中触价 / 收盘确认」触发时机选项（默认盘中触价），挂单轨线锁定前收盘参数避免盘中漂移，极端恐慌态自动回退收盘减速确认；优化当日未收盘实时柱的停牌与一字板判定。
  - **更新器跨版本全量说明聚合**：跨多版本升级时自动翻页收集并完整聚合当前运行版本至目标版本之间的全部更新日志，面板标题清晰标注版本跨度。

### Patch Changes

- @dshtrading/dsh-home@0.11.0

## 0.10.3

### Patch Changes

- 新增后台自动下载安装与侧栏一键重启更新能力：

  - **默认静默下载并安装兼容增量更新**：桌面端检测到宿主世代兼容的新版本后自动在后台完成下载、SHA-256 校验与插件包安装，无需手动点击「立即更新」等待下载；更新面板新增「检测到新版本后自动下载安装」开关（默认开启，持久化生效），跨宿主世代版本仍严格阻断增量覆盖并提示下载完整安装包。
  - **侧栏实时状态与一键重启条**：左侧栏实时同步更新中与安装就绪状态；新版本在后台安装就绪后，侧栏底部显示「新版本已就绪 + 重启」快捷条，点一下「重启」即可立即生效，点开更新面板可查看刚安装版本的完整结构化更新说明。
  - @dshtrading/dsh-home@0.10.3

## 0.10.2

### Patch Changes

- 升级软件更新检查与安全门控：

  - **真实更新说明与结构化渲染**：发布流程改从工作区 `CHANGELOG.md` 提取去重变更并与安装放行提示隔离；应用内更新面板自动清洗旧版安装告警与 `Full Changelog`、跨版本汇总已跳过版本的更新日志，并以结构化 Markdown 样式渲染新版本及当前版本说明。
  - **宿主世代兼容门控与 schema v2 清单隔离**：增量更新清单升级为 `updates-manifest-v2-<tag>.json`（`schema: 2`），启动与更新前后强制校验内置 `@deepseek-ai/dsh` 宿主世代；跨宿主世代版本自动阻断增量覆盖并引导下载完整安装包，避免更新后插件失效退回原生界面。
  - @dshtrading/dsh-home@0.10.2

## 0.10.1

### Patch Changes

- @dshtrading/dsh-home@0.10.1

## 0.10.0

### Minor Changes

- 0.10.0 升级适配 DSH SDK 0.2.3-alpha.3 世代（React 19 / Node 24），新增 DV-ZScore 主图建仓指标并加固 ETF 托底与交易界面体验。

  - **SDK 0.2.3-alpha.3 / React 19 / Node 24 适配**：全家族对齐 `@deepseek-ai` 0.2.3-alpha.3 与 Cordis 4.2 世代；`@dshtrading/api` 统一导出 `registerToolIfAbsent`，`@dshtrading/base` 与 `@dshtrading/bot-api` 迁移至可组合根工具注册表与 `ToolExecutionPipeline`；五处 HTTP 路由迁至 `dsh-host-webserver` `auth: 'required'` peer 准入；桌面运行载荷与 CI 统一到 Node 24（v24.22.3）并更新 mygo 平台包裁剪映射。
  - **`@dshtrading/indicators` / `@dshtrading/client-ui-trading`**：新增 DV-ZScore 主图预设指标，支持按标的保存参数、按起始日渲染、对称做空建仓及按手数与周期动态调整基础仓位；交易界面默认折叠启动对话栏。
  - **`@dshtrading/kit-cn`**：修复 ETF 托底空缓存投毒与单所断崖问题，增加成分清单完整性校验与缺口自愈。

### Patch Changes

- @dshtrading/dsh-home@0.10.0

## 0.9.1

### Patch Changes

- @dshtrading/dsh-home@0.9.1

## 0.9.0

### Patch Changes

- Updated dependencies
  - @dshtrading/dsh-home@0.9.0

## 0.8.0

### Patch Changes

- @dshtrading/dsh-home@0.8.0

## 0.7.1

### Patch Changes

- 0.7.0 之后主干的四处现场修复（桌面壳 mygo 与根测试入口的改动不随包分发，不进包产物）。

  - **`@dshtrading/base`**：两阶段启动器适配宿主 0.2.2。宿主把 `tools` 从
    `system-prompt/assemble` 装配体里移走（服务在瀑布之后自行追加），`assembled.tools.map`
    直接抛 TypeError，研究员及其委派预设**每次首轮都崩**——改为读 `agent.ctx.tools.definitions(agent)`
    做组合判定。恢复首轮工具收窄：组装期已拿不到能影响本步的裁剪杠杆（返回的 tools 被丢弃），
    改为 `agent/status` 首次 running 时对未晋升会话 `agent.ctx.tools.restrict({ allow })`，
    限制在 `step/end`、`turn/end` 同步释放。trading-web 真机取证：研究员与委派预设首轮
    request/header 均为三个工具，模型调用一次工具后下一轮 139，宿主重启后续会话首轮仍 139。
    回归用例 `test/tool-bootstrap-assemble.test.ts`。

  - **`@dshtrading/client-ui-updater`**：`available` 改为按磁盘版本现算。它原本是上次检查那一刻的
    结论、家族版本却取宿主启动快照，增量 `apply` 或换包/reseed 之后 `state.json` 与内存里的
    `available: true` 都不再成立，右缘红点与面板一直挂着「发现新版本 X」，点「立即更新」还会
    白下载同一版 payload。家族版本改从 `client-ui-updater/package.json` 现读，`check`/`GET /state`/
    `POST /apply` 共用 `availabilityOf` 一个判据；`start()` 对账并就地改写 `state.json`。回归 4 例。

  - **`@dshtrading/client-ui-trading`**：KDAS 关键日线增删当场生效。主图叠加序列只在「组首次出现」时
    按当时输出集建立，而每条关键日是独立输出键，新增拿不到序列、移除撤不下序列，用户只能整页刷新；
    `syncIndicators` 改为组内输出结构 diff（先建缺席输出序列、再撤消失的输出序列、最后统一刷新），
    既有序列引用不变，视窗与 ticker 推进不受影响。借壳期间（`body[data-dshtrading-plugin-host='on']`）
    把会话列与主面板重新显形，插件整页不再失去布局盒。

  - **`@dshtrading/client-ui-settings`**：插件分区等待多出 `blocked` 结论——有内容但拿不到布局盒时
    超时点报「插件页被当前布局遮住」并给重试按钮，布局盒回来自动接管，慢、坏、被遮三种情形都不留白屏。
  - @dshtrading/dsh-home@0.7.1

## 0.7.0

### Patch Changes

- @dshtrading/dsh-home@0.7.0

## 0.6.3

### Patch Changes

- @dshtrading/dsh-home@0.6.3

## 0.6.2

### Patch Changes

- @dshtrading/dsh-home@0.6.2

## 0.6.1

### Patch Changes

- @dshtrading/dsh-home@0.6.1

## 0.6.0

### Patch Changes

- @dshtrading/dsh-home@0.6.0

## 0.5.0

### Patch Changes

- @dshtrading/dsh-home@0.5.0

## 0.4.1

### Patch Changes

- @dshtrading/dsh-home@0.4.1

## 0.4.0

### Patch Changes

- @dshtrading/dsh-home@0.4.0

## 0.3.0

### Patch Changes

- @dshtrading/dsh-home@0.3.0

## 0.2.1

### Patch Changes

- @dshtrading/dsh-home@0.2.1

## 0.2.0

### Patch Changes

- @dshtrading/dsh-home@0.2.0

## 0.1.6

### Patch Changes

- Updated dependencies [770878d]
  - @dshtrading/dsh-home@0.1.6

## 0.1.5

## 0.1.4

## 0.1.3

## 0.1.2
