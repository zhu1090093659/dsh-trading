/**
 * 筹码集中度（CYQ）纯函数引擎：个股换手率衰减与 ETF 份额申赎双模式（零 Node 依赖，浏览器安全）。
 *
 * 口径来源：.agents/notes/implemented/feature/2026-12-21-chip-concentration-indicator.md
 * - 固定全局对数价格格：bin 编号 k(p) = floor(ln(p / P0) / δ)，δ = ln(1.002)，P0 为固定常数。
 *   bin 归属只取决于当日价格本身，与加载窗口起止和未来极值无关 ⇒ 任意前缀截断逐 bit 等价。
 * - 复权坐标：当日独立复权因子 f_t = closeQ_t / closeRaw_t（不累乘），真实成交均价与单位净值
 *   分别按 vwapQ = vwapRaw × f_t、navQ = navRaw × f_t 折算到前复权坐标。
 * - 离散三角分布 D_t：在 [lowQ, highQ] 上以三角 PDF（峰 vwapQ，越界回落 (O+H+L+C)/4）对各
 *   bin 区间解析积分并归一化（ΣD_t = 1）；一字板（或极窄区间）全部质量落单一 bin。
 * - 浓度：C90 = (P95 - P05)/(P95 + P05) × 100，C70 = (P85 - P15)/(P85 + P15) × 100，理论值域 [0, 100)。
 */
import type { ChipConcentrationPoint } from '@dshtrading/api'
import type { AuxPoint } from './aux-series.ts'
import type { Kline } from './types.ts'

export type { ChipConcentrationPoint } from '@dshtrading/api'

/** 算法口径版本（公式或核心假设变更时递增）。 */
export const CHIP_CONCENTRATION_ALGO_VERSION = 1

/** 冻结外部序列键：90% 成本区间集中度（conc90）。 */
export const CHIP_CONC90_AUX_KEY = 'cn-chip-conc90'

/** 冻结外部序列键：70% 成本区间集中度（conc70）。 */
export const CHIP_CONC70_AUX_KEY = 'cn-chip-conc70'

/** 两条外部序列键（声明顺序固定）。 */
export const CHIP_CONCENTRATION_AUX_KEYS = [CHIP_CONC90_AUX_KEY, CHIP_CONC70_AUX_KEY] as const

/** 预置适用的 K 线级别（日线 / 周线 / 月线）。 */
export const CHIP_CONCENTRATION_INTERVALS = ['1d', '1w', '1M'] as const

/** 固定对数价格格基准价 P0（取 1 元参考尺度，bin 索引只由价格本身决定）。 */
export const CHIP_PRICE_GRID_P0 = 1

/** 固定对数价格格步长 δ = ln(1.002)（单格约 0.2% 相对宽度）。 */
export const CHIP_PRICE_GRID_DELTA = Math.log(1.002)

/** 个股预热交易日数（前 20 个交易日不出点）。 */
export const STOCK_CHIP_WARMUP_DAYS = 20

/** ETF 预热交易日数（固定起点起前 60 个交易日不出点）。 */
export const ETF_CHIP_WARMUP_DAYS = 60

/** 个股日频输入：前复权 OHLC + 不复权收盘 + 成交量（股）+ 真实成交均价（元/股）+ 换手率（%）。 */
export interface ChipStockDayInput {
  /** 交易日（UTC 当日 00:00 epoch ms）。 */
  readonly date: number
  readonly openQ: number
  readonly highQ: number
  readonly lowQ: number
  readonly closeQ: number
  readonly closeRaw: number
  /** 当日成交量（股）；0 表示停牌零成交。 */
  readonly volumeShares: number
  /** 不复权真实成交均价（元/股），缺省或越界回落 (O+H+L+C)/4。 */
  readonly vwapRaw?: number | undefined
  /** 流通换手率（%）；有成交但缺失视为数据缺口，绝不当作 0。 */
  readonly turnoverRate?: number | undefined
}

/** ETF 日频输入：在个股 OHLC/量额之上给交易所份额 S_t（份）与单位净值 navRaw。 */
export interface ChipEtfDayInput {
  readonly date: number
  readonly openQ: number
  readonly highQ: number
  readonly lowQ: number
  readonly closeQ: number
  readonly closeRaw: number
  readonly volumeShares: number
  readonly vwapRaw?: number | undefined
  /** 当日交易所份额（份）；缺失或非正视为数据缺口，不用昨日份额顶替。 */
  readonly shares?: number | undefined
  /** 当日单位净值（元）；净申购日必需（缺失视为数据不完整）。 */
  readonly navRaw?: number | undefined
}

/** 每日质量守恒观测样本（供审计/测试校验 Σw=1 或 ΣM=S_t）。 */
export interface ChipMassSample {
  readonly index: number
  readonly date: number
  readonly totalMass: number
  readonly expectedMass: number
}

export interface ChipEngineOptions {
  /** 预热交易日数（默认个股 20 / ETF 60，按输入序列下标计）。 */
  readonly warmupDays?: number | undefined
  /** 可选：每日质量归一化后的只读观测回调（纯函数自身不因此改变结果）。 */
  readonly onMass?: ((sample: ChipMassSample) => void) | undefined
}

/** 价格 → 固定对数格 bin 编号。 */
export function chipPriceToBin(price: number): number {
  return Math.floor(Math.log(price / CHIP_PRICE_GRID_P0) / CHIP_PRICE_GRID_DELTA)
}

/** bin 下界价格 P0·exp(k·δ)。 */
export function chipBinLowerPrice(bin: number): number {
  return CHIP_PRICE_GRID_P0 * Math.exp(bin * CHIP_PRICE_GRID_DELTA)
}

/** bin 中值价格 P0·exp((k+0.5)·δ)（分位取价格时的代表价）。 */
export function chipBinMidPrice(bin: number): number {
  return CHIP_PRICE_GRID_P0 * Math.exp((bin + 0.5) * CHIP_PRICE_GRID_DELTA)
}

function lowerBound(sorted: readonly number[], target: number): number {
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if ((sorted[mid] as number) < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

function addMass(mass: Map<number, number>, sortedKeys: number[], bin: number, delta: number): void {
  if (!Number.isFinite(delta) || delta === 0) return
  const prev = mass.get(bin)
  if (prev === undefined) {
    mass.set(bin, delta)
    if (delta > 0) sortedKeys.splice(lowerBound(sortedKeys, bin), 0, bin)
  } else {
    mass.set(bin, prev + delta)
  }
}

/** 缩放现有质量到 factor 倍（factor 非有限或 <0 时不动作）。 */
function scaleMass(mass: Map<number, number>, sortedKeys: readonly number[], factor: number): void {
  if (!Number.isFinite(factor) || factor < 0) return
  for (let i = 0; i < sortedKeys.length; i += 1) {
    const k = sortedKeys[i] as number
    mass.set(k, (mass.get(k) ?? 0) * factor)
  }
}

function sumMass(mass: ReadonlyMap<number, number>, sortedKeys: readonly number[]): number {
  let sum = 0
  for (let i = 0; i < sortedKeys.length; i += 1) sum += mass.get(sortedKeys[i] as number) ?? 0
  return sum
}

/**
 * 质量残差修正：先剔除可忽略微尘格（单格 < 目标质量 1e-13），再把剩余质量整体归一
 * 到 expectedMass，保证 Σw = 1 / ΣM = S_t 相对误差远小于 1e-12，且 sortedKeys 始终与 Map 同步有序。
 */
function normalizeMass(mass: Map<number, number>, sortedKeys: number[], expectedMass: number): void {
  const initial = sumMass(mass, sortedKeys)
  if (!(initial > 0) || !Number.isFinite(initial)) return
  scaleMass(mass, sortedKeys, expectedMass / initial)
  const pruneFloor = expectedMass * 1e-13
  let write = 0
  for (let read = 0; read < sortedKeys.length; read += 1) {
    const k = sortedKeys[read] as number
    const v = mass.get(k) ?? 0
    if (v >= pruneFloor) {
      mass.set(k, v)
      sortedKeys[write++] = k
    } else {
      mass.delete(k)
    }
  }
  sortedKeys.length = write
  const afterPrune = sumMass(mass, sortedKeys)
  if (afterPrune > 0 && Number.isFinite(afterPrune)) scaleMass(mass, sortedKeys, expectedMass / afterPrune)
}

/**
 * 构造当日离散三角分布 D_t（Map<bin, 权重>，权重和为 1）。
 * 三角 PDF 在 [a, b] 上以 c 为峰（a ≤ c ≤ b），对各 bin 线性价格区间 [binLo, binHi) ∩ [a, b]
 * 用闭式 CDF 精确积分，天然无漏格、权重非负、ΣD_t = 1；一字板落单一 bin。
 */
function buildDailyTriangle(bar: {
  readonly openQ: number; readonly highQ: number; readonly lowQ: number; readonly closeQ: number;
  readonly closeRaw: number; readonly vwapRaw?: number | undefined
}): Map<number, number> | undefined {
  const a = bar.lowQ
  const b = bar.highQ
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b < a) return undefined
  const f = Number.isFinite(bar.closeQ) && bar.closeQ > 0 && Number.isFinite(bar.closeRaw) && bar.closeRaw > 0
    ? bar.closeQ / bar.closeRaw : 1
  const vwapQ = typeof bar.vwapRaw === 'number' && Number.isFinite(bar.vwapRaw) ? bar.vwapRaw * f : Number.NaN
  const ohlcAvg = (bar.openQ + bar.highQ + bar.lowQ + bar.closeQ) / 4
  let c = Number.isFinite(vwapQ) && vwapQ >= a && vwapQ <= b ? vwapQ : ohlcAvg
  if (!Number.isFinite(c) || c < a || c > b) c = (a + b) / 2

  if (b - a <= 1e-12 * a) return new Map([[chipPriceToBin(a), 1]])

  const span = b - a
  const cdf = (x: number): number => {
    if (x <= a) return 0
    if (x >= b) return 1
    if (c > a && x <= c) return ((x - a) * (x - a)) / (span * (c - a))
    if (b > c) return 1 - ((b - x) * (b - x)) / (span * (b - c))
    return x >= c ? 1 : 0
  }

  const kStart = chipPriceToBin(a)
  const kEnd = chipPriceToBin(b)
  const raw = new Map<number, number>()
  let total = 0
  for (let k = kStart; k <= kEnd; k += 1) {
    const lo = chipBinLowerPrice(k)
    const hi = chipBinLowerPrice(k + 1)
    const left = lo > a ? lo : a
    const right = hi < b ? hi : b
    if (right <= left) continue
    const w = cdf(right) - cdf(left)
    if (w > 0) {
      raw.set(k, w)
      total += w
    }
  }
  if (raw.size === 0 || !(total > 0) || !Number.isFinite(total)) {
    return new Map([[chipPriceToBin((a + b) / 2), 1]])
  }
  const out = new Map<number, number>()
  for (const [k, w] of raw) out.set(k, w / total)
  return out
}

/** 单次升序扫描同时求 P05 / P15 / P85 / P95（只遍历活跃 bin 有序键列表，不扫全价格域）。 */
function costQuantiles(
  mass: ReadonlyMap<number, number>,
  sortedKeys: readonly number[],
  totalMass: number,
): { p05: number; p15: number; p85: number; p95: number } | undefined {
  if (sortedKeys.length === 0 || !(totalMass > 0)) return undefined
  let cum = 0
  let k05 = -1, k15 = -1, k85 = -1, k95 = -1
  let stage = 0
  for (let i = 0; i < sortedKeys.length && stage < 4; i += 1) {
    const k = sortedKeys[i] as number
    cum += mass.get(k) ?? 0
    while (stage < 4) {
      const target = stage === 0 ? totalMass * 0.05 : stage === 1 ? totalMass * 0.15 : stage === 2 ? totalMass * 0.85 : totalMass * 0.95
      if (cum < target) break
      if (stage === 0) k05 = k
      else if (stage === 1) k15 = k
      else if (stage === 2) k85 = k
      else k95 = k
      stage += 1
    }
  }
  const lastK = sortedKeys[sortedKeys.length - 1] as number
  if (k05 < 0) k05 = lastK
  if (k15 < 0) k15 = lastK
  if (k85 < 0) k85 = lastK
  if (k95 < 0) k95 = lastK
  return { p05: chipBinMidPrice(k05), p15: chipBinMidPrice(k15), p85: chipBinMidPrice(k85), p95: chipBinMidPrice(k95) }
}

function pointFromQuantiles(
  date: number,
  q: { p05: number; p15: number; p85: number; p95: number },
): ChipConcentrationPoint | undefined {
  const conc90 = ((q.p95 - q.p05) / (q.p95 + q.p05)) * 100
  const conc70 = ((q.p85 - q.p15) / (q.p85 + q.p15)) * 100
  if (!Number.isFinite(conc90) || !Number.isFinite(conc70)) return undefined
  if (conc90 < 0 || conc70 < 0 || conc90 >= 100 || conc70 >= 100) return undefined
  return { date, conc90, conc70 }
}

function resolveWarmup(option: number | undefined, fallback: number): number {
  return option !== undefined && Number.isFinite(option) && option >= 0 ? Math.floor(option) : fallback
}

/**
 * 个股模式纯引擎：自输入首根起按流通换手率递推 w_t(j) = w_{t-1}(j)(1-τ_t) + τ_t·D_t(j)。
 * - τ_t = clamp(turnoverRate_t / 100, 0, 1)；首日以 D_0 初始化全量筹码（Σw = 1）。
 * - 停牌零换手（volumeShares = 0 且换手缺失，或换手为 0）：分布不变。
 * - 有成交但换手率缺失（volumeShares > 0 且换手非有效非负数）：视为数据缺口，当日不出点、不当作 0。
 * - 前 warmupDays（默认 20）个交易日预热不出点；points 按交易日升序、仅含有有效产出的交易日。
 */
export function computeStockChipConcentration(
  bars: readonly ChipStockDayInput[],
  options: ChipEngineOptions = {},
): ChipConcentrationPoint[] {
  const warmup = resolveWarmup(options.warmupDays, STOCK_CHIP_WARMUP_DAYS)
  const mass = new Map<number, number>()
  const sortedKeys: number[] = []
  let initialized = false
  let processedDays = 0
  const points: ChipConcentrationPoint[] = []

  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i] as ChipStockDayInput
    if (!Number.isFinite(bar.date)) continue
    let tau: number
    const hasTurnover = typeof bar.turnoverRate === 'number' && Number.isFinite(bar.turnoverRate) && bar.turnoverRate >= 0
    if (hasTurnover) {
      tau = Math.min(1, (bar.turnoverRate as number) / 100)
    } else if (bar.volumeShares === 0) {
      tau = 0
    } else {
      // 有成交但换手率缺失：数据缺口，不更新分布、不出点。
      continue
    }

    if (!initialized) {
      const tri = buildDailyTriangle(bar)
      if (tri === undefined) continue
      for (const [k, w] of tri) {
        mass.set(k, w)
        sortedKeys.push(k)
      }
      sortedKeys.sort((x, y) => x - y)
      initialized = true
    } else if (tau > 0) {
      const tri = buildDailyTriangle(bar)
      if (tri === undefined) continue
      scaleMass(mass, sortedKeys, 1 - tau)
      for (const [k, w] of tri) addMass(mass, sortedKeys, k, tau * w)
    }

    normalizeMass(mass, sortedKeys, 1)
    if (options.onMass !== undefined) {
      options.onMass({ index: i, date: bar.date, totalMass: sumMass(mass, sortedKeys), expectedMass: 1 })
    }
    processedDays += 1
    if (processedDays <= warmup) continue
    const q = costQuantiles(mass, sortedKeys, 1)
    if (q === undefined) continue
    const point = pointFromQuantiles(bar.date, q)
    if (point !== undefined) points.push(point)
  }
  return points
}

/**
 * ETF 模式纯引擎：以份额绝对量 M_t(j)（份）递推，每日总质量恒等于当日交易所份额 S_t。
 * 1. 二级换手 τ_t = min(1, V_t / S_{t-1})（分母取昨日份额，停牌 V_t=0 时 τ=0 延续）：
 *    旧筹码乘 (1-τ_t)，转移质量 τ_t·S_{t-1} 按 D_t(j) 撒入。
 * 2. 一级净申赎 ΔS_t = S_t - S_{t-1}：净申购把 ΔS_t 投入当日 navQ 所在格（不 clamp 到二级
 *    价格区间；净值缺失/非正视为数据缺口）；净赎回对现有所有格按 S_t/S_{t-1} 等比例注销。
 * 首日以 S_0·D_0 初始化；前 warmupDays（默认 60）个交易日预热不出点。
 */
export function computeEtfChipConcentration(
  bars: readonly ChipEtfDayInput[],
  options: ChipEngineOptions = {},
): ChipConcentrationPoint[] {
  const warmup = resolveWarmup(options.warmupDays, ETF_CHIP_WARMUP_DAYS)
  const mass = new Map<number, number>()
  const sortedKeys: number[] = []
  let initialized = false
  let prevShares = 0
  let processedDays = 0
  const points: ChipConcentrationPoint[] = []

  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i] as ChipEtfDayInput
    if (!Number.isFinite(bar.date)) continue
    const s = bar.shares
    if (typeof s !== 'number' || !Number.isFinite(s) || s <= 0) continue

    if (!initialized) {
      const tri = buildDailyTriangle(bar)
      if (tri === undefined) continue
      for (const [k, w] of tri) {
        mass.set(k, s * w)
        sortedKeys.push(k)
      }
      sortedKeys.sort((x, y) => x - y)
      prevShares = s
      initialized = true
    } else {
      const tau = typeof bar.volumeShares === 'number' && Number.isFinite(bar.volumeShares) && bar.volumeShares > 0
        ? Math.min(1, bar.volumeShares / prevShares)
        : 0
      const tri = tau > 0 ? buildDailyTriangle(bar) : undefined
      if (tau > 0 && tri === undefined) continue

      const deltaS = s - prevShares
      let navBin = -1
      if (deltaS > 0) {
        const f = Number.isFinite(bar.closeQ) && bar.closeQ > 0 && Number.isFinite(bar.closeRaw) && bar.closeRaw > 0
          ? bar.closeQ / bar.closeRaw : Number.NaN
        const navRaw = bar.navRaw
        const navQ = typeof navRaw === 'number' && Number.isFinite(navRaw) && navRaw > 0 && Number.isFinite(f)
          ? navRaw * f : Number.NaN
        if (!Number.isFinite(navQ) || navQ <= 0) continue
        navBin = chipPriceToBin(navQ)
      }

      if (tau > 0 && tri !== undefined) {
        scaleMass(mass, sortedKeys, 1 - tau)
        for (const [k, w] of tri) addMass(mass, sortedKeys, k, tau * prevShares * w)
      }
      if (deltaS > 0) {
        addMass(mass, sortedKeys, navBin, deltaS)
      } else if (deltaS < 0) {
        scaleMass(mass, sortedKeys, s / prevShares)
      }
      prevShares = s
    }

    normalizeMass(mass, sortedKeys, s)
    if (options.onMass !== undefined) {
      options.onMass({ index: i, date: bar.date, totalMass: sumMass(mass, sortedKeys), expectedMass: s })
    }
    processedDays += 1
    if (processedDays <= warmup) continue
    const q = costQuantiles(mass, sortedKeys, s)
    if (q === undefined) continue
    const point = pointFromQuantiles(bar.date, q)
    if (point !== undefined) points.push(point)
  }
  return points
}

/**
 * 参数 smooth 的日频 SMA 后处理：对升序日频点序列做 period 日简单移动平均，
 * 前 period - 1 天不产点（预热段留空），smooth = 1 时原值逐 bit 透传。非有限均值不产点。
 */
export function smoothChipPoints(points: readonly AuxPoint[], period: number): AuxPoint[] {
  const p = Number.isFinite(period) && period >= 1 ? Math.max(1, Math.round(period)) : 1
  const out: AuxPoint[] = []
  let sum = 0
  for (let i = 0; i < points.length; i += 1) {
    const point = points[i]
    if (point === undefined) continue
    sum += point.value
    if (i >= p) {
      const removed = points[i - p]
      if (removed !== undefined) sum -= removed.value
    }
    if (i >= p - 1) {
      const mean = sum / p
      if (Number.isFinite(mean)) out.push({ date: point.date, value: mean })
    }
  }
  return out
}

const CHIP_ALIGN_DAY_MS = 86_400_000

/** 还原 K 线所属交易日/周期末交易日的 UTC 00:00（兼容 UTC 零点 openTime 与 UTC+8 零点即前一日 16:00Z 的 openTime）。 */
function chipBarTradingEndDay(bar: Kline): number {
  return Math.floor((bar.openTime + 8 * 3_600_000) / CHIP_ALIGN_DAY_MS) * CHIP_ALIGN_DAY_MS
}

function chipBarIsDaily(bar: Kline): boolean {
  const closeTime = typeof bar.closeTime === 'number' && Number.isFinite(bar.closeTime)
    ? bar.closeTime : bar.openTime + CHIP_ALIGN_DAY_MS - 1
  return closeTime - bar.openTime < 2 * CHIP_ALIGN_DAY_MS
}

/** 升序序列中取满足 loExclusive < p.date <= hi 的最后一条值（k=0 时 loExclusive=-Infinity 只用过去数据）。 */
function chipLastValueInRange(sorted: readonly AuxPoint[], loExclusive: number, hi: number): number | undefined {
  let low = 0
  let high = sorted.length - 1
  let hit = -1
  while (low <= high) {
    const mid = (low + high) >> 1
    const p = sorted[mid]
    if (p === undefined) break
    if (p.date <= hi) {
      hit = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  if (hit < 0) return undefined
  const point = sorted[hit]
  return point !== undefined && point.date > loExclusive ? point.value : undefined
}

/**
 * 筹码集中度专用因果对齐（只供 chip-concentration 使用；存量指标继续走原 alignAuxToBarCoverage）：
 * - 交易日由 (openTime + 8h) 的 UTC 日还原，日线 span < 2 天严格当日匹配（当日缺点 undefined，绝不沿用昨日）；
 * - 周/月线取「上一根已按交易日升序排列的 K 线交易日 < p.date <= 本根周期末交易日」内最后一条已知点，
 *   图表窗口首根只要求 p.date <= hi（只用过去数据、无前向越过周期末、不取上一周期陈旧点）；
 * - 按 tradingEndDay 升序遍历但写回原下标，values.length 严格等于 bars.length 且与 bars 原顺序对齐。
 */
export function alignChipPointsToBars(
  bars: readonly Kline[],
  points: readonly AuxPoint[],
): Array<number | undefined> {
  const byDay = new Map<number, number>()
  const finitePoints: AuxPoint[] = []
  for (const p of points) {
    if (!Number.isFinite(p.date) || !Number.isFinite(p.value)) continue
    byDay.set(p.date, p.value)
    finitePoints.push(p)
  }
  finitePoints.sort((a, b) => a.date - b.date)

  const out = new Array<number | undefined>(bars.length).fill(undefined)
  const order = bars.map((_, i) => i).sort((a, b) => {
    const da = chipBarTradingEndDay(bars[a] as Kline)
    const db = chipBarTradingEndDay(bars[b] as Kline)
    return da !== db ? da - db : a - b
  })
  for (let k = 0; k < order.length; k += 1) {
    const i = order[k] as number
    const bar = bars[i] as Kline
    if (chipBarIsDaily(bar)) {
      out[i] = byDay.get(chipBarTradingEndDay(bar))
    } else {
      const hi = chipBarTradingEndDay(bar)
      const prevBar = k > 0 ? bars[order[k - 1] as number] : undefined
      const loExclusive = prevBar !== undefined ? chipBarTradingEndDay(prevBar) : Number.NEGATIVE_INFINITY
      out[i] = chipLastValueInRange(finitePoints, loExclusive, hi)
    }
  }
  return out
}
