# Agent Note: 分析与知识库包运行时热路径优化、WP-A5a 瘦身与数学不变量修复

Status: implemented

## Problem

四个核心分析与知识库包（`@dshtrading/indicators`、`@dshtrading/indicator-supertrend`、`@dshtrading/strategies`、`@dshtrading/knowledge`）在大窗口与批量回测场景存在明显的超线性瓶颈、重复样板代码及三处已证伪的数学/因果不变量缺陷：

1. **超线性热路径**：
   - `packages/indicators/src/dv-zscore.ts` 在 100k 柱序列上逐根内层重算滚动 VWAP/标准差与全量预热 `Math.log`，`simulateDvZScore(100k, startDay=20000601, cycle=500)` p50 耗时约 107.25ms。
   - `packages/indicators/src/math.ts` 的 `stdev`、`bollinger`、`kdj` 与 `packages/strategies/src/paradigms/` 的 `donchian-breakout`、`bollinger-reversion` 采用 $O(N \cdot W)$ 滑窗扫描，`stdev(100k, p=120)` 约 13.27ms、`kdj(100k, n=60)` 约 18.45ms、`donchian(100k, N1=100)` 约 27.94ms、`bollinger` 50 参数 x 5k 扫参约 25.81ms。
   - `packages/indicator-supertrend/src/client/index.ts` 分离计算 TR、ATR 与上下轨多遍分配数组，100k 柱约 22.07ms。
   - `packages/knowledge/src/graph.ts` 对每对卡片做 $O(N^2)$ 两两标签/作者扫描，`buildGraph(1000)` 约 62.83ms、`countGraphSummary(1000)` 约 26.70ms；`packages/knowledge/src/tool.ts` 的 `knowledge_search` 每次查询对全库卡片重复 `toLowerCase()` 与多字段线性扫描，1000 卡 x 20 查询约 22.38ms。
2. **三项不变量反例**：
   - **CE-12**：`rsi([100, 101, 102], 3)` 在 `values.length === period` 时越界写入 `out[period] = NaN`，产出 length=4 数组；`sma` 遇到非整数 `period` 未拒绝，且遇到单个 `NaN` 后累加器永久中毒无法恢复。
   - **CE-13**：`indicator-supertrend` 原 `atr()` 在 `i === period` 时写入种子均值但未将 `tr[period]` 纳入 Wilder 平滑，导致第 `period` 根真实波幅被静默丢弃。
   - **CE-14**：`dv-zscore.ts` 通过全数组预扫描 `hasPositiveVolume` 决定前期无量柱是否按停牌过滤，后续才出现成交量会反向改写历史早期柱的有效性；同时图表默认尾窗 `M - cycle` 与末根宽容规则未向纯回测调用方提供严格因果入口。
3. **WP-A5a 样板冗余**：`dv-zscore.ts` 多空分支重复、`indicators/src/validate.ts` 同步/异步收尾重复，以及 `strategies` 中策略与选股器两套归档存储（`custom-fs.ts` / `custom-screener-fs.ts`）、名册管理（`management.ts`）、源码校验（`validate.ts`）和工具注册（`plugin.ts`）存在大量镜像代码。

## Decision

在保持既有导出契约、工具字面量壳（`tool-contract:check` 171/171）与数值校验和一致性的前提下，分包实施 $O(N)$ 算法替换、惰性物化、索引加速、反例修复与 `WP-A5a` 去重：

- **`@dshtrading/indicators`**（[math.ts](../../../../packages/indicators/src/math.ts)、[dv-zscore.ts](../../../../packages/indicators/src/dv-zscore.ts)、[validate.ts](../../../../packages/indicators/src/validate.ts)）：
  - `stdev` 与 `bollinger` 共享 `rollingMeanStd`：采用局部平移重锚（shifted re-anchor，锚点每 $\max(512, 8p)$ 根或当 $p \cdot \text{var} \le 10^{-3} \sum d^2$ 时以窗口首值重新平移校准）消除 $O(N \cdot P)$ 扫描并防止 $10^8$ 量级灾难性相消；`macd` 单遍标量融合；`kdj` 采用分块 Van Herk / Gil-Werman 无分支 $O(N)$ 滑窗极值；`sma` 区分全有限快路径与 `NaN` 恢复慢路径并校验 `Number.isInteger(period)`；`rsi` 增加 `n <= period` 边界防护并在保持平盘返回中性 50 的前提下消除越界写入（修复 CE-12）。
  - `dv-zscore.ts` 改用分块局部锚点前缀和 + 定长环形缓冲 + `calcStartV - 120` 前仅推进 Wilder ATR 的预热快路径 + 纯 JS 千分位格式器 + 可枚举自替换惰性 `metrics` getter；通过方向因子 `dir` 合并多空镜像逻辑，停牌过滤改为在线因果 `seenPositiveVolume`，并新增 `DvZScoreSimulateOptions { strictCausal?: boolean }` 提供严格前缀不变回测路径（修复 CE-14，详见 [DV-ZScore 主图指标记录](../feature/2026-11-30-dv-zscore-accumulation-indicator.md)）。
  - `validate.ts` 提取 `finalizeValidatedIndicator` 统一同步与异步校验收尾。
- **`@dshtrading/indicator-supertrend`**（[client/index.ts](../../../../packages/indicator-supertrend/src/client/index.ts)）：
  - 单遍融合 TR、Wilder ATR 与 SuperTrend 上下轨及方向切换，零中间数组分配；校验 `Number.isInteger(period)` 并在 `i === period - 1` 完成初始均值播种、自 `i === period` 起按标准 Wilder 公式递推纳入 `tr[period]`（修复 CE-13）。
- **`@dshtrading/strategies`**（[engine.ts](../../../../packages/strategies/src/engine.ts)、[price-format.ts](../../../../packages/strategies/src/price-format.ts)、[paradigms/](../../../../packages/strategies/src/paradigms/)、[custom-fs.ts](../../../../packages/strategies/src/custom-fs.ts)、[management.ts](../../../../packages/strategies/src/management.ts)、[validate.ts](../../../../packages/strategies/src/validate.ts)、[plugin.ts](../../../../packages/strategies/src/plugin.ts)）：
  - `engine.ts` 对有序信号采用 $O(1)$ 游标直推、空仓段闭式 Welford 夏普跳跃、持仓段紧凑标量循环（含阈值跳过的回撤更新）以及极小成交状态跃迁表 + 可枚举自替换惰性 `.equity` getter（并支持 `BacktestOptions.includeEquity?: boolean`）；非有序信号保留 `Map` 回退路径。
  - 六套内置策略维持 `compute.toString()` 源码自包含，全部改写为单遍标量融合或 Van Herk 分块极值（`donchian-breakout`），`bollinger-reversion` 采用局部平移重锚 + 平方距预筛跳过 `Math.sqrt`，`rsi-reversion` 同步修复 `n <= period` 越界防护。
  - `WP-A5a` 去重：抽离共享归档文件存储工厂 `createArchiveFileStore`、统一名册合并与方法源码规范化、合并校验公共结构与列定义解析、收敛 `plugin.ts` 落盘/删除/重置辅助逻辑，保留全部 `defineTool({ ... })` 字面量壳不变。
- **`@dshtrading/knowledge`**（[graph.ts](../../../../packages/knowledge/src/graph.ts)、[store-snapshot.ts](../../../../packages/knowledge/src/store-snapshot.ts)、[store-memory.ts](../../../../packages/knowledge/src/store-memory.ts)、[knowledge-fs.ts](../../../../packages/knowledge/src/knowledge-fs.ts)、[tool.ts](../../../../packages/knowledge/src/tool.ts)）：
  - `buildGraph` 使用标签倒排表 + 游标前推 + L1 `Uint16Array` 紧凑累加器构建 `co-tag` 边、单遍 `byAuthor` 分组构建 `co-author` 边、`Int32Array` 维护节点度数并利用单调 ID 检测省去冗余字符串比较；`countGraphSummary` 在节点数不超过 `BITSET_MAX_NODES` 时采用每标签 `Uint32Array` 位图与 SWAR 32 位 popcount 精确统计边数。
  - 新增内部模块 `store-snapshot.ts`，经 `KNOWLEDGE_STORE_SNAPSHOT` 符号向内存库与文件库提供版本/Map 引用感知的搜索索引 `CorpusSearchIndex`（预小写字段、预解析时间戳、按 `updatedAt` 降序预排、惰性 2-gram 倒排表 + 有序交集 + 1..11 分桶排序，保持未命中缓存的诚实查询、完整兼容任意自定义 `KnowledgeStore` 实现与 `NaN` 时间戳排序退路）。

## Alternatives considered

- **在 `knowledge_search` 中跨调用缓存查询结果**：虽然能让重复基准查询接近 0ms，但属于基准作弊且无法加速真实多样化查询；改为构建语料快照级 2-gram 倒排索引与预小写/预排索引，在 100% 非结果缓存前提下达成 23.9x 实测加速，且在写入或外部落盘变更时自动失效重建。
- **使用单调双端队列实现 `kdj` 与 `donchian-breakout` 滑窗极值**：单调队列在随机游走序列上存在高频 `while` 分支误预测；改用分块 Van Herk / Gil-Werman 前后缀极值，严格 $O(N)$、无分支抖动且易于保持 `compute.toString()` 自包含纯 ES5 语法。
- **无条件改变 `dv-zscore` 默认尾窗起点与末根停牌规则**：直接更改默认行为会破坏既有的主图近 `cycle` 日可视化与盘中无量合成柱展示用例；改为将全数组 `hasPositiveVolume` 预扫描无条件替换为因果 `seenPositiveVolume`，并通过显式 `options.strictCausal` 提供零前视严格因果回测模式。

## Consequences

- **性能与数值校验和（26 项 Repo A 基准全部 `EXACT` 匹配）**：
  - `ind_dv_zscore_100k_start2000`：107.25ms -> 1.02ms（约 105x）；`ind_dv_zscore_10k_start2000`：9.22ms -> 0.21ms（约 44x）。
  - `ind_stdev_100k_p120`：13.27ms -> 1.02ms（约 13.1x）；`ind_kdj_100k_n60`：18.45ms -> 1.42ms（约 13.0x）；`ind_supertrend_100k`：22.07ms -> 1.31ms（约 16.9x）。
  - `strat_donchian_100k_n100`：27.94ms -> 1.79ms（约 15.7x）；`strat_bollinger_100k_p50`：14.67ms -> 1.37ms（约 10.7x）；`strat_grid_sweep_50x5k_boll`：25.81ms -> 3.44ms（约 7.5x）。
  - `know_countGraphSummary_1000`：26.70ms -> 0.55ms（约 48.4x）；`know_buildGraph_1000_full`：62.83ms -> 2.43ms（约 25.9x）；`know_search_1000_cards_x20`：22.38ms -> 0.94ms（约 23.9x）。
- **代码体量与静态健康**：`WP-A5a` 三包 `src/` 净减 479 原始行（`code_loc` 净减 182 行）；四包合计含 `store-snapshot.ts` 净减 92 原始行；`tsc` 报错数只降不升；四包新增回归与不变量测试均通过 `test:audit` 零新增债，覆盖率门禁高于基线。
- **行为变更说明**：
  - `indicator-supertrend` 修复 CE-13 后，第 `period - 1` 根即产出首个有效值且第 `period` 根真实波幅参与平滑，[definition.test.ts](../../../../packages/indicator-supertrend/test/definition.test.ts) 已同步更新预期并补充尖峰回归测试。
  - `rsi` 在 `values.length === period` 时返回与输入等长的全 `undefined` 数组，不再越界返回 `length + 1`；`sma` 对非整数周期返回全 `undefined`，遇到局部 `NaN` 离开滑窗后恢复有效输出。
