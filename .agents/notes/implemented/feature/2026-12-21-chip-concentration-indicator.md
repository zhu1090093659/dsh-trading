# Agent Note: A股个股与ETF筹码集中度公开预置指标

Status: implemented

## Problem

仓库需要一个公开、公式透明、衡量标的「筹码集中度」的内置预置技术指标，标的范围由用户明确限定为 A 股个股与场内 ETF，排除指数、LOF、REITs、北交所与港/美/加密等其它市场，且不依赖私有 finance 特殊指标服务或高积分付费 token。

交付前代码存在三类相关但不满足该目标的表面：

1. 基本面页已接入东方财富 `RPT_F10_EH_HOLDERNUM`（`packages/kit-cn/src/fundamentals.ts` 的 `fetchCnHoldersSummary`）展示静态股东户数与定性 `HOLD_FOCUS`，但只取最新 5 条；A 股股东户数多数按季披露（实测 300059 自 2013 年仅 67 期、公告滞后中位数约 27–31 天），无法构成日频连续曲线。
2. 东财无公开直接返回筹码分布的接口（2026-12-21 实测 `push2his.eastmoney.com/api/qt/stock/cyq/get` 为 HTTP 404）；市面 CYQ 均为量价+换手推演的估计值。Tushare `cyq_perf`/`cyq_chips` 要求 5000 积分起；AkShare `stock_cyq_em` 源码硬截断 120 日窗口、离散三角未按 bin 质量归一，且一字板权重与普通日量纲不一致。
3. ETF 份额每日因一级市场申购赎回增减（实测 510300 份额 2026-11-20 为 551.85 亿份、2026-12-18 为 634.90 亿份，单月净申购约 +15%），直接套个股换手率衰减会漏掉新增份额按净值建仓的成本。

## Decision

内置公开预置副图指标 `chip-concentration`（title `筹码集中度`）随公开包 `@dshtrading/indicators` 分发，只使用免费公开数据，公式与口径写进 `description` 与本文档，默认不自动勾选。用户在 `cn` 市场挂载一次，后端按标的类型自动走 `stock`（个股）或 `etf`（场内 ETF）单一模式，单标的全程只用一种模式。

- **预置定义**（`packages/indicators/src/presets.ts` 的 `chipConcentrationDefinition`）：
  - `pane: 'sub'`、`markets: ['cn']`、`defaultApplyScope: { cn: { enabled: true, intervals: ['1d', '1w', '1M'] } }`，不声明 `defaultActive`。
  - `params` 仅一个整数参数 `smooth`（label `平滑周期`，默认 `1`，`min: 1, max: 60`），兼容 `clampParamsBySpecs` 的 `Math.round`。筹码递推衰减系数固定为 `1.0 × 换手率` 并绑定 `CHIP_CONCENTRATION_ALGO_VERSION = 1`，不开放给用户滑块改变递推假设。
  - `aux` 声明 `'cn-chip-conc90'` 与 `'cn-chip-conc70'` 两键（`CHIP_CONC90_AUX_KEY` / `CHIP_CONC70_AUX_KEY`），由同一次桥响应供给；`compute()` 返回 `[]`，`computeAux` 先对日频点序列做 `smoothChipPoints`（SMA，前 `smooth-1` 天不产点）再用筹码专用的 `alignChipPointsToBars` 对齐，返回 `90集中度%`（`#3b82f6` 蓝）与 `70集中度%`（`#e6a23c` 橙）两条 `precision: 2` 的 line；任一声明键缺失或为空返回 `[]`（不画半块、不画零线）。两线用中性色而不用红绿，避免暗示多空方向。
- **纯函数 CYQ 引擎**（`packages/indicators/src/chip-concentration.ts`，零 Node 依赖、浏览器安全）：
  - 固定全局对数价格格：基准价 `CHIP_PRICE_GRID_P0 = 1`、步长 `δ = ln(1.002)`（约 0.2% 一格），bin 编号 `k(p) = floor(ln(p/P0)/δ)` 只由价格本身决定，与加载窗口起止和未来极值无关，任意前缀截断计算结果逐 bit 不变。
  - 三角分布 `D_t`：在 `[low, high]` 上以复权后成交均价 `vwapQ = vwapRaw × (closeQ/closeRaw)`（越界回落 OHLC 均值）为峰构造三角 PDF，对各 log-bin 对应的线性价格区间用闭式 CDF 精确积分并按总权重归一（`ΣD_t = 1`）；一字板或极窄区间全部质量落单一 bin。稀疏 `Map` 配有序活跃键列表维护状态，每步剔除 `< 1e-13` 微尘格后残差归一。
  - 浓度公式：`C90 = (P95 - P05)/(P95 + P05) × 100`、`C70 = (P85 - P15)/(P85 + P15) × 100`（百分比数值，理论值域 `[0, 100)`，**数值越小越集中**）。分位取累计质量首次达到目标分位的 bin 中值价格。
  - 个股模式 `computeStockChipConcentration`：`w_t(j) = w_{t-1}(j)(1-τ_t) + τ_t·D_t(j)`，`τ_t = clamp(turnoverRate_t/100, 0, 1)`（流通换手率口径）；首日以 `D_0` 初始化；前 `STOCK_CHIP_WARMUP_DAYS = 20` 个有效处理交易日预热不出点。停牌零换手分布不变；有成交但换手率缺失视为数据缺口跳过该根（不计入有效预热天数、绝不当 0）。
  - ETF 模式 `computeEtfChipConcentration`：以份额绝对量 `M_t(j)`（单位份）递推，每日总质量恒等于当日交易所份额 `S_t`：二级换手 `τ_t = min(1, V_t / S_{t-1})`（分母取昨日份额避免新增份额稀释；T+0 类倒手超 1 截到 1）把旧筹码乘 `(1-τ_t)` 并将转移质量按 `D_t` 撒入；一级净申赎 `ΔS_t = S_t - S_{t-1}` 中净申购把 `ΔS_t` 投入 `navQ` 所在格（不 clamp 到二级 `[low, high]`，保留折溢价成本差异），净赎回对全部格按 `S_t/S_{t-1}` 等比例注销。前 `ETF_CHIP_WARMUP_DAYS = 60` 个有效交易日预热不出点。
- **筹码专用因果对齐 `alignChipPointsToBars`**（`chip-concentration.ts` 导出，`presets.ts` 与 `cn_get_indicators` 共用）：
  - 本仓真实 K 线 `openTime` 在日 K 上对应交易日、在周/月 K 上是**周期末交易日**（腾讯 `Date.UTC(y,m,d)`，东财 `utc8WallTimeToEpochMs` 为前一日 `16:00Z`），而 `closeTime = openTime + durationMs - 1`（`1d`/`7d`/`30d` 合成时长）。`alignChipPointsToBars` 用 `floor((openTime + 8h)/86400000)` 还原交易日/周期末交易日，并按时长 `span < 2 天` 判日线：
    - 日 K：严格精确匹配 `date === barDay` 的点，当日无点填 `undefined`，绝不填昨日值；
    - 周/月 K：第 `k` 根按 `tradingEndDay` 稳定升序遍历后写回原 `bars` 下标，二分取 `(prevBarEndDay, curBarEndDay]` 区间内最后一条点（首根窗口边界 `loExclusive = -Infinity` 只取 `<= curBarEndDay` 的过去点），不吃下一周期的未来点，也不跨空洞沿用上一周期旧点。
  - 存量指标使用的 `alignAuxToBarCoverage` 未在本变更中改动；其自身在真实周/月 K 与东财日 K 上的存量错位已单独登记看板卡 `b0c66975-84e4-44b5-884d-8bc43a73c0f7` 跟踪。

### 数据层、缓存与复权（`@dshtrading/kit-cn`）

数据层放在 `packages/kit-cn/src/chip-concentration.ts`（`ChipConcentrationService` 与入口 `fetchCnChipConcentration(symbol, options?)`），不实现 `MarketDataService` 接口、不进连接器 `routeAllows` 行情路由门控；`@dshtrading/api` 只新增 `ChipConcentrationPoint` 与 `ChipConcentrationHistory` 类型，不改公共 `Kline`。

- **标的白名单**：`resolveChipCnSymbol` 接受 `.SH/.SS/.SZ`、`sh/sz` 前缀与 6 位代码并归一 canonical。个股限沪 `60/68`、深 `00/30`；ETF 限沪 `51/56/58`、深 `15` 且被交易所 ETF 份额报表收录（安全阀确认非收录时返回 `status: 'ready'`、无 `mode`、空 `points`，后续直接读集合不重复爬）。指数、LOF（`50/16` 等）、REITs（`18`）、B 股、北交所均返回无 `mode` 空 `points` 且不触网。货币 ETF `511880` 实测不在上交所 `ETFZL` 份额表中，按非收录返回预期空态。
- **K 线与换手率整段同源**：主用东财 `push2his`（`fqt=1` 与 `fqt=0` 按 date 对齐，`fields2` 含 `f61` 换手率），请求间隔 ≥250ms（`CHIP_REQUEST_MIN_INTERVAL_MS`）、有界重试 1 次、失败负缓存与 30s 熔断；不可达时整段回落腾讯 `proxy.finance.qq.com` `newfqkline` 不复权 `day`（每页 640、以 `minDate-1` 为游标向前翻页，换手率取下标 7、成交额万元取下标 8）。K 线、成交量与换手率始终来自同一源，`source` 字段记录 `'eastmoney'` 或 `'tencent'`。
- **腾讯路径连续乘法复权坐标**：实测腾讯 `qfq` 为减法扣息（茅台 2016 年出现负价），腾讯 `hfqday` 非严格乘法且不同请求基准不同，故都不用；改用同源不复权 OHLC + `FHcontent`（`parseTencentFhContent` 用 `matchAll` 对全部 `派/送/转` 段按各自基准累加，支持一条公告内「特别派息 + 常规派息」两段）并结合东财 F10 `BonusFinancing` `PageAjax` 的 `pgmx` 配股明细（`parseEastmoneyRightsIssues` 解析 `EX_DIVIDEND_DATEE`、`ISSUE_PRICE`、`EVENT_EXPLAIN`，落 `<root>/rights/<code>.json` 24h TTL 缓存，失败软降级），按交易所完整除权参考价公式 `exRef = (prevClose - div + rightsRatio×rightsPrice)/(1 + bonus + rightsRatio)` 计算 `scale *= prevClose/exRef`，自上市首根构造连续坐标（`closeQ = closeRaw × scale`）。配股参数只作除权参考数据，K 线价格与换手率仍 100% 腾讯同源；股改对价按交易所规则不作除权处理，模型亦不调整。
- **K 线磁盘缓存与盘中尾页刷新**：落 `<root>/klines/<code>-<source>.json`（`writeJsonAtomic` 原子 tmp+rename、按文件串行写链）。全量拉取一律整体替换写盘（`replaceKlines`）不残留旧日期；当 `shanghaiDate(now) > settled` 且缓存距 `fetchedAtMs` 超过 `CHIP_LIVE_KLINE_TTL_MS = 60_000` 时只刷新一个小尾页：腾讯以缓存锚点复权因子推 scale 合并（`mergeTencentTailKlines`，含配股参数），东财先用 `isEastmoneyTailFactorConsistent` 校验重叠已结算 bar 的 `closeQ` 比值与 `closeRaw` 一致（跨除权重锚定时放弃尾页合并改全量重拉替换），尾页刷新失败 SWR 返回旧缓存且不更新 `fetchedAtMs`。正式 `points` 结果缓存指纹为覆盖全部正式 bar 核心字段的 64 位双通道哈希（`v2-stock`/`v2-etf`），历史任一根重锚定即自动失效重算。
- **ETF 份额与净值源**：
  - 份额：交易所级按日全市场份额落 `<root>/etf-shares/{sse,szse}/YYYY-MM-DD.json`（存该日该所全部 ETF，`union by code` 合并写，所有 ETF 共享缓存）。上交所按交易日单页 `pageSize=10000` 拉全市场并校验 `pageHelp.total === result.length`，`TOT_VOL × 10000` 换算为份（解析器 `parseSseEtfShares` 新增可选 `includeCode` 谓词参数，默认 `isEtfRescueBasketCode` 保持 ETF 托底原行为不变）；最新尚未披露日返回空 `result` 视为待披露跳过不报错，非空截断才判失败。深交所走 `SHOWTYPE=xlsx` 区间（≤3 个月 `groupSzseWindows` 窗口，解析用 `parseSzseEtfShares(bytes, includeCode)`，`cells.D` 单位已是份，`SHOWTYPE=JSON` 实测 500 不用），窗口元数据写 `szse-windows.json`（同串行写链），已标记窗口内仍缺该标的份额时按 `missingShareDays` 重下窗口自愈。
  - 净值：天天基金 `pingzhongdata/{code}.js` 的 `Data_netWorthTrend` 单请求全量历史（替代大 `pageSize` 被拒的 `lsjz`），`x` 为上海零点 epoch ms（UTC 前一日 16:00），解析加 `8h` 还原交易日并过滤非正净值，落 `<root>/nav/<code>.json` 增量合并。
  - 回填与尾宽限状态机：目标日期 `T` 取该 ETF 自身在 `[max(上市日, '2023-01-01'), lastSettledDate]` 内的 K 线交易日（`options.etfStartDate` 测试钩子只允许向后收窄，生产默认不变）。后台单例任务用 `runBounded` 并发 4 逐项 try/catch 收集补抓，HTTP 请求立即返回 `status: 'backfilling'`、`progress: {done, total}` 与空 `points`，不同步等待全量爬完。`analyzeEtfCompleteness` 计算自 `T[0]` 起的最长连续完整前缀（每日 `S>0` 且 `NAV>0`）：全覆盖出全量 `ready` 序列；仅最右端尾部连续缺失 ≤ `ETF_TAIL_PUBLISH_GRACE_DAYS = 5` 个交易日（覆盖傍晚净值未发与 QDII T+1 净值披露滞后）时返回 `status: 'ready'` + 前缀正式点 + `pendingTail: true`，并做 30s 节流的尾端后台补刷，前缀不回改、补齐后指纹变化自动扩展；中间洞或超长缺口走 `backfilling`，自愈后仍缺记入带 `BACKFILL_ERROR_TTL_MS = 5 分钟` TTL 的 `backfillErrors`（每次请求先读最新磁盘就绪状态，满足条件立即清除错误；过期允许重新自愈，绝不终身毒化）。
- **盘中 `live` 临时点与严格邻接**：个股 forming bar 用实时换手与价格；ETF forming bar 用最近已披露份额 `S_last`（暂设 `ΔS=0`）估算二级换手。只有 `forming` 在 K 线序列中**紧挨最后一个正式点所在 bar 的下一根**时才附到 `points` 末尾并设 `live: true`，否则不加 forming、返回纯正式序列 `live: false`，保证返回点序列连续不跨洞。

### 桥端点、Agent 工具与前端状态机

- **桥**（`packages/bot-api/src/bridge.ts`）：`GET /dshtrading/api/chip-concentration?market=&symbol=`，方法 `chipConcentration` 与 `host.fetchChipConcentration` 可选注入缝。非 `cn` 返回 HTTP 200 内联 `{ ok: false, code: 'TRADING_UNSUPPORTED_SYMBOL', message }`；成功返回 `{ ok: true, chipConcentration: ChipConcentrationHistory }`。并发在途 Promise 合流，`TtlCache` 60s 只缓存 `status === 'ready' && pendingTail !== true` 的结果（`backfilling` 和 `pendingTail` 前缀都不缓存，避免冻结轮询进度）。
- **Agent 读数**（`packages/indicators/src/tool.ts` 与 `packages/kit-cn/src/index.ts`）：`createGetIndicatorsTool` 新增可选 `resolveAux` 与 `resolveAuxKeys`；未传 `resolveAux` 或未命中 `resolveAuxKeys` 白名单的 `aux` 指标（如 `cn-etf-rescue`）在任何周期下都逐字输出原 `auxUnavailableNote` 说明。`kit-cn` 只对筹码两键传入 `createCnChipResolveAux()` 与 `CHIP_CONCENTRATION_AUX_KEYS`：在 `1d/1w/1M` 下调 `definition.computeAux` 输出两条线的 `latest` 与 `tail`；分钟级返回仅日线/周线/月线适用提示；未就绪/回填中或取数异常输出一行如实说明且不中断同次调用其它指标。不接关键日专用的 `indicator_get_values`。
- **前端**（`packages/client-ui-trading`）：`api.ts` 的 `fetchChipConcentration` 经 `getMarketAux` 请求桥端点；`aux-series.ts` 用请求级 `createChipConcentrationMemo` 让两键每批只发一次 GET。`useAuxSeries` 经可选尾随参数接入 `fetchChip`（旧参数顺序全部兼容），`mergeAuxSeriesState` 在筹码键 `backfilling` 或空点时清掉 `series[key]` 与旧 live 徽标使调度出占位组（非筹码存量键行为不变；`indicator-dispatch.ts` 未改）；`pendingTail` 有前缀点时保留前缀继续轮询。动态空态键经 `AuxSeriesState.emptyNoticeKeys` 传到 `QuoteStage.tsx` 的 `emptyNotice`（回落原静态 `auxEmptyNoticeKey`），四种文案分别对应：回填中 / 尾宽限空（`cnChipBackfilling`）、非支持标的 `mode` 缺席（`cnChipUnsupported`）、真实个股或 ETF 未满预热期（`cnChipWarmup`）、取数失败（`cnChipFetchFailed`）。zh/en 词典同步并由 `@dshtrading/dsh-i18n` 构建期内联。
- **前端自动轮询**（复用 `usePoll` 的标签页隐藏暂停与 `createAuxRequestGuard` 代际丢弃迟到响应）：`backfilling` 前 `CHIP_BACKFILL_MAX_POLLS = 120` 次每 3s 快轮询，超过后降为 5 分钟慢轮询（不卡死、有恢复路径）；`pendingTail` 或 `retryable`（取数失败）期间按 `CHIP_TAIL_POLL_INTERVAL_MS = 30_000`（30s）慢轮询，覆盖后端 5 分钟错误 TTL 自愈与晚间份额/净值披露落地，恢复后自动停止；终态非支持标的与未满预热期空态停止自动轮询；`ready` 且 `live` 点在 `isCnPollingWindow` 内按 5 分钟刷新。

## Alternatives considered

- **用 Tushare `cyq_perf` 现成成本分位**：官方门槛 5000 积分起且本机未配 token，不能作为公开默认可用源，否决（仅作方法论参考）。
- **照搬 AkShare `stock_cyq_em`（120 日窗 + lmt=210）**：120 日硬截断丢弃低换手老筹码（实测蓝筹组 C70 与全历史模型中位差达 7.22 个百分点），一字板权重与普通日量纲不一致，未按离散 bin 质量归一，否决。
- **ETF 直接套个股 `f61` 换手率**：忽略一级份额净申购按净值建仓的新增筹码（实测 510300 单月净申购 +15%），且分母含新增份额稀释换手，否决。
- **用腾讯原生 `qfq` 或 `hfqday` 做腾讯回落复权**：实测 `qfq` 为减法扣息致茅台深历史出现负价；`hfqday` 非严格乘法且日收益与 raw 不一致，均否决，改用同源 raw + `FHcontent` + `pgmx` 按交易所除权参考价公式自构造连续序列。
- **放进 `connector-*` 或改公共 `Kline` 加换手率字段**：连接器受 `routeAllows` 门控（ETF 托底 2026-11-22 教训），改 `Kline` 波及全部连接器与跨源契约，均否决；数据放 `kit-cn` 由桥直调，`resolveAux` 在 `kit-cn` 组装。
- **修改共享 `alignAuxToBarCoverage` 一并修复存量 ETF 托底对齐**：为最小爆炸半径、不改变 `cn-etf-rescue` / 主动买盘现有行为与测试，本特性改用筹码专用 `alignChipPointsToBars`，存量问题另建看板卡跟踪。
- **把股东户数 / 十大流通股东 CR10 混入本指标**：披露稀疏（多数按季、公告滞后 27–31 天）且 `HOLDER_TOTAL_NUM` 含 H 股户数，语义与日频成本分布不同，留作二期独立候选，不混入本指标。

## Consequences

- **改动面**：跨 `api`、`indicators`、`kit-cn`、`bot-api`、`client-ui-trading` 修改源码并重建 `client-ui-indicators`、`dsh-i18n`（后两者源码分别直接引用 `presetDefinitions()` 和 `locales.ts`，无手写副本）；零新 npm 包、零新增第三方依赖、零锁文件变更、零连接器与 `MarketDataService` 契约变更。
- **指标使用与判读边界**（已写入 `description`）：CYQ 是「等概率换手」假设下的成本分布宽度估计，不是真实账户名册；集中度越小越集中但**不带涨跌方向**（高位窄峰套牢与低位收敛在曲线上都可表现为低值），不输出买卖点、不设未标定阈值。ETF 净申购本身会在净值附近堆峰拉低浓度，反映资金流入而非必然的主力控盘；货币类低波 ETF 与部分未纳入交易所份额表的品种不出读数（显示对应空态说明）。
- **实测验证证据**（详见 [真实数据与模型验证证据](../../../../spikes/impl-chip-concentration/EVIDENCE.md) 与各 `p1..p4-*.json`）：
  - 数学不变量：个股 `Σw=1`、ETF `ΣM=S_t` 相对误差 `< 1e-12`，前缀截断逐 bit 相等，价格尺度缩放不变，一字板/零换手/缺换手/超大换手/10送10 与派息边界单测齐全；真实腾讯与东财时间戳对齐向量（1d 缺点 undefined、1w/1M 历史周不吃下一周点）纯内存与真实 Chrome 双重通过。
  - 复权物理校验（12 只股票含高送转与特别分红）：非事件日 `rQ/rRaw - 1` 最大偏差 `2.22e-16`，除权参考价恒等式最大偏差 `4.44e-16`；独立验收指出的配股样本 `000001.SZ` 2000-11-06 由未调的 `-12.32%` 修正为 `+0.3781%`、`000002.SZ` 1997-07-14 由 `-11.31%` 修正为 `+3.4342%`（与官方配股除权参考价一致）。1996-12-16 涨跌停制度后出现的少量超带样本经交易所/公司一手公告核实全部为 2005–2007 股改停牌复牌特殊制度窗口（其中中信证券公告明文「当日不计算除权参考价、不设涨跌幅限制」、深发展公告明文「当日不设涨跌幅限制」），非数据漏抓或公式错误。
  - 多标的真实 E2E（全部落临时缓存并清理）：个股 5 类全过；`510300.SH` 生产默认 2023-01-01 起真实全量份额回填完成（回填墙钟约 266s，900 个正式点，live 点正确）；`159915.SZ`（SZSE xlsx）约 7.2s 出 319 点；QDII `513100.SH` 净值滞后下按尾宽限出连续正式序列不报错；非支持标的零触网空 `points` 全过。
  - 方法学对照（16 个有效样本，近 500 个正式交易日）：`C70` 截面 min/p25/p50/p75/max 为 `5.39% / 7.85% / 11.49% / 22.86% / 42.89%`；与日换手率相关中位数蓝筹组 `-0.052`、成长高换手组 `0.157`（不是换手率简单镜像）；与 120 日无衰减 VPVR 相关中位数分别为 `-0.037` 与 `0.588`；与 120 日窗截断模型的 `|ΔC70|` 差异中位数蓝筹组 `7.22pp`、成长高换手组 `0.35pp`（证实硬截断主要扭曲低换手股）。
  - 单元测试与组件级真实 Chrome：`indicators`、`kit-cn`、`bot-api`、`client-ui-trading` 包测试全绿，`pnpm test:audit` 与 `pnpm i18n:check` 通过；`chip-concentration.harness.tsx` 直接挂生产 `chipConcentrationDefinition` 和真实腾讯/东财时间戳形态，在 headless Chrome 下 9/9 步通过且 Lead 逐张实读截图核对。
  - 全仓门禁：2026-12-21 在本变更最终代码与文档内容上串行执行 `pnpm gates:all`（`node scripts/gates-all.mjs`），**17 通过 / 0 失败、`GATES_EXIT=0`**（含 build、全量 `-r test`、覆盖率棘轮、typecheck 棘轮、i18n、docs-link 等 17 项）。
- **关联记录**：外部数据注入通道沿自 [港股通持股 `aux` 通道](./2026-10-12-hk-connect-holding-indicator.md) 与 [ETF 托底参考数据层](./2026-11-22-etf-rescue-indicator.md)；包内预置直接由 `presetDefinitions()` 供给（`client-ui-indicators` 现状，无需手抄名册）。
