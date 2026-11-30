# Agent Note: DV-ZScore 动态波动率感知分批建仓主图指标

Status: implemented

## Problem

系统原有主图预置指标（MA/EMA/BOLL）只呈现移动平均线与包络带宽，无法在 K 线主图上直接可视化「动态时间窗口均价锚 + 波动率自适应超跌阈值 + 分批低吸轨迹与持仓均价成本线」。此外，策略类研究型主图指标面临两项既有契约缺口：

1. **非价位维度读数会污染价格刻度**：Z-Score、情绪指数 VSI、资金完成度（已投%）的数值量纲（如 `-1.5 ~ 2.0`、`0 ~ 100`）与股票标的价格（数元至数千元）跨度迥异；若作为普通 `IndicatorOutput` 送入 `TvChart`，不仅会直接被绘成贴底线并参与右轴包络范围计算（把蜡烛图压缩成一条横线），还会阻塞用户同时观察价格形态。
2. **主图指标自身无法产出结构化买点与归因卡片**：原有 `TvChart` 的 `signalMarkers` 仅硬编码来自 `QuoteStage` 内部固定的 EMA(12, 26) 交叉信号，指标本身没有向 `TvChart` 输出事件标记（`arrows` + `MarkerTooltip` 结构化键值行）的通用契约通道。

## Decision

**将 DV-ZScore 落为全市场可用的预置主图指标（`id: 'dv-zscore'`，`pane: 'main'`，默认不激活），并扩展 `IndicatorOutput` 两项向后兼容的通用渲染契约。**

- **通用契约扩展（`@dshtrading/indicators` 与 `@dshtrading/client-ui-trading`）**：
  - `IndicatorOutput.readoutOnly?: boolean`：声明为 `true` 时，输出序列仅参与 `indicatorReadout`（主图顶部读数栏）与 `indicator_get_values` 数值读数（跳过支撑/阻力价位排行、`distance_pct` 置 `null`），`TvChart.syncIndicators` 与右轴镜像包络计算自动跳过，绝不建图序列、不挤压蜡烛价格刻度。
  - `IndicatorOutput.markers?: readonly IndicatorMarker[]`：主图指标可在输出上附着 K 线事件标记（`barIndex` / `position` / `shape` / `color` / `darkColor` / `text` / `title` / `rows`）；`validateCustomIndicator` 同步与异步校验器对 `barIndex` 越界及字段类型执行 fail-closed 检查；`TvChart.collectChartMarkers` 将其合并进 `createSeriesMarkers` 并支持 `MarkerTooltip` 结构化键值悬停展示（零 emoji）。
  - 两者缺省行为与存量指标逐字一致，存量预置与自定义指标零迁移。

- **DV-ZScore 纯函数引擎（`packages/indicators/src/dv-zscore.ts`）**：
  - 导出 `simulateDvZScore(bars, params)` 与 `dvZScoreIndicatorDefinition`，追加至 `presetDefinitions()` 末尾且**不设 `defaultActive`**（默认不使用，由用户在技术指标选择器按需启用），并声明 `symbolScopedParams: true`（前端编辑参数时默认勾选「仅应用于当前标的」，每个标的独立配置预算、周期与起始日，详见 [按标的参数覆盖记录](2026-09-07-symbol-params.md)）。
  - **严格因果计算、起始日截取渲染与异常过滤**：有效样本达 $\max(60, 120) + 5 = 125$ 根前保持 `WARMUP`；历史对数收益率与 14/120 日 Wilder ATR/NATR 预热在全有效样本上计算，但主图线条（`均价锚`/`低吸线`/`深跌线`/`建仓均价`）与读数（`Z`/`VSI`/`已投%`）仅从建仓起点 `windowStartV`（显式 `startDay` 或 `startDay=0` 对应的近 `cycle` 日起点）开始计算并填充，起始日之前全部保持 `undefined`（主图不绘制）；若标的含正成交量则剔除停牌/零成交日且原位置留空，无成交量标的退化为简单移动平均。
  - **三模块算法**：考夫曼效率系数 $ER_t$（20 日）线性映射动态窗口 $N_t \in [10, 60]$ 计算典型价 VWAP 均价锚 $\mu_t$；$N_t-1$ 自由度样本标准差 $\sigma_t = \max(s_t, 0.005\mu_t)$ 计算 $Z_t$；融合 $HV_{20}/HV_{120}$ 与 $NATR_{14}/\text{SMA}_{120}(NATR)$ 得到情绪指数 $VSI_t$ 并映射动态阈值 $\theta_t = \text{clip}(VSI_t^{0.8}, 0.75, 2.25)$。
  - **硬性风控与状态机**：串联预算硬顶与单笔 15% 上限、冷却期（常态 2 日 / 过热 $VSI > 1.25$ 为 3 日）、ATR 价格台阶（距上次成交 $\le -0.5 \cdot ATR_t$ 或距持仓均价 $\le -1.0 \cdot ATR_t$）、左尾跳空低开 $> 3 \cdot ATR_t$ 冻结 3 日、一字跌停（`high === low && close < prevClose`）拦截，以及极端恐慌态（$VSI > 2.0$ 或 $R_{ATR} > 2.2$）下的振幅收窄 / 收盘承接减速确认。
  - **可配置参数（5 个整数参数，匹配 `clampParamsBySpecs` 的取整契约）**：`budget`（总建仓金额，默认 100,000，范围 `1..1,000,000,000`）、`cycle`（建仓周期日，默认 120）、`baseUnits`（基准份数 K，默认 20）、`startDay`（起始日 `YYYYMMDD`，0 表示取最近 `cycle` 个有效交易日）、`continuous`（连续加码模式开关，`optionsSource: 'on-off'`）。
  - **7 条主图输出**：`均价锚`（实线）、`低吸线`（$\mu_t - \theta_t\sigma_t$，虚线 + 左轴价签）、`深跌线`（$\mu_t - (\theta_t + 1.5)\sigma_t$，点线 + `hideReadout: true`）、`建仓均价`（加粗实线 + 左轴价签 + 附着 `markers`），以及 3 条 `readoutOnly: true` 读数（`Z` / `VSI` / `已投%`）。

- **跨包同步**：按[指标参考线与包耦合记录](2026-11-15-indicator-output-style-and-param-source.md)要求，同步重建 `@dshtrading/indicators`、`@dshtrading/client-ui-indicators`（内联预置名册）、`@dshtrading/client-ui-trading` 与 `@dshtrading/dsh-i18n`（静态合入 `client-ui-trading` 词典）。

## Alternatives considered

- **直接做在独立副图（`pane: 'sub'`）**：副图可以同时展示 Z-Score 与 VSI 曲线，但无法将均价锚、动态低吸线、建仓均价成本线与 T1~T4 买点箭头直接叠加在 K 线价格图上对照。用户明确要求做成主图指标，故通过 `readoutOnly` 把非价格维度收进读数行、保留主图叠加清晰度。
- **使用真实账户资金与交易所手数（`lot_size`）做主图下单撮合**：主图指标 `compute(bars, params)` 是无状态纯函数，跨 A 股 / 港股 / 美股共享定义且拿不到实时 `bid1`/`ask1`/`涨跌停板`/账户余额与各市场手数规则。研究模式在纯日线维度按收盘价精确金额成交，同时在指标 `description` 中明示该研究边界，盘口价差/一手取整与实盘执行留给交易执行层。
- **将全部指标定义放在自定义指标库（`custom.json`）而不是预置**：自定义指标当前仅校验简单 `computeSource` 字符串且随用户本地 home 变化、不随插件版本更新升级；本策略由用户纳入系统级研究基线并需借助 `readoutOnly` / `markers` 完整表达，作为默认不激活的内置预置分发更可靠，同时所有机器扩展字段均向自定义指标校验器开放。

## Consequences

- **默认不激活**：`dvZScoreIndicatorDefinition` 未设 `defaultActive`，不进入 `chart-state.ts` 初始表，老用户与新工作区在未手动勾选前主图零变化。
- **参数数量变更**：因新增一个全市场可用的 7 输出预置指标，`*_get_indicators` 工具在默认全指标请求时产出数量同步递增（crypto / us 8 -> 9 个指标，hk 9 -> 10 个指标；`tool.test.ts` 已同步更新）。
- **验证证据**：
  - `packages/indicators/test/dv-zscore.test.ts` 15 条 BDD 用例覆盖元数据（含 `symbolScopedParams` 与 `budget.min=1`）、手算公式精校、125 日冷启动与停牌剔除、起始日前空置与未来起始日空渲染、全部第 4 节风控门控、自定义预算（含小额 300）/周期/起始日/连续加码、无未来函数截断等价以及第 8 节三类行情压力测试。
  - `packages/client-ui-trading/test/tv-chart-indicator-markers.test.ts`、`chart-state.test.ts` 与 `indicator-param-editor.test.tsx` 验证 `syncIndicators` 跳过 `readoutOnly`、`collectChartMarkers` 主题取色/越界过滤、`readoutItems` 布局稳定性以及按标的参数覆盖勾选/提交/`clearSymbolParams` 恢复全局路径。
  - 组件级真实 Chrome 验证：`node scripts/ui-component-check.mjs --harness packages/client-ui-trading/harness/dv-zscore-main-overlay.harness.tsx` 通过 3/3 步骤，实机渲染确认起始日前无线条、4 条价格线、左轴价签、买点箭头、悬停结构化卡片、顶部读数行及带「仅应用于 {symbol}」开关的 5 控件 120px 等宽参数编辑器无遮挡、无 K 线压缩。
