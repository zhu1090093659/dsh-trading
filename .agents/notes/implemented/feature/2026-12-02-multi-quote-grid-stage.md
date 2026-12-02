# Agent Note: 多股同列跨市场同屏监控视图

Status: implemented

## Problem

原有中栏 `QuoteStage` 只展示单个标的行情图；用户需要跨市场同屏对比 2~9 只标的实时分时走势、均价线（VWAP）、相对昨收涨跌幅及成交量副图，并在同一网格内对单个窗口独立切换 K 线周期、叠加技术指标、搜索换股、单格放大或跳回单股详情。此前 `TvChart` 仅支持蜡烛图（`CandlestickSeries`）与左紧贴时轴默认配置，尚无分时面积图、围绕昨收对称的百分比纵轴、未来交易时段右侧留白以及 `compact` 小格布局模式，且多格并发若各自独立轮询或挂载含 `aux` 辅助数据的指标，会放大请求量并破坏 `global` 市场零常驻轮询预算。

## Decision

在 `@dshtrading/client-ui-trading` 落地内置中栏页签「多股同列」（`MULTI_QUOTE_STAGE_VIEW_ID = 'multi-quote'`，`order: 2`，紧随单股 `quote` 之后），通过 `MiddleStage` 互斥挂载并在切离页签时整体卸载网格与图表计时器：

- **网格状态、布局预设与宿主持久化（[multi-quote-store.ts](../../../../packages/client-ui-trading/src/client/multi-quote-store.ts)、[bot-api/multi-quote-store.ts](../../../../packages/bot-api/src/multi-quote-store.ts)、[bridge.ts](../../../../packages/bot-api/src/bridge.ts)）**：
  - 宿主持久化主源为 `$DSH_HOME/multi-quote.json`（由 [bot-api/multi-quote-store.ts](../../../../packages/bot-api/src/multi-quote-store.ts) 基于 `@dshtrading/dsh-home` 原子写与跨进程排他锁落盘，经 `GET/PUT /dshtrading/api/multi-quote` 对客户端读写；`PUT /multi-quote` 不发射 SSE 失效信号），浏览器 `localStorage`（`dshtrading.multiquote.v1`）退居断桥缓存镜像——Mac 桌面壳每次重启切换随机回环端口（`http://127.0.0.1:<port>`）时仍可恢复完整排布；临时状态 `maximizedCellId` 仅驻客户端内存不进宿主盘。
  - 默认布局 `3x2`（6 格），支持 `1x2`（1 列 2 行）、`2x2`、`3x2`、`3x3` 四档与 `syncCrosshair` 联动开关（默认开启）；`MultiQuoteStage` 挂载后先经 `fetchHostMultiQuote()` 水合（`applyHost` 静默覆盖本地并同步写镜像而不触发回写，`hostHydrated` 就绪前阻塞默认自选播种以防竞态覆盖宿主持久态）；若宿主返回 `null` 而本端已有持久化镜像则自动一次性 `PUT` 迁移；任何显式布局/槽位改动经 `onPersist` 串行合流 `PUT` 回宿主。
  - 每个槽位独立维护 `instrument`、`interval`（默认客户端分时视图键 `'intraday'`）、`mainIndicators` 与 `subIndicator`（默认 `'vol'` 成交量）；提供统一周期一键同步、自选分组/置顶/分市场一键载入及分页器翻屏（按当前布局每页载入 2/4/6/9 只）、拖拽格头互换两格完整配置（`swapCells`，保留各自 `slot-i` ID 并持久化）、单格放大/还原与 `Escape` 退出放大。
  - 与左侧 `MarketSidebar` 联动仅更新当前聚焦格，并跳过首次挂载时的初始选中快照，避免覆盖槽位 0 既有的多股配置。

- **分时纯计算与 `TvChart` 扩展（[multi-quote-intraday.ts](../../../../packages/client-ui-trading/src/client/multi-quote-intraday.ts)、[TvChart.tsx](../../../../packages/client-ui-trading/src/client/TvChart.tsx)）**：
  - `selectIntradayKlines` 按市场本地日历日筛选最近交易日序列（`crypto`/`global` 原样保留）；`computeIntradayVwap` 计算典型价累计成交均价（零累计量点返回 `undefined` 不造假均价）；`buildIntradayWhitespace` 为定时开闭市市场生成右侧未开盘时段 `UTCTimestamp` 留白点；`intradaySessionBreaks` 为存在午休的市场（`cn`/`hk` 13:00、`futures` 日盘 13:30）定位纵向虚分隔线；`computeSymmetricBounds` 与 `computeIntradayColorTicks` 构造围绕昨收对称的 5 档涨跌分色刻度；`intradayVisibleLogicalRange` 按绘图区像素宽预留约 18px 右槽防止 `15:00`/`16:00` 刻度裁半；`matchSyncedBarIndex` 与 `intervalToleranceSec` 二分匹配跨格同步十字线时刻。
  - `TvChartProps` 新增 `chartType?: 'candles' | 'intraday'`、`compact?: boolean`、`whitespaceTimes`、`topReadout`、`sessionBreakTimes`、`externalHoverIndex` 与 `volumeLocale`。分时模式使用 `AreaSeries` 全量 `setData(bars + whitespaceTimes)`、`axisLabelVisible: false` 昨收虚线与 VWAP 均价覆盖线；启用昨收时隐藏原生单色刻度并叠加随 `ColorMode` 变色的左右双轴 5 档分色刻度及水平引导线（与实时价签/十字线保持 `16px` 避让）；`compact` 模式为 pane 0 设置 `top: 0.14` 给 `topReadout` 浮层让出空间、为副图设置 `top: 0.28` 并按 `fmtCompact` 格式化紧凑成交量读数（去 `.00` 且不压柱）、关闭多格重复水印并调整紧凑 K 线为 `fixLeftEdge: false, fixRightEdge: true`；支持外部 `setCrosshairPosition` / `clearCrosshairPosition` 时间同步。
  - 清理期将 `markerPluginRef.current?.detach()`、事件取消订阅与 rAF 取消置于 `chart.remove()` 之前，并守卫跨 hook 卸载与回调中的 `chartRef.current === chart`，消除轻量图表 `DevicePixelContentBoxBinding` 在异步回调/拆卸阶段抛出的 `Error: Object is disposed`。

- **集中轮询、单格交互与安全边界（[MultiQuoteStage.tsx](../../../../packages/client-ui-trading/src/client/MultiQuoteStage.tsx)、[MultiQuoteCell.tsx](../../../../packages/client-ui-trading/src/client/MultiQuoteCell.tsx)、[connector-qmt/rest.ts](../../../../packages/connector-qmt/src/rest.ts)）**：
  - `MultiQuoteStage` 将当前可见格标的按 `market` 分组，每个有常驻间隔（`residentPollMs > 0`）的市场发起一次批量 `fetchTickers`；`global`（金十）仅在标的加入或用户点击单格手动刷新按钮时按需取一次并保持常驻 `null` 定时器。
  - 单格头支持拖拽换位并采用 `2px` 顶缘聚焦指示条；次要操作图标在未聚焦态默认降饱和、悬停/聚焦显亮，非轮询市场手动刷新按钮保持常亮提示；单格 `1m` 分时在结构性不支持（`TRADING_UNSUPPORTED_INTERVAL`）或非终止性运行时取数故障（如 `TRADING_NETWORK` / `TRADING_UPSTREAM_ERROR` / `TRADING_UNKNOWN`）时自动退回 `5m`（401/403/`TRADING_SYMBOL_NOT_FOUND`/`TRADING_UNSUPPORTED_SYMBOL`/`TRADING_RATE_LIMITED` 等终止性错误立即上抛），并经舞台级按市场分时偏好缓存避免同格或换股反复撞坏掉的 `1m`（结构性缺 `1m` 在当前会话内保持，运行时回退保留 `60s` TTL，期间命中 `5m` 不续命以待 TTL 到期重探 `1m`）；分时降级为 `5m` 实取时，跨格十字线联动同步改用 `'5m'`（300s）时间容差。`global` 跳过 `1d` 昨收兜底请求；底部指示器栏只呈现无 `aux` 声明的预设/自定义指标；新增字色 Token `--dsw-futu-vwap` 落入 [tokens.css](../../../../packages/client-ui-trading/src/client/tokens.css)。
  - `connector-qmt` 的 `getKlines` 对非日线（`interval !== '1d'`）在网关离线时直接 fail-closed 上抛网关错误，不再退入东财 `klt=101` 日线端点并泄漏裸 `fetch failed`（避免 `bot-api` 在 A 股 `1m` 候选链尾端将其转为 `TRADING_UNKNOWN: fetch failed`）；东财 `1d` 回退同样统一映射 `TRADING_NETWORK` / `TRADING_UPSTREAM_ERROR` / `TRADING_EXCHANGE_ERROR`。

## Alternatives considered

- **在 `MultiQuoteCell` 内部为分时图另起轻量画布或独立简化版图表组件**：会割裂指标计算、`useDarkTheme` 主题热切换、左右双轴对齐、十字线回调与 `vol`/`MACD`/`KDJ`/`RSI` 副图 pane 能力。扩展并复用单一事实来源 `TvChart` 后，分时与 K 线、主图均价与副图指标共用同一套序列同步与配色机制，缺省参数对单股 `QuoteStage` 零影响。
- **使用 `chart.timeScale().fitContent()` 与默认 `fixRightEdge: true` 来铺分时留白，或依赖库内原生单色价格刻度**：实测 `lightweight-charts` v5 的 `baseIndex` 仅计非留白末端，`fitContent()` 与 `fixRightEdge: true` 会把实线压到画布右侧并挤掉未来留白，且原生 `PriceScale` 不支持同轴按昨收分上红/中平/下绿三色。改用显式 `intradayVisibleLogicalRange`（`setVisibleLogicalRange` + `fixLeftEdge: true, fixRightEdge: false`）及对称 5 档叠加分色刻度层（保留原生价签与十字线浮标），同时解决裁边与三色刻度对齐。
- **让每个 `MultiQuoteCell` 独立轮询 `fetchTicker` 并开放含 `aux` 指标**：6~9 格并发高频请求与多格辅助序列会击穿数据源限流并对 `global` 市场引入未授权常驻轮询。集中按市场合并 `fetchTickers` 并过滤含 `aux` 指标后，常驻开销随市场数收敛。

## Consequences

- `StageViewRegistry.register` 保护内置 `'quote'` 与 `'multi-quote'` 两个保留页签 ID 不被外部覆盖。
- `@dshtrading/client-ui-trading` 与静态合并其词典的 `@dshtrading/dsh-i18n` 已新增 40 个 `stage.multiQuote` / `multiQuote.*` 中英词条并保持 1:1 对称。
- **验证证据**：
  - 单元测试：[multi-quote-intraday.test.ts](../../../../packages/client-ui-trading/test/multi-quote-intraday.test.ts)（6 用例）、[multi-quote-store.test.ts](../../../../packages/client-ui-trading/test/multi-quote-store.test.ts)（7 用例）、[multi-quote-stage.smoke.test.tsx](../../../../packages/client-ui-trading/test/multi-quote-stage.smoke.test.tsx)（10 用例）、[bot-api/multi-quote-store.test.ts](../../../../packages/bot-api/test/multi-quote-store.test.ts)（4 用例）与 [bridge-invalidation.test.ts](../../../../packages/bot-api/test/bridge-invalidation.test.ts)（32 用例）全过；`pnpm --filter @dshtrading/client-ui-trading test` 共 `86` 个文件、`735` 条用例全部通过；`pnpm --filter @dshtrading/bot-api test` 共 `38` 个文件、`403` 条用例全部通过；`pnpm --filter @dshtrading/connector-qmt test` 共 `4` 个文件、`35` 条用例全部通过。
  - 组件级真实 Chrome CDP 截图验收：`node scripts/ui-component-check.mjs --harness packages/client-ui-trading/harness/multi-quote-stage.harness.tsx --viewport 1440x900` 通过 `6/6` 步骤且 `0` 条页面异常，6 张批量核对截图验证亮色/深色 `3x2` 跨市场分时/均价/对称三色双轴/午休虚线/未裁切 `15:00`/`16:00`/浮层读数/紧凑成交量副图/自选翻页器与联动十字线开关、格 1 切 `日K + MA + MACD` 零漂移、换股搜索弹层、`2x2` 第 2 页（含美股 `AAPL` 与 `BTC/USDT`）、单格放大与还原。
  - 静态与仓库门禁：`pnpm --filter @dshtrading/bot-api build`、`pnpm --filter @dshtrading/connector-qmt build`、`pnpm --filter @dshtrading/client-ui-trading --filter @dshtrading/dsh-i18n build`、`pnpm test:audit`（扫描 3711 条用例，无新增测试债）、`pnpm i18n:check`（5 namespaces / 1153 zh keys）、`node scripts/typecheck-gate.mjs`（79 个 tsconfig，354 条基线错误未增长）、KFL 扫描（新增与修改处 0 条新增 `fail`）以及 `pnpm coverage:check`（branches 79.19%、lines/statements 75.62%、functions 79.96%，零缺报告包）全部通过。
