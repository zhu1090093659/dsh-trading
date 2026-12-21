# Agent Note: A股个股与场内ETF流通市值筹码集中度（日频双档净吸筹与短长差值）

Status: implemented

## Problem

交付一个公开、透明、以「流通市值」为尺度衡量筹码集中/分散与边际变化的内置副图指标，满足以下硬性约束：

- 频率必须是**日 K 级别**：每个交易日随当日公开数据变化，不能是几次季报才跳一次的阶梯横线。
- 口径以**流通市值**计（分子分母以市值/金额表达），避开同花顺等传统筹码分布指标的已知痛点：全流通盘等概率换手搬动大股东锁仓底仓、名义流通盘分母稀释、三角价格分布假设、把价格区间宽度当作持有人集中，以及报告期末对齐带来的未来函数。
- 同一副图默认直接给出**长窗口趋势（20）、短窗口边际（5）以及两者的差值 diff（5 − 20）**，让用户不用手动在两个实例间心算就能判断「长窗口余温尚在但近端资金是否已经开始转向」（东瑞股份这类长窗口仍正、短窗口已大幅翻负的转折场景是直接动因）。数据源全部免费公开，默认不自动勾选。

历史演进：同日先后排除了成本带宽 CYQ（V1，价格宽度痛点）与纯股东名册季报 PIT 占比（V2，季报间隔太长、日 K 为水平线）。随后落地的日频双档净吸筹（20 窗口双线）上线实测后，用户要求在同一副图保留默认 20 的两条线，再加默认 5 的两条线，并加两个「5 − 20」各自对应值的 diff。当前版本为六线版本，预置 id 始终为 `float-chip-concentration`，已挂载旧实例无需重加（缺失参数由 `clampParamsBySpecs` 自动补默认 `shortWindow=5`）。

## Decision

内置公开预置 `float-chip-concentration`（title `流通市值筹码集中度`）采用**日频分档资金流净流入占流通市值比例的滚动窗口累计及其短长窗口差值**作为筹码集中与边际趋势估计。

### 预置参数与六输出契约（`packages/indicators/src/float-chip-concentration.ts`）

- `pane: 'sub'`、`markets: ['cn']`、`defaultApplyScope: { cn: { enabled: true, intervals: ['1d', '1w', '1M'] } }`，不设 `defaultActive`。三个参数：
  - `window`（label `长窗口(K根)`）：默认 **20**，范围 `5–120`；
  - `shortWindow`（label `短窗口(K根)`）：默认 **5**，范围 `1–120`（允许设为 1 看单日原始比例对长窗口的偏离）；
  - `smooth`（label `平滑周期`）：默认 **1**（不平滑），范围 `1–20`。
- `aux` 仍为两键 `float-chip-main-pct` 与 `float-chip-r0-pct`（一次桥响应同时供给日频基础比例点 `mainFloatPct`/`r0FloatPct`，单位 %，正负与真值 0 合法保留）。两键非空时 `computeAux` 固定按顺序返回 **6 个 `kind: 'line'`、`precision: 2` 的输出**（在 `outputs ≤ 8` 契约内，全部可见绘制，不设 `readoutOnly`）：

  | 序号 | 计算 | `key`（动态跟随生效窗口参数） | 颜色与线型 |
  |---|---|---|---|
  | 0 | 长窗口滚动和 + smooth | `主力<window>`（如 `主力20`） | 蓝 `#3b82f6`、`lineWidth: 2`、solid 实线 |
  | 1 | 长窗口超大单滚动和 + smooth | `超大<window>`（如 `超大20`） | 橙 `#e6a23c`、`lineWidth: 2`、solid 实线 |
  | 2 | 短窗口主力滚动和 + smooth | `主短<shortWindow>`（如 `主短5`） | 蓝 `#3b82f6`、`lineWidth: 1`、dashed 虚线 |
  | 3 | 短窗口超大单滚动和 + smooth | `超短<shortWindow>`（如 `超短5`） | 橙 `#e6a23c`、`lineWidth: 1`、dashed 虚线 |
  | 4 | **短窗口线（2）减长窗口线（0）**（`subtractSeries`） | `主力diff` | 紫 `#8b5cf6`、`lineWidth: 1`、solid 细实线 |
  | 5 | **短窗口线（3）减长窗口线（1）**（`subtractSeries`） | `超大diff` | 青 `#06b6d4`、`lineWidth: 1`、solid 细实线 |

- `key` 前缀长短分开，因此即使 `window === shortWindow` 六个键也互不重复；调参后图例文字直接反映实际窗口数字（如改 `window=30` 图例显示 `主力30`）。
- **预热与断档纪律**：每条滚动线各自按自身窗口预热（短窗口线从第 `shortWindow` 根起出值，不必等长窗口预热完）；长窗口在 `window-1` 根内 `undefined`；窗口内含 `undefined` 缺口时不跨洞求和。平滑（因果 SMA）作用于四条窗口线，**两个 diff 由平滑后的短窗口线减去平滑后的长窗口线得到**，且任一根母线 `undefined` 则该根 diff 也是 `undefined`——因此图上十字线/图例任意非空点严格满足 `diff = 短窗口线 − 长窗口线`。改参数在 `computeAux` 内实时重算，无需重拉数据。
- **判读语义**：窗口线为正且越大表示窗口内净买入吸收的流通市值占比越高（向主力集中），为负表示净派发分散，0 轴是集中与派发分界。diff 衡量短窗口相对长窗口的边际强弱：`diff > 0` 表示近端净吸筹强于近 20 根平均（边际向上/拐点回补），`diff < 0` 表示近端弱于长窗口（边际走弱/撤出），不设未标定买卖阈值。

### 对齐、数据源与分母（`packages/kit-cn/src/float-chip-concentration.ts`）

- **对齐**（`alignDailyRatiosToBars`）：以 `floor((openTime + 8h)/86400000)` 还原上海交易日（兼容腾讯 UTC 零点与东财前一日 16:00Z），按 `closeTime - openTime + 1 < 2 天` 判日级 K；日 K 严格 `date === barDay` 精确匹配（缺点 `undefined` 不填昨日），周/月 K 二分取 `point.date <= barDay` 最后一点（依赖 cn 连接器「openTime = 周期末交易日」契约，不吃下一周期未来点）。周/月 K 上窗口单位对应当前 K 线根数。
- **白名单与终态**：沪 `60/68`、深 `00/30` 个股与沪 `51/56/58`、深 `15` 场内 ETF；指数、LOF、B 股、北交所、非 `cn` 及 `normalizeCnSymbol` 抛错的非法/空字符串全部零网络返回 `status: 'unavailable'`、`reason: 'unsupported-symbol'`、`points: []`。白名单内资金流为空或 K 线为空（含裸代码 `000300` 被前缀猜成深市 `sz000300` 后腾讯空 K 线）直接返回 `unavailable/no-valid-history` 终态，不再多拉股本表也不抛上游错误触发无限重试；上游协议异常或 HTTP 失败（含一次内置重试后仍失败）抛 `TRADING_UPSTREAM_ERROR`，股本分页按 `count` 严格校验残缺即抛错且不落残缺缓存。
- **分子与分母**：新浪 `MoneyFlow.ssl_qsfx_zjlrqs`（`netamount` 与 `r0_net`；**不传 `sort`/`asc`** 才拿全历史，`[]` 映射无历史）。分母严格用**当日不复权收盘价 × 当日流通股本**：个股收盘价取腾讯 `newfqkline` 不复权 `day`（每页 640、游标向前翻页、任一页不足 640 即停、最多 20 页、页间限速 ≥200ms），精确股本取 F10 `RPT_F10_EH_EQUITY` 的 `LISTED_A_SHARES`（按生效日 `END_DATE <= 交易日` 匹配不倒填，首页 9201 空表归一空数组）；ETF 份额按 `volumeShares/(turnoverPct/100)` 折算（换手率 ≤0 跳过，份额分母相对误差上界约 `0.005/turnoverPct`，且 ETF 资金流含一级申赎套利影响）。
- **缓存与 live**：资金流与 K 线缓存 TTL **3 分钟**、股本表 24h（落在独立 `$DSH_HOME/float-chip-concentration/` 原子写盘失败降级不阻断，in-flight 合并并发；新鲜度要求 `fetchedAtMs <= now + 60s` 防时钟回拨未来脏缓存永不过期）。末点对应今天上海交易日且处周一至五 `09:15–15:30` 时返回 `live: true`。

### 桥、工具与前端状态机

- **桥**：`GET /dshtrading/api/float-chip-concentration?market=&symbol=`，返回 `{ ok: true, floatChipConcentration }`，非 `cn` 内联 `TRADING_UNSUPPORTED_SYMBOL`；`host.fetchFloatChipConcentration` 注入缝、60s `TtlCache` + in-flight 合流。
- **Agent 工具**：`kit-cn` 注入 `createFloatChipResolveAux` 与两键白名单。`cn_get_indicators` 对 `float-chip-concentration` 在 `1d/1w/1M` 输出 `流通市值筹码集中度 (window=20 shortWindow=5 smooth=1):` 以及六条 `key latest=... tail=...` 行（`主力20`、`超大20`、`主短5`、`超短5`、`主力diff`、`超大diff`），15m 给级别提示，未命中白名单的存量指标输出逐字不变。
- **前端**：两键经请求级 memo 共发一次 GET；映射保留负值与真值 0。三类空态文案互斥（`cnFloatChipUnsupported`、`cnFloatChipNoData` 终态不轮询；`cnFloatChipFetchFailed` `retryable` 30s 自动重试不受交易窗限制，恢复即停），静态加载期显示专属 `cnFloatChipLoading` 文案，空快照清本指标旧曲线与 live（非本指标存量键不变）。盘中「盘中」徽标采用**宽窗定时器 + 本地派生收敛**：工作日 `09:00–15:35` 宽窗挂 5 分钟定时器（`09:15–15:30` 会话窗内发请求），前端每 60s 或标签页重新可见时刷新本地时钟，仅当「末点日期为今天上海交易日且在 09:15–15:30 内」保留徽标，15:30 后一分钟内自动收敛不过夜。zh/en 各 4 键，合计 1170 个 zh 键，客户端 bundle 均已重建。

## Alternatives considered

- **纯股东名册 PIT 占比**：真名册口径但季报间隔长，日 K 为阶梯横线，不满足日频要求。
- **让用户叠加两个独立实例（20 窗口实例 + 5 窗口实例）自行对比**：跨实例只能在读数上人工心算，不能在同一 y 轴上直接画出两个差值曲线，用户明确要求同一副图给出两个 diff。
- **把两个 diff 画成重叠柱状图（双 histogram）**：两根 histogram 在同一 0 轴叠加会互相遮挡（后画的大柱盖住先画的小柱），两路分档 diff 叠在一起正负区混乱，故选用紫/青两条细实线；长实线、短虚线、紫青 diff 细线三层线型层级在真实 Chrome 截图中层次清晰。
- **把图例 key 写死 `主力20`/`主短5` 不随参数变**：用户改参数后标签说谎；改为 `'主力' + window` 等动态字符串并用「主/超 长、短」前缀隔离保证恒不重名。

## Consequences

- **改动与隔离**：只改 `indicators` 预置实现与其测试/harness、更新证据脚本与 Note；六线输出不需要新增 `aux` 请求（仍是一次桥响应的两条基础序列），**前端 `api.ts`、`useAuxSeries`、桥路由与 `kit-cn` 数据层零改动**，零新增依赖、零 `package.json`/锁文件变更。已挂载 `float-chip-concentration` 的图表实例 id 不变，仅自动多出 `shortWindow=5` 默认值与新增 4 条线。
- **判读边界**（已写入 `description`）：分档资金流按单笔成交额分档，非账户名册，主力对倒大单可干扰；diff 只是短长窗口净吸筹速度差（单位同为百分点），正/负不代表立即买卖信号。ETF 数值量级受申赎套利影响偏大，跨类型比较需分开看。
- **验证与真实证据**（详见 [真实上游验证证据](../../../../spikes/impl-float-chip-concentration/EVIDENCE.md) 与 `summary.json`，`pass: true`、`tempRemoved: true`）：
  - 单测覆盖三段预热（0–3 全空、4–18 仅短窗口出值、19 起六条全齐）、默认 `20/5` 参数、窗口相等时 diff 恒为 0 且六键不重名、`smooth=3` 含洞时 `diff = 短 − 长` 逐点成立、工具六行读数与新标题 `流通市值筹码集中度 (window=20 shortWindow=5 smooth=1):`。
  - 真实 Chrome harness（`float-chip-concentration.harness.tsx` 挂生产参数 `20/5/1` 共 540 根日 K）：**9/9 步通过、exit 0、页面异常 0**；各有效场景均核对六个动态键名、末根与中段值与独立参考误差 <1e-9、逐点 `diff = 短 − 长` 恒等、图例恰好 6 个；覆盖 ETF 盘中徽标、三类专属空态与失败轮询恢复、东财 16:00Z 日 K 对齐、周线/月线换标无串图。Lead 已读图确认六线层次与单行图例清晰。
  - 真实上游实证：9 个标的（含东瑞股份 `001201.SZ` 与两只 ETF）全部以**空 params** 调 `computeAux` 核对六输出，并对全历史所有非空点逐点验证 `diff = 短 − 长`（每标的数千次断言全过）。东瑞股份真实读数为：`主力20 = 0.2465`、`超大20 = 3.4754`（与截图四舍五入 0.25 / 3.48 完全一致），`主短5 = -3.426`、`超短5 = -0.6426`，两个 diff 分别为 **`主力diff = -3.6725`、`超大diff = -4.1181`**，直观印证长窗口尚正时两个 diff 已双双深跌水下。F10 `LISTED_A_SHARES` 与腾讯实时行情 `qt[72]` 在 3 只抽样股上个位股完全一致。
- **关联记录**：外部序列注入沿用 [港股通持股 `aux` 通道](./2026-10-12-hk-connect-holding-indicator.md) 与 [ETF 托底参考数据层](./2026-11-22-etf-rescue-indicator.md) 的通道模式，缓存落在独立交易 home（[独立 DSH Home](../process/2026-09-08-separate-dsh-home.md)）。
