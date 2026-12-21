# Agent Note: A股个股与场内ETF流通市值筹码集中度（日频双档净吸筹）

Status: implemented

## Problem

交付一个公开、透明、以「流通市值」为尺度衡量筹码集中/分散的内置副图指标，满足以下硬性约束：

- 频率必须是**日 K 级别**：每个交易日随当日公开数据变化，不能是几次季报才跳一次的阶梯横线。
- 口径以**流通市值**计（分子分母以市值/金额表达），避开同花顺等传统股票软件筹码分布指标的已知痛点：全流通盘等概率换手把大股东锁仓底仓当浮筹搬动、名义流通盘分母稀释浮筹真实换手、三角价格分布拍脑袋、把「价格区间窄」当作持有人集中、以及报告期末对齐带来的未来函数。
- 数据源全部免费公开，无需高积分 token 或私有服务，默认不自动勾选。

同日演进过程中先后排除了两个方案：成本带宽 CYQ（V1 `chip-concentration`，价格宽度等于 C90 且继承等概率换手痛点）与纯股东名册 PIT 占比（V2 `holder-float-concentration`，季报披露间隔达数十个交易日，在日 K 上大部分时间为水平线，用户实测确认过于迟滞）。V3 彻底替换二者，代码树中不保留 V1/V2 残留模块。

## Decision

内置公开预置 `float-chip-concentration`（title `流通市值筹码集中度`）采用**日频分档资金流净流入占流通市值比例的滚动窗口累计**作为筹码集中/分散度估计。

### 预置与计算契约（`packages/indicators/src/float-chip-concentration.ts`）

- `pane: 'sub'`、`markets: ['cn']`、`defaultApplyScope: { cn: { enabled: true, intervals: ['1d', '1w', '1M'] } }`，不设 `defaultActive`。参数两个：`window`（label `窗口(K线根数)`，默认 `20`，范围 `5–120`）与 `smooth`（平滑周期，默认 `1`，范围 `1–20`）。参数标签明确写 K 线根数：在日 K 上单位是交易日，在周/月 K 上按对应级别 K 线根数滚动（对齐后先求当前 K 线序列上的滚动窗口）。
- 数据层与桥返回日频基础比例点 `FloatChipConcentrationPoint { date, mainFloatPct, r0FloatPct }`：`date` 为交易日 UTC 00:00 epoch ms，两个字段分别为**当日**主力档净流入与超大单档净流入占当日流通市值的百分比（可正可负，真值 `0` 保留，空/缺点才是不出点）。
- `aux` 声明两键 `float-chip-main-pct` 与 `float-chip-r0-pct`，一次桥响应同时供给。两键都非空时 `computeAux` 输出两条实线：
  1. `主力净吸筹流通市值%`（蓝 `#3b82f6`，`precision: 2`）；
  2. `超大单净吸筹流通市值%`（橙 `#e6a23c`，`precision: 2`）。
- `computeAux` 流程：先把日频基础比例对齐到 `bars`，再分别做严格 `window` 根 K 线滚动求和（前 `window-1` 根预热为 `undefined`，窗口内含 `undefined` 缺口时不跨洞求和），最后按 `smooth` 根做因果 SMA（同样遇 `undefined` 断档不产均值）。因此用户拖动 `window` 或 `smooth` 滑块即时生效，无需重新请求后端数据。
- 对齐规则（`alignDailyRatiosToBars`）：用 `floor((openTime + 8h)/86400000)` 还原上海交易日（兼容腾讯日 K `UTC 00:00` 与东财日 K 前一日 `16:00Z`；周/月 K 依赖本仓 cn 连接器「openTime = 周期末交易日」契约，`closeTime` 为合成时长值不用于还原交易日），以 `closeTime - openTime + 1 < 2 天` 判日级 K——日 K 严格按 `date === barDay` 匹配，缺数据日填 `undefined` 不填昨日值；周/月 K 二分取 `point.date <= barDay` 的最后一点（周期末已知最新交易日值，不吃下一周期未来点）。values 长度严格等于 `bars.length`。

### 曲线含义与和同花顺模型的差异

- **正负与大小**：数值为正且越大，表示近窗口主力净买入吸收的流通市值占比越高（筹码向主力集中）；数值为负表示主力净卖出派发、筹码分散；0 轴是净吸筹与净派发的自然分界，不设未标定买卖点阈值。窗口滚动累计使相邻两日只差「去掉第 t-N 日、加入第 t 日」两项，曲线呈连续迁移趋势而非单日资金柱脉冲。
- **去掉了同花顺核心失真源**：没有全流通盘等概率换手衰减（大股东锁仓底仓不会被天天虚拟卖出）、没有三角价格分布假设、不用 `(P95-P05)/(P95+P05)` 价格宽度冒充持有人集中。

### 数据源、分母与缓存（`packages/kit-cn/src/float-chip-concentration.ts`）

- **标的白名单**：沪 `60/68`、深 `00/30` 个股，以及沪 `51/56/58`、深 `15` 场内 ETF。自然排除上证指数 `000001.SH`（沪只放 `60/68`）、沪深 `000300.SH`/`399001.SZ` 指数、LOF（`50`/`16`）、B 股、北交所与非 `cn` 市场；非白名单零网络请求直接返回 `status: 'unavailable'`、`reason: 'unsupported-symbol'`、`points: []`。
- **分子（分档资金流）**：新浪 `MoneyFlow.ssl_qsfx_zjlrqs`（`netamount` 主力档净额、`r0_net` 超大单档净额，单位元）。关键细节：**该接口不传 `sort`/`asc` 参数时才返回全历史**（实测茅台返回 4,076 条从 2010-03-01 至当天，传 `sort` 会被截到 1,500 条）；当天交易日收盘数据即包含。解析器按 `opendate` 排序去重升序，仅取有限数值字段，不使用口径不明的 `trade`/`turnover` 字段。无记录时新浪返回 `[]`，映射为 `unavailable`/`no-valid-history`。
- **分母（当日真实流通市值）**：严格使用**当日不复权真实股价 × 当日流通股本**（不用前复权价，避免历史市值被除权压低失真）。
  - 个股：收盘价取腾讯 `newfqkline` 不复权 `day`（每页 640、按游标向前翻页、任一页不足 640 根即停、最多 20 页、页间限速 ≥200ms、覆盖新浪全历史区间），精确 A 股流通股本取东财 F10 `RPT_F10_EH_EQUITY` 的 `LISTED_A_SHARES`（按变动生效日 `END_DATE <= 交易日` 二分匹配，不倒填未来股本；首页 9201 空表归一空数组，后续分页行数按 `count` 严格校验，残缺即抛 `TRADING_UPSTREAM_ERROR`）。
  - ETF：基金无 `EQUITY` 股本表，直接用当日 `volumeShares / (turnoverPct/100)` 折算当日流通份额（换手率 ≤0 的停牌/异常日跳过）；ETF 份额折算的相对误差上界约为 `0.005 / turnoverPct`（如换手率 2.5% 时约 0.2%，清淡低换手日更大），已在 `description` 公开说明该折算口径，且 ETF 资金流包含一级申赎套利影响。
- **新鲜度与 `live`**：资金流与 K 线磁盘/内存缓存 TTL 为 **3 分钟**（`FLOAT_CHIP_CACHE_TTL_MS`），股本表 TTL 24 小时，全部落 `$DSH_HOME/float-chip-concentration/` 原子写盘。写盘失败仅降级持久化不阻断本次返回与内存缓存，实例内 in-flight Promise 合并并发请求，拉取失败抛 `TRADING_UPSTREAM_ERROR` 不伪装空态。末点对应今天上海交易日且当前处于周一至五 `09:15–15:30` 时返回 `live: true`（与前端会话窗口完全一致），否则 `live: false`。缓存新鲜度判定同时要求 `fetchedAtMs <= now + 60s`（防时钟回拨或未来时间脏缓存永不过期）；资金流或 K 线任一为空即直接返回 `no-valid-history`（不再多拉股本表，也不把标的无数据当上游故障触发重试）；`normalizeCnSymbol` 抛错的非法/空 symbol 被 `try/catch` 归一为非白名单，零网络返回 `unsupported-symbol` 终态（不进入无限 30s 重试）。

### 桥、工具与前端状态机

- **桥**（`packages/bot-api/src/bridge.ts`）：`GET /dshtrading/api/float-chip-concentration?market=&symbol=`，返回 `{ ok: true, floatChipConcentration }`（含 `unavailable`），非 `cn` 内联 `TRADING_UNSUPPORTED_SYMBOL`；`host.fetchFloatChipConcentration` 注入缝、60s `TtlCache` + in-flight 合流。V2 的 `/holder-float-concentration` 与 V1 接口均已移除。
- **Agent 工具**：`kit-cn` 在 `createGetIndicatorsTool` 注入 `createFloatChipResolveAux` 与两键 `resolveAuxKeys` 白名单。`cn_get_indicators` 对 `float-chip-concentration` 在 `1d/1w/1M` 输出预置两线 `latest` 与 `tail`（含参数标题 `流通市值筹码集中度 (window=20 smooth=1):`），15m 给级别提示，未命中白名单的存量指标（如 `cn-etf-rescue`）输出与未注入 `resolveAux` 基线逐字相等。
- **前端**（`packages/client-ui-trading`）：`api.ts` 的 `fetchFloatChipConcentration` + `createFloatChipMemo` 保证两条键每批刷新只发一次 GET；`floatChipToAuxPoints` 保留负值和真值 0。动态空态键经 `emptyNoticeKeys` 传到 `QuoteStage` 的 `emptyNotice`（静态缺省 `auxEmptyNoticeKey` 对这两键回落到「正在读取…」加载文案 `cnFloatChipLoading`，切标的在途不闪通用无记录文案）。三类明确状态互斥：非支持标的（`cnFloatChipUnsupported`，终态不轮询）、无可用历史（`cnFloatChipNoData`，终态不轮询）、取数失败（`cnFloatChipFetchFailed`，`retryable: true` 每 30s 自动重试且不受交易时段限制，恢复后自动停）。盘中状态为**宽窗口定时器 + 本地派生收敛**：工作日 `09:00–15:35` 宽窗口内即挂 5 分钟轮询定时器（09:00 盘前打开也有定时器，09:15–15:30 会话窗口内触发复取），前端每 60s 或在标签页重新可见（visibilitychange）时本地刷新时钟，并仅当「末点日期等于今天上海交易日且当前在 09:15–15:30 内」保留「盘中」徽标——15:30 后一分钟内徽标自动消失、不会隔夜残留。空快照下清除这两键的旧 `series` 和 live 标记防止残线误导（非本指标存量键完全不变）。zh/en 各 4 键，全库合计 1170 个 zh 键，`client-ui-trading`、`dsh-i18n`、`client-ui-indicators` 均已重建。

## Alternatives considered

- **纯股东名册 PIT 占比（V2）**：100% 真值零换手假设，但季报披露间隔太长，日 K 上绝大多数时间为平线，不满足用户「至少日 K 级别」硬要求，否决。
- **分层自由浮筹换手衰减 + HHI 集中度（备选方案 B）**：虽然修好分母和死筹，但底层仍是「浮筹等概率换手 + 三角分布」价格推演，仍受对倒和换手假设影响；本次默认采用路线 A（零换手衰减、直接以流通市值金额表达净吸筹）。
- **东财 `fflow/daykline` 资金流**：实测单次最多只返回最近 120 个交易日，且本机偶发 `RemoteDisconnected`，历史深度不足，否决作为主源（新浪同接口一次可给全历史，覆盖至当天）。
- **直接把滚动净吸筹包装成「主力持仓占比 0–100%」**：无界累加需人为加上限或拍脑袋均值回复参数，容易给用户伪精确持仓感；保留透明的 0 轴净吸筹市值占比原值。

## Consequences

- **改动面**：修改 `api`（纯 TS 类型）、`indicators`、`kit-cn`、`bot-api`、`client-ui-trading`，重建 `client-ui-indicators`、`dsh-i18n`；移除 V2 `holder-float-concentration` 及更早 V1 的所有源码、测试、harness、Note 与旧证据目录，新建本 Note 与 [日频真实验证证据](../../../../spikes/impl-float-chip-concentration/EVIDENCE.md)。零新增依赖、零 `package.json`/锁文件变更、零连接器接口变更。
- **判读边界**（已写进 `description`）：分档资金流按单笔成交金额大小统计买卖净额，并非中登账户名册，主力对倒大单或拆单可干扰分档；它是资金筹码净集中/分散估计而非真实机构持股比例。ETF 资金流含申赎套利资金，数值量级（实测 20 日累计可达流通市值约 3%）大于低换手蓝筹股，跨类型比较需注意。周/月线是在周/月 K 根序列上对齐日值后做滚动（周 K 上 `window` 单位为周），与同参数在日 K 上的时间跨度不同。
- **实测证据**：
  - 单测与静态门禁：`indicators` 260 例（本指标 15 例）、`kit-cn` 109 例（本指标 15 例）、`bot-api` 428 例（本指标 6 例）、`client-ui-trading` 801 例（91 文件全绿、本指标 18 例）均通过；`pnpm test:audit` 无新增测试债、`pnpm i18n:check`（1170 zh keys）通过。
  - 真实 Chrome harness（`float-chip-concentration.harness.tsx` 挂生产预置与 `TvChart`）：**9/9 步通过、exit 0、页面异常 0**；覆盖双线 0 轴正负穿越与前 4 根预热留空、ETF 支持与盘中 live 组徽标、指数不适用与历史不足两专属文案区分、失败文案独立截图与轮询恢复、东财 `16:00Z` 日 K 精确对齐、周线 `window=5` 滚动值与月线换标的无串图。Lead 逐张实读全部 9 张截图。
  - 真实上游全历史实证（`spikes/impl-float-chip-concentration/summary.json` `pass: true`，总耗时约 20s）：茅台 4,070 个日频点（2010-03-01 至 2026-12-21）、比亚迪 3,743 点、宁德 2,066 点、平安银行 4,006 点、招行 4,056 点、中芯国际 1,553 点、ETF `510300` 与 `159915` 各 460 点（2025-01-27 起）；8 个标的末点日期**全部等于上海当日 2026-12-21**；20 日累计与独立 sum 交叉核对误差 <1e-9，前 19 根预热全 `undefined`；非支持标的零 HTTP 请求返回 `unsupported-symbol`。
- **全仓门禁**：在最终代码内容上串行执行 `pnpm gates:all` **17 通过 / 0 失败、`GATES_EXIT=0`**（含 build、55 包 `-r test`、覆盖率棘轮、test:scripts、test:desktop、typecheck、i18n、docs-link 等 17 项）。独立验收提出的 2 条 medium（非法/无数据 symbol 进无限重试、盘前与 15:30 后 live 状态机边界）及低优先级的时钟回拨缓存、翻页短页终止、参数标签单位、ETF 份额折算精度说明、F10 股本与实时行情对数均已修复与实证（F10 `LISTED_A_SHARES` 与腾讯 `qt[72]` 在 3 只抽样股上个位股完全一致，ETF 460 点起点核对确为新浪资金流覆盖起点而非 K 线早停）。
- **关联记录**：外部序列注入沿用 [港股通持股 `aux` 通道](./2026-10-12-hk-connect-holding-indicator.md) 与 [ETF 托底参考数据层](./2026-11-22-etf-rescue-indicator.md) 的既定通道模式，缓存落在独立交易 home（[独立 DSH Home](../process/2026-09-08-separate-dsh-home.md)）。
