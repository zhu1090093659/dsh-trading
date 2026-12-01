/**
 * DV-ZScore 动态波动率感知自动化分批建仓策略（主图预置指标核心模块，纯函数、浏览器安全，支持多空双向）。
 *
 * 将「时间维度动态窗口 VWAP 均价锚（考夫曼 ER）+ 正态 Z-Score 偏离分级加码 +
 * HV/NATR 双因子情绪指数 VSI 动态阈值 + 硬性风控串联拦截」实现为无未来函数的因果引擎：
 * 1. 默认不激活（由用户按需启用，并可按标的独立切换做多/做空方向与配置金额、周期、起始日）；
 * 2. 做多在主图渲染均价锚、低吸线、深跌线、建仓均价与下沿向上买点标记；做空镜像渲染均价锚、高空线、极涨线、做空均价与上沿向下空点标记；
 * 3. 非价格量纲读数（Z / VSI / 已投%）通过 `readoutOnly: true` 仅呈现在主图顶部读数栏与工具面，不压缩蜡烛价格刻度。
 */
import type { IndicatorComputeContext, IndicatorDefinition, IndicatorMarker, IndicatorOutput, Kline } from './types.ts'

export const DV_ZSCORE_ID = 'dv-zscore'

/** 规范第 7 节全局默认参数（单一事实来源，算法与 schema 共用）。 */
export const DV_ZSCORE_DEFAULTS = {
  erWindow: 20,
  nMin: 10,
  nMax: 60,
  hvShort: 20,
  hvLong: 120,
  atrPeriod: 14,
  vsiWHv: 0.5,
  vsiWAtr: 0.5,
  thetaBase: 1.0,
  thetaGamma: 0.8,
  thetaMin: 0.75,
  thetaMax: 2.25,
  baseUnitsK: 20,
  defaultBaseUnits: 0,
  cycleUnitsDivisor: 6,
  autoUnitsMin: 4,
  autoUnitsMax: 30,
  stepDeltaZ: 0.5,
  maxSinglePct: 0.15,
  maxSingleFlexCapPct: 0.5,
  cooldownNormal: 2,
  cooldownHot: 3,
  minStepAtr: 0.5,
  avgCostStepAtr: 1.0,
  gapBreakerAtr: 3.0,
  panicVsi: 2.0,
  panicRatr: 2.2,
  panicClosePos: 0.3,
  sigmaFloorRatio: 0.005,
  warmupPad: 5,
  contAlpha: 0.55,
  contBeta: 1.2,
  contMaxMult: 3.0,
  defaultBudget: 100_000,
  defaultCycle: 120,
  defaultStartDay: 0,
  defaultContinuous: 0,
  defaultSide: 0,
  defaultTriggerMode: 1,
  formingLimitBoardPct: 0.048,
  EPS: 1e-12,
} as const

/** 冷启动最小有效交易日样本数：max(N_max, L_vol_long) + 5 = 125。 */
export const DV_ZSCORE_WARMUP_BARS = Math.max(DV_ZSCORE_DEFAULTS.nMax, DV_ZSCORE_DEFAULTS.hvLong) + DV_ZSCORE_DEFAULTS.warmupPad

export type DvZScoreSide = 'long' | 'short'

export type DvZScoreTriggerMode = 'close' | 'intraday'

export type DvZScoreFillBasis = 'intraday' | 'close' | 'panic-close'

export type DvZScoreStatus = 'WARMUP' | 'ACTIVE' | 'ACCUMULATION_COMPLETE'

export type DvZScoreRegime = '冰点低波' | '常态震荡' | '情绪过热' | '极端恐慌'

/** 市场最小交易单位规则（股票按整手/整股取整；非股票或无上下文保留连续小数）。 */
export interface DvZScoreLotRule {
  /** 最小起投股数（0 = 连续小数，不受整股/整手限制）。 */
  minOrderQty: number
  /** 超过起投股数后的递增步长（0 = 连续小数；主板 A 股/港股 100，科创板 1，美股 1）。 */
  qtyStep: number
  /** 规则标签（如 "100股/手"、"200股起"、"1股"、"小数"）。 */
  label: string
}

export interface DvZScoreBuyEvent {
  side: DvZScoreSide
  fillBasis: DvZScoreFillBasis
  barIndex: number
  validIndex: number
  date: string
  price: number
  mu: number
  sigma: number
  z: number
  theta: number
  vsi: number
  rHv: number
  rAtr: number
  atr: number
  windowN: number
  regime: DvZScoreRegime
  tier: 1 | 2 | 3 | 4
  multiplier: number
  orderValue: number
  sharesDelta: number
  sharesHeldAfter: number
  totalInvestedAfter: number
  cashRemainingAfter: number
  avgCostAfter: number
  utilizationPctAfter: number
  dcaAvgCostAtBar: number | null
  costAdvBpsAtBar: number | null
  completedAfter: boolean
}

/** 风控拦截计数（做空模式下 `notOversold` 表示未达高空阈值，`limitDown` 表示一字涨停拦截）。 */
export interface DvZScoreRejectCounts {
  notOversold: number
  frozen: number
  limitDown: number
  cooldown: number
  priceStep: number
  panicDecel: number
  insufficientLot: number
}

/** 指标输出轨迹（做空模式下 `buyTriggerLine`/`deepTriggerLine`/`avgCostLine` 对应高空线/极涨线/做空均价）。 */
export interface DvZScoreMetrics {
  mu: Array<number | undefined>
  sigma: Array<number | undefined>
  z: Array<number | undefined>
  rHv: Array<number | undefined>
  rAtr: Array<number | undefined>
  atr: Array<number | undefined>
  vsi: Array<number | undefined>
  theta: Array<number | undefined>
  windowN: Array<number | undefined>
  buyTriggerLine: Array<number | undefined>
  deepTriggerLine: Array<number | undefined>
  avgCostLine: Array<number | undefined>
  investedPctLine: Array<number | undefined>
}

export interface DvZScoreSimulationResult {
  side: DvZScoreSide
  triggerMode: DvZScoreTriggerMode
  status: DvZScoreStatus
  validBarCount: number
  windowStartBarIndex: number | null
  windowEndBarIndex: number | null
  budget: number
  cycle: number
  baseUnits: number
  autoBaseUnits: boolean
  lotRule: DvZScoreLotRule
  continuous: boolean
  totalInvested: number
  cashRemaining: number
  sharesHeld: number
  avgCost: number | null
  utilizationPct: number
  dcaAvgCost: number | null
  costAdvBps: number | null
  modelMaxDrawdownPct: number
  dcaMaxDrawdownPct: number
  events: DvZScoreBuyEvent[]
  rejects: DvZScoreRejectCounts
  metrics: DvZScoreMetrics
  markers: IndicatorMarker[]
}

const REGIME_LABELS: Record<DvZScoreRegime, string> = {
  冰点低波: '冰点窄幅震荡',
  常态震荡: '常态温和震荡',
  情绪过热: '情绪过热剧震',
  极端恐慌: '极端恐慌减速',
}

const TIER_META: Record<1 | 2 | 3 | 4, { title: string; light: string; dark: string }> = {
  1: { title: 'T1 试探建仓', light: '#2563eb', dark: '#60a5fa' },
  2: { title: 'T2 标准低吸', light: '#0d9488', dark: '#2dd4bf' },
  3: { title: 'T3 深度加码', light: '#d97706', dark: '#fbbf24' },
  4: { title: 'T4 极值抄底', light: '#dc2626', dark: '#f87171' },
}

const SHORT_TIER_META: Record<1 | 2 | 3 | 4, { title: string; light: string; dark: string }> = {
  1: { title: 'S1 试探做空', light: '#2563eb', dark: '#60a5fa' },
  2: { title: 'S2 标准逢高空', light: '#7c3aed', dark: '#a78bfa' },
  3: { title: 'S3 深度加空', light: '#d97706', dark: '#fbbf24' },
  4: { title: 'S4 极值沽空', light: '#dc2626', dark: '#f87171' },
}

const TIER_MULTS: Record<1 | 2 | 3 | 4, number> = {
  1: 1.0,
  2: 1.5,
  3: 2.2,
  4: 3.0,
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function resolveIntParam(
  params: Readonly<Record<string, number>>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = params[key]
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return clamp(Math.round(raw), min, max)
}

function utcDayNum(openTime: number): number {
  const d = new Date(openTime)
  if (!Number.isFinite(d.getTime())) return 0
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate()
}

function utcDayIso(openTime: number): string {
  const d = new Date(openTime)
  if (!Number.isFinite(d.getTime())) return '—'
  return d.toISOString().slice(0, 10)
}

/** 紧凑金额标签（用于图上买点箭头文字，兼顾多市场币种中性与紧凑性）。 */
export function formatCompactAmount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}k`
  if (value < 10 && !Number.isInteger(value)) return value.toFixed(1).replace(/\.0$/, '')
  return String(Math.round(value))
}

function formatMoney(value: number): string {
  return value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function finiteOrUndefined(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) ? value : undefined
}

/** 计算给定切片 [start..end] 的样本标准差（n - 1 自由度）。 */
function sampleStdRange(values: readonly number[], start: number, end: number): number {
  const count = end - start + 1
  if (count <= 1) return 0
  let sum = 0
  for (let i = start; i <= end; i += 1) sum += values[i] as number
  const mean = sum / count
  let sq = 0
  for (let i = start; i <= end; i += 1) {
    const delta = (values[i] as number) - mean
    sq += delta * delta
  }
  return Math.sqrt(sq / (count - 1))
}

function regimeOf(vsi: number, rAtr: number): DvZScoreRegime {
  if (vsi > DV_ZSCORE_DEFAULTS.panicVsi || rAtr > DV_ZSCORE_DEFAULTS.panicRatr) return '极端恐慌'
  if (vsi > 1.25) return '情绪过热'
  if (vsi < 0.8) return '冰点低波'
  return '常态震荡'
}

function tierOf(excessZ: number): 1 | 2 | 3 | 4 {
  const step = DV_ZSCORE_DEFAULTS.stepDeltaZ
  if (excessZ < step) return 1
  if (excessZ < step * 2) return 2
  if (excessZ < step * 3) return 3
  return 4
}

function multiplierOf(excessZ: number, tier: 1 | 2 | 3 | 4, continuous: boolean): number {
  if (!continuous) return TIER_MULTS[tier]
  const ratio = Math.max(0, excessZ) / DV_ZSCORE_DEFAULTS.stepDeltaZ
  return Math.min(
    DV_ZSCORE_DEFAULTS.contMaxMult,
    1 + DV_ZSCORE_DEFAULTS.contAlpha * (ratio ** DV_ZSCORE_DEFAULTS.contBeta),
  )
}

function isValidOhlc(bar: Kline | undefined): bar is Kline {
  if (bar === undefined) return false
  return Number.isFinite(bar.open)
    && Number.isFinite(bar.high)
    && Number.isFinite(bar.low)
    && Number.isFinite(bar.close)
    && bar.open > 0
    && bar.close > 0
    && bar.high >= bar.low
}

/**
 * 根据标的所属市场与代码推导最小交易单位（仅用于股票按手/整股约束；
 * 非股票与无上下文调用保持连续小数，兼容加密/期货/纯数学回测）。
 */
export function resolveDvZScoreLotRule(context?: IndicatorComputeContext): DvZScoreLotRule {
  const market = context?.market?.trim().toLowerCase() ?? ''
  const symbol = context?.symbol?.trim().toUpperCase() ?? ''
  if (market === 'cn' || /\.(SH|SZ|BJ)$/.test(symbol)) {
    // 科创板 688xxx 最低 200 股起投、以上按 1 股递增；其余 A 股按 100 股一手递增
    if (/^688\d{3}(?:\.SH)?$/.test(symbol)) {
      return { minOrderQty: 200, qtyStep: 1, label: '200股起' }
    }
    return { minOrderQty: 100, qtyStep: 100, label: '100股/手' }
  }
  if (market === 'hk' || /\.HK$/.test(symbol)) {
    // 港股行情源未下发个股 boardLot，缺省按 100 股一手兜底
    return { minOrderQty: 100, qtyStep: 100, label: '100股/手(默认)' }
  }
  if (market === 'us') {
    return { minOrderQty: 1, qtyStep: 1, label: '1股' }
  }
  return { minOrderQty: 0, qtyStep: 0, label: '小数' }
}

/**
 * 动态计算有效基准份数 K：
 * - requestedBaseUnits > 0：尊重用户手填份数（1..50）
 * - requestedBaseUnits === 0（自动）：结合建仓周期经验份数 K_cycle = clamp(round(cycle / 6), 4, 30)
 *   与起点参考价最小起投可买份数 K_afford = floor(budget / (refPrice * minOrderQty)) 取小，下限 1。
 */
export function resolveDvZScoreBaseUnits(opts: {
  requestedBaseUnits: number
  budget: number
  cycle: number
  refPrice: number | null
  lotRule: DvZScoreLotRule
}): {
  effectiveBaseUnits: number
  autoBaseUnits: boolean
  affordableUnits: number | null
  cycleUnits: number
} {
  const cycleUnits = clamp(
    Math.round(opts.cycle / DV_ZSCORE_DEFAULTS.cycleUnitsDivisor),
    DV_ZSCORE_DEFAULTS.autoUnitsMin,
    DV_ZSCORE_DEFAULTS.autoUnitsMax,
  )
  const minLotCost = opts.lotRule.minOrderQty > 0 && opts.refPrice !== null && Number.isFinite(opts.refPrice) && opts.refPrice > 0
    ? opts.refPrice * opts.lotRule.minOrderQty
    : 0
  const affordableUnits = minLotCost > 0
    ? Math.floor((opts.budget + 1e-9) / minLotCost)
    : null

  if (opts.requestedBaseUnits > 0) {
    return {
      effectiveBaseUnits: clamp(Math.round(opts.requestedBaseUnits), 1, 50),
      autoBaseUnits: false,
      affordableUnits,
      cycleUnits,
    }
  }

  let effectiveBaseUnits: number
  if (affordableUnits === null) {
    effectiveBaseUnits = cycleUnits
  } else if (affordableUnits <= 0) {
    effectiveBaseUnits = 1
  } else {
    effectiveBaseUnits = Math.max(1, Math.min(cycleUnits, affordableUnits))
  }
  return {
    effectiveBaseUnits,
    autoBaseUnits: true,
    affordableUnits,
    cycleUnits,
  }
}

/** 将目标下单金额按市场最小交易单位规则向下取整为合法股数。 */
function floorLotQty(targetValue: number, price: number, rule: DvZScoreLotRule): number {
  if (!Number.isFinite(targetValue) || !Number.isFinite(price) || targetValue <= 0 || price <= 0) return 0
  if (rule.minOrderQty <= 0) return targetValue / price
  const rawWithTol = targetValue / price + 1e-9
  if (rawWithTol < rule.minOrderQty) return 0
  if (rule.qtyStep <= 1) return Math.floor(rawWithTol)
  const extraSteps = Math.floor((rawWithTol - rule.minOrderQty) / rule.qtyStep)
  return rule.minOrderQty + extraSteps * rule.qtyStep
}

function buildMarkerRows(
  event: DvZScoreBuyEvent,
  totalBudget: number,
  effectiveBaseUnits: number,
  autoBaseUnits: boolean,
  lotRule: DvZScoreLotRule,
): Array<{ label: string; value: string }> {
  const isShort = event.side === 'short'
  const basisTag = event.fillBasis === 'intraday'
    ? '盘中'
    : event.fillBasis === 'panic-close'
      ? '恐慌收盘'
      : '收盘'
  const singleOrderText = lotRule.minOrderQty > 0
    ? `${formatMoney(event.orderValue)} (${Math.round(event.sharesDelta)}股 · ${event.multiplier.toFixed(2)}x)`
    : `${formatMoney(event.orderValue)} (${event.multiplier.toFixed(2)}x)`
  const rows: Array<{ label: string; value: string }> = [
    { label: '触发日期', value: `${event.date} (${basisTag})` },
    { label: '成交 / 均价锚', value: `${event.price.toFixed(2)} / ${event.mu.toFixed(2)}` },
    { label: '单笔投入', value: singleOrderText },
    { label: '累计已投', value: `${formatMoney(event.totalInvestedAfter)} / ${formatMoney(totalBudget)} (${event.utilizationPctAfter.toFixed(1)}%)` },
    { label: isShort ? '做空均价' : '建仓均价', value: event.avgCostAfter.toFixed(2) },
  ]
  if (event.dcaAvgCostAtBar !== null && event.costAdvBpsAtBar !== null) {
    const sign = event.costAdvBpsAtBar >= 0 ? '+' : ''
    rows.push({
      label: isShort ? '对比周定空' : '对比周定投',
      value: `${event.dcaAvgCostAtBar.toFixed(2)} (${sign}${event.costAdvBpsAtBar.toFixed(0)} bps)`,
    })
  }
  rows.push({
    label: '模型快照',
    value: `Z=${event.z.toFixed(2)}  θ=${event.theta.toFixed(2)}  VSI=${event.vsi.toFixed(2)}  N=${event.windowN}  K=${effectiveBaseUnits}${autoBaseUnits ? '(自动)' : ''}`,
  })
  rows.push({
    label: '情绪状态',
    value: REGIME_LABELS[event.regime],
  })
  return rows
}

function makeWarmupResult(opts: {
  side: DvZScoreSide
  triggerMode: DvZScoreTriggerMode
  validBarCount: number
  budget: number
  cycle: number
  baseUnits: number
  autoBaseUnits: boolean
  lotRule: DvZScoreLotRule
  continuous: boolean
  rejects: DvZScoreRejectCounts
  metrics: DvZScoreMetrics
}): DvZScoreSimulationResult {
  return {
    side: opts.side,
    triggerMode: opts.triggerMode,
    status: 'WARMUP',
    validBarCount: opts.validBarCount,
    windowStartBarIndex: null,
    windowEndBarIndex: null,
    budget: opts.budget,
    cycle: opts.cycle,
    baseUnits: opts.baseUnits,
    autoBaseUnits: opts.autoBaseUnits,
    lotRule: opts.lotRule,
    continuous: opts.continuous,
    totalInvested: 0,
    cashRemaining: opts.budget,
    sharesHeld: 0,
    avgCost: null,
    utilizationPct: 0,
    dcaAvgCost: null,
    costAdvBps: null,
    modelMaxDrawdownPct: 0,
    dcaMaxDrawdownPct: 0,
    events: [],
    rejects: opts.rejects,
    metrics: opts.metrics,
    markers: [],
  }
}

/**
 * 完整执行 DV-ZScore 模型与分批建仓状态机（严格因果：t 日仅使用 <= t 的历史数据）。
 * 导出供预置指标 `compute` 与量化单测直验共用。
 */
export function simulateDvZScore(
  bars: readonly Kline[],
  params: Readonly<Record<string, number>> = {},
  context?: IndicatorComputeContext,
): DvZScoreSimulationResult {
  const len = Array.isArray(bars) ? bars.length : 0
  const blank = (): Array<number | undefined> => new Array<number | undefined>(len).fill(undefined)

  const isShort = resolveIntParam(params, 'side', DV_ZSCORE_DEFAULTS.defaultSide, 0, 1) === 1
  const side: DvZScoreSide = isShort ? 'short' : 'long'
  const isIntraday = resolveIntParam(params, 'triggerMode', DV_ZSCORE_DEFAULTS.defaultTriggerMode, 0, 1) === 1
  const triggerMode: DvZScoreTriggerMode = isIntraday ? 'intraday' : 'close'
  const budget = resolveIntParam(params, 'budget', DV_ZSCORE_DEFAULTS.defaultBudget, 1, 1_000_000_000)
  const cycle = resolveIntParam(params, 'cycle', DV_ZSCORE_DEFAULTS.defaultCycle, 10, 500)
  const requestedBaseUnits = resolveIntParam(params, 'baseUnits', DV_ZSCORE_DEFAULTS.defaultBaseUnits, 0, 50)
  const startDay = resolveIntParam(params, 'startDay', DV_ZSCORE_DEFAULTS.defaultStartDay, 0, 20_991_231)
  const continuous = resolveIntParam(params, 'continuous', DV_ZSCORE_DEFAULTS.defaultContinuous, 0, 1) === 1
  const lotRule = resolveDvZScoreLotRule(context)
  const warmupUnits = resolveDvZScoreBaseUnits({
    requestedBaseUnits,
    budget,
    cycle,
    refPrice: null,
    lotRule,
  })

  const metrics: DvZScoreMetrics = {
    mu: blank(),
    sigma: blank(),
    z: blank(),
    rHv: blank(),
    rAtr: blank(),
    atr: blank(),
    vsi: blank(),
    theta: blank(),
    windowN: blank(),
    buyTriggerLine: blank(),
    deepTriggerLine: blank(),
    avgCostLine: blank(),
    investedPctLine: blank(),
  }

  const emptyRejects: DvZScoreRejectCounts = {
    notOversold: 0,
    frozen: 0,
    limitDown: 0,
    cooldown: 0,
    priceStep: 0,
    panicDecel: 0,
    insufficientLot: 0,
  }

  // 停牌与零成交过滤：历史 bar 若含正成交量标的遇到 volume<=0 直接按停牌剔除；
  // 末根当日未收盘合成 bar 若仅因快照未带 volume 而为 0、且价格异于前收，保留为当日实时 bar（仅全同价格视为真停牌）。
  const hasAnyVolume = bars.some(bar => Number.isFinite(bar.volume) && bar.volume > 0)
  const validIndices: number[] = []
  for (let i = 0; i < len; i += 1) {
    const bar = bars[i]
    if (!isValidOhlc(bar)) continue
    if (hasAnyVolume && (!Number.isFinite(bar.volume) || bar.volume <= 0)) {
      const isLastBar = i === len - 1
      if (!isLastBar) continue
      const prevBar = validIndices.length > 0 ? bars[validIndices[validIndices.length - 1]!] : undefined
      const sameFlatPrice = prevBar !== undefined
        && bar.open === prevBar.close
        && bar.high === prevBar.close
        && bar.low === prevBar.close
        && bar.close === prevBar.close
      if (sameFlatPrice) continue
    }
    validIndices.push(i)
  }

  const M = validIndices.length
  if (M === 0) {
    return makeWarmupResult({
      side,
      triggerMode,
      validBarCount: 0,
      budget,
      cycle,
      baseUnits: warmupUnits.effectiveBaseUnits,
      autoBaseUnits: warmupUnits.autoBaseUnits,
      lotRule,
      continuous,
      rejects: emptyRejects,
      metrics,
    })
  }

  // 提取有效交易日紧凑序列（仅用于因果递推，回填时按 validIndices[v] 映回原序列下标）。
  const opens = new Float64Array(M)
  const highs = new Float64Array(M)
  const lows = new Float64Array(M)
  const closes = new Float64Array(M)
  const volumes = new Float64Array(M)
  const typicals = new Float64Array(M)
  for (let v = 0; v < M; v += 1) {
    const bar = bars[validIndices[v]!]!
    opens[v] = bar.open
    highs[v] = bar.high
    lows[v] = bar.low
    closes[v] = bar.close
    volumes[v] = Number.isFinite(bar.volume) && bar.volume > 0 ? bar.volume : 0
    typicals[v] = (bar.high + bar.low + bar.close) / 3
  }

  // 1) 对数收益率 r_v = ln(C_v / C_{v-1}) (v >= 1)
  const logReturns = new Array<number>(M).fill(0)
  for (let v = 1; v < M; v += 1) {
    logReturns[v] = Math.log((closes[v] as number) / (closes[v - 1] as number))
  }

  // 2) 真实波幅 TR 与 14 日 Wilder 平滑 ATR / NATR
  const trArr = new Float64Array(M)
  const atrArr = new Array<number | undefined>(M).fill(undefined)
  const natrArr = new Array<number | undefined>(M).fill(undefined)
  trArr[0] = (highs[0] as number) - (lows[0] as number)
  for (let v = 1; v < M; v += 1) {
    const hl = (highs[v] as number) - (lows[v] as number)
    const hc = Math.abs((highs[v] as number) - (closes[v - 1] as number))
    const lc = Math.abs((lows[v] as number) - (closes[v - 1] as number))
    trArr[v] = Math.max(hl, hc, lc)
  }

  const atrP = DV_ZSCORE_DEFAULTS.atrPeriod
  if (M >= atrP) {
    let trSeed = 0
    for (let v = 0; v < atrP; v += 1) trSeed += trArr[v] as number
    let prevAtr = trSeed / atrP
    atrArr[atrP - 1] = prevAtr
    natrArr[atrP - 1] = prevAtr / (closes[atrP - 1] as number)
    for (let v = atrP; v < M; v += 1) {
      prevAtr = (prevAtr * (atrP - 1) + (trArr[v] as number)) / atrP
      atrArr[v] = prevAtr
      natrArr[v] = prevAtr / (closes[v] as number)
    }
  }

  if (M < DV_ZSCORE_WARMUP_BARS) {
    return makeWarmupResult({
      side,
      triggerMode,
      validBarCount: M,
      budget,
      cycle,
      baseUnits: warmupUnits.effectiveBaseUnits,
      autoBaseUnits: warmupUnits.autoBaseUnits,
      lotRule,
      continuous,
      rejects: emptyRejects,
      metrics,
    })
  }

  // 3) 确定自定义建仓周期窗口 [windowStartV, windowEndV]：主图线条与读数仅从给定起始日
  // （或 startDay=0 时的近 N 个有效交易日起点）开始计算并渲染，起始日之前保持 undefined；
  // 前述 Step 1-2 已在全历史运行，确保起始日首根即具备完整的 120 日 HV 与 14/120 日 NATR 预热。
  const warmupStartV = DV_ZSCORE_WARMUP_BARS - 1
  let windowStartV = -1
  let windowEndV = -1
  const validStartDay = startDay >= 20_000_101 && startDay <= 20_991_231
  if (validStartDay) {
    for (let v = 0; v < M; v += 1) {
      const bar = bars[validIndices[v]!]!
      if (utcDayNum(bar.openTime) >= startDay) {
        windowStartV = Math.max(warmupStartV, v)
        break
      }
    }
    if (windowStartV >= warmupStartV && windowStartV < M) {
      windowEndV = Math.min(M - 1, windowStartV + cycle - 1)
    } else {
      windowStartV = -1
    }
  } else {
    windowStartV = Math.max(warmupStartV, M - cycle)
    windowEndV = M - 1
  }

  // 4) 从窗口前一日起计算模块一/二/三内部序列（盘中模式需使用 v-1 已收盘参数锁定今日挂单价）；
  // 只有 v >= windowStartV 时才回填 metrics，保证起始日之前主图线条与读数完全留空。
  const sqrt252 = Math.sqrt(252)
  const erWin = DV_ZSCORE_DEFAULTS.erWindow
  const hvS = DV_ZSCORE_DEFAULTS.hvShort
  const hvL = DV_ZSCORE_DEFAULTS.hvLong
  const nMin = DV_ZSCORE_DEFAULTS.nMin
  const nMax = DV_ZSCORE_DEFAULTS.nMax
  const eps = DV_ZSCORE_DEFAULTS.EPS

  const muV = new Array<number | undefined>(M).fill(undefined)
  const sigmaV = new Array<number | undefined>(M).fill(undefined)
  const zV = new Array<number | undefined>(M).fill(undefined)
  const rHvV = new Array<number | undefined>(M).fill(undefined)
  const rAtrV = new Array<number | undefined>(M).fill(undefined)
  const vsiV = new Array<number | undefined>(M).fill(undefined)
  const thetaV = new Array<number | undefined>(M).fill(undefined)
  const winNV = new Array<number | undefined>(M).fill(undefined)

  if (windowStartV >= 0) {
    const calcStartV = Math.max(Math.max(hvL, nMax, erWin), windowStartV - 1)
    for (let v = calcStartV; v < M; v += 1) {
      // 模块一：考夫曼效率系数 ER_t -> 动态窗口 N_t -> 典型价 VWAP 均价锚 mu_t
      const netChange = Math.abs((closes[v] as number) - (closes[v - erWin] as number))
      let pathSum = 0
      for (let i = 0; i < erWin; i += 1) {
        pathSum += Math.abs((closes[v - i] as number) - (closes[v - i - 1] as number))
      }
      const er = clamp(netChange / (pathSum + eps), 0, 1)
      const nT = clamp(Math.round(nMax - er * (nMax - nMin)), nMin, nMax)

      let pvSum = 0
      let volSum = 0
      let closeSum = 0
      const wStart = v - nT + 1
      for (let j = wStart; j <= v; j += 1) {
        const vol = volumes[j] as number
        if (vol > 0) {
          pvSum += (typicals[j] as number) * vol
          volSum += vol
        }
        closeSum += closes[j] as number
      }
      const mu = volSum > 0 ? pvSum / volSum : closeSum / nT

      // 模块二：样本标准差（N_t - 1 自由度 + 下限 0.005 * mu_t）与 Z-Score
      let devSqSum = 0
      for (let j = wStart; j <= v; j += 1) {
        const delta = (closes[j] as number) - mu
        devSqSum += delta * delta
      }
      const sampleStd = Math.sqrt(devSqSum / Math.max(1, nT - 1))
      const sigma = Math.max(sampleStd, DV_ZSCORE_DEFAULTS.sigmaFloorRatio * mu)
      const z = sigma > 0 ? ((closes[v] as number) - mu) / sigma : 0

      // 模块三：HV20/HV120 比值 + NATR/SMA120(NATR) 比值 -> VSI_t -> 动态阈值 theta_t
      const hvShort = sampleStdRange(logReturns, v - hvS + 1, v) * sqrt252
      const hvLong = sampleStdRange(logReturns, v - hvL + 1, v) * sqrt252
      const rHv = hvShort === 0 && hvLong === 0 ? 0 : hvShort / Math.max(hvLong, eps)

      const natrNow = natrArr[v] ?? 0
      const natrWinStart = Math.max(atrP - 1, v - hvL + 1)
      let natrSum = 0
      let natrCount = 0
      for (let j = natrWinStart; j <= v; j += 1) {
        const val = natrArr[j]
        if (val !== undefined && Number.isFinite(val)) {
          natrSum += val
          natrCount += 1
        }
      }
      const natrLong = natrCount > 0 ? natrSum / natrCount : 0
      const rAtr = natrNow === 0 && natrLong === 0 ? 0 : natrNow / Math.max(natrLong, eps)

      const vsi = DV_ZSCORE_DEFAULTS.vsiWHv * rHv + DV_ZSCORE_DEFAULTS.vsiWAtr * rAtr
      const theta = clamp(
        DV_ZSCORE_DEFAULTS.thetaBase * (Math.max(vsi, 0) ** DV_ZSCORE_DEFAULTS.thetaGamma),
        DV_ZSCORE_DEFAULTS.thetaMin,
        DV_ZSCORE_DEFAULTS.thetaMax,
      )

      muV[v] = mu
      sigmaV[v] = sigma
      zV[v] = z
      rHvV[v] = rHv
      rAtrV[v] = rAtr
      vsiV[v] = vsi
      thetaV[v] = theta
      winNV[v] = nT

      if (v < windowStartV) continue

      const origIdx = validIndices[v]!
      metrics.mu[origIdx] = finiteOrUndefined(mu)
      metrics.sigma[origIdx] = finiteOrUndefined(sigma)
      metrics.z[origIdx] = finiteOrUndefined(z)
      metrics.rHv[origIdx] = finiteOrUndefined(rHv)
      metrics.rAtr[origIdx] = finiteOrUndefined(rAtr)
      metrics.atr[origIdx] = finiteOrUndefined(atrArr[v])
      metrics.vsi[origIdx] = finiteOrUndefined(vsi)
      metrics.theta[origIdx] = finiteOrUndefined(theta)
      metrics.windowN[origIdx] = nT
      // 盘中触价模式下今日低吸/高空/极值线锁定为 v-1 已收盘参数，盘中实时波动不漂移
      const lineMu = isIntraday && v >= 1 && muV[v - 1] !== undefined ? muV[v - 1]! : mu
      const lineSigma = isIntraday && v >= 1 && sigmaV[v - 1] !== undefined ? sigmaV[v - 1]! : sigma
      const lineTheta = isIntraday && v >= 1 && thetaV[v - 1] !== undefined ? thetaV[v - 1]! : theta
      const buyTrig = isShort ? lineMu + lineTheta * lineSigma : lineMu - lineTheta * lineSigma
      const deepTrig = isShort
        ? lineMu + (lineTheta + DV_ZSCORE_DEFAULTS.stepDeltaZ * 3) * lineSigma
        : lineMu - (lineTheta + DV_ZSCORE_DEFAULTS.stepDeltaZ * 3) * lineSigma
      metrics.buyTriggerLine[origIdx] = buyTrig > 0 ? finiteOrUndefined(buyTrig) : undefined
      metrics.deepTriggerLine[origIdx] = deepTrig > 0 ? finiteOrUndefined(deepTrig) : undefined
    }
  }

  // 5) 在建仓窗口内执行严格因果状态机 + 同期等额周定投基线
  let status: DvZScoreStatus = 'ACTIVE'
  let cashRemaining = budget
  let totalInvested = 0
  let sharesHeld = 0
  let avgCost = 0
  let lastBuyV = -1
  let lastBuyPrice = 0
  let freezeUntilV = -1

  // 同期等额周定投基线（每 5 个有效交易日定投一次，与规范第 8 节对比口径一致）
  const dcaScheduledSlots = windowStartV >= 0 && windowEndV >= windowStartV
    ? Math.floor((windowEndV - windowStartV) / 5) + 1
    : 0
  const dcaSliceBudget = dcaScheduledSlots > 0 ? budget / dcaScheduledSlots : 0
  let dcaInvested = 0
  let dcaShares = 0
  let modelMaxDrawdownPct = 0
  let dcaMaxDrawdownPct = 0

  const events: DvZScoreBuyEvent[] = []
  const markers: IndicatorMarker[] = []
  const refPrice = windowStartV >= 0
    ? (isIntraday && windowStartV >= 1 && muV[windowStartV - 1] !== undefined
      ? muV[windowStartV - 1]!
      : (muV[windowStartV] ?? closes[windowStartV] ?? null))
    : null
  const { effectiveBaseUnits: baseUnits, autoBaseUnits } = resolveDvZScoreBaseUnits({
    requestedBaseUnits,
    budget,
    cycle,
    refPrice,
    lotRule,
  })
  const baseUnitValue = budget / baseUnits
  // 单笔上限随有效份数自适应：K>=20 时维持原规范 15% 上限；小预算/短周期导致 K 较小时允许单笔
  // 最高动用 min(3 份, 50% 预算) 且不低于 1 份基准金额，避免 T1~T4 加码被固定 15% 锁死。
  const maxSingleValue = Math.min(
    budget,
    Math.max(
      baseUnitValue,
      Math.min(3 * baseUnitValue, DV_ZSCORE_DEFAULTS.maxSingleFlexCapPct * budget),
    ),
  )

  const executeFill = (fillOpts: {
    v: number
    origIdx: number
    fillPrice: number
    muSnap: number
    sigmaSnap: number
    zSnap: number
    thetaSnap: number
    vsiSnap: number
    rHvSnap: number
    rAtrSnap: number
    atrSnap: number
    windowNSnap: number
    fillBasis: DvZScoreFillBasis
  }): void => {
    const excessZ = Math.max(0, isShort ? fillOpts.zSnap - fillOpts.thetaSnap : -fillOpts.zSnap - fillOpts.thetaSnap)
    const tier = tierOf(excessZ)
    const mult = multiplierOf(excessZ, tier, continuous)
    const targetValue = Math.min(mult * baseUnitValue, maxSingleValue, cashRemaining)
    let sharesDelta = 0
    let orderValue = 0
    if (lotRule.minOrderQty > 0) {
      let qty = floorLotQty(targetValue, fillOpts.fillPrice, lotRule)
      // 自动份数下若价格高于起点参考价（如做空冲高）导致 1 份略低于当前 1 手成本，
      // 且单笔上限与剩余资金足够买 1 手，则升格到最小起投股数保证能开出首仓/加仓
      if (qty === 0 && autoBaseUnits && lotRule.minOrderQty * fillOpts.fillPrice <= Math.min(maxSingleValue, cashRemaining) + 1e-6) {
        qty = lotRule.minOrderQty
      }
      while (qty > 0 && qty * fillOpts.fillPrice > cashRemaining + 1e-6) {
        qty = lotRule.qtyStep <= 1 ? qty - 1 : qty - lotRule.qtyStep
        if (qty < lotRule.minOrderQty) qty = 0
      }
      if (qty <= 0) {
        emptyRejects.insufficientLot += 1
        if (sharesHeld > 0 && cashRemaining + 1e-6 < lotRule.minOrderQty * fillOpts.fillPrice) {
          status = 'ACCUMULATION_COMPLETE'
        }
        return
      }
      sharesDelta = qty
      orderValue = Math.min(qty * fillOpts.fillPrice, cashRemaining)
    } else {
      orderValue = targetValue
      sharesDelta = orderValue / fillOpts.fillPrice
    }
    if (orderValue <= 0 || sharesDelta <= 0) return

    sharesHeld += sharesDelta
    totalInvested += orderValue
    cashRemaining = Math.max(0, budget - totalInvested)
    avgCost = totalInvested / sharesHeld
    lastBuyV = fillOpts.v
    lastBuyPrice = fillOpts.fillPrice
    if (cashRemaining <= budget * 1e-6) {
      cashRemaining = 0
      totalInvested = budget
      avgCost = totalInvested / sharesHeld
      status = 'ACCUMULATION_COMPLETE'
    } else if (lotRule.minOrderQty > 0 && cashRemaining + 1e-6 < lotRule.minOrderQty * fillOpts.fillPrice) {
      status = 'ACCUMULATION_COMPLETE'
    }
    const utilizationPct = (totalInvested / budget) * 100
    const dcaAvgNow = dcaShares > 0 ? dcaInvested / dcaShares : null
    const costAdvNow = dcaAvgNow !== null && dcaAvgNow > 0
      ? ((isShort ? (avgCost - dcaAvgNow) : (dcaAvgNow - avgCost)) / dcaAvgNow) * 10_000
      : null
    const regime = regimeOf(fillOpts.vsiSnap, fillOpts.rAtrSnap)
    const date = utcDayIso(bars[fillOpts.origIdx]!.openTime)
    const event: DvZScoreBuyEvent = {
      side,
      fillBasis: fillOpts.fillBasis,
      barIndex: fillOpts.origIdx,
      validIndex: fillOpts.v,
      date,
      price: fillOpts.fillPrice,
      mu: fillOpts.muSnap,
      sigma: fillOpts.sigmaSnap,
      z: fillOpts.zSnap,
      theta: fillOpts.thetaSnap,
      vsi: fillOpts.vsiSnap,
      rHv: fillOpts.rHvSnap,
      rAtr: fillOpts.rAtrSnap,
      atr: fillOpts.atrSnap,
      windowN: fillOpts.windowNSnap,
      regime,
      tier,
      multiplier: mult,
      orderValue,
      sharesDelta,
      sharesHeldAfter: sharesHeld,
      totalInvestedAfter: totalInvested,
      cashRemainingAfter: cashRemaining,
      avgCostAfter: avgCost,
      utilizationPctAfter: utilizationPct,
      dcaAvgCostAtBar: dcaAvgNow,
      costAdvBpsAtBar: costAdvNow,
      completedAfter: status === 'ACCUMULATION_COMPLETE',
    }
    events.push(event)
    const palette = isShort ? SHORT_TIER_META[tier] : TIER_META[tier]
    markers.push({
      barIndex: fillOpts.origIdx,
      position: isShort ? 'aboveBar' : 'belowBar',
      shape: isShort ? 'arrowDown' : 'arrowUp',
      color: palette.light,
      darkColor: palette.dark,
      text: `${isShort ? 'S' : 'T'}${tier} ${formatCompactAmount(orderValue)}`,
      title: status === 'ACCUMULATION_COMPLETE' ? `${palette.title}（已满仓）` : palette.title,
      rows: buildMarkerRows(event, budget, baseUnits, autoBaseUnits, lotRule),
    })
  }

  const runCloseConfirmation = (
    v: number,
    origIdx: number,
    fillBasis: 'close' | 'panic-close',
    forcePanicDecel: boolean,
  ): void => {
    const z = zV[v]!
    const theta = thetaV[v]!
    const vsi = vsiV[v]!
    const rHv = rHvV[v]!
    const rAtr = rAtrV[v]!
    const mu = muV[v]!
    const sigma = sigmaV[v]!
    const nT = winNV[v]!
    const atrNow = atrArr[v] ?? 0
    const highNow = highs[v] as number
    const lowNow = lows[v] as number
    const closeNow = closes[v] as number
    const trNow = trArr[v] as number
    const trPrev = v >= 1 ? (trArr[v - 1] as number) : trNow

    const zTriggered = isShort ? z >= theta : z <= -theta
    if (!zTriggered) {
      emptyRejects.notOversold += 1
      return
    }
    const cooldown = vsi > 1.25 ? DV_ZSCORE_DEFAULTS.cooldownHot : DV_ZSCORE_DEFAULTS.cooldownNormal
    if (lastBuyV >= 0 && (v - lastBuyV) < cooldown) {
      emptyRejects.cooldown += 1
      return
    }
    const stepPass = sharesHeld === 0 || (isShort
      ? (closeNow >= lastBuyPrice + DV_ZSCORE_DEFAULTS.minStepAtr * atrNow || closeNow >= avgCost + DV_ZSCORE_DEFAULTS.avgCostStepAtr * atrNow)
      : (closeNow <= lastBuyPrice - DV_ZSCORE_DEFAULTS.minStepAtr * atrNow || closeNow <= avgCost - DV_ZSCORE_DEFAULTS.avgCostStepAtr * atrNow))
    if (!stepPass) {
      emptyRejects.priceStep += 1
      return
    }
    const isPanic = forcePanicDecel || vsi > DV_ZSCORE_DEFAULTS.panicVsi || rAtr > DV_ZSCORE_DEFAULTS.panicRatr
    const closePosPass = isShort
      ? ((highNow - closeNow) / (highNow - lowNow + eps) >= DV_ZSCORE_DEFAULTS.panicClosePos)
      : ((closeNow - lowNow) / (highNow - lowNow + eps) >= DV_ZSCORE_DEFAULTS.panicClosePos)
    const decelPass = !isPanic || (v >= 1 && trNow < trPrev) || closePosPass
    if (!decelPass) {
      emptyRejects.panicDecel += 1
      return
    }
    executeFill({
      v,
      origIdx,
      fillPrice: closeNow,
      muSnap: mu,
      sigmaSnap: sigma,
      zSnap: z,
      thetaSnap: theta,
      vsiSnap: vsi,
      rHvSnap: rHv,
      rAtrSnap: rAtr,
      atrSnap: atrNow,
      windowNSnap: nT,
      fillBasis,
    })
  }

  if (windowStartV >= 0 && windowEndV >= windowStartV) {
    for (let v = windowStartV; v < M; v += 1) {
      const origIdx = validIndices[v]!
      const closeNow = closes[v] as number
      const inCycle = v <= windowEndV

      if (inCycle) {
        // 同步推进周定投基线
        if ((v - windowStartV) % 5 === 0 && dcaSliceBudget > 0) {
          dcaInvested += dcaSliceBudget
          dcaShares += dcaSliceBudget / closeNow
        }

        const atrNow = atrArr[v] ?? 0
        const gapAtr = isIntraday && v >= 1 ? (atrArr[v - 1] ?? atrNow) : atrNow
        const prevClose = v >= 1 ? (closes[v - 1] as number) : closeNow
        const openNow = opens[v] as number

        // 跳空熔断检查（先于建仓判定执行：做多跳空低开 > 3 ATR、做空跳空高开 > 3 ATR 均冻结 3 日）
        const gapExceeded = isShort
          ? (openNow - prevClose > DV_ZSCORE_DEFAULTS.gapBreakerAtr * gapAtr)
          : (prevClose - openNow > DV_ZSCORE_DEFAULTS.gapBreakerAtr * gapAtr)
        if (v >= 1 && gapAtr > 0 && gapExceeded) {
          freezeUntilV = Math.max(freezeUntilV, v + 2)
        }

        if (status === 'ACTIVE') {
          const highNow = highs[v] as number
          const lowNow = lows[v] as number
          // 末根未收盘合成 bar 刚出现首拍价格时常为 open===high===low===close，涨跌幅未达涨跌停量级不误判一字板
          const isLastBar = v === M - 1
          const movePct = prevClose > 0 ? Math.abs(closeNow - prevClose) / prevClose : 0
          const isLimitBoard = highNow === lowNow
            && v >= 1
            && (isShort ? closeNow > prevClose : closeNow < prevClose)
            && (!isLastBar || movePct >= DV_ZSCORE_DEFAULTS.formingLimitBoardPct)

          if (v <= freezeUntilV) {
            emptyRejects.frozen += 1
          } else if (isLimitBoard) {
            emptyRejects.limitDown += 1
          } else if (isIntraday && v >= 1 && muV[v - 1] !== undefined) {
            const mu0 = muV[v - 1]!
            const sigma0 = sigmaV[v - 1]!
            const theta0 = thetaV[v - 1]!
            const vsi0 = vsiV[v - 1]!
            const rHv0 = rHvV[v - 1]!
            const rAtr0 = rAtrV[v - 1]!
            const atr0 = atrArr[v - 1] ?? 0
            const nT0 = winNV[v - 1]!
            const isPanicPrev = vsi0 > DV_ZSCORE_DEFAULTS.panicVsi || rAtr0 > DV_ZSCORE_DEFAULTS.panicRatr
            if (isPanicPrev) {
              runCloseConfirmation(v, origIdx, 'panic-close', true)
            } else {
              const baseTrigger = isShort ? mu0 + theta0 * sigma0 : mu0 - theta0 * sigma0
              const baseTouched = baseTrigger > 0 && (isShort ? highNow >= baseTrigger : lowNow <= baseTrigger)
              if (!baseTouched) {
                emptyRejects.notOversold += 1
              } else {
                const cooldown = vsi0 > 1.25 ? DV_ZSCORE_DEFAULTS.cooldownHot : DV_ZSCORE_DEFAULTS.cooldownNormal
                if (lastBuyV >= 0 && (v - lastBuyV) < cooldown) {
                  emptyRejects.cooldown += 1
                } else {
                  const effectiveTrigger = sharesHeld === 0
                    ? baseTrigger
                    : isShort
                      ? Math.max(baseTrigger, Math.min(lastBuyPrice + DV_ZSCORE_DEFAULTS.minStepAtr * atr0, avgCost + DV_ZSCORE_DEFAULTS.avgCostStepAtr * atr0))
                      : Math.min(baseTrigger, Math.max(lastBuyPrice - DV_ZSCORE_DEFAULTS.minStepAtr * atr0, avgCost - DV_ZSCORE_DEFAULTS.avgCostStepAtr * atr0))
                  const stepTouched = effectiveTrigger > 0 && (isShort ? highNow >= effectiveTrigger : lowNow <= effectiveTrigger)
                  if (!stepTouched) {
                    emptyRejects.priceStep += 1
                  } else {
                    const fillPrice = isShort ? Math.max(openNow, effectiveTrigger) : Math.min(openNow, effectiveTrigger)
                    const zFill = sigma0 > 0 ? (fillPrice - mu0) / sigma0 : 0
                    executeFill({
                      v,
                      origIdx,
                      fillPrice,
                      muSnap: mu0,
                      sigmaSnap: sigma0,
                      zSnap: zFill,
                      thetaSnap: theta0,
                      vsiSnap: vsi0,
                      rHvSnap: rHv0,
                      rAtrSnap: rAtr0,
                      atrSnap: atr0,
                      windowNSnap: nT0,
                      fillBasis: 'intraday',
                    })
                  }
                }
              }
            }
          } else {
            runCloseConfirmation(v, origIdx, 'close', false)
          }
        }

        // 记录建仓周期内的最大浮亏（做多为跌破建仓均价、做空为涨破做空均价）
        if (sharesHeld > 0 && avgCost > 0) {
          const dd = Math.max(0, ((isShort ? (closeNow - avgCost) : (avgCost - closeNow)) / avgCost) * 100)
          if (dd > modelMaxDrawdownPct) modelMaxDrawdownPct = dd
        }
        if (dcaShares > 0 && dcaInvested > 0) {
          const dcaCostNow = dcaInvested / dcaShares
          const dcaDd = Math.max(0, ((isShort ? (closeNow - dcaCostNow) : (dcaCostNow - closeNow)) / dcaCostNow) * 100)
          if (dcaDd > dcaMaxDrawdownPct) dcaMaxDrawdownPct = dcaDd
        }
      }

      if (sharesHeld > 0) {
        metrics.avgCostLine[origIdx] = finiteOrUndefined(avgCost)
      }
      metrics.investedPctLine[origIdx] = finiteOrUndefined((totalInvested / budget) * 100)
    }
  }

  const finalAvgCost = sharesHeld > 0 ? avgCost : null
  const finalDcaAvg = dcaShares > 0 ? dcaInvested / dcaShares : null
  const finalCostAdvBps = finalAvgCost !== null && finalDcaAvg !== null && finalDcaAvg > 0
    ? ((isShort ? (finalAvgCost - finalDcaAvg) : (finalDcaAvg - finalAvgCost)) / finalDcaAvg) * 10_000
    : null

  return {
    side,
    triggerMode,
    status,
    validBarCount: M,
    windowStartBarIndex: windowStartV >= 0 ? validIndices[windowStartV]! : null,
    windowEndBarIndex: windowEndV >= 0 ? validIndices[windowEndV]! : null,
    budget,
    cycle,
    baseUnits,
    autoBaseUnits,
    lotRule,
    continuous,
    totalInvested,
    cashRemaining,
    sharesHeld,
    avgCost: finalAvgCost,
    utilizationPct: (totalInvested / budget) * 100,
    dcaAvgCost: finalDcaAvg,
    costAdvBps: finalCostAdvBps,
    modelMaxDrawdownPct,
    dcaMaxDrawdownPct,
    events,
    rejects: emptyRejects,
    metrics,
    markers,
  }
}

/** 预置主图指标定义（默认不激活，不设 defaultActive；默认按标的配置参数与多空方向）。 */
export const dvZScoreIndicatorDefinition: IndicatorDefinition = {
  id: DV_ZSCORE_ID,
  pane: 'main',
  title: 'DV-ZScore',
  symbolScopedParams: true,
  description:
    '动态波动率感知多空双向分批建仓主图指标（默认不启用）。'
    + '结合考夫曼 ER 动态伸缩窗口 N∈[10,60] 计算典型价 VWAP 均价锚 μ（无成交量标的退化为 SMA），'
    + '以 HV(20/120) 与 NATR(14/120) 融合情绪指数 VSI 动态映射动态阈值 θ∈[0.75,2.25] 并按 Z-Score 分级加码（支持阶梯与连续模式）；'
    + '支持按标的独立选择「做多」（Z≤-θ 分批低吸、拦截一字跌停与向下跳空 >3ATR）或「做空」（Z≥+θ 分批逢高空、拦截一字涨停与向上跳空 >3ATR），'
    + '支持「盘中触价」（默认，前日参数锁定当日静态挂单价并在盘中触及时按 min(open, trigger)/max(open, trigger) 成交，极端恐慌日退回收盘减速确认）与「收盘确认」两种触发时机，'
    + '串联冷却期（常态 2 日/过热 3 日）、ATR 价格台阶与极端波动减速确认。'
    + '支持自定义总建仓金额、建仓周期（0 代表近 N 个有效交易日，或输入 YYYYMMDD 固定起点）、基准份数 K（0=自动结合建仓周期与市场最小交易单位可买份数计算），且主图线条仅从给定起始日起算渲染。'
    + '交易单位感知：传入市场与代码上下文时，股票按最小交易单位向下取整（A股100股/科创板200股起/美股1股/港股默认100股），不足 1 手或 1 股不触发虚假零碎成交；加密/全球或无上下文保留连续小数研究口径。',
  params: [
    {
      key: 'side',
      label: '建仓方向',
      default: DV_ZSCORE_DEFAULTS.defaultSide,
      min: 0,
      max: 1,
      optionsSource: 'long-short',
    },
    {
      key: 'triggerMode',
      label: '触发时机',
      default: DV_ZSCORE_DEFAULTS.defaultTriggerMode,
      min: 0,
      max: 1,
      optionsSource: 'trigger-mode',
    },
    { key: 'budget', label: '总建仓金额', default: DV_ZSCORE_DEFAULTS.defaultBudget, min: 1, max: 1_000_000_000 },
    { key: 'cycle', label: '建仓周期(日)', default: DV_ZSCORE_DEFAULTS.defaultCycle, min: 10, max: 500 },
    { key: 'baseUnits', label: '基准份数(0自动)', default: DV_ZSCORE_DEFAULTS.defaultBaseUnits, min: 0, max: 50 },
    { key: 'startDay', label: '起始日(0近N日)', default: DV_ZSCORE_DEFAULTS.defaultStartDay, min: 0, max: 20_991_231 },
    {
      key: 'continuous',
      label: '连续加码模式',
      default: DV_ZSCORE_DEFAULTS.defaultContinuous,
      min: 0,
      max: 1,
      optionsSource: 'on-off',
    },
  ],
  compute(bars, params, context): IndicatorOutput[] {
    const sim = simulateDvZScore(bars, params, context)
    const isShort = sim.side === 'short'
    return [
      {
        key: '均价锚',
        kind: 'line',
        color: '#d97706',
        themeColor: { light: '#d97706', dark: '#f59e0b' },
        values: sim.metrics.mu,
        lineWidth: 1.5,
        precision: 2,
      },
      {
        key: isShort ? '高空线' : '低吸线',
        kind: 'line',
        color: isShort ? '#e11d48' : '#2563eb',
        themeColor: isShort
          ? { light: '#e11d48', dark: '#fb7185' }
          : { light: '#2563eb', dark: '#60a5fa' },
        values: sim.metrics.buyTriggerLine,
        lineWidth: 1.5,
        lineStyle: 'dashed',
        showLastValue: true,
        precision: 2,
      },
      {
        key: isShort ? '极涨线' : '深跌线',
        kind: 'line',
        color: '#7c3aed',
        themeColor: { light: '#7c3aed', dark: '#a78bfa' },
        values: sim.metrics.deepTriggerLine,
        lineWidth: 1,
        lineStyle: 'dotted',
        hideReadout: true,
        precision: 2,
      },
      {
        key: isShort ? '做空均价' : '建仓均价',
        kind: 'line',
        color: isShort ? '#be123c' : '#0d9488',
        themeColor: isShort
          ? { light: '#be123c', dark: '#fda4af' }
          : { light: '#0d9488', dark: '#2dd4bf' },
        values: sim.metrics.avgCostLine,
        lineWidth: 2,
        showLastValue: true,
        precision: 2,
        markers: sim.markers,
      },
      {
        key: 'Z',
        kind: 'line',
        color: '#475569',
        themeColor: { light: '#475569', dark: '#94a3b8' },
        values: sim.metrics.z,
        readoutOnly: true,
        precision: 2,
      },
      {
        key: 'VSI',
        kind: 'line',
        color: '#6366f1',
        themeColor: { light: '#6366f1', dark: '#818cf8' },
        values: sim.metrics.vsi,
        readoutOnly: true,
        precision: 2,
      },
      {
        key: '已投%',
        kind: 'line',
        color: isShort ? '#e11d48' : '#0d9488',
        themeColor: isShort
          ? { light: '#e11d48', dark: '#fb7185' }
          : { light: '#0d9488', dark: '#2dd4bf' },
        values: sim.metrics.investedPctLine,
        readoutOnly: true,
        precision: 1,
      },
    ]
  },
}
