# Agent Note: DV-ZScore 动态波动率感知分批建仓主图指标

Status: implemented

## Problem

系统原有主图预置指标（MA/EMA/BOLL）只呈现移动平均线与包络带宽，无法在 K 线主图上直接可视化「动态时间窗口均价锚 + 波动率自适应超跌阈值 + 分批低吸轨迹与持仓均价成本线」。此外，策略类研究型主图指标面临两项既有契约缺口：

1. **非价位维度读数会污染价格刻度**：Z-Score、情绪指数 VSI、资金完成度（已投%）的数值量纲（如 `-1.5 ~ 2.0`、`0 ~ 100`）与股票标的价格（数元至数千元）跨度迥异；若作为普通 `IndicatorOutput` 送入 `TvChart`，不仅会直接被绘成贴底线并参与右轴包络范围计算（把蜡烛图压缩成一条横线），还会阻塞用户同时观察价格形态。
2. **主图指标自身无法产出结构化买点与归因卡片**：原有 `TvChart` 的 `signalMarkers` 仅硬编码来自 `QuoteStage` 内部固定的 EMA(12, 26) 交叉信号，指标本身没有向 `TvChart` 输出事件标记（`arrows` + `MarkerTooltip` 结构化键值行）的通用契约通道。

## Decision

**将 DV-ZScore 落为全市场可用的预置主图指标（`id: 'dv-zscore'`，`pane: 'main'`，默认不激活），并扩展 `IndicatorOutput` 两项向后兼容的通用渲染契约。**

- **通用契约扩展（`@dshtrading/indicators` 与 `@dshtrading/client-ui-trading`）**：
  - `IndicatorComputeContext`（`{ market?, symbol? }`）作为 `IndicatorDefinition.compute(bars, params, context)` 的可选第三参数透传，由前端调度器 [indicator-dispatch.ts](../../../../packages/client-ui-trading/src/client/indicator-dispatch.ts) 与后端读数工具 [values-tool.ts](../../../../packages/indicators/src/values-tool.ts) 自动传入当前标的所属市场与代码；存量未声明第三参数的预置与自定义指标零迁移。
  - `IndicatorOutput.readoutOnly?: boolean`：声明为 `true` 时，输出序列仅参与 `indicatorReadout`（主图顶部读数栏）与 `indicator_get_values` 数值读数（跳过支撑/阻力价位排行、`distance_pct` 置 `null`），`TvChart.syncIndicators` 与右轴镜像包络计算自动跳过，绝不建图序列、不挤压蜡烛价格刻度。
  - `IndicatorOutput.markers?: readonly IndicatorMarker[]`：主图指标可在输出上附着 K 线事件标记（`barIndex` / `position` / `shape` / `color` / `darkColor` / `text` / `title` / `rows`）；`validateCustomIndicator` 同步与异步校验器对 `barIndex` 越界及字段类型执行 fail-closed 检查；`TvChart.collectChartMarkers` 将其合并进 `createSeriesMarkers` 并支持 `MarkerTooltip` 结构化键值悬停展示（零 emoji）。
  - `IndicatorParamSpec.optionsSource` 新增 `'long-short'`（`0` = 做多，`1` = 做空）与 `'trigger-mode'`（`1` = 盘中触价，`0` = 收盘确认）白名单，由 `IndicatorParamEditor` 统一渲染成 120px 等宽下拉。
  - 缺省行为与存量指标逐字一致，存量预置与自定义指标零迁移。

- **DV-ZScore 纯函数引擎（`packages/indicators/src/dv-zscore.ts`）**：
  - 导出 `simulateDvZScore(bars, params, context, options)`、`DvZScoreSimulateOptions`、`resolveDvZScoreLotRule`、`resolveDvZScoreBaseUnits`、`DvZScoreSide`、`DvZScoreTriggerMode`、`DvZScoreFillBasis`、`DvZScoreLotRule` 与 `dvZScoreIndicatorDefinition`，追加至 `presetDefinitions()` 末尾且**不设 `defaultActive`**（默认不使用，由用户在技术指标选择器按需启用），并声明 `symbolScopedParams: true`（前端编辑参数时默认勾选「仅应用于当前标的」，每个标的独立选择建仓方向、触发时机并配置预算、周期与起始日，详见 [按标的参数覆盖记录](2026-09-07-symbol-params.md)）。
  - **严格因果计算、O(N) 分块局部锚点引擎、起始日截取渲染与未收盘实时柱过滤**：有效样本达 $\max(60, 120) + 5 = 125$ 根前保持 `WARMUP`；停牌过滤改用在线因果标志 `seenPositiveVolume`（不再做全数组预扫描 `hasPositiveVolume`，消除未来成交量回溯污染早期无量柱）；历史对数收益率与 14/120 日 Wilder ATR/NATR 预热采用分段快路径（`calcStartV - 120` 之前仅推进 Wilder ATR，跳过全部 `Math.log`），滚动 VWAP/均值/方差采用分块局部锚点前缀和（`CHUNK_SIZE = 2048`）与定长环形缓冲，状态机计算止于 `windowEndV`，`metrics` 全部 13 条序列以可枚举自替换惰性 getter 按需物化。主图线条与读数默认仅从建仓起点 `windowStartV` 开始填充；显式传入 `options = { strictCausal: true }` 时，停牌过滤不再对末根柱放宽、缺省窗口起点锚定在 `warmupStartV` 且定投基准每份预算脱离样本总长 `M`，确保任意前缀截断下事件与指标逐 bit 等价（详录于 [分析与知识库热路径优化与不变量修复](../architecture/2026-12-07-analytics-knowledge-runtime-perf-and-invariants.md)）。
  - **盘中触价（限价挂单）与收盘确认双模式**：`triggerMode` 默认 `1`（盘中触价），主图当日 `低吸线`/`深跌线`（或 `高空线`/`极涨线`）及自动份数起点参考价均锁定为 `v - 1` 已收盘参数，盘中现价波动不引发挂单线漂移；常态日盘中 `low <= 有效挂单价`（做空 `high >= 有效挂单价`）即以 $\min(\text{open}, \text{effectiveTrigger})$ / $\max(\text{open}, \text{effectiveTrigger})$ 成交并标注 `(盘中)`，且把对称 ATR 价格台阶并入每日静止挂单价；若 `v - 1` 已处于极端恐慌态（$VSI_{t-1} > 2.0$ 或 $R_{ATR,t-1} > 2.2$），则自动回退至收盘减速确认路径并在通过时标注 `(恐慌收盘)`，防止黑天鹅日盘中接飞刀。切为 `0`（收盘确认）时按当日收盘指标值判定。
  - **动态基准份数与股票最小交易单位约束**：`baseUnits` 默认为 `0`（自动模式，也支持手填 `1..50` 覆盖）。传入 `{ market, symbol }` 时按市场推导最小交易单位（A 股 100 股/手、科创板 `688xxx` 200 股起+1 股递增、港股默认 100 股/手、美股 1 股、加密/全球或无上下文保持连续小数）；自动模式在建仓起点取严格因果参考价（盘中模式锁定 `muV[windowStartV - 1]`，收盘模式取 `muV[windowStartV] ?? closes[windowStartV]`），以周期经验份数 $K_{\text{cycle}} = \text{clamp}(\text{round}(\text{cycle} / 6), 4, 30)$ 与可买份数上限 $K_{\text{afford}} = \lfloor \text{budget} / (P_{\text{ref}} \cdot L_{\min}) \rfloor$ 取较小值（下限 1）作为有效份数 $K_{\text{eff}}$，并同步将单笔资金上限自适应放宽至 $\min(\text{budget}, \max(U_{\text{base}}, \min(3 U_{\text{base}}, 50\%\cdot\text{budget})))$（$K_{\text{eff}} \ge 20$ 时仍为 15%）；股票模式下单笔下单量按最小交易单位向下取整并在卡片展示成交股数与 `K=...（自动）`（自动模式价格略高时允许升格至 1 手前提是不越单笔上限与余钱），总预算或余钱不足 1 手即切为 `ACCUMULATION_COMPLETE` 并保留真实已投金额，不成交虚假零碎股。
  - **三模块算法与多空镜像**：考夫曼效率系数 $ER_t$（20 日）线性映射动态窗口 $N_t \in [10, 60]$ 计算典型价 VWAP 均价锚 $\mu_t$；$N_t-1$ 自由度样本标准差 $\sigma_t = \max(s_t, 0.005\mu_t)$ 计算 $Z_t$；融合 $HV_{20}/HV_{120}$ 与 $NATR_{14}/\text{SMA}_{120}(NATR)$ 得到情绪指数 $VSI_t$ 并映射动态阈值 $\theta_t = \text{clip}(VSI_t^{0.8}, 0.75, 2.25)$。做多在 $Z_t \le -\theta_t$ 触发（轨迹 $\mu_t - \theta_t\sigma_t$ / $\mu_t - (\theta_t+1.5)\sigma_t$），做空在 $Z_t \ge +\theta_t$ 触发（轨迹 $\mu_t + \theta_t\sigma_t$ / $\mu_t + (\theta_t+1.5)\sigma_t$），均按超限幅度分级（`1.0x/1.5x/2.2x/3.0x`）或连续幂函数加码。
  - **硬性风控与状态机**：串联预算硬顶与自适应单笔上限、最小交易单位拦截（`insufficientLot`）、冷却期（常态 2 日 / 过热 $VSI > 1.25$ 为 3 日）、对称 ATR 价格台阶（做多 $\le P_{\text{last}} - 0.5\text{ATR}$ 或 $\le \bar{P} - 1.0\text{ATR}$；做空 $\ge P_{\text{last}} + 0.5\text{ATR}$ 或 $\ge \bar{P} + 1.0\text{ATR}$）、跳空熔断（做多低开 $> 3\text{ATR}$ / 做空高开 $> 3\text{ATR}$ 冻结 3 日）、一字板拦截（做多拦跌停 / 做空拦涨停；末根单拍实时柱仅在涨跌幅达 `>= 4.8%` 时判为一字板），以及极端波动（$VSI > 2.0$ 或 $R_{ATR} > 2.2$）下的减速确认（$TR_t < TR_{t-1}$，或做多下影承接 $(C_t-L_t)/(H_t-L_t) \ge 0.30$ / 做空上影回落 $(H_t-C_t)/(H_t-L_t) \ge 0.30$）。
  - **可配置参数（7 个整数参数，匹配 `clampParamsBySpecs` 的取整契约）**：`side`（建仓方向，默认 0=做多 / 1=做空，`optionsSource: 'long-short'`）、`triggerMode`（触发时机，默认 1=盘中触价 / 0=收盘确认，`optionsSource: 'trigger-mode'`）、`budget`（总建仓金额，默认 100,000，范围 `1..1,000,000,000`）、`cycle`（建仓周期日，默认 120）、`baseUnits`（基准份数 `0自动`，默认 0，范围 `0..50`）、`startDay`（起始日 `YYYYMMDD`，0 表示取最近 `cycle` 个有效交易日）、`continuous`（连续加码模式开关，`optionsSource: 'on-off'`）。
  - **7 条主图输出**：做多为`均价锚`（实线）、`低吸线`（虚线 + 左轴价签）、`深跌线`（点线 + `hideReadout: true`）、`建仓均价`（加粗实线 + 左轴价签 + `belowBar`/`arrowUp` `T1..T4` 标记）；做空为`均价锚`（实线）、`高空线`（虚线 + 左轴价签）、`极涨线`（点线 + `hideReadout: true`）、`做空均价`（加粗实线 + 左轴价签 + `aboveBar`/`arrowDown` `S1..S4` 标记）；以及 3 条 `readoutOnly: true` 读数（`Z` / `VSI` / `已投%`）。

- **跨包同步**：按[指标参考线与包耦合记录](2026-11-15-indicator-output-style-and-param-source.md)要求，同步重建 `@dshtrading/indicators`、`@dshtrading/client-ui-indicators`（内联预置名册）、`@dshtrading/client-ui-trading` 与 `@dshtrading/dsh-i18n`（静态合入 `client-ui-trading` 词典）。

## Alternatives considered

- **直接做在独立副图（`pane: 'sub'`）**：副图可以同时展示 Z-Score 与 VSI 曲线，但无法将均价锚、动态低吸/高空线、建仓均价成本线与 T1~T4 / S1~S4 标记直接叠加在 K 线价格图上对照。用户明确要求做成主图指标，故通过 `readoutOnly` 把非价格维度收进读数行、保留主图叠加清晰度。
- **仅靠手动 `baseUnits`、继续按纯金额小数撮合**：默认固定 20 份在高股价或小预算标的上会让单份低于 1 手/1 股且仍成交虚假小数股数。改为通过可选 `IndicatorComputeContext` 感知市场与代码、提供 `0=自动` 动态份数并保留 `1..50` 手填与无上下文纯小数兼容。
- **将全部指标定义放在自定义指标库（`custom.json`）而不是预置**：自定义指标当前仅校验简单 `computeSource` 字符串且随用户本地 home 变化、不随插件版本更新升级；本策略由用户纳入系统级研究基线并需借助 `readoutOnly` / `markers` 完整表达，作为默认不激活的内置预置分发更可靠，同时所有机器扩展字段均向自定义指标校验器开放。

## Consequences

- **默认不激活且按标的二选一**：`dvZScoreIndicatorDefinition` 未设 `defaultActive`，不进入 `chart-state.ts` 初始表；新增 `side` 默认为 `0`（做多），已有持久化配置缺失 `side` 时经 `clampActivationParams` 自动补 `0`，已保存手填 `baseUnits`（如 `20`）的实例保留用户配置不变，新挂载默认 `baseUnits: 0`（自动）。
- **参数数量变更**：因新增一个全市场可用的 7 输出预置指标，`*_get_indicators` 工具在默认全指标请求时产出数量同步递增（crypto / us 8 -> 9 个指标，hk 9 -> 10 个指标；`tool.test.ts` 已同步更新）。
- **验证证据**：
  - `packages/indicators/test/dv-zscore.test.ts` 28 条 BDD 用例覆盖元数据（含 `side`、`triggerMode`、`symbolScopedParams`、`budget.min=1` 与 `baseUnits` 0 自动）、手算公式精校、125 日冷启动与停牌剔除（含末根零成交实时柱保留、真停牌与真跌停区分）、起始日前空置与未来起始日空渲染、盘中触价（下影/上影捉针、跳空低开按开盘价成交、静态挂单线不漂移与极端恐慌日回退收盘减速）及收盘确认双模式、做多与做空双边风控门控、动态基准份数与跨市场交易单位约束、不足一手拦截、无未来函数截断等价以及多空两套三类行情压力测试。
  - `packages/client-ui-trading/test/tv-chart-indicator-markers.test.ts`、`indicator-dispatch.test.ts`、`chart-state.test.ts` 与 `indicator-param-editor.test.tsx` 验证 `syncIndicators` 跳过 `readoutOnly`、`collectChartMarkers` 主题取色/越界过滤、`dispatchIndicatorGroups` 透传 `{ market, symbol }`、`readoutItems` 布局稳定性以及按标的参数覆盖（含 `side` 方向、`triggerMode` 触发时机切换与 `clearSymbolParams` 恢复全局）。
  - 组件级真实 Chrome 验证：`node scripts/ui-component-check.mjs --harness packages/client-ui-trading/harness/dv-zscore-main-overlay.harness.tsx` 通过 4/4 步骤，实机渲染确认盘中模式 `(盘中)` 与自动份数整手股数展示、多空双模式主图轨线、买/空点箭头与悬停归因卡片、起始日前留空、小预算不足一手不成交假单以及带「建仓方向」「触发时机」下拉和「仅应用于 {symbol}」开关的 7 控件 120px 等宽参数编辑器无遮挡、无 K 线压缩。
