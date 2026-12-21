import type { FloatChipConcentrationPoint } from '@dshtrading/api'
import type { AuxPoint } from './aux-series.ts'
import type { IndicatorDefinition } from './types.ts'

/** 「流通市值筹码集中度」（日频净吸筹口径）消费的两条外部日频序列键（冻结字面量）。 */
export const FLOAT_CHIP_MAIN_AUX_KEY = 'float-chip-main-pct'
export const FLOAT_CHIP_R0_AUX_KEY = 'float-chip-r0-pct'
export const FLOAT_CHIP_AUX_KEYS = [FLOAT_CHIP_MAIN_AUX_KEY, FLOAT_CHIP_R0_AUX_KEY] as const

export const DEFAULT_FLOAT_CHIP_WINDOW = 20
export const MIN_FLOAT_CHIP_WINDOW = 5
export const MAX_FLOAT_CHIP_WINDOW = 120
export const DEFAULT_FLOAT_CHIP_SHORT_WINDOW = 5
export const MIN_FLOAT_CHIP_SHORT_WINDOW = 1
export const DEFAULT_FLOAT_CHIP_SMOOTH = 1
export const MAX_FLOAT_CHIP_SMOOTH = 20

export interface DailyFlowInput {
  readonly date: string
  readonly mainNet: number
  readonly r0Net: number
}

export interface DailyFloatBarInput {
  readonly date: string
  readonly closeRaw: number
  readonly sharesFloat: number
}

const DAY_MS = 86_400_000
const SHANGHAI_OFFSET_MS = 8 * 3_600_000

function dayMsOf(isoDay: string): number | undefined {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(isoDay)) return undefined
  const ms = Date.parse(isoDay + 'T00:00:00Z')
  if (!Number.isFinite(ms)) return undefined
  return new Date(ms).toISOString().slice(0, 10) === isoDay ? ms : undefined
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

/**
 * 把每日资金净流入金额换算成「当日净买入占当日流通市值百分比」（单位 %）。
 * 净流入可正可负可为 0（真值 0 保留；缺数据不产点）；流通市值 = 当日不复权收盘价 × 当日流通股本。
 * 返回按交易日严格升序的日频基础序列，窗口累计与平滑由 computeAux 按 params 实时计算。
 */
export function computeFloatChipDailyRatios(input: {
  readonly flows: readonly DailyFlowInput[]
  readonly bars: readonly DailyFloatBarInput[]
}): FloatChipConcentrationPoint[] {
  const flowMap = new Map<string, DailyFlowInput>()
  for (const row of input.flows) {
    if (dayMsOf(row.date) === undefined) continue
    if (!Number.isFinite(row.mainNet) || !Number.isFinite(row.r0Net)) continue
    flowMap.set(row.date, row)
  }
  const barMap = new Map<string, DailyFloatBarInput>()
  for (const row of input.bars) {
    if (dayMsOf(row.date) === undefined) continue
    if (!Number.isFinite(row.closeRaw) || !(row.closeRaw > 0)) continue
    if (!Number.isFinite(row.sharesFloat) || !(row.sharesFloat > 0)) continue
    barMap.set(row.date, row)
  }
  const dates = [...barMap.keys()].sort()
  const out: FloatChipConcentrationPoint[] = []
  for (const date of dates) {
    const bar = barMap.get(date)
    const flow = flowMap.get(date)
    if (bar === undefined || flow === undefined) continue
    const marketCap = bar.closeRaw * bar.sharesFloat
    if (!Number.isFinite(marketCap) || !(marketCap > 0)) continue
    const mainFloatPct = (flow.mainNet / marketCap) * 100
    const r0FloatPct = (flow.r0Net / marketCap) * 100
    if (!Number.isFinite(mainFloatPct) || !Number.isFinite(r0FloatPct)) continue
    const ms = dayMsOf(date)
    if (ms !== undefined) out.push({ date: ms, mainFloatPct, r0FloatPct })
  }
  return out
}

/**
 * 把日频基础比例序列对齐到 K 线：
 * - 日 K（周期跨度 < 2 天）：严格按上海交易日 barDay 精确匹配，当日无点返回 undefined（不填昨日值）；
 * - 周/月 K：取该 K 线周期末交易日当天或之前最后一个有数据的交易日值（不偷看下周期数据）。
 * 周/月 K 依赖本仓 cn 连接器「openTime = 周期末交易日」契约（closeTime 为 openTime + 固定周期时长 - 1 的合成值，不用于还原交易日）。
 */
export function alignDailyRatiosToBars(
  bars: readonly { openTime: number; closeTime?: number }[],
  points: readonly AuxPoint[],
): Array<number | undefined> {
  const sorted = points
    .filter(p => Number.isFinite(p.date) && Number.isFinite(p.value))
    .slice()
    .sort((a, b) => a.date - b.date)
  const exact = new Map<number, number>()
  for (const p of sorted) exact.set(p.date, p.value)
  const out = new Array<number | undefined>(bars.length)
  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i]
    if (bar === undefined || !Number.isFinite(bar.openTime)) { out[i] = undefined; continue }
    const barDay = Math.floor((bar.openTime + SHANGHAI_OFFSET_MS) / DAY_MS) * DAY_MS
    const span = typeof bar.closeTime === 'number' && Number.isFinite(bar.closeTime)
      ? bar.closeTime - bar.openTime + 1
      : DAY_MS
    if (span < 2 * DAY_MS) {
      out[i] = exact.get(barDay)
      continue
    }
    let low = 0
    let high = sorted.length - 1
    let hit = -1
    while (low <= high) {
      const mid = (low + high) >> 1
      const p = sorted[mid]
      if (p === undefined) break
      if (p.date <= barDay) { hit = mid; low = mid + 1 } else { high = mid - 1 }
    }
    const hitPoint = hit < 0 ? undefined : sorted[hit]
    out[i] = hitPoint !== undefined ? hitPoint.value : undefined
  }
  return out
}

/** 逐根求 a - b：任一根为 undefined 或非有限值时不产点（图上差值恒等于短窗口线减长窗口线）。 */
export function subtractSeries(a: readonly (number | undefined)[], b: readonly (number | undefined)[]): Array<number | undefined> {
  const n = Math.max(a.length, b.length)
  const out = new Array<number | undefined>(n).fill(undefined)
  for (let i = 0; i < n; i += 1) {
    const x = a[i]
    const y = b[i]
    if (x !== undefined && y !== undefined && Number.isFinite(x) && Number.isFinite(y)) out[i] = x - y
  }
  return out
}

/** 严格 N 日滚动求和：窗口内含 undefined 或任何非有限值则不产点（不跨洞硬凑）。 */
export function rollingWindowSum(values: readonly (number | undefined)[], window: number): Array<number | undefined> {
  const w = Math.max(1, Number.isFinite(window) ? Math.round(window) : 1)
  const out = new Array<number | undefined>(values.length).fill(undefined)
  for (let i = w - 1; i < values.length; i += 1) {
    let sum = 0
    let ok = true
    for (let j = i - w + 1; j <= i; j += 1) {
      const v = values[j]
      if (v === undefined || !Number.isFinite(v)) { ok = false; break }
      sum += v
    }
    if (ok) out[i] = sum
  }
  return out
}

/** 因果移动平均：窗口内全是有限数值才产均值，遇 undefined 自然不产点。 */
export function smoothAverage(values: readonly (number | undefined)[], smooth: number): Array<number | undefined> {
  const s = Math.max(1, Number.isFinite(smooth) ? Math.round(smooth) : 1)
  if (s <= 1) return values.map(v => (v !== undefined && Number.isFinite(v) ? v : undefined))
  const out = new Array<number | undefined>(values.length).fill(undefined)
  for (let i = s - 1; i < values.length; i += 1) {
    let sum = 0
    let ok = true
    for (let j = i - s + 1; j <= i; j += 1) {
      const v = values[j]
      if (v === undefined || !Number.isFinite(v)) { ok = false; break }
      sum += v
    }
    if (ok) out[i] = sum / s
  }
  return out
}

/** 严格 N 根滚动均值（日均净吸筹强度）：消除滚动求和的尺度不一致与单日大单向跳崖。 */
export function rollingWindowMean(values: readonly (number | undefined)[], window: number): Array<number | undefined> {
  const w = Math.max(1, Number.isFinite(window) ? Math.round(window) : 1)
  return rollingWindowSum(values, w).map(v => (v !== undefined ? v / w : undefined))
}

interface ResolvedFloatChipParams {
  window: number
  shortWindow: number
  smooth: number
}

interface FloatChipFourMeans {
  mainLong: Array<number | undefined>
  r0Long: Array<number | undefined>
  mainShort: Array<number | undefined>
  r0Short: Array<number | undefined>
}

const FLOAT_CHIP_PARAM_SPECS = [
  { key: 'window', label: '长窗口(K根)', default: DEFAULT_FLOAT_CHIP_WINDOW, min: MIN_FLOAT_CHIP_WINDOW, max: MAX_FLOAT_CHIP_WINDOW },
  { key: 'shortWindow', label: '短窗口(K根)', default: DEFAULT_FLOAT_CHIP_SHORT_WINDOW, min: MIN_FLOAT_CHIP_SHORT_WINDOW, max: MAX_FLOAT_CHIP_WINDOW },
  { key: 'smooth', label: '平滑周期', default: DEFAULT_FLOAT_CHIP_SMOOTH, min: 1, max: MAX_FLOAT_CHIP_SMOOTH },
]

function resolveFloatChipParams(params: Record<string, number>): ResolvedFloatChipParams {
  return {
    window: clampInt(params?.['window'], MIN_FLOAT_CHIP_WINDOW, MAX_FLOAT_CHIP_WINDOW, DEFAULT_FLOAT_CHIP_WINDOW),
    shortWindow: clampInt(params?.['shortWindow'], MIN_FLOAT_CHIP_SHORT_WINDOW, MAX_FLOAT_CHIP_WINDOW, DEFAULT_FLOAT_CHIP_SHORT_WINDOW),
    smooth: clampInt(params?.['smooth'], 1, MAX_FLOAT_CHIP_SMOOTH, DEFAULT_FLOAT_CHIP_SMOOTH),
  }
}

/** 两预置共用：把两条日频 aux 对齐到 bars 并分别求长/短窗口日均均值（+ smooth 因果平滑）。 */
function computeFourDailyMeans(bars: Parameters<NonNullable<IndicatorDefinition['computeAux']>>[0], params: Record<string, number>, aux: Parameters<NonNullable<IndicatorDefinition['computeAux']>>[2]): FloatChipFourMeans | null {
  const main = aux[FLOAT_CHIP_MAIN_AUX_KEY]
  const r0 = aux[FLOAT_CHIP_R0_AUX_KEY]
  if (main === undefined || main.length === 0 || r0 === undefined || r0.length === 0) return null
  const p = resolveFloatChipParams(params)
  const mainAligned = alignDailyRatiosToBars(bars, main)
  const r0Aligned = alignDailyRatiosToBars(bars, r0)
  return {
    mainLong: smoothAverage(rollingWindowMean(mainAligned, p.window), p.smooth),
    r0Long: smoothAverage(rollingWindowMean(r0Aligned, p.window), p.smooth),
    mainShort: smoothAverage(rollingWindowMean(mainAligned, p.shortWindow), p.smooth),
    r0Short: smoothAverage(rollingWindowMean(r0Aligned, p.shortWindow), p.smooth),
  }
}

/**
 * 上方趋势副图：只画 4 条日均净吸筹滚动均值线（长窗口实线、短窗口同色虚线），不含 diff。
 * 用均值而非求和：不同窗口尺度可比，且消除大单日进出窗口造成的方波跳崖。
 */
export const floatChipConcentrationIndicatorDefinition: IndicatorDefinition = {
  id: 'float-chip-concentration',
  pane: 'sub',
  title: '流通市值筹码集中度',
  params: FLOAT_CHIP_PARAM_SPECS,
  markets: ['cn'],
  defaultApplyScope: { cn: { enabled: true, intervals: ['1d', '1w', '1M'] } },
  description: '日频流通市值口径的筹码净吸筹趋势均线（每个交易日随当日数据更新）：把每日主力档与超大单档净流入金额除以当日流通市值（%）得到日频比例，再分别计算长窗口（默认20）与短窗口（默认5）的滚动日均值（单位：%/日，即平均每天净流入占流通市值百分比），可选按平滑周期再做移动平均。本副图只画四条平滑趋势均线：主力20与超大20（蓝/橙粗实线）及主短5与超短5（蓝/橙同色虚线），数值保留3位小数。用法类似均线：看 5 日虚线上穿（金叉）或下穿（死叉）20 日实线、实线是否稳在 0 轴上方（长期净吸筹）或下方（长期净派发）。配套的「5日均值 − 20日均值」差值曲线在独立预置「净吸筹diff」副图中展示，避免多线交叉干扰（两个预置共用同一批数据请求，可同时挂载）。周/月 K 上窗口单位为当前级别 K 线根数。'
    + '口径边界：主力资金来自公开分档资金流（按单笔成交额分档，非账户名册，对倒大单有干扰），分母为当日真实流通市值（个股不复权收盘价乘当期 F10 A股流通股本；ETF 按成交量与换手率折算份额且含申赎套利影响）。不做全流通盘等概率换手衰减或价格区间宽度假设；支持沪深 A 股个股与场内 ETF，指数/LOF/非法标的给终态不适用提示。'
    + '缺失与预热：各条线按自身窗口预热，含缺口窗口留空不硬凑；参数修改在本地即时重算，无需重拉数据；盘中末点属于今天时按交易时段标盘中动态点。',
  aux: [...FLOAT_CHIP_AUX_KEYS],
  compute() {
    return []
  },
  computeAux(bars, params, aux) {
    const m = computeFourDailyMeans(bars, params, aux)
    if (m === null) return []
    const w = resolveFloatChipParams(params).window
    const sw = resolveFloatChipParams(params).shortWindow
    return [
      { key: '主力' + String(w), kind: 'line', color: '#3b82f6', lineWidth: 2, lineStyle: 'solid', precision: 3, values: m.mainLong },
      { key: '超大' + String(w), kind: 'line', color: '#e6a23c', lineWidth: 2, lineStyle: 'solid', precision: 3, values: m.r0Long },
      { key: '主短' + String(sw), kind: 'line', color: '#3b82f6', lineWidth: 1, lineStyle: 'dashed', precision: 3, values: m.mainShort },
      { key: '超短' + String(sw), kind: 'line', color: '#e6a23c', lineWidth: 1, lineStyle: 'dashed', precision: 3, values: m.r0Short },
    ]
  },
}

/**
 * 独立边际差值副图：只画 主力diff 与 超大diff 两条线（短窗口日均值 − 长窗口日均值）。
 * 与集中度副图同色语义（蓝=主力档、橙=超大单档），共用 aux 键，前端自动去重只发一次请求。
 */
export const floatChipDiffIndicatorDefinition: IndicatorDefinition = {
  id: 'float-chip-diff',
  pane: 'sub',
  title: '净吸筹diff',
  params: FLOAT_CHIP_PARAM_SPECS,
  markets: ['cn'],
  defaultApplyScope: { cn: { enabled: true, intervals: ['1d', '1w', '1M'] } },
  description: '「流通市值筹码集中度」的配套边际差值副图（独立副图展示，只画两条线避免与趋势均线交叉）：主力diff = 短窗口主力日均净吸筹强度 − 长窗口主力日均净吸筹强度（蓝线，默认 5 日均值 − 20 日均值）；超大diff = 短窗口超大单日均强度 − 长窗口超大单日均强度（橙线）。单位 %/日（两个同量纲日均值相减），图上任意非空点严格等于上方集中度副图短窗口线减去长窗口线。颜色与上方副图统一：蓝=主力档、橙=超大单档；参数 window（默认20）、shortWindow（默认5）、smooth（默认1）与上方同名同默认。判读：diff 在 0 轴上方表示近期每日平均吸筹强度高于长期均值（边际加速/拐点回补），在 0 轴下方表示近期强度弱于长期均值（边际衰竭/派发），两线同在 0 上为大小资金共振、一上一下为分歧。注意 diff 是边际强弱差而非净买卖方向本身（长期均值高而短期略低时 diff 为负但长期线仍可在 0 上），结合上方窗口均线位置一起读。'
    + '数据口径与集中度副图完全一致（共享一次桥接口数据与请求级 memo）；窗口含洞不产点；未取到数据或标的非白名单时按对应空态文案展示；支持 1d/1w/1M。',
  aux: [...FLOAT_CHIP_AUX_KEYS],
  compute() {
    return []
  },
  computeAux(bars, params, aux) {
    const m = computeFourDailyMeans(bars, params, aux)
    if (m === null) return []
    return [
      { key: '主力diff', kind: 'line', color: '#3b82f6', lineWidth: 2, lineStyle: 'solid', precision: 3, values: subtractSeries(m.mainShort, m.mainLong) },
      { key: '超大diff', kind: 'line', color: '#e6a23c', lineWidth: 2, lineStyle: 'solid', precision: 3, values: subtractSeries(m.r0Short, m.r0Long) },
    ]
  },
}

