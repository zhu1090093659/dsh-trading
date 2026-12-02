# Agent Note: 多股同列跨市场同屏监控视图

Status: implemented

## Problem

原有中栏 `QuoteStage` 只展示单个标的行情图；用户需要跨市场同屏对比 2~9 只标的实时分时走势、均价线（VWAP）、相对昨收涨跌幅及成交量副图，并在同一网格内对单个窗口独立切换 K 线周期、叠加技术指标、搜索换股、单格放大或跳回单股详情。此前 `TvChart` 仅支持蜡烛图（`CandlestickSeries`）与左紧贴时轴默认配置，尚无分时面积图、围绕昨收对称的百分比纵轴、未来交易时段右侧留白以及 `compact` 小格布局模式，且多格并发若各自独立轮询或挂载含 `aux` 辅助数据的指标，会放大请求量并破坏 `global` 市场零常驻轮询预算。

## Decision

在 `@dshtrading/client-ui-trading` 落地内置中栏页签「多股同列」（`MULTI_QUOTE_STAGE_VIEW_ID = 'multi-quote'`，`order: 2`，紧随单股 `quote` 之后），通过 `MiddleStage` 互斥挂载并在切离页签时整体卸载网格与图表计时器：

- **网格状态与布局预设（[multi-quote-store.ts](../../../../packages/client-ui-trading/src/client/multi-quote-store.ts)）**：
  - 持久化 9 格槽位配置至 `localStorage`（`dshtrading.multiquote.v1`），默认布局 `3x2`（6 格），支持 `1x2`（1 列 2 行）、`2x2`、`3x2`、`3x3` 四档；未初始化时优先从当前选中标的与各市场自选列表依次播种前 6 格。
  - 每个槽位独立维护 `instrument`、`interval`（默认客户端分时视图键 `'intraday'`）、`mainIndicators` 与 `subIndicator`（默认 `'vol'` 成交量）；提供统一周期一键同步、自选分组/置顶/分市场一键载入（并兼容不同市场合法周期自动收敛）以及单格放大/还原与 `Escape` 退出放大。
  - 与左侧 `MarketSidebar` 联动仅更新当前聚焦格，并跳过首次挂载时的初始选中快照，避免覆盖槽位 0 既有的多股配置。

- **分时纯计算与 `TvChart` 扩展（[multi-quote-intraday.ts](../../../../packages/client-ui-trading/src/client/multi-quote-intraday.ts)、[TvChart.tsx](../../../../packages/client-ui-trading/src/client/TvChart.tsx)）**：
  - `selectIntradayKlines` 按市场本地日历日筛选最近交易日序列（`crypto`/`global` 原样保留）；`computeIntradayVwap` 计算典型价累计成交均价（零累计量点返回 `undefined` 不造假均价）；`buildIntradayWhitespace` 为定时开闭市市场生成右侧未开盘时段 `UTCTimestamp` 留白点，使上午盘走势居左、下午未开盘时段留白在右；`computeSymmetricBounds` 以昨收为中线构造对称上下界，保障 `0.00%` 与昨收水平虚线始终位于画布垂直中线。
  - `TvChartProps` 新增可选属性 `chartType?: 'candles' | 'intraday'`、`compact?: boolean`、`whitespaceTimes?: readonly UTCTimestamp[]`。分时模式使用 `AreaSeries` 全量 `setData(bars + whitespaceTimes)`、`axisLabelVisible: false` 昨收虚线与 VWAP 均价覆盖线；通过 `fitIntradaySession`（`setVisibleLogicalRange({ from: 0, to: total - 1 })` + `fixLeftEdge: true, fixRightEdge: false`）与容器 `ResizeObserver` 确保开盘第一分钟锚定左缘并在布局切换（`3x2`/`2x2`/放大）时同步重铺；`compact` K 线切换为 `fixLeftEdge: false, fixRightEdge: true` 与 `attributionLogo: false` 防止窄格收缩裁切最新蜡烛。
  - 清理期将 `markerPluginRef.current?.detach()`、事件取消订阅与 rAF 取消置于 `chart.remove()` 之前，并守卫跨 hook 卸载与回调中的 `chartRef.current === chart`，消除轻量图表 `DevicePixelContentBoxBinding` 在异步回调/拆卸阶段抛出的 `Error: Object is disposed`。

- **集中轮询与安全边界（[MultiQuoteStage.tsx](../../../../packages/client-ui-trading/src/client/MultiQuoteStage.tsx)、[MultiQuoteCell.tsx](../../../../packages/client-ui-trading/src/client/MultiQuoteCell.tsx)）**：
  - `MultiQuoteStage` 将当前可见格标的按 `market` 分组，每个有常驻间隔（`residentPollMs > 0`）的市场发起一次批量 `fetchTickers`；`global`（金十）仅在标的加入或点击切换时按需取一次并保持常驻 `null` 定时器。
  - 单格 `1m` 分时遇数据源返回 `TRADING_UNSUPPORTED_INTERVAL` 错误才回落 `5m`，对 HTTP 200 空序列直接按当日停盘/开盘前处理而不误降级；`global` 跳过 `1d` 昨收兜底请求；底部指示器栏只呈现无 `aux` 声明的预设/自定义指标，防止多格并发拉取辅助序列；新增字色 Token `--dsw-futu-vwap` 落入 [tokens.css](../../../../packages/client-ui-trading/src/client/tokens.css)。

## Alternatives considered

- **在 `MultiQuoteCell` 内部为分时图另起轻量画布或独立简化版图表组件**：会割裂指标计算、`useDarkTheme` 主题热切换、左右双轴对齐、十字线回调与 `vol`/`MACD`/`KDJ`/`RSI` 副图 pane 能力。扩展并复用单一事实来源 `TvChart` 后，分时与 K 线、主图均价与副图指标共用同一套序列同步与配色机制，缺省参数对单股 `QuoteStage` 零影响。
- **使用 `chart.timeScale().fitContent()` 与默认 `fixRightEdge: true` 来铺分时留白**：实测 `lightweight-charts` v5 的 `baseIndex` 仅计非留白末端，`fitContent()` 与 `fixRightEdge: true` 会把 `09:30..11:04` 实线压到画布右侧并把留白区挤出可见视窗左侧。改用显式 `setVisibleLogicalRange({ from: 0, to: total - 1 })` 配合 `fixLeftEdge: true, fixRightEdge: false` 与宽度变化 rAF 重铺后，实线与未来留白在初始渲染及所有网格切换下稳定对齐。
- **让每个 `MultiQuoteCell` 独立轮询 `fetchTicker` 并开放含 `aux` 指标**：6~9 格并发高频请求与多格辅助序列会击穿数据源限流并对 `global` 市场引入未授权常驻轮询。集中按市场合并 `fetchTickers` 并过滤含 `aux` 指标后，常驻开销随市场数收敛。

## Consequences

- `StageViewRegistry.register` 保护内置 `'quote'` 与 `'multi-quote'` 两个保留页签 ID 不被外部覆盖。
- `@dshtrading/client-ui-trading` 与静态合并其词典的 `@dshtrading/dsh-i18n` 已新增 33 个 `stage.multiQuote` / `multiQuote.*` 中英词条并保持 1:1 对称。
- **验证证据**：
  - 单元测试：[multi-quote-intraday.test.ts](../../../../packages/client-ui-trading/test/multi-quote-intraday.test.ts)（5 用例）、[multi-quote-store.test.ts](../../../../packages/client-ui-trading/test/multi-quote-store.test.ts)（5 用例）、[multi-quote-stage.smoke.test.tsx](../../../../packages/client-ui-trading/test/multi-quote-stage.smoke.test.tsx)（5 用例）全过；`pnpm --filter @dshtrading/client-ui-trading test` 共 `86` 个文件、`727` 条用例全部通过。
  - 组件级真实 Chrome CDP 截图验收：`node scripts/ui-component-check.mjs --harness packages/client-ui-trading/harness/multi-quote-stage.harness.tsx --viewport 1440x900` 通过 `6/6` 步骤且 `0` 条页面异常，6 张批量核对截图验证亮色 `3x2` 跨市场分时/均价/对称 `0.00%` 双轴/未来时段留白/成交量副图、格 1 切 `日K + MA + MACD` 零漂移、换股搜索弹层、`2x2` 网格、单格放大与还原以及 `#131722` 深色主题对比度。
  - 静态与仓库门禁：`pnpm --filter @dshtrading/client-ui-trading --filter @dshtrading/dsh-i18n build`、`pnpm test:audit`、`pnpm i18n:check`（5 namespaces / 1146 zh keys）、`node scripts/typecheck-gate.mjs`（79 个 tsconfig，354 条基线错误未增长）、KFL 扫描（新增文件 0 条 `fail`）以及 `pnpm coverage:check`（branches 79.19%、lines/statements 75.8%、functions 79.9%，零缺报告包）全部通过。
