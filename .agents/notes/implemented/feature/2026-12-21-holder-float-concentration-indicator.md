# Agent Note: A股个股流通市值筹码集中度（真实股东名册 PIT）

Status: implemented

## Problem

用户要衡量「流通市值的筹码集中度」，并明确避开同花顺等传统股票软件筹码分布指标的痛点。此前同日实现、未推送的 `chip-concentration` 版本使用成本价格带宽（`C90 = (P95-P05)/(P95+P05)`）做筹码分布推演，与用户确认后被整体替换下线：

- 同一股票内部按股数加权和按流通市值加权是同一个分布（每档价格同乘市价在分子分母约掉），成本价格带宽不等于流通市值在持有人之间的集中。
- 全流通盘等概率换手衰减（`w × (1 - 换手率)`）假设大股东和产业锁仓盘每天与散户同比例被卖出，且名义流通盘分母包含几乎不参与交易的大股东底仓，导致自由浮筹真实换手被严重低估（公开测算案例上海医药名义换手 0.65% 对应真浮筹换手约 7.5%）。
- 「价格带窄」不等于持有人集中：散户在窄幅平台买入同样让 `C90` 变小；主力对倒刷量也会让纯量价模型误判筹码搬家。
- 本机知识库检索（`流通市值`/`筹码`/`锁仓`/`自由流通`）无相关沉淀；市场没有统一的「流通市值筹码集中度」公开标准公式。

## Decision

内置公开预置副图指标 `holder-float-concentration`（title `流通市值筹码集中度`）只基于真实股东名册披露计算 A 股流通市值口径的持有人集中结构，不做换手衰减、不做价格分布推演、不做复权。经用户确认，未推送的 V1 `chip-concentration` 已从代码、测试、harness 与笔记中完全移除（历史提交仍留在本地 main 历史里，最终状态不含 V1 代码）。

### 预置与曲线契约（`packages/indicators/src/holder-float-concentration.ts` 与 `presets.ts`）

- 预置 `id: 'holder-float-concentration'`、`title: '流通市值筹码集中度'`、`pane: 'sub'`、`markets: ['cn']`、`params: []`（不加均线平滑，保持真实披露阶梯原貌）、`defaultApplyScope: { cn: { enabled: true, intervals: ['1d', '1w', '1M'] } }`，不设 `defaultActive`。`compute()` 返回 `[]`。
- `aux` 声明 4 个键（`HOLDER_FLOAT_AUX_KEYS`）：`holder-mv-inst-pct`、`holder-mv-base-pct`、`holder-mv-free-inst-pct`、`holder-mv-north-pct`。`computeAux` 要求 4 键数组都非空才出 4 条 output：
  1. `前十机构流通市值%`（蓝 `#3b82f6` 实线）：前十大 A 股流通股东中属于机构类桶（`inst`）的持股占 A 股流通股比例；
  2. `前十底仓流通市值%`（橙 `#e6a23c` 实线）：前十大 A 股流通股东中非机构类的产业与股东底仓桶（`base`）持股占比；
  3. `浮筹前十机构占比%`（紫 `#8b5cf6` 实线）：机构类持股占自由浮筹股数（`S_float_A − 前十底仓股数`）的比例，观察剔除产业锁仓盘后机构在吃浮筹中的集中程度；
  4. `北向托管流通市值%`（`#14b8a6`，`readoutOnly: true`，`precision: 2`）：陆股通综合托管户 `香港中央结算有限公司` 的 A 股持股占 A 股流通股比例，单列供 `cn_get_indicators` 读取、不混入机构线。
- 所有比例方向统一为**数值越大越集中（占比越高）**，`precision: 2`。比例用「持股股数 / A 股流通股数」计算：同一时点每股市价相同，该比例在数学上严格等于「持股市值 / A 股流通市值」，且不会在两次公告之间随股价涨跌漂移。

### 分类规则（`classifyAHolderBucket`，纯函数、互斥）

只对 `SHARES_TYPE === 'A股'` 的行计算（调用方硬过滤 `sharesType === 'A股'`，H 股 `HKSCC NOMINEES LIMITED` 行直接剔除；每个报告期最多取 `HOLDER_RANK` 前 10 行，同 rank 按 `HOLD_NUM` 降序）：

- `north`：名称去空白后含 `'香港中央结算有限公司'`（A 股陆股通通道，背后是多账户集合托管，不冒充单一主力）。
- `passive`：名称匹配 `/指数|ETF|交易型开放式|联接基金/i`（先判被动，避免 `HOLDER_TYPE` 同为 `证券投资基金` 的「招商中证白酒指数基金」被当成主动机构）。被动盘不进 `inst` 也不进 `base` 分子。
- `inst`：`holderType` 命中白名单（保险公司、保险产品、全国社保基金、社保基金、证券投资基金、基金资产管理计划、集合理财计划、私募基金、券商、证券公司、信托公司、信托计划、QFII）或 `holderNewType` 命中（保险、社保、基金、券商、QFII）。明确说明：机构桶含保险公司自有资金，**若控股股东本身是保险等金融机构（如平安银行的平安集团），其持股计入机构线而非产业底仓线**（`description` 已明示）。
- `base`：其余 A 股行（`投资公司`、`其它`、`个人`、`员工持股计划` 等）归入股东与产业底仓桶。前十大中的自然人可能包含部分牛散，属前十大名册粒度边界，`description` 如实写明。

### 精确 A 股流通股分母与 PIT 状态机

- **精确 A 股流通股数**：取 `RPT_F10_EH_HOLDERNUM` 同一报告期的 `HOLDER_A_NUM × AVG_FREE_A_SHARES` 四舍五入取整（`sFloatA`）。已实测与 F10 股本结构 `LISTED_A_SHARES` 精确到个位股一致（如比亚迪 `710967 × 4904.68435525137 = 3487068722` 股）。严禁用 2 位小数换手率反推（低换手蓝筹舍入误差可达 2%），也严禁用 `FREE_HOLDNUM_RATIO` 分母（该分母为 A+H 流通股本合计，会把 H 股混入分母）。
- **无未来函数的 PIT 事件回放**（`buildHolderFloatPitSeries`）：
  - 严格以公告日期 `NOTICE_DATE` 升序回放事件流；同一 `noticeDate` 下 `freeHolders` 与 `holderNums` 先一起并入已知字典再评估。剔除缺失/非法 `noticeDate` 的行（绝不用 `END_DATE` 兜底冒充公告日），容许 `endDate <= noticeDate + 10 天` 的 IPO 提前披露，剔除离谱未来截止日。
  - 维护 `knownNumByEnd` 与 `knownTopByEnd` 字典，当前报告期取已知最大 `endTop`（同一 `endDate` 后续修订只在修订公告生效后才可见；补发更老截止日不让 `endTop` 倒退）。
  - 在已知十大报告期中按报告期降序选**第一个** `knownNumByEnd` 中已有精确分母的可算报告期（分子与分母始终取同一 `endDate`，绝不跨期混算）：最新报告期十大先到而户数未到时先回退用次新已齐备报告期出点、不空窗，等该报告期户数公告到达再跳到最新报告期；所有已知十大报告期都缺精确分母时才本次不产点。
  - 防除零与分子分母日期错配保护：`freeShares < 0.02 × sFloatA` 或互斥三桶总和 `instSum + baseSum + northSum > 1.001 × sFloatA`（含北向桶单独异常放大）时跳过本次，不把北向静默钳成 100% 假读数。
  - 生效时间取**严格晚于 `noticeDate` 的第一个交易日**（在腾讯上证指数日 K 交易日历中二分 `t > noticeMs`）。若值相对上点未变（四项差均 `<1e-12`）不产新点；多次周末公告映射到同一交易日生效时用最新一次值替换同日点，保证 `points` 按交易日严格升序无重复；首份披露生效日之前一律留空（K 线值为 `undefined`）。
- **阶梯对齐 `alignStepValuesToBars`**：对任意级别 K 线用 `barDay = floor((openTime + 8h)/86400000)` 还原上海交易日（兼容腾讯 `UTC 00:00` 与东财前一日 `16:00Z` 的日 K `openTime`，以及周/月以周期末交易日为 `openTime` 的约定），先对 `points` 副本按 `date` 排序再二分取最后一个 `point.date <= barDay` 的点（乱序输入也安全）。因为披露比例在公告间本就恒定，日/周/月按各 K 线期末已知最新披露取值天然因果；周/月历史 K 线不偷看下周期才公告的数据。

### 数据层、桥、工具与前端

- **标的白名单**（`packages/kit-cn/src/holder-float-concentration.ts`）：归一 `canonical` 后仅接受沪 `.SH` 且 `60/68` 开头、深 `.SZ` 且 `00/30` 开头（自然排除 `000001.SH` 上证指数、`399001.SZ` 深证成指、ETF、LOF、B 股、北交所）。非白名单**零网络请求**直接返回 `status: 'unavailable'`、`reason: 'not-a-share-stock'`、`points: []`；白名单内但无可计算有效披露时返回 `reason: 'no-disclosed-holders'`。
- **上游与本地缓存**：前十大流通股东来自 `RPT_F10_EH_FREEHOLDERS`（`pageSize=500` 按 `result.count` 分页拉齐，上限 10 页并严格校验累计行数，任何一页失败或缺行抛 `TRADING_UPSTREAM_ERROR` 不拼残缺数据），户数与股本来 `RPT_F10_EH_HOLDERNUM` 同法分页。交易日历取腾讯上证指数 `sh000001` 日 K（6 页约 15 年交易日）。请求间隔 ≥150ms（`HOLDER_FLOAT_MIN_INTERVAL_MS = 150`）、有界超时与重试；原始行与日历原子写盘缓存于 `<rootDir>`（默认 `$DSH_HOME/holder-float-concentration/`），原始行 TTL 30 分钟 + 内存缓存 + in-flight 并发合并，拉取失败不覆盖旧有效缓存且把异常抛给调用方。东财首页返回空表载荷（HTTP 200 + `result: null` 且 `code: 9201` 或 `success: false` 且 message 含「为空」）归一为空表 `count=0`，使真实无披露标的返回 `no-disclosed-holders` 而非抛错无限重试（第 2 页起 `result: null` 或行数不足仍按上游不完整抛错）；缓存或日历写盘失败仅降级持久化并记日志、不阻断已成功取到的数据与内存缓存。数据同步返回（秒级），无长爬回填状态机。
- **桥**（`packages/bot-api/src/bridge.ts`）：`GET /dshtrading/api/holder-float-concentration`，`host.fetchHolderFloatConcentration` 注入缝，5 分钟 `TtlCache` + in-flight 合流；非 `cn` 内联返回 `TRADING_UNSUPPORTED_SYMBOL`；正常返回 `{ ok: true, holderFloatConcentration }`（含 `unavailable` 原因码）。V1 的 `/chip-concentration` 路由与 `chipConcentration` 方法已删除。
- **Agent 工具**（`kit-cn/src/index.ts` + `indicators/src/tool.ts`）：`cn_get_indicators` 只对 `HOLDER_FLOAT_AUX_KEYS` 4 键传 `resolveAux` 与 `resolveAuxKeys` 白名单；在 `1d/1w/1M` 输出全部 4 条 output 的 `latest` 与 `tail`（含 `北向托管流通市值%`，`tool.ts` 对 0 参数预置标题输出 `title:` 不带空括号）；其它存量 `aux` 指标（如 `cn-etf-rescue`）输出与未注入 `resolveAux` 时逐字相等。
- **前端**（`packages/client-ui-trading`）：`fetchHolderFloatConcentration` 经 `api.ts` 请求桥，`aux-series.ts` 用 `createHolderFloatMemo` 让 4 键每批共享一次 GET。`loadAuxSeriesSnapshot` 将四种状态映射为：正常（`live: false` 无盘中徽标，阶梯线永不是盘中实时估计）；`not-a-share-stock`（空态键 `indicator.auxEmpty.holdMvNotStock`）；`no-disclosed-holders`（空态键 `indicator.auxEmpty.holdMvNoData`）；取数失败/异常（空态键 `indicator.auxEmpty.holdMvFetchFailed`，`retryable: true`）。`mergeAuxSeriesState` 对 holder 键空快照清除旧 `series[key]` 与 live 标记（非 holder 存量键完全不变），把 `emptyNoticeKeys` 与 `retryableKeys` 传给 `QuoteStage.tsx` 渲染动态 `emptyNotice`。取数失败期间 `nextHolderAwarePollIntervalMs` 给 30s 轮询间隔，`shouldRefreshHolderAwareOnPoll` 不受 A 股交易时段窗口限制每 30s 重试，转 ready 或终态 unavailable 后 `retryableKeys` 清空自动停轮询。`QuoteStage` 传给 `TvChart` 的 `subIndicators` 过滤 `readoutOnly !== true`（不改动共享 `TvChart.tsx`，因基线 `TvChart` 图例循环遍历 `group.outputs`），所以图上只画 3 条线、只显示 3 个图例。zh/en 4 条新文案（含加载在途兜底的 `indicator.auxEmpty.holdMvLoading`「正在读取股东名册披露数据…」，经 `auxEmptyNoticeKey` 对 4 个 holder 键静态回落，避免切标的瞬态闪通用「无采集记录」文案）合计 1170 个 zh 键，`@dshtrading/dsh-i18n` 与 `@dshtrading/client-ui-indicators` 已重建。

## Alternatives considered

- **继续沿用在先的成本价格带宽 CYQ（V1 `chip-concentration`）**：只能描述成本价格区间宽窄，同一股票按市值加权和按股数加权是同一分布，且继承全流通盘等概率换手衰减与对倒刷量失真，被用户明确否定并整体替换。
- **分层自由浮筹日频 CYQ 模型或名册定锚混合模型**：保留日频连续形态但仍有价格分布与对倒假设，混合形态解释复杂；用户在方案确认中选择纯真实名册路线 1A（名册口径仅适用个股，ETF 因名册一年仅披露两次且含联接基金内部持有不适用本指标）。
- **把股东户数直接作为流通市值集中度曲线**：户数受单一大户进出或解禁过户大幅扰动，且同花顺式「人均持股金额」混入股价涨跌；本指标只用比例恒等口径，户均金额不直接入曲线。
- **加持股比例阈值或接 F10 股东研究接口区分控股型保险股东**：F10 `ShareholderResearch/PageAjax` 实测偶发返回非 JSON 不稳定，加「持股超 N% 算底仓」又是未标定拍脑袋阈值；最终采用纯 F10 `HOLDER_TYPE` 白名单规则并在 `description` 明示「控股股东若为保险等金融机构其持股计入机构线」。
- **顺手修复共享 `alignAuxToBarCoverage` 的存量错位**：V2 不使用该函数（`aux-series.ts` 保持基线原样），存量 `cn-etf-rescue` 等使用的旧对齐问题另由看板卡 `b0c66975-84e4-44b5-884d-8bc43a73c0f7` 跟踪。

## Consequences

- **改动范围**：修改 `packages/api`、`packages/indicators`、`packages/kit-cn`、`packages/bot-api`、`packages/client-ui-trading` 源码与测试并新增纯函数引擎/数据层/测试/harness；移除 V1 的源码、测试、harness、旧 Note 与 `spikes/impl-chip-concentration/` 旧证据，新建 [真实上游证据](../../../../spikes/impl-holder-float-concentration/EVIDENCE.md) 与 `summary.json`。零新依赖、零 `package.json`/`pnpm-lock.yaml` 变更、零连接器接口变更。
- **指标使用边界（已写进 `description`）**：
  - 这是披露驱动的阶梯线，季报为主（部分公司旬度自愿披露），两次公告之间走平是真实信息状态而非缺数据；只看前十大可见部分，第 11 名以后分散持有的基金不计入机构分子（所以宁王、茅台等大盘股的「机构%」远低于全市场基金持仓统计，这是前十大口径的真实边界）。
  - `浮筹前十机构占比%` 的分母扣除了前十非机构底仓（被动 ETF 仍留在自由浮筹分母里但不进机构分子），底仓高时该比值更灵敏；北向比例单独给读数不进机构线。
  - 占 A 股流通股比例随解禁、增发、回购变动由当期 `HOLDER_A_NUM × AVG_FREE_A_SHARES` 精确反映；上游公告修订只在其公告日之后生效。
- **验证证据（全部实测通过）**：
  - 包测试与门禁：重建 `indicators`、`client-ui-trading`、`dsh-i18n`、`client-ui-indicators` 后，`indicators` 278 例（新增 33）、`kit-cn` 111 例（新增 17）、`bot-api` 430 例（新增 8）、`client-ui-trading` 810 例（新增 27、91 个文件，既有测试 0 改动）合计 **1,637 例全绿**（其中 `indicators` 282 例、`kit-cn` 114 例、`bot-api` 430 例、`client-ui-trading` 811 例）；`pnpm test:audit` 与 `pnpm i18n:check`（1170 zh keys）通过；独立验收指出的 2 high（跨期分母回退、东财 9201 空表归一）与 1 medium（北向纳入上界保护）及乱序防御、150ms 间隔同步、加载在途文案、写盘失败降级全部修复闭环；`latestReportDate`/`latestNoticeDate` 保持配对描述最后产点所属报告期与其公告日（不拼接其它截止日的公告日）。
  - 真实 Chrome 组件 harness（`holder-float-concentration.harness.tsx`，直接挂生产 `holderFloatConcentrationIndicatorDefinition` 与 `TvChart`）：**8/8 步通过、exit 0、页面异常 0**，Lead 逐张实读全部 8 张截图确认：3 条实线及图例齐全且无北向图例；ETF 不适用、次新股无披露、取数失败（独立截图）三种空态文案准确且无残留曲线；失败后触发轮询自动恢复出图且失败文案消失；周线历史柱不取未来公告值、东财 `16:00Z` 日 K 按交易日精确跳变、月线换标的无串图。
  - 真实上游对比证据（`spikes/impl-holder-float-concentration/summary.json` 判定 `pass: true`，全部真实 HTTP 请求落临时目录并清理，`pass: true` 且 5 组 `checks` 全 true）：
    - 八只代表股截面：茅台机构 `1.3567%`、底仓 `61.5653%`、北向 `4.4208%`（软件式 CR10 为 `67.737%`）；比亚迪机构 `1.5688%`、底仓 `35.5344%`、北向 `5.1952%`（软件式 CR10 为 `71.9127%`；若不过滤 H 股 HKSCC 那 36.8 亿股按 A 股流通股做分母直接算出 **147.87%** 的荒谬比例，单 H 股行虚增 **105.58 个百分点**）；宁德时代机构 `0.6197%`、底仓 `41.5029%`、北向 `18.7927%`（若不按名称剔被动盘只看 `HOLDER_TYPE`，创业板 ETF 会把机构从 `0.6197%` 虚增到 `1.3462%`；茅台白酒指数基金同样会把机构从 `1.3567%` 虚增到 `1.7509%`）。
- 600519.SH：报告期 2026-09-30、公告日 2026-10-31，本指标生效日 2026-11-02（少偷看 18 个交易日）；生效前最后交易日机构读数 0.7726%、生效日起 1.3567%；腾讯与东财 openTime 对齐结果逐元素相等（true）。
- 002594.SZ：报告期 2026-09-30、公告日 2026-10-30，本指标生效日 2026-11-02（少偷看 18 个交易日）；生效前最后交易日机构读数 1.4838%、生效日起 1.5688%；腾讯与东财 openTime 对齐结果逐元素相等（true）。
- 300750.SZ：报告期 2026-09-30、公告日 2026-10-21，本指标生效日 2026-10-22（少偷看 11 个交易日）；生效前最后交易日机构读数 0.6424%、生效日起 0.6197%；腾讯与东财 openTime 对齐结果逐元素相等（true）。
    - 真实无披露空态（HTTP 实测）：对 `600275.SH` 与 `002087.SZ`（两只真实东财两表均返回 `result:null, code:9201` 且属于 `60`/`00` 白名单前缀的标的）真实调用生产 fetcher，均返回 `status: unavailable`、`reason: no-disclosed-holders`、`points: []` 而不抛错。对 6 个 ETF/指数/LOF 标的包装计数 `fetchImpl` 实测返回 `unavailable`/`not-a-share-stock` 且 HTTP 请求次数严格为 0。
    - 非个股零触网与工具端到端：真实 `createGetIndicatorsTool` 调用输出 `前十机构流通市值% latest=`（茅台实测 1.3566651958106852）与 `北向托管流通市值% latest=`（4.420805966249879），15m 给级别提示，`cn-etf-rescue` 输出与基线逐字一致。
- **全仓门禁**：在最终代码内容上串行执行 `pnpm gates:all` **17 通过 / 0 失败、`GATES_EXIT=0`**（含全量 build、55 包 `-r test`、覆盖率棘轮、test:scripts、test:desktop、typecheck、i18n、docs-link 等 17 项）。
- **关联记录**：外部序列注入沿用 [港股通持股 `aux` 通道](./2026-10-12-hk-connect-holding-indicator.md) 的做法，`cn_get_indicators` 外部序列读取沿用 [ETF 托底参考数据层](./2026-11-22-etf-rescue-indicator.md) 的包归属经验，本地数据落 `$DSH_HOME` 遵循 [独立 DSH Home](../process/2026-09-08-separate-dsh-home.md) 契约。
