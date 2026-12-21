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

export const floatChipConcentrationIndicatorDefinition: IndicatorDefinition = {
  id: 'float-chip-concentration',
  pane: 'sub',
  title: '流通市值筹码集中度',
  params: [
    { key: 'window', label: '长窗口(K根)', default: DEFAULT_FLOAT_CHIP_WINDOW, min: MIN_FLOAT_CHIP_WINDOW, max: MAX_FLOAT_CHIP_WINDOW },
    { key: 'shortWindow', label: '短窗口(K根)', default: DEFAULT_FLOAT_CHIP_SHORT_WINDOW, min: MIN_FLOAT_CHIP_SHORT_WINDOW, max: MAX_FLOAT_CHIP_WINDOW },
    { key: 'smooth', label: '平滑周期', default: DEFAULT_FLOAT_CHIP_SMOOTH, min: 1, max: MAX_FLOAT_CHIP_SMOOTH },
  ],
  markets: ['cn'],
  defaultApplyScope: { cn: { enabled: true, intervals: ['1d', '1w', '1M'] } },
  description: '日频流通市值口径的筹码集中与边际趋势（每个交易日随当日数据更新）：先算每日净买入占当日流通市值的百分比，再分别做长窗口与短窗口滚动累加（默认长窗口 20、短窗口 5，单位对应当前级别 K 线根数：日 K 为交易日、周/月 K 为周或月根数；平滑周期默认 1 即不平滑）。共六条输出：长窗口主力与超大单两条粗实线（图例键如 主力20 / 超大20，数字随参数变），短窗口主力与超大单两条同色虚线（主短5 / 超短5），以及两个差值实线——主力diff（短窗口主力减长窗口主力）与超大diff（短窗口超大单减长窗口超大单，紫/青色细实线），diff 在任意非空点精确等于图上短窗口线减去长窗口线。'
    + '判读：窗口净吸筹为正且越大表示该窗口净买入吸收的流通市值占比越高（集中），为负表示净卖出派发（分散），0 轴为集中与派发分界；diff 围绕 0 轴衡量边际变化——diff 由负转正且向上表示近期边际吸筹强于近 20 日趋势水平（加速集中或拐点回补），diff 跌破 0 轴表示近期边际撤出弱于长窗口（趋势余温尚在但边际转弱）。不设买卖点阈值，参数修改即时生效无需重拉数据。'
    + '与股票软件传统筹码分布模型的区别：不做全流通盘等概率换手衰减、不把大股东锁仓底仓当浮筹搬动、不用最高最低价格区间宽度冒充集中度。'
    + '数据口径与边界：主力/超大单净额来自公开分档资金流（按单笔成交金额分档统计，不是账户名册持仓，主力对倒大单可能干扰）；流通市值分母对个股取当日不复权收盘价乘当期 F10 精确 A 股流通股本，对场内 ETF 用当日成交量按换手率折算的当日份额（ETF 资金流含一级申赎套利影响）。'
    + '支持沪深 A 股个股与场内 ETF；窗口预热不足日与缺数据日留空；日 K 精确按交易日对齐，周/月 K 取该周期末已知最新交易日值；末点对应今天且处于交易时段时标盘中动态点。',
  aux: [...FLOAT_CHIP_AUX_KEYS],
  compute() {
    return []
  },
  computeAux(bars, params, aux) {
    const main = aux[FLOAT_CHIP_MAIN_AUX_KEY]
    const r0 = aux[FLOAT_CHIP_R0_AUX_KEY]
    if (main === undefined || main.length === 0) return []
    if (r0 === undefined || r0.length === 0) return []
    const window = clampInt(params?.['window'], MIN_FLOAT_CHIP_WINDOW, MAX_FLOAT_CHIP_WINDOW, DEFAULT_FLOAT_CHIP_WINDOW)
    const shortWindow = clampInt(params?.['shortWindow'], MIN_FLOAT_CHIP_SHORT_WINDOW, MAX_FLOAT_CHIP_WINDOW, DEFAULT_FLOAT_CHIP_SHORT_WINDOW)
    const smooth = clampInt(params?.['smooth'], 1, MAX_FLOAT_CHIP_SMOOTH, DEFAULT_FLOAT_CHIP_SMOOTH)
    const mainAligned = alignDailyRatiosToBars(bars, main)
    const r0Aligned = alignDailyRatiosToBars(bars, r0)
    const mainLong = smoothAverage(rollingWindowSum(mainAligned, window), smooth)
    const r0Long = smoothAverage(rollingWindowSum(r0Aligned, window), smooth)
    const mainShort = smoothAverage(rollingWindowSum(mainAligned, shortWindow), smooth)
    const r0Short = smoothAverage(rollingWindowSum(r0Aligned, shortWindow), smooth)
    return [
      { key: '主力' + String(window), kind: 'line', color: '#3b82f6', lineWidth: 2, lineStyle: 'solid', precision: 2, values: mainLong },
      { key: '超大' + String(window), kind: 'line', color: '#e6a23c', lineWidth: 2, lineStyle: 'solid', precision: 2, values: r0Long },
      { key: '主短' + String(shortWindow), kind: 'line', color: '#3b82f6', lineWidth: 1, lineStyle: 'dashed', precision: 2, values: mainShort },
      { key: '超短' + String(shortWindow), kind: 'line', color: '#e6a23c', lineWidth: 1, lineStyle: 'dashed', precision: 2, values: r0Short },
      { key: '主力diff', kind: 'line', color: '#8b5cf6', lineWidth: 1, lineStyle: 'solid', precision: 2, values: subtractSeries(mainShort, mainLong) },
      { key: '超大diff', kind: 'line', color: '#06b6d4', lineWidth: 1, lineStyle: 'solid', precision: 2, values: subtractSeries(r0Short, r0Long) },
    ]
  },
}
