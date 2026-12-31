# @dshtrading/client-ui-trading

## 0.14.1

### Patch Changes

- **图表策略信号接入 Host SSOT 与 Agent 投屏联动**：移除 `QuoteStage` 硬编码 EMA(12/26) 占位信号，在 `@dshtrading/strategies` 新增持久化 `ChartSignalStore` 与 `strategy_activate` / `strategy_deactivate` 工具（`strategy_list` 同步返回激活状态），在 `@dshtrading/bot-api` 提供 `GET / PUT / DELETE /chart/signals` 与 `'chart'` SSE 失效同步，前端以 `SignalPicker` 支持全名册单选策略、浮点步进参数编辑与按标的覆盖/恢复全局。
- **同宿主运行时兼容性指纹（`runtimeCompat`）与同版本运行时自愈**：在桌面构建、运行时覆盖包打包与清单合并阶段计算并校验平台无关的 `runtimeCompat` 指纹；更新器同时校验宿主版本与 `runtimeCompat`，当同宿主下内置裁剪清单或外部依赖变化时自动切换至运行时覆盖层，并支持已通过旧增量升至同版本但缺失新运行时包的客户端自动自愈。
- **内置交易技能整合与插件隔离（15 → 9）**：将全部交易运行时技能收敛至插件包内（`@dshtrading/base` 8 项 + `@dshtrading/kit-crypto` 1 项），移除仓库 `.agents/skills/` 中的交易技能避免泄漏至其它 harness，合并 6 份市场风控清单为统一的 `trading-risk-checklist` + 分市场参考文档，清理过时脚本与重复副本并补齐完整性与防泄漏测试门禁。
- **测试稳定性与跨平台兼容修复**：放宽指标 `BUG-139` 真实 VM PBT 超时下限并修复 `kit-helpers` 技能路径断言在 Windows 路径分隔符下的兼容性问题。
- Updated dependencies
  - @dshtrading/strategies@0.14.1
  - @dshtrading/indicators@0.14.1
  - @dshtrading/api@0.14.1
  - @dshtrading/holdings@0.14.1
  - @dshtrading/knowledge@0.14.1
  - @dshtrading/router@0.14.1
  - @dshtrading/watchlist@0.14.1

## 0.14.0

### Minor Changes

- **优化内置插件管理界面与系统核心包治理**：拓宽全局面板居中浮层至 `1140×860` 以展示插件详情双列布局，顶栏改用分层底色并在多全局面板并存时提供一键切换标签栏；右缘 `SessionRail` 底部新增「插件管理」与动态「机器人」快捷入口；在 `pluginManager` 服务边界默认隐藏 11 个系统核心/内嵌界面组合包并禁止禁用或卸载 10 个核心 `@dshtrading/*` 系统包（显式 `names` 查询与诊断仍保留）。
- **接入官方 MCP 连接器管理能力**：恢复 `cli-account`、`upstream-skills`、`mcp-account` 与 `ui-connector-account` 宿主行并在 GUI 层挂载 `@deepseek-ai/dsh-client-ui-connectors`，开箱开放「连接器」分区（支持添加/导入自定义 MCP 服务器与按需安装飞书、企业微信、钉钉、腾讯会议、Notion、腾讯文档、Linear 等 7 个官方连接器），同步调整桌面端载荷裁剪清单（`86 → 81`）。
- **接入官方 IM 机器人插件**：在桌面 `profile-trading` 种子与 GUI profile 接入 `@deepseek-ai/dsh-im-bundle@0.4.1-alpha.1`（支持飞书/Lark 与 QQ 机器人，会话统一经宿主审批闸门风控，且保持无 GUI 的 bot 安装闭包隔离）。

### Patch Changes

- @dshtrading/api@0.14.0
- @dshtrading/holdings@0.14.0
- @dshtrading/indicators@0.14.0
- @dshtrading/knowledge@0.14.0
- @dshtrading/router@0.14.0
- @dshtrading/strategies@0.14.0
- @dshtrading/watchlist@0.14.0

## 0.13.5

### Patch Changes

- **完善 Windows 安装目录保护与 0.4.1 主题圆角适配**：Windows MyGo 壳向宿主注入 `DSH_DESKTOP_INSTALLATION_DIRECTORY` 并在 `workspace-controller` 覆盖中匹配 `trading-web` profile；修复 5 个样式模块中的 7 个幻影 `--dsw-alias-*` 令牌，并为 15 个样式模块的 32 处圆形、胶囊与开关规则补齐 `corner-shape: round`。
  - @dshtrading/api@0.13.5
  - @dshtrading/holdings@0.13.5
  - @dshtrading/indicators@0.13.5
  - @dshtrading/knowledge@0.13.5
  - @dshtrading/router@0.13.5
  - @dshtrading/strategies@0.13.5
  - @dshtrading/watchlist@0.13.5

## 0.13.4

### Patch Changes

- **升级 DSH 宿主与 SDK 世代至 `0.4.0-rc.2`**：全家族 `@deepseek-ai/*` 依赖闭包与桌面运行时同步升级至 `0.4.0-rc.2`，同步获得上游 POSIX 新建文本文件 `0644` 权限与已完成轮次分叉按钮恢复等修复。
- **收紧桌面壳样式重算边界（F.2）**：将 `shell-pad.css` 的 `contain: layout style` 与 macOS 顶部留白重置收敛到独立 `[data-global-panel]` 规则，隔离全局面板重排并消除 macOS 额外前置留白。
- **完善首页历史会话检索与 0.4.0 输入框视觉适配**：`HomeHistory` 检索接入 `searchStream` 500 码元裁剪、增量分页与索引重建中自动续查提示；补齐 0.4.0 无边框 `InputBar` 场景下 `--dsw-elevation-stroke-color` 融合边框取色与浅色模式退化色，消除历史会话面板与搜索框的黑色硬边。
  - @dshtrading/api@0.13.4
  - @dshtrading/holdings@0.13.4
  - @dshtrading/indicators@0.13.4
  - @dshtrading/knowledge@0.13.4
  - @dshtrading/router@0.13.4
  - @dshtrading/strategies@0.13.4
  - @dshtrading/watchlist@0.13.4

## 0.13.3

### Patch Changes

- @dshtrading/api@0.13.3
- @dshtrading/holdings@0.13.3
- @dshtrading/indicators@0.13.3
- @dshtrading/knowledge@0.13.3
- @dshtrading/router@0.13.3
- @dshtrading/strategies@0.13.3
- @dshtrading/watchlist@0.13.3

## 0.13.2

### Patch Changes

- **主图指标读数按指标独立分行展示**：单股行情主图顶部读数区改为一指标一行并采用 CSS Grid/Subgrid 两列对齐（左列加粗指标标题、右列各分量读数与行尾「?」使用说明按钮），去除分量前重复拼接的指标名前缀；窄屏折行自动悬挂缩进不侵入标题列，同时保持跨锚点悬停零高度抖动并补齐深色主题双色解析。
  - @dshtrading/api@0.13.2
  - @dshtrading/holdings@0.13.2
  - @dshtrading/indicators@0.13.2
  - @dshtrading/knowledge@0.13.2
  - @dshtrading/router@0.13.2
  - @dshtrading/strategies@0.13.2
  - @dshtrading/watchlist@0.13.2

## 0.13.1

### Patch Changes

- @dshtrading/api@0.13.1
- @dshtrading/holdings@0.13.1
- @dshtrading/indicators@0.13.1
- @dshtrading/knowledge@0.13.1
- @dshtrading/router@0.13.1
- @dshtrading/strategies@0.13.1
- @dshtrading/watchlist@0.13.1

## 0.13.0

### Patch Changes

- @dshtrading/api@0.13.0
- @dshtrading/holdings@0.13.0
- @dshtrading/indicators@0.13.0
- @dshtrading/knowledge@0.13.0
- @dshtrading/router@0.13.0
- @dshtrading/strategies@0.13.0
- @dshtrading/watchlist@0.13.0

## 0.12.8

### Patch Changes

- @dshtrading/api@0.12.8
- @dshtrading/holdings@0.12.8
- @dshtrading/indicators@0.12.8
- @dshtrading/knowledge@0.12.8
- @dshtrading/router@0.12.8
- @dshtrading/strategies@0.12.8
- @dshtrading/watchlist@0.12.8

## 0.12.7

### Patch Changes

- @dshtrading/api@0.12.7
- @dshtrading/holdings@0.12.7
- @dshtrading/indicators@0.12.7
- @dshtrading/knowledge@0.12.7
- @dshtrading/router@0.12.7
- @dshtrading/strategies@0.12.7
- @dshtrading/watchlist@0.12.7

## 0.12.6

### Patch Changes

- @dshtrading/api@0.12.6
- @dshtrading/holdings@0.12.6
- @dshtrading/indicators@0.12.6
- @dshtrading/knowledge@0.12.6
- @dshtrading/router@0.12.6
- @dshtrading/strategies@0.12.6
- @dshtrading/watchlist@0.12.6

## 0.12.5

### Patch Changes

- @dshtrading/api@0.12.5
- @dshtrading/holdings@0.12.5
- @dshtrading/indicators@0.12.5
- @dshtrading/knowledge@0.12.5
- @dshtrading/router@0.12.5
- @dshtrading/strategies@0.12.5
- @dshtrading/watchlist@0.12.5

## 0.12.4

### Patch Changes

- **软件更新面板优化（`@dshtrading/client-ui-updater`）**：将跨宿主世代升级告警与操作按钮（立即更新 / 前往 GitHub 下载完整安装包 / 重启应用）置顶到更新说明上方并收紧说明框高度，确保 640px 弹窗首屏可见；「上次检查」与发布日期改为本地时区格式化；手动点击检查更新增加显式状态反馈并渲染 `actionError` 错误提示。
- **插件管理入口恢复与全局面板浮层呈现（`@dshtrading/client-ui-trading` / `@dshtrading/client-ui-settings`）**：新增 `GlobalPanelHost` 与 `shell-pad.css` 规则 17，在对话列折叠或右缘页签开启时仍以居中宽幅浮层完整呈现官方插件管理页（层级低于官方安装/卸载弹窗与下拉菜单）；在设置页按宿主能力条件注册「插件管理」入口，并隔离插件详情页嵌套渲染避免误关闭。
  - @dshtrading/api@0.12.4
  - @dshtrading/holdings@0.12.4
  - @dshtrading/indicators@0.12.4
  - @dshtrading/knowledge@0.12.4
  - @dshtrading/router@0.12.4
  - @dshtrading/strategies@0.12.4
  - @dshtrading/watchlist@0.12.4

## 0.12.3

### Patch Changes

- @dshtrading/api@0.12.3
- @dshtrading/holdings@0.12.3
- @dshtrading/indicators@0.12.3
- @dshtrading/knowledge@0.12.3
- @dshtrading/router@0.12.3
- @dshtrading/strategies@0.12.3
- @dshtrading/watchlist@0.12.3

## 0.12.2

### Patch Changes

- @dshtrading/api@0.12.2
- @dshtrading/holdings@0.12.2
- @dshtrading/indicators@0.12.2
- @dshtrading/knowledge@0.12.2
- @dshtrading/router@0.12.2
- @dshtrading/strategies@0.12.2
- @dshtrading/watchlist@0.12.2

## 0.12.1

### Patch Changes

- @dshtrading/api@0.12.1
- @dshtrading/holdings@0.12.1
- @dshtrading/indicators@0.12.1
- @dshtrading/knowledge@0.12.1
- @dshtrading/router@0.12.1
- @dshtrading/strategies@0.12.1
- @dshtrading/watchlist@0.12.1

## 0.12.0

### Patch Changes

- @dshtrading/api@0.12.0
- @dshtrading/holdings@0.12.0
- @dshtrading/indicators@0.12.0
- @dshtrading/knowledge@0.12.0
- @dshtrading/router@0.12.0
- @dshtrading/strategies@0.12.0
- @dshtrading/watchlist@0.12.0

## 0.11.0

### Minor Changes

- 0.11.0 新增多股同列跨市场同屏监控视图，升级 DV-ZScore 盘中触价模式并完善跨版本更新日志聚合：

  - **多股同列同屏监控视图与宿主持久化**：中栏新增「多股同列」页签，支持 `1x2` / `2x2` / `3x2` / `3x3` 布局，同屏展示跨市场实时分时、VWAP 均价线、昨收对称三色双轴与成交量副图；支持单格独立切换 K 线周期与指标、搜索换股、拖拽换位、单格放大、跨格十字线联动及自选分组分页载入；布局状态持久化至宿主 `dsh-home` 并在重启后自动恢复，分时 `1m` 取数异常时按市场自动降级 `5m`，QMT 非日线网关离线严格 fail-closed。
  - **DV-ZScore 盘中触价与未收盘 K 线处理**：主图预置指标新增「盘中触价 / 收盘确认」触发时机选项（默认盘中触价），挂单轨线锁定前收盘参数避免盘中漂移，极端恐慌态自动回退收盘减速确认；优化当日未收盘实时柱的停牌与一字板判定。
  - **更新器跨版本全量说明聚合**：跨多版本升级时自动翻页收集并完整聚合当前运行版本至目标版本之间的全部更新日志，面板标题清晰标注版本跨度。

### Patch Changes

- Updated dependencies
  - @dshtrading/indicators@0.11.0
  - @dshtrading/strategies@0.11.0
  - @dshtrading/api@0.11.0
  - @dshtrading/holdings@0.11.0
  - @dshtrading/knowledge@0.11.0
  - @dshtrading/router@0.11.0
  - @dshtrading/watchlist@0.11.0

## 0.10.3

### Patch Changes

- 新增后台自动下载安装与侧栏一键重启更新能力：

  - **默认静默下载并安装兼容增量更新**：桌面端检测到宿主世代兼容的新版本后自动在后台完成下载、SHA-256 校验与插件包安装，无需手动点击「立即更新」等待下载；更新面板新增「检测到新版本后自动下载安装」开关（默认开启，持久化生效），跨宿主世代版本仍严格阻断增量覆盖并提示下载完整安装包。
  - **侧栏实时状态与一键重启条**：左侧栏实时同步更新中与安装就绪状态；新版本在后台安装就绪后，侧栏底部显示「新版本已就绪 + 重启」快捷条，点一下「重启」即可立即生效，点开更新面板可查看刚安装版本的完整结构化更新说明。
  - @dshtrading/api@0.10.3
  - @dshtrading/holdings@0.10.3
  - @dshtrading/indicators@0.10.3
  - @dshtrading/knowledge@0.10.3
  - @dshtrading/router@0.10.3
  - @dshtrading/strategies@0.10.3
  - @dshtrading/watchlist@0.10.3

## 0.10.2

### Patch Changes

- @dshtrading/api@0.10.2
- @dshtrading/holdings@0.10.2
- @dshtrading/indicators@0.10.2
- @dshtrading/knowledge@0.10.2
- @dshtrading/router@0.10.2
- @dshtrading/strategies@0.10.2
- @dshtrading/watchlist@0.10.2

## 0.10.1

### Patch Changes

- @dshtrading/api@0.10.1
- @dshtrading/holdings@0.10.1
- @dshtrading/indicators@0.10.1
- @dshtrading/knowledge@0.10.1
- @dshtrading/router@0.10.1
- @dshtrading/strategies@0.10.1
- @dshtrading/watchlist@0.10.1

## 0.10.0

### Minor Changes

- 0.10.0 升级适配 DSH SDK 0.2.3-alpha.3 世代（React 19 / Node 24），新增 DV-ZScore 主图建仓指标并加固 ETF 托底与交易界面体验。

  - **SDK 0.2.3-alpha.3 / React 19 / Node 24 适配**：全家族对齐 `@deepseek-ai` 0.2.3-alpha.3 与 Cordis 4.2 世代；`@dshtrading/api` 统一导出 `registerToolIfAbsent`，`@dshtrading/base` 与 `@dshtrading/bot-api` 迁移至可组合根工具注册表与 `ToolExecutionPipeline`；五处 HTTP 路由迁至 `dsh-host-webserver` `auth: 'required'` peer 准入；桌面运行载荷与 CI 统一到 Node 24（v24.22.3）并更新 mygo 平台包裁剪映射。
  - **`@dshtrading/indicators` / `@dshtrading/client-ui-trading`**：新增 DV-ZScore 主图预设指标，支持按标的保存参数、按起始日渲染、对称做空建仓及按手数与周期动态调整基础仓位；交易界面默认折叠启动对话栏。
  - **`@dshtrading/kit-cn`**：修复 ETF 托底空缓存投毒与单所断崖问题，增加成分清单完整性校验与缺口自愈。

### Patch Changes

- Updated dependencies
  - @dshtrading/api@0.10.0
  - @dshtrading/indicators@0.10.0
  - @dshtrading/router@0.10.0
  - @dshtrading/holdings@0.10.0
  - @dshtrading/knowledge@0.10.0
  - @dshtrading/strategies@0.10.0
  - @dshtrading/watchlist@0.10.0

## 0.9.1

### Patch Changes

- @dshtrading/api@0.9.1
- @dshtrading/holdings@0.9.1
- @dshtrading/indicators@0.9.1
- @dshtrading/knowledge@0.9.1
- @dshtrading/router@0.9.1
- @dshtrading/strategies@0.9.1
- @dshtrading/watchlist@0.9.1

## 0.9.0

### Minor Changes

- 0.9.0 新增网络代理配置（默认跟随系统代理）、外置工具网关与 MCP/CLI 安全加固，以及「ETF 托底」副图指标。

  - **`@dshtrading/router` / `@dshtrading/client-ui-settings` / `@dshtrading/bot-api`**：支持全局网络代理与系统代理默认策略，新增设置页代理配置面板、运行时探测与 CLI 代理适配（桌面壳 `desktop/` 同步接入代理注入）。
  - **`@dshtrading/bot-api`**：新增本机外置工具网关（HTTP / MCP / `dsh-trading-tool` CLI），并加固通配符绑定、鉴权边界、MCP 权限范围与 CLI 初始化流程。
  - **`@dshtrading/indicators` / `@dshtrading/kit-cn` / `@dshtrading/client-ui-trading`**：新增「ETF 托底」副图指标量化救市深度与广度，支持中证全指 `000985` 全市场口径，并将数据层迁入 `@dshtrading/kit-cn` 脱离行情路由门控。

### Patch Changes

- Updated dependencies
  - @dshtrading/router@0.9.0
  - @dshtrading/indicators@0.9.0
  - @dshtrading/api@0.9.0
  - @dshtrading/strategies@0.9.0
  - @dshtrading/holdings@0.9.0
  - @dshtrading/knowledge@0.9.0
  - @dshtrading/watchlist@0.9.0

## 0.8.0

### Minor Changes

- SDK cohort 升到 @deepseek-ai 0.2.2-rc.5（宿主 CLI 同步）。原生能力去重：删掉设置内插件分区借壳与设置打开的两档 DOM 兜底，KDAS 关键日右键菜单改挂官方 ContextMenus（弹层定位交宿主）；定时任务平面按官方装不下的四项义务保留为薄扩展，并修掉「日历上永不触发的 cron 被存成已启用」的缺陷。交易壳内不再有可操作的插件管理入口（官方插件页注册在已被压掉的侧栏里）。

### Patch Changes

- @dshtrading/api@0.8.0
- @dshtrading/holdings@0.8.0
- @dshtrading/indicators@0.8.0
- @dshtrading/knowledge@0.8.0
- @dshtrading/router@0.8.0
- @dshtrading/strategies@0.8.0
- @dshtrading/watchlist@0.8.0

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
  - @dshtrading/api@0.7.1
  - @dshtrading/holdings@0.7.1
  - @dshtrading/indicators@0.7.1
  - @dshtrading/knowledge@0.7.1
  - @dshtrading/router@0.7.1
  - @dshtrading/strategies@0.7.1
  - @dshtrading/watchlist@0.7.1

## 0.7.0

### Minor Changes

- 27cd885: 知识库支持 bundle 单文件导入导出（跨用户共享）：新增 `knowledge_export` / `knowledge_import` 工具、`POST /dshtrading/api/knowledge/import` 写路由与知识库视图工具栏的导出/导入（导入走预览清单再确认写库）。

### Patch Changes

- Updated dependencies [8882933]
- Updated dependencies [27cd885]
  - @dshtrading/indicators@0.7.0
  - @dshtrading/knowledge@0.7.0
  - @dshtrading/strategies@0.7.0
  - @dshtrading/api@0.7.0
  - @dshtrading/holdings@0.7.0
  - @dshtrading/router@0.7.0
  - @dshtrading/watchlist@0.7.0

## 0.6.3

### Patch Changes

- @dshtrading/api@0.6.3
- @dshtrading/holdings@0.6.3
- @dshtrading/indicators@0.6.3
- @dshtrading/knowledge@0.6.3
- @dshtrading/router@0.6.3
- @dshtrading/strategies@0.6.3
- @dshtrading/watchlist@0.6.3

## 0.6.2

### Patch Changes

- add0db1: 行情 K 线取数支持**按能力跨源**：当前路由的连接器结构性缺该 (周期, 深度) 时，由同市场另一个
  已注册源供数（候选序 = active 在前、其余按 provider 名升序）。修掉用户报障——A 股/港股数据源切到
  腾讯后「行情·五日」级别直接消失：该级别取数恒为最近 5 个交易日的 1 分钟 K 线，而腾讯公开端点对
  1m 是结构性拒绝（`TRADING_UNSUPPORTED_INTERVAL`），东财 `trends2 ndays=5` 能诚实给出
  （实测 cn 1061 根 / hk 1421 根，均 5 个交易日）。

  - `@dshtrading/api`：`MarketDataService` 增可选 `klineCapabilities?()`（周期 + 本源能承接的 `limit`
    上限；`maxBars` 是承接闸门而非返回根数承诺；缺席 = 未声明，不是「不支持」）。
  - `@dshtrading/bot-api`：`/klines` 按能力解析取数源并标注**实际供数** `provider`；`/markets` 上报该
    市场全部注册源的能力并集；`/tickers` 收可选 `provider`（未注册或注册表缺席即 400，不静默降级到
    active）。**只有 `TRADING_UNSUPPORTED_INTERVAL` 触发换源**——网络/限流/坏符号/交易所错误一律原样
    抛，候选耗尽抛最后一个错误；active 声明覆盖请求时永远用 active（零跨源）。
  - 连接器声明：tencent cn `5m/30m/1d/1w/1M@800`、hk `1d/1w/1M@800`（**无 1m**）；eastmoney cn/hk
    8 周期 @2500（1m 走 `trends2 ndays=5` 五日窗口）；yahoo `1m@2730` 与其余周期 @2500。其余连接器
    本批不声明，走错误码兜底路径（行为与改动前一致）。
  - `@dshtrading/client-ui-trading`：「五日」可得性改读桥上报的能力并集（存在 `1m` 且
    `maxBars ≥ FIVE_DAY_KLINE_LIMIT`），删除客户端路由白名单（能力并集未上报仍是 `unknown`，保留
    记忆不判不可得）；跨源时该级别 ticker 向同一 provider 取价，且只在两端同源时才合并进最后一根。

  真实网络原始响应证据：`spikes/impl-cross-source-kline-routing/EVIDENCE.md`（cn `1m/2500` →
  `provider=eastmoney` 1061 根 / 5 个交易日；cn `1d/750` → `provider=tencent`，零跨源）。

- Updated dependencies [a838864]
- Updated dependencies [add0db1]
  - @dshtrading/api@0.6.2
  - @dshtrading/strategies@0.6.2
  - @dshtrading/holdings@0.6.2
  - @dshtrading/indicators@0.6.2
  - @dshtrading/knowledge@0.6.2
  - @dshtrading/router@0.6.2
  - @dshtrading/watchlist@0.6.2

## 0.6.1

### Patch Changes

- @dshtrading/api@0.6.1
- @dshtrading/client-ui-knowledge@0.6.1
- @dshtrading/client-ui-strategies@0.6.1
- @dshtrading/dsh-home@0.6.1
- @dshtrading/eventbus@0.6.1
- @dshtrading/holdings@0.6.1
- @dshtrading/indicators@0.6.1
- @dshtrading/kit-cn@0.6.1
- @dshtrading/kit-crypto@0.6.1
- @dshtrading/kit-hk@0.6.1
- @dshtrading/kit-us@0.6.1
- @dshtrading/knowledge@0.6.1
- @dshtrading/router@0.6.1
- @dshtrading/strategies@0.6.1
- @dshtrading/watchlist@0.6.1

## 0.6.0

### Patch Changes

- @dshtrading/api@0.6.0
- @dshtrading/client-ui-knowledge@0.6.0
- @dshtrading/client-ui-strategies@0.6.0
- @dshtrading/dsh-home@0.6.0
- @dshtrading/eventbus@0.6.0
- @dshtrading/holdings@0.6.0
- @dshtrading/indicators@0.6.0
- @dshtrading/kit-cn@0.6.0
- @dshtrading/kit-crypto@0.6.0
- @dshtrading/kit-hk@0.6.0
- @dshtrading/kit-us@0.6.0
- @dshtrading/knowledge@0.6.0
- @dshtrading/router@0.6.0
- @dshtrading/strategies@0.6.0
- @dshtrading/watchlist@0.6.0

## 0.5.0

### Minor Changes

- DSH 宿主 cohort 前移到 `0.2.0-rc.2`，新增银河星耀数智 A 股数据源，并收口一批客户端图表与适配缺陷。

  - `@dshtrading/base`：宿主 floor 与内置面随 official cohort 前移（移除 0.1.7 失效的内置插件，
    改用原生面；role presets 迁到 agent-preset registry 运行时注册）。
  - `@dshtrading/connector-xysz`：接入银河星耀数智（AmazingData/tgw）A 股数据源，含真实网络
    原始响应证据与健康/品种/K 线/盘口数据面。
  - `@dshtrading/client-ui-trading`：会话寻址与草稿附件 API 适配官方面；副图 legend 下漂修复。
  - `@dshtrading/client-ui-settings`：适配 configForms 与 locale 合并的宿主迁移。
  - `@dshtrading/client-ui-special-indicators`：拉数据不再整屏清空（桥 SWR 陈旧回源 + 面板缓存优先）、
    图表铺满中栏并移除宽度上限、图例移出绘图区。
  - `@dshtrading/knowledge`：作者字段跨平台归一（别名表 + 入库/写盘/读盘三处接线）。

### Patch Changes

- Updated dependencies
  - @dshtrading/knowledge@0.5.0
  - @dshtrading/client-ui-knowledge@0.5.0
  - @dshtrading/kit-cn@0.5.0
  - @dshtrading/kit-crypto@0.5.0
  - @dshtrading/kit-hk@0.5.0
  - @dshtrading/kit-us@0.5.0
  - @dshtrading/api@0.5.0
  - @dshtrading/client-ui-strategies@0.5.0
  - @dshtrading/dsh-home@0.5.0
  - @dshtrading/eventbus@0.5.0
  - @dshtrading/holdings@0.5.0
  - @dshtrading/indicators@0.5.0
  - @dshtrading/router@0.5.0
  - @dshtrading/strategies@0.5.0
  - @dshtrading/watchlist@0.5.0

## 0.4.1

### Patch Changes

- @dshtrading/api@0.4.1
- @dshtrading/client-ui-knowledge@0.4.1
- @dshtrading/client-ui-strategies@0.4.1
- @dshtrading/dsh-home@0.4.1
- @dshtrading/eventbus@0.4.1
- @dshtrading/holdings@0.4.1
- @dshtrading/indicators@0.4.1
- @dshtrading/kit-cn@0.4.1
- @dshtrading/kit-crypto@0.4.1
- @dshtrading/kit-hk@0.4.1
- @dshtrading/kit-us@0.4.1
- @dshtrading/knowledge@0.4.1
- @dshtrading/router@0.4.1
- @dshtrading/strategies@0.4.1
- @dshtrading/watchlist@0.4.1

## 0.4.0

### Patch Changes

- @dshtrading/api@0.4.0
- @dshtrading/client-ui-knowledge@0.4.0
- @dshtrading/client-ui-strategies@0.4.0
- @dshtrading/dsh-home@0.4.0
- @dshtrading/eventbus@0.4.0
- @dshtrading/holdings@0.4.0
- @dshtrading/indicators@0.4.0
- @dshtrading/kit-cn@0.4.0
- @dshtrading/kit-crypto@0.4.0
- @dshtrading/kit-hk@0.4.0
- @dshtrading/kit-us@0.4.0
- @dshtrading/knowledge@0.4.0
- @dshtrading/router@0.4.0
- @dshtrading/strategies@0.4.0
- @dshtrading/watchlist@0.4.0

## 0.3.0

### Minor Changes

- 152c0c0: 金十数据接入面扩展：设置卡片 + GUI 快讯面板 + `global` 市场数据面（行情接市场路由）。

  - `@dshtrading/connector-jin10`：新增 `tradingFlashFeed` 快讯源（桥与工具面共用取数）与
    `global` 市场数据面（`market-data.ts`：报价/K 线/品种名册/轮询订阅；分钟 K 线按桶本地聚合，
    最多拼 300 分钟窗口 → 支持 `1m/3m/5m/15m/30m/1h`，日线及以上显式报错）+ 数据面插件行
    `@dshtrading/connector-jin10/dataplane`。
  - `@dshtrading/api`：新增 `FlashFeedService` 契约与 Context 增强 `tradingFlashFeed` /
    `tradingGlobalMarketData`。
  - `@dshtrading/router`：provider 词汇新增 `jin10`，`DEFAULT_MARKETS` 新增
    `global: { provider: 'jin10' }`，品种目录新增 `global`（零静态种子，经 `listInstruments` 动态注入）。
  - `@dshtrading/base`：新增数据面行 `dsh-trading-global-dataplane-jin10`（global 无 bundle/kit，归 base）。
  - `@dshtrading/client-ui-trading`：中栏新增「快讯」视图（轮询 + 关键词搜索 + 翻页，复用新闻面板渲染）
    与桥端点 `GET /dshtrading/api/flash`；市场词汇新增 `global`（侧栏/自选/行情面板/指数条/周期与时段模型）。
  - `@dshtrading/client-ui-settings`：交易设置区新增市场无关的「市场快讯数据源」卡片（金十 MCP Token，
    与 provider 凭据同键）与「全球」市场 tab（jin10 provider 卡片）。

### Patch Changes

- Updated dependencies [152c0c0]
  - @dshtrading/api@0.3.0
  - @dshtrading/router@0.3.0
  - @dshtrading/kit-cn@0.3.0
  - @dshtrading/kit-crypto@0.3.0
  - @dshtrading/kit-hk@0.3.0
  - @dshtrading/kit-us@0.3.0
  - @dshtrading/strategies@0.3.0
  - @dshtrading/client-ui-knowledge@0.3.0
  - @dshtrading/client-ui-strategies@0.3.0
  - @dshtrading/dsh-home@0.3.0
  - @dshtrading/eventbus@0.3.0
  - @dshtrading/holdings@0.3.0
  - @dshtrading/indicators@0.3.0
  - @dshtrading/knowledge@0.3.0
  - @dshtrading/watchlist@0.3.0

## 0.2.1

### Patch Changes

- @dshtrading/api@0.2.1
- @dshtrading/client-ui-knowledge@0.2.1
- @dshtrading/client-ui-strategies@0.2.1
- @dshtrading/dsh-home@0.2.1
- @dshtrading/eventbus@0.2.1
- @dshtrading/holdings@0.2.1
- @dshtrading/indicators@0.2.1
- @dshtrading/kit-cn@0.2.1
- @dshtrading/kit-crypto@0.2.1
- @dshtrading/kit-hk@0.2.1
- @dshtrading/kit-us@0.2.1
- @dshtrading/knowledge@0.2.1
- @dshtrading/router@0.2.1
- @dshtrading/strategies@0.2.1
- @dshtrading/watchlist@0.2.1

## 0.2.0

### Patch Changes

- Updated dependencies [5a61735]
- Updated dependencies [41dc2be]
  - @dshtrading/holdings@0.2.0
  - @dshtrading/indicators@0.2.0
  - @dshtrading/kit-cn@0.2.0
  - @dshtrading/kit-crypto@0.2.0
  - @dshtrading/kit-hk@0.2.0
  - @dshtrading/kit-us@0.2.0
  - @dshtrading/strategies@0.2.0
  - @dshtrading/api@0.2.0
  - @dshtrading/client-ui-knowledge@0.2.0
  - @dshtrading/client-ui-strategies@0.2.0
  - @dshtrading/dsh-home@0.2.0
  - @dshtrading/eventbus@0.2.0
  - @dshtrading/knowledge@0.2.0
  - @dshtrading/router@0.2.0
  - @dshtrading/watchlist@0.2.0

## 0.1.6

### Patch Changes

- 770878d: 修复 2026-09-08 代码审查发现的问题：自选 store 单实例化（agent 工具写不再覆盖 GUI 写与分组归属）、未定制市场分组时种子基线完整物化、东财符号形态按实例市场分流 + 港股时间戳 UTC+8 锚定、futu 行情面按市场分实例（美股搜索不再返回港股）、旧 DSH_HOME 一次性数据迁移与 Windows 卸载清理目标修正、OpenD 桥订阅槽 LRU 淘汰，以及配套测试补齐（含两条此前不可失败的冒烟用例）。
- Updated dependencies [770878d]
  - @dshtrading/dsh-home@0.1.6
  - @dshtrading/watchlist@0.1.6
  - @dshtrading/api@0.1.6
  - @dshtrading/client-ui-knowledge@0.1.6
  - @dshtrading/client-ui-strategies@0.1.6
  - @dshtrading/eventbus@0.1.6
  - @dshtrading/holdings@0.1.6
  - @dshtrading/indicators@0.1.6
  - @dshtrading/kit-cn@0.1.6
  - @dshtrading/kit-crypto@0.1.6
  - @dshtrading/kit-hk@0.1.6
  - @dshtrading/kit-us@0.1.6
  - @dshtrading/knowledge@0.1.6
  - @dshtrading/router@0.1.6
  - @dshtrading/strategies@0.1.6

## 0.1.5

### Patch Changes

- @dshtrading/api@0.1.5
- @dshtrading/client-ui-knowledge@0.1.5
- @dshtrading/client-ui-strategies@0.1.5
- @dshtrading/eventbus@0.1.5
- @dshtrading/holdings@0.1.5
- @dshtrading/indicators@0.1.5
- @dshtrading/kit-cn@0.1.5
- @dshtrading/kit-crypto@0.1.5
- @dshtrading/kit-hk@0.1.5
- @dshtrading/kit-us@0.1.5
- @dshtrading/knowledge@0.1.5
- @dshtrading/router@0.1.5
- @dshtrading/strategies@0.1.5
- @dshtrading/watchlist@0.1.5

## 0.1.4

### Patch Changes

- 修复 HomeHistory 面板容器层级：composerStack（z-index:1）盒子下缘盖进 header
  行，静态 portal 容器整层被压其下——背景透明可见但点击不达，删除与折叠按钮同
  遭殃。容器建立时内联 relative + z-index:2 盖回；合成 click 测不出该缺陷，以坐
  标级 Input.dispatchMouseEvent + elementFromPoint 复归验证通过，composer 无误
  伤。
  - @dshtrading/api@0.1.4
  - @dshtrading/client-ui-knowledge@0.1.4
  - @dshtrading/client-ui-strategies@0.1.4
  - @dshtrading/eventbus@0.1.4
  - @dshtrading/holdings@0.1.4
  - @dshtrading/indicators@0.1.4
  - @dshtrading/kit-cn@0.1.4
  - @dshtrading/kit-crypto@0.1.4
  - @dshtrading/kit-hk@0.1.4
  - @dshtrading/kit-us@0.1.4
  - @dshtrading/knowledge@0.1.4
  - @dshtrading/router@0.1.4
  - @dshtrading/strategies@0.1.4
  - @dshtrading/watchlist@0.1.4

## 0.1.3

### Patch Changes

- @dshtrading/api@0.1.3
- @dshtrading/client-ui-knowledge@0.1.3
- @dshtrading/client-ui-strategies@0.1.3
- @dshtrading/eventbus@0.1.3
- @dshtrading/holdings@0.1.3
- @dshtrading/indicators@0.1.3
- @dshtrading/kit-cn@0.1.3
- @dshtrading/kit-crypto@0.1.3
- @dshtrading/kit-hk@0.1.3
- @dshtrading/kit-us@0.1.3
- @dshtrading/knowledge@0.1.3
- @dshtrading/router@0.1.3
- @dshtrading/strategies@0.1.3
- @dshtrading/watchlist@0.1.3

## 0.1.2

### Patch Changes

- @dshtrading/api@0.1.2
- @dshtrading/client-ui-knowledge@0.1.2
- @dshtrading/client-ui-strategies@0.1.2
- @dshtrading/eventbus@0.1.2
- @dshtrading/holdings@0.1.2
- @dshtrading/indicators@0.1.2
- @dshtrading/kit-cn@0.1.2
- @dshtrading/kit-crypto@0.1.2
- @dshtrading/kit-hk@0.1.2
- @dshtrading/kit-us@0.1.2
- @dshtrading/knowledge@0.1.2
- @dshtrading/router@0.1.2
- @dshtrading/strategies@0.1.2
- @dshtrading/watchlist@0.1.2

## 0.1.1

### Patch Changes

- @dshtrading/api@0.1.1
- @dshtrading/client-ui-knowledge@0.1.1
- @dshtrading/client-ui-strategies@0.1.1
- @dshtrading/eventbus@0.1.1
- @dshtrading/indicators@0.1.1
- @dshtrading/kit-cn@0.1.1
- @dshtrading/kit-crypto@0.1.1
- @dshtrading/kit-hk@0.1.1
- @dshtrading/kit-us@0.1.1
- @dshtrading/knowledge@0.1.1
- @dshtrading/router@0.1.1
- @dshtrading/strategies@0.1.1
- @dshtrading/watchlist@0.1.1
