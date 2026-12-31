# @dshtrading/indicators

## 0.14.1

### Patch Changes

- **图表策略信号接入 Host SSOT 与 Agent 投屏联动**：移除 `QuoteStage` 硬编码 EMA(12/26) 占位信号，在 `@dshtrading/strategies` 新增持久化 `ChartSignalStore` 与 `strategy_activate` / `strategy_deactivate` 工具（`strategy_list` 同步返回激活状态），在 `@dshtrading/bot-api` 提供 `GET / PUT / DELETE /chart/signals` 与 `'chart'` SSE 失效同步，前端以 `SignalPicker` 支持全名册单选策略、浮点步进参数编辑与按标的覆盖/恢复全局。
- **同宿主运行时兼容性指纹（`runtimeCompat`）与同版本运行时自愈**：在桌面构建、运行时覆盖包打包与清单合并阶段计算并校验平台无关的 `runtimeCompat` 指纹；更新器同时校验宿主版本与 `runtimeCompat`，当同宿主下内置裁剪清单或外部依赖变化时自动切换至运行时覆盖层，并支持已通过旧增量升至同版本但缺失新运行时包的客户端自动自愈。
- **内置交易技能整合与插件隔离（15 → 9）**：将全部交易运行时技能收敛至插件包内（`@dshtrading/base` 8 项 + `@dshtrading/kit-crypto` 1 项），移除仓库 `.agents/skills/` 中的交易技能避免泄漏至其它 harness，合并 6 份市场风控清单为统一的 `trading-risk-checklist` + 分市场参考文档，清理过时脚本与重复副本并补齐完整性与防泄漏测试门禁。
- **测试稳定性与跨平台兼容修复**：放宽指标 `BUG-139` 真实 VM PBT 超时下限并修复 `kit-helpers` 技能路径断言在 Windows 路径分隔符下的兼容性问题。
  - @dshtrading/api@0.14.1
  - @dshtrading/dsh-home@0.14.1

## 0.14.0

### Patch Changes

- @dshtrading/api@0.14.0
- @dshtrading/dsh-home@0.14.0

## 0.13.5

### Patch Changes

- @dshtrading/api@0.13.5
- @dshtrading/dsh-home@0.13.5

## 0.13.4

### Patch Changes

- @dshtrading/api@0.13.4
- @dshtrading/dsh-home@0.13.4

## 0.13.3

### Patch Changes

- @dshtrading/api@0.13.3
- @dshtrading/dsh-home@0.13.3

## 0.13.2

### Patch Changes

- @dshtrading/api@0.13.2
- @dshtrading/dsh-home@0.13.2

## 0.13.1

### Patch Changes

- @dshtrading/api@0.13.1
- @dshtrading/dsh-home@0.13.1

## 0.13.0

### Patch Changes

- @dshtrading/api@0.13.0
- @dshtrading/dsh-home@0.13.0

## 0.12.8

### Patch Changes

- @dshtrading/api@0.12.8
- @dshtrading/dsh-home@0.12.8

## 0.12.7

### Patch Changes

- @dshtrading/api@0.12.7
- @dshtrading/dsh-home@0.12.7

## 0.12.6

### Patch Changes

- @dshtrading/api@0.12.6
- @dshtrading/dsh-home@0.12.6

## 0.12.5

### Patch Changes

- @dshtrading/api@0.12.5
- @dshtrading/dsh-home@0.12.5

## 0.12.4

### Patch Changes

- @dshtrading/api@0.12.4
- @dshtrading/dsh-home@0.12.4

## 0.12.3

### Patch Changes

- @dshtrading/api@0.12.3
- @dshtrading/dsh-home@0.12.3

## 0.12.2

### Patch Changes

- @dshtrading/api@0.12.2
- @dshtrading/dsh-home@0.12.2

## 0.12.1

### Patch Changes

- @dshtrading/api@0.12.1
- @dshtrading/dsh-home@0.12.1

## 0.12.0

### Patch Changes

- @dshtrading/api@0.12.0
- @dshtrading/dsh-home@0.12.0

## 0.11.0

### Minor Changes

- 0.11.0 新增多股同列跨市场同屏监控视图，升级 DV-ZScore 盘中触价模式并完善跨版本更新日志聚合：

  - **多股同列同屏监控视图与宿主持久化**：中栏新增「多股同列」页签，支持 `1x2` / `2x2` / `3x2` / `3x3` 布局，同屏展示跨市场实时分时、VWAP 均价线、昨收对称三色双轴与成交量副图；支持单格独立切换 K 线周期与指标、搜索换股、拖拽换位、单格放大、跨格十字线联动及自选分组分页载入；布局状态持久化至宿主 `dsh-home` 并在重启后自动恢复，分时 `1m` 取数异常时按市场自动降级 `5m`，QMT 非日线网关离线严格 fail-closed。
  - **DV-ZScore 盘中触价与未收盘 K 线处理**：主图预置指标新增「盘中触价 / 收盘确认」触发时机选项（默认盘中触价），挂单轨线锁定前收盘参数避免盘中漂移，极端恐慌态自动回退收盘减速确认；优化当日未收盘实时柱的停牌与一字板判定。
  - **更新器跨版本全量说明聚合**：跨多版本升级时自动翻页收集并完整聚合当前运行版本至目标版本之间的全部更新日志，面板标题清晰标注版本跨度。

### Patch Changes

- @dshtrading/api@0.11.0
- @dshtrading/dsh-home@0.11.0

## 0.10.3

### Patch Changes

- @dshtrading/api@0.10.3
- @dshtrading/dsh-home@0.10.3

## 0.10.2

### Patch Changes

- @dshtrading/api@0.10.2
- @dshtrading/dsh-home@0.10.2

## 0.10.1

### Patch Changes

- @dshtrading/api@0.10.1
- @dshtrading/dsh-home@0.10.1

## 0.10.0

### Minor Changes

- 0.10.0 升级适配 DSH SDK 0.2.3-alpha.3 世代（React 19 / Node 24），新增 DV-ZScore 主图建仓指标并加固 ETF 托底与交易界面体验。

  - **SDK 0.2.3-alpha.3 / React 19 / Node 24 适配**：全家族对齐 `@deepseek-ai` 0.2.3-alpha.3 与 Cordis 4.2 世代；`@dshtrading/api` 统一导出 `registerToolIfAbsent`，`@dshtrading/base` 与 `@dshtrading/bot-api` 迁移至可组合根工具注册表与 `ToolExecutionPipeline`；五处 HTTP 路由迁至 `dsh-host-webserver` `auth: 'required'` peer 准入；桌面运行载荷与 CI 统一到 Node 24（v24.22.3）并更新 mygo 平台包裁剪映射。
  - **`@dshtrading/indicators` / `@dshtrading/client-ui-trading`**：新增 DV-ZScore 主图预设指标，支持按标的保存参数、按起始日渲染、对称做空建仓及按手数与周期动态调整基础仓位；交易界面默认折叠启动对话栏。
  - **`@dshtrading/kit-cn`**：修复 ETF 托底空缓存投毒与单所断崖问题，增加成分清单完整性校验与缺口自愈。

### Patch Changes

- Updated dependencies
  - @dshtrading/api@0.10.0
  - @dshtrading/dsh-home@0.10.0

## 0.9.1

### Patch Changes

- @dshtrading/dsh-home@0.9.1

## 0.9.0

### Minor Changes

- 0.9.0 新增网络代理配置（默认跟随系统代理）、外置工具网关与 MCP/CLI 安全加固，以及「ETF 托底」副图指标。

  - **`@dshtrading/router` / `@dshtrading/client-ui-settings` / `@dshtrading/bot-api`**：支持全局网络代理与系统代理默认策略，新增设置页代理配置面板、运行时探测与 CLI 代理适配（桌面壳 `desktop/` 同步接入代理注入）。
  - **`@dshtrading/bot-api`**：新增本机外置工具网关（HTTP / MCP / `dsh-trading-tool` CLI），并加固通配符绑定、鉴权边界、MCP 权限范围与 CLI 初始化流程。
  - **`@dshtrading/indicators` / `@dshtrading/kit-cn` / `@dshtrading/client-ui-trading`**：新增「ETF 托底」副图指标量化救市深度与广度，支持中证全指 `000985` 全市场口径，并将数据层迁入 `@dshtrading/kit-cn` 脱离行情路由门控。

### Patch Changes

- Updated dependencies
  - @dshtrading/dsh-home@0.9.0

## 0.8.0

### Patch Changes

- @dshtrading/dsh-home@0.8.0

## 0.7.1

### Patch Changes

- @dshtrading/dsh-home@0.7.1

## 0.7.0

### Minor Changes

- 8882933: 把五类数据能力做成 agent 可直接调用的只读工具（此前只能绕脚本、绕本地缓存文件或绕私有桥）：
  **特殊指标五只、KDAS 读数一只、Polymarket 三只、金十补两只**，全部沿用各自既有的取数 service 实例，
  不新增第二份取数逻辑，不引入任何下单/撤单/改参数/改台账能力。

  - **`@dshtrading/indicators`**：新增 host 平面工具 `indicator_get_values`（一个工具覆盖 crypto/us/cn/hk/futures/global）。
    关键日取图表激活名册的**现场权威值**（`chartStore` 里 `kdas` 实例的 `symbolParams["market:symbol"]`，命中即整体
    替代全局 params），算法复用该指标自己的 `computeSource`（`runSourceInVmSandbox`，超时放宽到 2000ms），
    行情经 `tradingMarketDataRegistry` 按与桥 `/klines` **相同的候选序**取数（active 在前、其余按 provider 名升序、
    只有 `TRADING_UNSUPPORTED_INTERVAL` 才换源），出参回带 `provider`/`parity` 与 `bars_requested`/`window_*`。
    `interval` 固定 `1d`（关键日锚定只在日线上成立，名册 applyScope 里有 1w 也不放行）；
    锚点被窗口截断、关键日晚于最新一根、无可用关键日、K 线为空一律 **fail-closed 不给数**，只报缺什么。
    新增 `test/values-tool.test.ts` 15 例；现场证据 `spikes/impl-kdas-values/`（与 `kdas.py` 复算逐条对齐）。

  - **`@dshtrading/connector-jin10`**：`flash_list` 增可选 `hot`（火/热/沸/爆，逗号分隔多值；非法值显式报错并列出
    支持值），走与 GUI 快讯面板同一实现 `listFlashByHeat`（数据源是**网页版公开快讯接口**，出参 source 如实改写），
    不给 `hot` 时行为与改动前完全一致；新增 `macro_rates`（央行最新利率，约 30 家；可选 `region` 过滤，
    未命中返回空列表 + 可用地区而不是失败），出参带 `as_of`/`source`/`unit` 与「上游未声明快照时间」的如实标注。
    新增 `test/agent-tools-hot-rates.test.ts` 7 例；真实响应证据 `spikes/impl-jin10-agent-tools/`。

  - **`@dshtrading/connector-polymarket`**：新增三只只读工具 `prediction_fomc_meetings`（可选 `meetingId` 收窄）、
    `prediction_search_events`（关键词；上游 `/events` **无检索参数**，单页 100 条本地过滤并在出参声明
    `filtering`/`pageLimit`/`scanned`/`matched`，不翻页）、`prediction_event_detail`（事件 id 或 slug）。
    三者与桥 `/dshtrading/api/prediction/fomc` 共用 `apply()` 里那一个 `PolymarketService`；
    出参带 `observedAt`（本进程取数时刻）、`source`、`stale`（`cf-cache-status: HIT` 是唯一判据）；
    `changeSincePrevious` 缺失一律**省略而不是填 0**；403（Cloudflare 1010）结构化抛错，绝不回落成空数据。
    `inject` 从 `[]` 改为 `['tools']`。新增 `test/tools.test.ts` 16 例；真实网络与 403 证据
    `spikes/impl-polymarket/agent-tools-ACCEPTANCE.md`。

  - **`@dshtrading/client-ui-special-indicators`**：新增五只只读工具 `special_indicators_get_snapshot`、
    `special_indicators_get_sentiment_history`、`special_indicators_get_sector_ranking`、
    `special_indicators_get_sector_series`、`special_indicators_get_hk_short_top10`，
    与 `/dshtrading/api/special-indicators` 白名单桥**共用同一个 `FinanceClient`**（同一 TTL/落盘缓存、
    in-flight 去重、SWR、同一惰性凭据链）；白名单子路由、参数夹取与缓存档抽到 `src/routes.ts`，桥与工具面同源。
    出参带 `as_of`/`expected_data_date`（含派生来源标注）/`stale`（上游声明优先）/`cache_stale`（桥缓存档）/
    `stale_source`/`source`；只读 GET，不动原桥 auth 栅栏。新增 `test/indicator-tools.test.ts` 28 例
    （含「工具面与桥共用同一缓存、上游命中数恒为 1」的组装面实证）；补 `@deepseek-ai/dsh-tools` peerDependency。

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

- 41dc2be: 修复两处既存问题（issue #88）：① 指标 vm 试算超时改为可注入（默认仍是 100ms 死循环熔断线）——Windows CI（2 vCPU）上 `pnpm -r test` 全包并行时墙钟抖动会把合法指标误判为超时，测试与 CI 改注入 5s，并新增「默认判超时 / 注入后通过」回归用例，死循环保护用例仍走默认值；② `packages/base` 的四行 npm 复用插件（会话归档 / IM / 使用统计 / 插件管理）其 host 半硬依赖 webServer / workspaceRegistry / connection，headless 宿主（trading-dev、trading-all）缺服务即永久 pending、宿主启动即崩，改为按宿主树是否存在服务提供方行条件禁用——web / 桌面宿主照常启用，功能不倒退。
  - @dshtrading/dsh-home@0.2.0

## 0.1.6

### Patch Changes

- Updated dependencies [770878d]
  - @dshtrading/dsh-home@0.1.6

## 0.1.5

## 0.1.4

## 0.1.3

## 0.1.2

## 0.1.1
