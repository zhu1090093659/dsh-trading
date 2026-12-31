# Agent Note: 图表策略信号 Host SSOT 与 Agent 投屏联动

Status: implemented

## Problem

图表工具栏「信号」按钮此前在 `QuoteStage.tsx` 内硬编码 EMA(12/26) 金叉/死叉作为占位计算，存在三项结构缺口：

1. 与 `@dshtrading/strategies` 的统一名册（6 个内置范式 + 自定义策略 + 覆盖/墓碑模型）割裂，修改/删除策略不影响图表信号。
2. `marker-state.ts` 预留的 `activeStrategyId` 与 `MarkerTooltip` 预留的收益率/盈亏/持仓根数字段均未接入真实回测结果。
3. 没有 Host 持久化与 Agent 工具入口，无法实现跨标签页同步、按标的绑定独立策略或由 Agent 将策略买卖点实时投屏至 K 线图。

## Decision

采用与 `ChartActivationStore`（`@dshtrading/indicators`）同构的 **Host SSOT + 按标的覆盖 + SSE 失效同步** 架构，彻底移除 `QuoteStage.tsx` 硬编码 EMA(12/26) 逻辑：

- **纯模型与存储（`@dshtrading/strategies`）**：
  - `src/chart-signals.ts` 定义 `ChartSignalBinding` / `ChartSignalConfig` / `EffectiveChartSignal` / `ChartSignalStore`、`resolveChartSignal`、`clampStrategyParams`（**不取整**，保留如布林带 `step: 0.5` 的浮点步进）及内存实现。
  - `src/chart-signals-fs.ts` 经 `@dshtrading/dsh-home` 的 `createRecordStoreAdapter` 将权威配置落盘至 `<dshHome>/strategies/chart-signals.json`，并发 `update()` 靠跨进程锁内新鲜读盘避免互相覆盖。
  - `src/chart-signal-tools.ts` 注册 `strategy_activate` / `strategy_deactivate` 工具，`strategy_list` 增量返回 `chartSignals` 字段；写成功触发 `tradingEvents.emit('chart')`（复用既有 `'chart'` 失效通道）。
- **HTTP 桥（`@dshtrading/bot-api`）**：
  - 新增 `GET / PUT / DELETE /chart/signals` 端点，写路由统一登记在 `BRIDGE_WRITE_ROUTES`（`invalidates: ['chart']`），复用 `tradingStrategies.chartSignals` 单例服务。
  - 边界执行 fail-closed 校验：半参 scope（`TRADING_INVALID_SCOPE`）、未知策略（`TRADING_UNKNOWN_STRATEGY`）、已删内置墓碑（`TRADING_STRATEGY_DELETED`）、无策略启用（`TRADING_SIGNAL_STRATEGY_REQUIRED`）。
- **客户端（`@dshtrading/client-ui-trading`）**：
  - `chart-signal-state.ts` + `host-chart-signal-sync.ts` 承担本地镜像与串行 host-first 写入队列；`marker-state.ts` 移除废弃的 `showSignals` / `activeStrategyId` 字段，仅保留知识事件开关。
  - `strategy-roster.ts` 经 `loadCustomStrategies` / `loadStrategyTombstones` 与 `applyStrategyManagement` 合成名册，监听 `strategies` SSE 实时刷新，加载失败显式透传可重试错误。
  - `chart-signal-compute.ts`：未改内置范式直跑 `engine.run(..., { includeEquity: false })`；自定义与已覆盖内置策略经 `workerComputeRunner`（2000ms 超时熔断）+ `validateSignalSequence` 校验后再送 `engine.run` 配对交易。因回测引擎在 `bars[i]` 收盘确认、`bars[i+1]` 开盘成交，`TradeRecord` 按 `exitIndex - 1` 挂在出场信号上，入场标记不携带未来盈亏，末尾未平仓入场标记保留显示。
  - `SignalPicker.tsx` 替换原布尔开关按钮，按期限分组单选策略、支持浮点步进参数编辑与「仅应用于 {symbol}」/「恢复全局」；对五日分时、绑定策略已删除、计算失败与名册加载失败均显式提示且不静默回退；开关弹窗不改变 `signalMarkers` 引用，维持 `React.memo(TvChart)` 零多余重渲染。
  - `locales.ts` 删除硬编码 `marker.signal.entryReason` / `exitReason`，补齐双语键；策略标题/参数/原因通过 `ctx.locale.bind('dshtrading.strategies')` 复用策略包词典并在缺席时回退原文。

## Alternatives considered

- **纯前端方案（仅接入名册 + `localStorage`）**：改动小但不支持跨标签页一致与 Agent 投屏联动，用户选定方案二一次到位。
- **取消独立「信号」按钮、统一收口到「技术指标」**：会使策略页编写/回测的策略无法直接叠加到 K 线图，需要额外维护策略→指标适配器。
- **新增 `'chartSignals'` SSE 事件名**：复用既有 `'chart'` 失效通道即可覆盖图表装饰层重拉，无需扩张 `eventbus` 封闭词汇面。

## Consequences

- 零硬编码策略计算；所选策略被删除或自定义策略异常时 fail-closed 清空标记并提示原因，绝不静默退回其他策略。
- 新增工具 `strategy_activate` / `strategy_deactivate` 登记在 `scripts/tool-contract-freeze.json` 与 `packages/base/src/tool-index.ts`。
- 后续若需叠加大实盘/模拟成交打点（方案三），可在保持策略信号层不动的前提下并列接入 `/trade/fills`。
