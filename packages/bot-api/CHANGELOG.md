# @dshtrading/bot-api

## 0.14.1

### Patch Changes

- **图表策略信号接入 Host SSOT 与 Agent 投屏联动**：移除 `QuoteStage` 硬编码 EMA(12/26) 占位信号，在 `@dshtrading/strategies` 新增持久化 `ChartSignalStore` 与 `strategy_activate` / `strategy_deactivate` 工具（`strategy_list` 同步返回激活状态），在 `@dshtrading/bot-api` 提供 `GET / PUT / DELETE /chart/signals` 与 `'chart'` SSE 失效同步，前端以 `SignalPicker` 支持全名册单选策略、浮点步进参数编辑与按标的覆盖/恢复全局。
- **同宿主运行时兼容性指纹（`runtimeCompat`）与同版本运行时自愈**：在桌面构建、运行时覆盖包打包与清单合并阶段计算并校验平台无关的 `runtimeCompat` 指纹；更新器同时校验宿主版本与 `runtimeCompat`，当同宿主下内置裁剪清单或外部依赖变化时自动切换至运行时覆盖层，并支持已通过旧增量升至同版本但缺失新运行时包的客户端自动自愈。
- **内置交易技能整合与插件隔离（15 → 9）**：将全部交易运行时技能收敛至插件包内（`@dshtrading/base` 8 项 + `@dshtrading/kit-crypto` 1 项），移除仓库 `.agents/skills/` 中的交易技能避免泄漏至其它 harness，合并 6 份市场风控清单为统一的 `trading-risk-checklist` + 分市场参考文档，清理过时脚本与重复副本并补齐完整性与防泄漏测试门禁。
- **测试稳定性与跨平台兼容修复**：放宽指标 `BUG-139` 真实 VM PBT 超时下限并修复 `kit-helpers` 技能路径断言在 Windows 路径分隔符下的兼容性问题。
- Updated dependencies
  - @dshtrading/strategies@0.14.1
  - @dshtrading/indicators@0.14.1
  - @dshtrading/kit-cn@0.14.1
  - @dshtrading/kit-crypto@0.14.1
  - @dshtrading/kit-hk@0.14.1
  - @dshtrading/kit-us@0.14.1
  - @dshtrading/api@0.14.1
  - @dshtrading/dsh-home@0.14.1
  - @dshtrading/eventbus@0.14.1
  - @dshtrading/holdings@0.14.1
  - @dshtrading/knowledge@0.14.1
  - @dshtrading/watchlist@0.14.1

## 0.14.0

### Patch Changes

- @dshtrading/kit-cn@0.14.0
- @dshtrading/kit-hk@0.14.0
- @dshtrading/kit-us@0.14.0
- @dshtrading/api@0.14.0
- @dshtrading/dsh-home@0.14.0
- @dshtrading/eventbus@0.14.0
- @dshtrading/holdings@0.14.0
- @dshtrading/indicators@0.14.0
- @dshtrading/kit-crypto@0.14.0
- @dshtrading/knowledge@0.14.0
- @dshtrading/strategies@0.14.0
- @dshtrading/watchlist@0.14.0

## 0.13.5

### Patch Changes

- **补齐 0.4.1 预设子智能体与内置工具能力**：Master 委派启用 `modelSelection` 与单一 `modelDiscovery`、挂载 `@deepseek-ai/dsh-tool-subagent-control` 并移除废弃的 `backgroundMode` 键；为全部交易角色补挂 `fs-search`、`web`、`document`、`todo` 四个预设平面工具；3 个委派专用预设声明 `availability: 'hidden'` 从选择器隐藏，同时保留定时任务 runner 对历史隐藏预设任务的兼容放行。
  - @dshtrading/kit-cn@0.13.5
  - @dshtrading/kit-hk@0.13.5
  - @dshtrading/kit-us@0.13.5
  - @dshtrading/api@0.13.5
  - @dshtrading/dsh-home@0.13.5
  - @dshtrading/eventbus@0.13.5
  - @dshtrading/holdings@0.13.5
  - @dshtrading/indicators@0.13.5
  - @dshtrading/kit-crypto@0.13.5
  - @dshtrading/knowledge@0.13.5
  - @dshtrading/strategies@0.13.5
  - @dshtrading/watchlist@0.13.5

## 0.13.4

### Patch Changes

- @dshtrading/kit-cn@0.13.4
- @dshtrading/kit-hk@0.13.4
- @dshtrading/kit-us@0.13.4
- @dshtrading/api@0.13.4
- @dshtrading/dsh-home@0.13.4
- @dshtrading/eventbus@0.13.4
- @dshtrading/holdings@0.13.4
- @dshtrading/indicators@0.13.4
- @dshtrading/kit-crypto@0.13.4
- @dshtrading/knowledge@0.13.4
- @dshtrading/strategies@0.13.4
- @dshtrading/watchlist@0.13.4

## 0.13.3

### Patch Changes

- @dshtrading/kit-cn@0.13.3
- @dshtrading/kit-hk@0.13.3
- @dshtrading/kit-us@0.13.3
- @dshtrading/api@0.13.3
- @dshtrading/dsh-home@0.13.3
- @dshtrading/eventbus@0.13.3
- @dshtrading/holdings@0.13.3
- @dshtrading/indicators@0.13.3
- @dshtrading/kit-crypto@0.13.3
- @dshtrading/knowledge@0.13.3
- @dshtrading/strategies@0.13.3
- @dshtrading/watchlist@0.13.3

## 0.13.2

### Patch Changes

- @dshtrading/api@0.13.2
- @dshtrading/dsh-home@0.13.2
- @dshtrading/eventbus@0.13.2
- @dshtrading/holdings@0.13.2
- @dshtrading/indicators@0.13.2
- @dshtrading/kit-cn@0.13.2
- @dshtrading/kit-crypto@0.13.2
- @dshtrading/kit-hk@0.13.2
- @dshtrading/kit-us@0.13.2
- @dshtrading/knowledge@0.13.2
- @dshtrading/strategies@0.13.2
- @dshtrading/watchlist@0.13.2

## 0.13.1

### Patch Changes

- @dshtrading/kit-cn@0.13.1
- @dshtrading/kit-hk@0.13.1
- @dshtrading/kit-us@0.13.1
- @dshtrading/api@0.13.1
- @dshtrading/dsh-home@0.13.1
- @dshtrading/eventbus@0.13.1
- @dshtrading/holdings@0.13.1
- @dshtrading/indicators@0.13.1
- @dshtrading/kit-crypto@0.13.1
- @dshtrading/knowledge@0.13.1
- @dshtrading/strategies@0.13.1
- @dshtrading/watchlist@0.13.1

## 0.13.0

### Patch Changes

- @dshtrading/kit-cn@0.13.0
- @dshtrading/kit-hk@0.13.0
- @dshtrading/kit-us@0.13.0
- @dshtrading/api@0.13.0
- @dshtrading/dsh-home@0.13.0
- @dshtrading/eventbus@0.13.0
- @dshtrading/holdings@0.13.0
- @dshtrading/indicators@0.13.0
- @dshtrading/kit-crypto@0.13.0
- @dshtrading/knowledge@0.13.0
- @dshtrading/strategies@0.13.0
- @dshtrading/watchlist@0.13.0

## 0.12.8

### Patch Changes

- @dshtrading/kit-cn@0.12.8
- @dshtrading/kit-hk@0.12.8
- @dshtrading/kit-us@0.12.8
- @dshtrading/api@0.12.8
- @dshtrading/dsh-home@0.12.8
- @dshtrading/eventbus@0.12.8
- @dshtrading/holdings@0.12.8
- @dshtrading/indicators@0.12.8
- @dshtrading/kit-crypto@0.12.8
- @dshtrading/knowledge@0.12.8
- @dshtrading/strategies@0.12.8
- @dshtrading/watchlist@0.12.8

## 0.12.7

### Patch Changes

- @dshtrading/kit-cn@0.12.7
- @dshtrading/kit-hk@0.12.7
- @dshtrading/kit-us@0.12.7
- @dshtrading/api@0.12.7
- @dshtrading/dsh-home@0.12.7
- @dshtrading/eventbus@0.12.7
- @dshtrading/holdings@0.12.7
- @dshtrading/indicators@0.12.7
- @dshtrading/kit-crypto@0.12.7
- @dshtrading/knowledge@0.12.7
- @dshtrading/strategies@0.12.7
- @dshtrading/watchlist@0.12.7

## 0.12.6

### Patch Changes

- @dshtrading/kit-cn@0.12.6
- @dshtrading/kit-hk@0.12.6
- @dshtrading/kit-us@0.12.6
- @dshtrading/api@0.12.6
- @dshtrading/dsh-home@0.12.6
- @dshtrading/eventbus@0.12.6
- @dshtrading/holdings@0.12.6
- @dshtrading/indicators@0.12.6
- @dshtrading/kit-crypto@0.12.6
- @dshtrading/knowledge@0.12.6
- @dshtrading/strategies@0.12.6
- @dshtrading/watchlist@0.12.6

## 0.12.5

### Patch Changes

- @dshtrading/api@0.12.5
- @dshtrading/dsh-home@0.12.5
- @dshtrading/eventbus@0.12.5
- @dshtrading/holdings@0.12.5
- @dshtrading/indicators@0.12.5
- @dshtrading/kit-cn@0.12.5
- @dshtrading/kit-crypto@0.12.5
- @dshtrading/kit-hk@0.12.5
- @dshtrading/kit-us@0.12.5
- @dshtrading/knowledge@0.12.5
- @dshtrading/strategies@0.12.5
- @dshtrading/watchlist@0.12.5

## 0.12.4

### Patch Changes

- @dshtrading/api@0.12.4
- @dshtrading/dsh-home@0.12.4
- @dshtrading/eventbus@0.12.4
- @dshtrading/holdings@0.12.4
- @dshtrading/indicators@0.12.4
- @dshtrading/kit-cn@0.12.4
- @dshtrading/kit-crypto@0.12.4
- @dshtrading/kit-hk@0.12.4
- @dshtrading/kit-us@0.12.4
- @dshtrading/knowledge@0.12.4
- @dshtrading/strategies@0.12.4
- @dshtrading/watchlist@0.12.4

## 0.12.3

### Patch Changes

- @dshtrading/kit-cn@0.12.3
- @dshtrading/kit-hk@0.12.3
- @dshtrading/kit-us@0.12.3
- @dshtrading/api@0.12.3
- @dshtrading/dsh-home@0.12.3
- @dshtrading/eventbus@0.12.3
- @dshtrading/holdings@0.12.3
- @dshtrading/indicators@0.12.3
- @dshtrading/kit-crypto@0.12.3
- @dshtrading/knowledge@0.12.3
- @dshtrading/strategies@0.12.3
- @dshtrading/watchlist@0.12.3

## 0.12.2

### Patch Changes

- @dshtrading/kit-cn@0.12.2
- @dshtrading/kit-hk@0.12.2
- @dshtrading/kit-us@0.12.2
- @dshtrading/api@0.12.2
- @dshtrading/dsh-home@0.12.2
- @dshtrading/eventbus@0.12.2
- @dshtrading/holdings@0.12.2
- @dshtrading/indicators@0.12.2
- @dshtrading/kit-crypto@0.12.2
- @dshtrading/knowledge@0.12.2
- @dshtrading/strategies@0.12.2
- @dshtrading/watchlist@0.12.2

## 0.12.1

### Patch Changes

- @dshtrading/kit-cn@0.12.1
- @dshtrading/kit-hk@0.12.1
- @dshtrading/kit-us@0.12.1
- @dshtrading/api@0.12.1
- @dshtrading/dsh-home@0.12.1
- @dshtrading/eventbus@0.12.1
- @dshtrading/holdings@0.12.1
- @dshtrading/indicators@0.12.1
- @dshtrading/kit-crypto@0.12.1
- @dshtrading/knowledge@0.12.1
- @dshtrading/strategies@0.12.1
- @dshtrading/watchlist@0.12.1

## 0.12.0

### Patch Changes

- @dshtrading/kit-cn@0.12.0
- @dshtrading/kit-hk@0.12.0
- @dshtrading/kit-us@0.12.0
- @dshtrading/api@0.12.0
- @dshtrading/dsh-home@0.12.0
- @dshtrading/eventbus@0.12.0
- @dshtrading/holdings@0.12.0
- @dshtrading/indicators@0.12.0
- @dshtrading/kit-crypto@0.12.0
- @dshtrading/knowledge@0.12.0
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
  - @dshtrading/kit-cn@0.11.0
  - @dshtrading/kit-crypto@0.11.0
  - @dshtrading/kit-hk@0.11.0
  - @dshtrading/kit-us@0.11.0
  - @dshtrading/strategies@0.11.0
  - @dshtrading/api@0.11.0
  - @dshtrading/dsh-home@0.11.0
  - @dshtrading/eventbus@0.11.0
  - @dshtrading/holdings@0.11.0
  - @dshtrading/knowledge@0.11.0
  - @dshtrading/watchlist@0.11.0

## 0.10.3

### Patch Changes

- @dshtrading/api@0.10.3
- @dshtrading/dsh-home@0.10.3
- @dshtrading/eventbus@0.10.3
- @dshtrading/holdings@0.10.3
- @dshtrading/indicators@0.10.3
- @dshtrading/kit-cn@0.10.3
- @dshtrading/kit-crypto@0.10.3
- @dshtrading/kit-hk@0.10.3
- @dshtrading/kit-us@0.10.3
- @dshtrading/knowledge@0.10.3
- @dshtrading/strategies@0.10.3
- @dshtrading/watchlist@0.10.3

## 0.10.2

### Patch Changes

- @dshtrading/api@0.10.2
- @dshtrading/dsh-home@0.10.2
- @dshtrading/eventbus@0.10.2
- @dshtrading/holdings@0.10.2
- @dshtrading/indicators@0.10.2
- @dshtrading/kit-cn@0.10.2
- @dshtrading/kit-crypto@0.10.2
- @dshtrading/kit-hk@0.10.2
- @dshtrading/kit-us@0.10.2
- @dshtrading/knowledge@0.10.2
- @dshtrading/strategies@0.10.2
- @dshtrading/watchlist@0.10.2

## 0.10.1

### Patch Changes

- @dshtrading/kit-cn@0.10.1
- @dshtrading/kit-hk@0.10.1
- @dshtrading/kit-us@0.10.1
- @dshtrading/api@0.10.1
- @dshtrading/dsh-home@0.10.1
- @dshtrading/eventbus@0.10.1
- @dshtrading/holdings@0.10.1
- @dshtrading/indicators@0.10.1
- @dshtrading/kit-crypto@0.10.1
- @dshtrading/knowledge@0.10.1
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
  - @dshtrading/kit-cn@0.10.0
  - @dshtrading/holdings@0.10.0
  - @dshtrading/kit-crypto@0.10.0
  - @dshtrading/kit-hk@0.10.0
  - @dshtrading/kit-us@0.10.0
  - @dshtrading/knowledge@0.10.0
  - @dshtrading/strategies@0.10.0
  - @dshtrading/watchlist@0.10.0
  - @dshtrading/dsh-home@0.10.0
  - @dshtrading/eventbus@0.10.0

## 0.9.1

### Patch Changes

- 修复 Windows/NTFS 上 `tool-gateway` 描述文件 POSIX `0600` 权限位测试断言导致的 Windows 桌面构建中断，并补发 `v0.9.0` 的完整桌面安装包（Electron macOS/Windows、mygo macOS arm64）与增量更新包。
  - @dshtrading/api@0.9.1
  - @dshtrading/dsh-home@0.9.1
  - @dshtrading/eventbus@0.9.1
  - @dshtrading/holdings@0.9.1
  - @dshtrading/indicators@0.9.1
  - @dshtrading/kit-cn@0.9.1
  - @dshtrading/kit-crypto@0.9.1
  - @dshtrading/kit-hk@0.9.1
  - @dshtrading/kit-us@0.9.1
  - @dshtrading/knowledge@0.9.1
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
  - @dshtrading/indicators@0.9.0
  - @dshtrading/kit-cn@0.9.0
  - @dshtrading/api@0.9.0
  - @dshtrading/dsh-home@0.9.0
  - @dshtrading/kit-crypto@0.9.0
  - @dshtrading/kit-hk@0.9.0
  - @dshtrading/kit-us@0.9.0
  - @dshtrading/strategies@0.9.0
  - @dshtrading/eventbus@0.9.0
  - @dshtrading/holdings@0.9.0
  - @dshtrading/knowledge@0.9.0
  - @dshtrading/watchlist@0.9.0

## 0.8.0

### Patch Changes

- @dshtrading/api@0.8.0
- @dshtrading/dsh-home@0.8.0
- @dshtrading/eventbus@0.8.0
- @dshtrading/holdings@0.8.0
- @dshtrading/indicators@0.8.0
- @dshtrading/kit-cn@0.8.0
- @dshtrading/kit-crypto@0.8.0
- @dshtrading/kit-hk@0.8.0
- @dshtrading/kit-us@0.8.0
- @dshtrading/knowledge@0.8.0
- @dshtrading/strategies@0.8.0
- @dshtrading/watchlist@0.8.0

## 0.7.1

### Patch Changes

- @dshtrading/kit-cn@0.7.1
- @dshtrading/kit-hk@0.7.1
- @dshtrading/kit-us@0.7.1
- @dshtrading/api@0.7.1
- @dshtrading/dsh-home@0.7.1
- @dshtrading/eventbus@0.7.1
- @dshtrading/holdings@0.7.1
- @dshtrading/indicators@0.7.1
- @dshtrading/kit-crypto@0.7.1
- @dshtrading/knowledge@0.7.1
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
  - @dshtrading/kit-cn@0.7.0
  - @dshtrading/kit-crypto@0.7.0
  - @dshtrading/kit-hk@0.7.0
  - @dshtrading/kit-us@0.7.0
  - @dshtrading/strategies@0.7.0
  - @dshtrading/api@0.7.0
  - @dshtrading/dsh-home@0.7.0
  - @dshtrading/eventbus@0.7.0
  - @dshtrading/holdings@0.7.0
  - @dshtrading/watchlist@0.7.0

## 0.6.3

### Patch Changes

- @dshtrading/kit-cn@0.6.3
- @dshtrading/kit-hk@0.6.3
- @dshtrading/kit-us@0.6.3
- @dshtrading/api@0.6.3
- @dshtrading/dsh-home@0.6.3
- @dshtrading/eventbus@0.6.3
- @dshtrading/holdings@0.6.3
- @dshtrading/indicators@0.6.3
- @dshtrading/kit-crypto@0.6.3
- @dshtrading/knowledge@0.6.3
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
  - @dshtrading/kit-cn@0.6.2
  - @dshtrading/kit-crypto@0.6.2
  - @dshtrading/kit-hk@0.6.2
  - @dshtrading/kit-us@0.6.2
  - @dshtrading/strategies@0.6.2
  - @dshtrading/dsh-home@0.6.2
  - @dshtrading/eventbus@0.6.2
  - @dshtrading/holdings@0.6.2
  - @dshtrading/indicators@0.6.2
  - @dshtrading/knowledge@0.6.2
  - @dshtrading/watchlist@0.6.2

## 0.6.1

### Patch Changes

- @dshtrading/api@0.6.1
- @dshtrading/dsh-home@0.6.1
- @dshtrading/eventbus@0.6.1
- @dshtrading/holdings@0.6.1
- @dshtrading/indicators@0.6.1
- @dshtrading/kit-cn@0.6.1
- @dshtrading/kit-crypto@0.6.1
- @dshtrading/kit-hk@0.6.1
- @dshtrading/kit-us@0.6.1
- @dshtrading/knowledge@0.6.1
- @dshtrading/strategies@0.6.1
- @dshtrading/watchlist@0.6.1

## 0.6.0

### Patch Changes

- @dshtrading/api@0.6.0
- @dshtrading/dsh-home@0.6.0
- @dshtrading/eventbus@0.6.0
- @dshtrading/holdings@0.6.0
- @dshtrading/indicators@0.6.0
- @dshtrading/kit-cn@0.6.0
- @dshtrading/kit-crypto@0.6.0
- @dshtrading/kit-hk@0.6.0
- @dshtrading/kit-us@0.6.0
- @dshtrading/knowledge@0.6.0
- @dshtrading/strategies@0.6.0
- @dshtrading/watchlist@0.6.0
