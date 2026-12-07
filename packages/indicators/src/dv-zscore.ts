/**
 * DV-ZScore 动态波动率感知自动化分批建仓策略（主图预置指标核心模块，纯函数、浏览器安全，支持多空双向）。
 *
 * 将「考夫曼 ER 动态窗口 VWAP 均价锚 + 正态 Z-Score 偏离分级加码 +
 * HV/NATR 双因子情绪指数 VSI 动态阈值 + 硬性风控串联拦截」实现为 O(N) 因果引擎与惰性指标序列物化。
 */
import type { IndicatorComputeContext, IndicatorDefinition, IndicatorMarker, IndicatorOutput, Kline } from './types.ts'

export const DV_ZSCORE_ID = 'dv-zscore'

/** 规范第 7 节全局默认参数（单一事实来源，算法与 schema 共用）。 */
export const DV_ZSCORE_DEFAULTS = {
  erWindow: 20, nMin: 10, nMax: 60, hvShort: 20, hvLong: 120, atrPeriod: 14,
  vsiWHv: 0.5, vsiWAtr: 0.5, thetaBase: 1.0, thetaGamma: 0.8, thetaMin: 0.75, thetaMax: 2.25,
  baseUnitsK: 20, defaultBaseUnits: 0, cycleUnitsDivisor: 6, autoUnitsMin: 4, autoUnitsMax: 30,
  stepDeltaZ: 0.5, maxSinglePct: 0.15, maxSingleFlexCapPct: 0.5, cooldownNormal: 2, cooldownHot: 3,
  minStepAtr: 0.5, avgCostStepAtr: 1.0, gapBreakerAtr: 3.0, panicVsi: 2.0, panicRatr: 2.2, panicClosePos: 0.3,
  sigmaFloorRatio: 0.005, warmupPad: 5, contAlpha: 0.55, contBeta: 1.2, contMaxMult: 3.0,
  defaultBudget: 100_000, defaultCycle: 120, defaultStartDay: 0, defaultContinuous: 0,
  defaultSide: 0, defaultTriggerMode: 1, formingLimitBoardPct: 0.048, EPS: 1e-12,
} as const

/** 冷启动最小有效交易日样本数：max(N_max, L_vol_long) + 5 = 125。 */
export const DV_ZSCORE_WARMUP_BARS = Math.max(DV_ZSCORE_DEFAULTS.nMax, DV_ZSCORE_DEFAULTS.hvLong) + DV_ZSCORE_DEFAULTS.warmupPad

export type DvZScoreSide = 'long' | 'short'
export type DvZScoreTriggerMode = 'close' | 'intraday'
export type DvZScoreFillBasis = 'intraday' | 'close' | 'panic-close'
export type DvZScoreStatus = 'WARMUP' | 'ACTIVE' | 'ACCUMULATION_COMPLETE'
export type DvZScoreRegime = '冰点低波' | '常态震荡' | '情绪过热' | '极端恐慌'

export interface DvZScoreSimulateOptions {
  /** 严格因果模式：禁用图表端末根实时柱启发式与 startDay=0 尾部回锚，保证任意前缀截断逐位不变。 */
  readonly strictCausal?: boolean
}

export interface DvZScoreLotRule {
  minOrderQty: number
  qtyStep: number
  label: string
}

export interface DvZScoreBuyEvent {
  side: DvZScoreSide; fillBasis: DvZScoreFillBasis; barIndex: number; validIndex: number; date: string
  price: number; mu: number; sigma: number; z: number; theta: number; vsi: number
  rHv: number; rAtr: number; atr: number; windowN: number; regime: DvZScoreRegime
  tier: 1 | 2 | 3 | 4; multiplier: number; orderValue: number; sharesDelta: number
  sharesHeldAfter: number; totalInvestedAfter: number; cashRemainingAfter: number
  avgCostAfter: number; utilizationPctAfter: number; dcaAvgCostAtBar: number | null
  costAdvBpsAtBar: number | null; completedAfter: boolean
}

export interface DvZScoreRejectCounts {
  notOversold: number; frozen: number; limitDown: number; cooldown: number
  priceStep: number; panicDecel: number; insufficientLot: number
}

export interface DvZScoreMetrics {
  mu: Array<number | undefined>; sigma: Array<number | undefined>; z: Array<number | undefined>
  rHv: Array<number | undefined>; rAtr: Array<number | undefined>; atr: Array<number | undefined>
  vsi: Array<number | undefined>; theta: Array<number | undefined>; windowN: Array<number | undefined>
  buyTriggerLine: Array<number | undefined>; deepTriggerLine: Array<number | undefined>
  avgCostLine: Array<number | undefined>; investedPctLine: Array<number | undefined>
}

export interface DvZScoreSimulationResult {
  side: DvZScoreSide; triggerMode: DvZScoreTriggerMode; status: DvZScoreStatus; validBarCount: number
  windowStartBarIndex: number | null; windowEndBarIndex: number | null
  budget: number; cycle: number; baseUnits: number; autoBaseUnits: boolean; lotRule: DvZScoreLotRule
  continuous: boolean; totalInvested: number; cashRemaining: number; sharesHeld: number
  avgCost: number | null; utilizationPct: number; dcaAvgCost: number | null; costAdvBps: number | null
  modelMaxDrawdownPct: number; dcaMaxDrawdownPct: number
  events: DvZScoreBuyEvent[]; rejects: DvZScoreRejectCounts; metrics: DvZScoreMetrics; markers: IndicatorMarker[]
}

const REGIME_LABELS: Record<DvZScoreRegime, string> = {
  冰点低波: '冰点窄幅震荡', 常态震荡: '常态温和震荡', 情绪过热: '情绪过热剧震', 极端恐慌: '极端恐慌减速',
}

const TIER_META: Record<DvZScoreSide, Record<1 | 2 | 3 | 4, { title: string; light: string; dark: string }>> = {
  long: {
    1: { title: 'T1 试探建仓', light: '#2563eb', dark: '#60a5fa' },
    2: { title: 'T2 标准低吸', light: '#0d9488', dark: '#2dd4bf' },
    3: { title: 'T3 深度加码', light: '#d97706', dark: '#fbbf24' },
    4: { title: 'T4 极值抄底', light: '#dc2626', dark: '#f87171' },
  },
  short: {
    1: { title: 'S1 试探做空', light: '#2563eb', dark: '#60a5fa' },
    2: { title: 'S2 标准逢高空', light: '#7c3aed', dark: '#a78bfa' },
    3: { title: 'S3 深度加空', light: '#d97706', dark: '#fbbf24' },
    4: { title: 'S4 极值沽空', light: '#dc2626', dark: '#f87171' },
  },
}

const TIER_MULTS: Record<1 | 2 | 3 | 4, number> = { 1: 1.0, 2: 1.5, 3: 2.2, 4: 3.0 }
const SQRT_252 = Math.sqrt(252)
const CHUNK_SIZE = 512
const EMPTY_I32 = new Int32Array(0)
const INDICATOR_METRIC_KEYS = [
  'mu', 'sigma', 'z', 'rHv', 'rAtr', 'atr', 'vsi', 'theta', 'windowN', 'buyTriggerLine', 'deepTriggerLine',
] as const
type IndicatorMetricKey = (typeof INDICATOR_METRIC_KEYS)[number]
const ALL_METRIC_KEYS: ReadonlyArray<keyof DvZScoreMetrics> = [...INDICATOR_METRIC_KEYS, 'avgCostLine', 'investedPctLine']

const clamp = (value: number, min: number, max: number): number => (value < min ? min : value > max ? max : value)
const resolveIntParam = (params: Readonly<Record<string, number>>, key: string, fallback: number, min: number, max: number): number => {
  const raw = params[key]
  return typeof raw === 'number' && Number.isFinite(raw) ? clamp(Math.round(raw), min, max) : fallback
}

function utcDayNum(openTime: number): number {
  const d = new Date(openTime)
  return Number.isFinite(d.getTime()) ? d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate() : 0
}

function startDayToUtcMs(startDay: number): number | null {
  const y = Math.floor(startDay / 10000), m = Math.floor((startDay % 10000) / 100), day = startDay % 100
  if (m < 1 || m > 12 || day < 1 || day > 31) return null
  const ms = Date.UTC(y, m - 1, day), d = new Date(ms)
  return d.getUTCFullYear() === y && d.getUTCMonth() + 1 === m && d.getUTCDate() === day ? ms : null
}

function utcDayIso(openTime: number): string {
  const d = new Date(openTime)
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : '—'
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
  if (!Number.isFinite(value)) return String(value)
  const fixed = value.toFixed(2)
  const dot = fixed.indexOf('.')
  const intPart = dot >= 0 ? fixed.slice(0, dot) : fixed
  const fracPart = dot >= 0 ? fixed.slice(dot) : ''
  const neg = intPart.charCodeAt(0) === 45
  const digits = neg ? intPart.slice(1) : intPart
  if (digits.length <= 3) return fixed
  let rem = digits.length % 3
  if (rem === 0) rem = 3
  let out = digits.slice(0, rem)
  for (let i = rem; i < digits.length; i += 3) out += ',' + digits.slice(i, i + 3)
  return neg ? '-' + out + fracPart : out + fracPart
}

const regimeOf = (vsi: number, rAtr: number): DvZScoreRegime =>
  vsi > DV_ZSCORE_DEFAULTS.panicVsi || rAtr > DV_ZSCORE_DEFAULTS.panicRatr ? '极端恐慌'
    : vsi > 1.25 ? '情绪过热' : vsi < 0.8 ? '冰点低波' : '常态震荡'

const tierOf = (excessZ: number): 1 | 2 | 3 | 4 => {
  const s = DV_ZSCORE_DEFAULTS.stepDeltaZ
  return excessZ < s ? 1 : excessZ < s * 2 ? 2 : excessZ < s * 3 ? 3 : 4
}

const multiplierOf = (excessZ: number, tier: 1 | 2 | 3 | 4, continuous: boolean): number => {
  if (!continuous) return TIER_MULTS[tier]
  const ratio = Math.max(0, excessZ) / DV_ZSCORE_DEFAULTS.stepDeltaZ
  return Math.min(DV_ZSCORE_DEFAULTS.contMaxMult, 1 + DV_ZSCORE_DEFAULTS.contAlpha * (ratio ** DV_ZSCORE_DEFAULTS.contBeta))
}

function isValidOhlc(bar: Kline | undefined): bar is Kline {
  if (bar === undefined) return false
  const { open: o, high: h, low: l, close: c } = bar
  return o - o === 0 && h - h === 0 && l - l === 0 && c - c === 0 && o > 0 && c > 0 && h >= l
}

/** 根据标的所属市场与代码推导最小交易单位。 */
export function resolveDvZScoreLotRule(context?: IndicatorComputeContext): DvZScoreLotRule {
  const market = context?.market?.trim().toLowerCase() ?? ''
  const symbol = context?.symbol?.trim().toUpperCase() ?? ''
  if (market === 'cn' || /\.(SH|SZ|BJ)$/.test(symbol)) {
    return /^688\d{3}(?:\.SH)?$/.test(symbol)
      ? { minOrderQty: 200, qtyStep: 1, label: '200股起' }
      : { minOrderQty: 100, qtyStep: 100, label: '100股/手' }
  }
  if (market === 'hk' || /\.HK$/.test(symbol)) return { minOrderQty: 100, qtyStep: 100, label: '100股/手(默认)' }
  if (market === 'us') return { minOrderQty: 1, qtyStep: 1, label: '1股' }
  return { minOrderQty: 0, qtyStep: 0, label: '小数' }
}

/** 动态计算有效基准份数 K（支持手填 1..50 或 0=自动按周期与最小起投可买份数取小）。 */
export function resolveDvZScoreBaseUnits(opts: {
  requestedBaseUnits: number; budget: number; cycle: number; refPrice: number | null; lotRule: DvZScoreLotRule
}): { effectiveBaseUnits: number; autoBaseUnits: boolean; affordableUnits: number | null; cycleUnits: number } {
  const cycleUnits = clamp(Math.round(opts.cycle / DV_ZSCORE_DEFAULTS.cycleUnitsDivisor), DV_ZSCORE_DEFAULTS.autoUnitsMin, DV_ZSCORE_DEFAULTS.autoUnitsMax)
  const minLotCost = opts.lotRule.minOrderQty > 0 && opts.refPrice !== null && Number.isFinite(opts.refPrice) && opts.refPrice > 0
    ? opts.refPrice * opts.lotRule.minOrderQty : 0
  const affordableUnits = minLotCost > 0 ? Math.floor((opts.budget + 1e-9) / minLotCost) : null
  if (opts.requestedBaseUnits > 0) {
    return { effectiveBaseUnits: clamp(Math.round(opts.requestedBaseUnits), 1, 50), autoBaseUnits: false, affordableUnits, cycleUnits }
  }
  const effectiveBaseUnits = affordableUnits === null ? cycleUnits : affordableUnits <= 0 ? 1 : Math.max(1, Math.min(cycleUnits, affordableUnits))
  return { effectiveBaseUnits, autoBaseUnits: true, affordableUnits, cycleUnits }
}

function floorLotQty(targetValue: number, price: number, rule: DvZScoreLotRule): number {
  if (!Number.isFinite(targetValue) || !Number.isFinite(price) || targetValue <= 0 || price <= 0) return 0
  if (rule.minOrderQty <= 0) return targetValue / price
  const raw = targetValue / price + 1e-9
  if (raw < rule.minOrderQty) return 0
  if (rule.qtyStep <= 1) return Math.floor(raw)
  return rule.minOrderQty + Math.floor((raw - rule.minOrderQty) / rule.qtyStep) * rule.qtyStep
}

function buildMarkerRows(event: DvZScoreBuyEvent, totalBudget: number, k: number, autoK: boolean, lotRule: DvZScoreLotRule): Array<{ label: string; value: string }> {
  const isShort = event.side === 'short'
  const basisTag = event.fillBasis === 'intraday' ? '盘中' : event.fillBasis === 'panic-close' ? '恐慌收盘' : '收盘'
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
    rows.push({
      label: isShort ? '对比周定空' : '对比周定投',
      value: `${event.dcaAvgCostAtBar.toFixed(2)} (${event.costAdvBpsAtBar >= 0 ? '+' : ''}${event.costAdvBpsAtBar.toFixed(0)} bps)`,
    })
  }
  rows.push(
    { label: '模型快照', value: `Z=${event.z.toFixed(2)}  θ=${event.theta.toFixed(2)}  VSI=${event.vsi.toFixed(2)}  N=${event.windowN}  K=${k}${autoK ? '(自动)' : ''}` },
    { label: '情绪状态', value: REGIME_LABELS[event.regime] },
  )
  return rows
}

function exactRingSampleStd(ring: Float64Array, mask: number, endIdx: number, count: number): number {
  let sum = 0
  for (let k = endIdx - count + 1; k <= endIdx; k += 1) sum += ring[k & mask]!
  const mean = sum / count
  let sq = 0
  for (let k = endIdx - count + 1; k <= endIdx; k += 1) { const d = ring[k & mask]! - mean; sq += d * d }
  return Math.sqrt(sq / (count - 1))
}

interface BarSnap {
  mu: number; sigma: number; z: number; theta: number; vsi: number
  rHv: number; rAtr: number; atr: number; windowN: number
}

function writeSnap(dst: BarSnap, mu: number, sigma: number, z: number, theta: number, vsi: number, rHv: number, rAtr: number, atr: number, windowN: number): void {
  dst.mu = mu; dst.sigma = sigma; dst.z = z; dst.theta = theta; dst.vsi = vsi
  dst.rHv = rHv; dst.rAtr = rAtr; dst.atr = atr; dst.windowN = windowN
}

interface SimExecState {
  readonly bars: readonly Kline[]; readonly side: DvZScoreSide; readonly isShort: boolean; readonly dir: number
  readonly budget: number; readonly continuous: boolean; readonly lotRule: DvZScoreLotRule
  readonly rejects: DvZScoreRejectCounts; readonly events: DvZScoreBuyEvent[]; readonly markers: IndicatorMarker[]
  readonly winAvgCost: Float64Array; readonly winInvPct: Float64Array
  baseUnits: number; autoBaseUnits: boolean; baseUnitValue: number; maxSingleValue: number
  status: DvZScoreStatus; cashRemaining: number; totalInvested: number; sharesHeld: number; avgCost: number
  lastBuyV: number; lastBuyPrice: number; freezeUntilV: number
  dcaInvested: number; dcaShares: number; modelMaxDrawdownPct: number; dcaMaxDrawdownPct: number
}

type IndicatorBuffers = Record<IndicatorMetricKey, Float64Array>

function executeFill(st: SimExecState, v: number, origIdx: number, fillPrice: number, snap: BarSnap, fillBasis: DvZScoreFillBasis): void {
  const excessZ = Math.max(0, st.dir * snap.z - snap.theta)
  const tier = tierOf(excessZ)
  const mult = multiplierOf(excessZ, tier, st.continuous)
  const targetValue = Math.min(mult * st.baseUnitValue, st.maxSingleValue, st.cashRemaining)
  let sharesDelta = 0
  let orderValue = 0
  if (st.lotRule.minOrderQty > 0) {
    let qty = floorLotQty(targetValue, fillPrice, st.lotRule)
    if (qty === 0 && st.autoBaseUnits && st.lotRule.minOrderQty * fillPrice <= Math.min(st.maxSingleValue, st.cashRemaining) + 1e-6) qty = st.lotRule.minOrderQty
    while (qty > 0 && qty * fillPrice > st.cashRemaining + 1e-6) {
      qty -= st.lotRule.qtyStep <= 1 ? 1 : st.lotRule.qtyStep
      if (qty < st.lotRule.minOrderQty) qty = 0
    }
    if (qty <= 0) {
      st.rejects.insufficientLot += 1
      if (st.sharesHeld > 0 && st.cashRemaining + 1e-6 < st.lotRule.minOrderQty * fillPrice) st.status = 'ACCUMULATION_COMPLETE'
      return
    }
    sharesDelta = qty
    orderValue = Math.min(qty * fillPrice, st.cashRemaining)
  } else {
    orderValue = targetValue
    sharesDelta = orderValue / fillPrice
  }
  if (orderValue <= 0 || sharesDelta <= 0) return

  st.sharesHeld += sharesDelta
  st.totalInvested += orderValue
  st.cashRemaining = Math.max(0, st.budget - st.totalInvested)
  st.avgCost = st.totalInvested / st.sharesHeld
  st.lastBuyV = v
  st.lastBuyPrice = fillPrice
  if (st.cashRemaining <= st.budget * 1e-6) {
    st.cashRemaining = 0; st.totalInvested = st.budget; st.avgCost = st.totalInvested / st.sharesHeld; st.status = 'ACCUMULATION_COMPLETE'
  } else if (st.lotRule.minOrderQty > 0 && st.cashRemaining + 1e-6 < st.lotRule.minOrderQty * fillPrice) {
    st.status = 'ACCUMULATION_COMPLETE'
  }
  const utilizationPct = (st.totalInvested / st.budget) * 100
  const dcaAvgNow = st.dcaShares > 0 ? st.dcaInvested / st.dcaShares : null
  const costAdvNow = dcaAvgNow !== null && dcaAvgNow > 0 ? ((st.dir * (st.avgCost - dcaAvgNow)) / dcaAvgNow) * 10_000 : null
  const event: DvZScoreBuyEvent = {
    side: st.side, fillBasis, barIndex: origIdx, validIndex: v, date: utcDayIso(st.bars[origIdx]!.openTime),
    price: fillPrice, mu: snap.mu, sigma: snap.sigma, z: snap.z, theta: snap.theta,
    vsi: snap.vsi, rHv: snap.rHv, rAtr: snap.rAtr, atr: snap.atr, windowN: snap.windowN,
    regime: regimeOf(snap.vsi, snap.rAtr), tier, multiplier: mult, orderValue, sharesDelta,
    sharesHeldAfter: st.sharesHeld, totalInvestedAfter: st.totalInvested, cashRemainingAfter: st.cashRemaining,
    avgCostAfter: st.avgCost, utilizationPctAfter: utilizationPct,
    dcaAvgCostAtBar: dcaAvgNow, costAdvBpsAtBar: costAdvNow, completedAfter: st.status === 'ACCUMULATION_COMPLETE',
  }
  st.events.push(event)
  const palette = TIER_META[st.side][tier]
  st.markers.push({
    barIndex: origIdx, position: st.isShort ? 'aboveBar' : 'belowBar', shape: st.isShort ? 'arrowDown' : 'arrowUp',
    color: palette.light, darkColor: palette.dark,
    text: `${st.isShort ? 'S' : 'T'}${tier} ${formatCompactAmount(orderValue)}`,
    title: st.status === 'ACCUMULATION_COMPLETE' ? `${palette.title}（已满仓）` : palette.title,
    rows: buildMarkerRows(event, st.budget, st.baseUnits, st.autoBaseUnits, st.lotRule),
  })
}

function runCloseConfirmation(
  st: SimExecState, v: number, origIdx: number, bar: Kline, snap: BarSnap,
  trNow: number, trPrev: number, fillBasis: 'close' | 'panic-close', forcePanicDecel: boolean,
): void {
  const D = DV_ZSCORE_DEFAULTS
  if (st.dir * snap.z < snap.theta) { st.rejects.notOversold += 1; return }
  if (st.lastBuyV >= 0 && (v - st.lastBuyV) < (snap.vsi > 1.25 ? D.cooldownHot : D.cooldownNormal)) { st.rejects.cooldown += 1; return }
  const closeNow = bar.close
  const stepPass = st.sharesHeld === 0
    || st.dir * closeNow >= st.dir * st.lastBuyPrice + D.minStepAtr * snap.atr
    || st.dir * closeNow >= st.dir * st.avgCost + D.avgCostStepAtr * snap.atr
  if (!stepPass) { st.rejects.priceStep += 1; return }
  const isPanic = forcePanicDecel || snap.vsi > D.panicVsi || snap.rAtr > D.panicRatr
  const closePosPass = (st.isShort ? bar.high - closeNow : closeNow - bar.low) / (bar.high - bar.low + D.EPS) >= D.panicClosePos
  if (isPanic && !(v >= 1 && trNow < trPrev) && !closePosPass) { st.rejects.panicDecel += 1; return }
  executeFill(st, v, origIdx, closeNow, snap, fillBasis)
}

function stepCycleStateMachine(
  st: SimExecState, v: number, origIdx: number, windowStartV: number, M: number, bar: Kline, prevBarClose: number,
  curSnap: BarSnap, prevSnap: BarSnap, fillSnap: BarSnap, hasPrevSnap: boolean,
  isIntraday: boolean, strictCausal: boolean, dcaSliceBudget: number,
  trNow: number, trPrev: number, atrNow: number, atrPrev: number,
): void {
  const D = DV_ZSCORE_DEFAULTS
  const closeNow = bar.close
  if ((v - windowStartV) % 5 === 0 && dcaSliceBudget > 0) { st.dcaInvested += dcaSliceBudget; st.dcaShares += dcaSliceBudget / closeNow }
  const gapAtr = isIntraday && v >= 1 ? atrPrev : atrNow
  if (v >= 1 && gapAtr > 0 && st.dir * (bar.open - prevBarClose) > D.gapBreakerAtr * gapAtr) st.freezeUntilV = Math.max(st.freezeUntilV, v + 2)

  if (st.status === 'ACTIVE') {
    const isLastBar = !strictCausal && v === M - 1
    const movePct = prevBarClose > 0 ? Math.abs(closeNow - prevBarClose) / prevBarClose : 0
    const isLimitBoard = bar.high === bar.low && v >= 1 && st.dir * (closeNow - prevBarClose) > 0 && (!isLastBar || movePct >= D.formingLimitBoardPct)

    if (v <= st.freezeUntilV) st.rejects.frozen += 1
    else if (isLimitBoard) st.rejects.limitDown += 1
    else if (isIntraday && hasPrevSnap) {
      if (prevSnap.vsi > D.panicVsi || prevSnap.rAtr > D.panicRatr) {
        runCloseConfirmation(st, v, origIdx, bar, curSnap, trNow, trPrev, 'panic-close', true)
      } else {
        const baseTrigger = prevSnap.mu + st.dir * prevSnap.theta * prevSnap.sigma
        if (!(baseTrigger > 0 && (st.isShort ? bar.high >= baseTrigger : bar.low <= baseTrigger))) {
          st.rejects.notOversold += 1
        } else if (st.lastBuyV >= 0 && (v - st.lastBuyV) < (prevSnap.vsi > 1.25 ? D.cooldownHot : D.cooldownNormal)) {
          st.rejects.cooldown += 1
        } else {
          const effTrig = st.sharesHeld === 0 ? baseTrigger
            : st.isShort
              ? Math.max(baseTrigger, Math.min(st.lastBuyPrice + D.minStepAtr * prevSnap.atr, st.avgCost + D.avgCostStepAtr * prevSnap.atr))
              : Math.min(baseTrigger, Math.max(st.lastBuyPrice - D.minStepAtr * prevSnap.atr, st.avgCost - D.avgCostStepAtr * prevSnap.atr))
          if (!(effTrig > 0 && (st.isShort ? bar.high >= effTrig : bar.low <= effTrig))) {
            st.rejects.priceStep += 1
          } else {
            const fillPrice = st.isShort ? Math.max(bar.open, effTrig) : Math.min(bar.open, effTrig)
            const fillZ = prevSnap.sigma > 0 ? (fillPrice - prevSnap.mu) / prevSnap.sigma : 0
            writeSnap(fillSnap, prevSnap.mu, prevSnap.sigma, fillZ, prevSnap.theta, prevSnap.vsi, prevSnap.rHv, prevSnap.rAtr, prevSnap.atr, prevSnap.windowN)
            executeFill(st, v, origIdx, fillPrice, fillSnap, 'intraday')
          }
        }
      }
    } else {
      runCloseConfirmation(st, v, origIdx, bar, curSnap, trNow, trPrev, 'close', false)
    }
  }
  if (st.sharesHeld > 0 && st.avgCost > 0) {
    const dd = Math.max(0, (st.dir * (closeNow - st.avgCost) / st.avgCost) * 100)
    if (dd > st.modelMaxDrawdownPct) st.modelMaxDrawdownPct = dd
  }
  if (st.dcaShares > 0 && st.dcaInvested > 0) {
    const dcaCostNow = st.dcaInvested / st.dcaShares
    const dcaDd = Math.max(0, (st.dir * (closeNow - dcaCostNow) / dcaCostNow) * 100)
    if (dcaDd > st.dcaMaxDrawdownPct) st.dcaMaxDrawdownPct = dcaDd
  }
}

function fillChunkPrefixes(
  bars: readonly Kline[], validIndices: Int32Array, allValid: boolean, base: number, span: number, anchor: number,
  pPv: Float64Array, pVol: Float64Array, pD: Float64Array, pD2: Float64Array,
): void {
  pPv[0] = 0; pVol[0] = 0; pD[0] = 0; pD2[0] = 0
  let accPv = 0, accVol = 0, accD = 0, accD2 = 0
  for (let k = 0; k < span; k += 1) {
    const idx = base + k
    const b = bars[allValid ? idx : validIndices[idx]!]!
    const c = b.close, d = c - anchor, rawVol = b.volume
    if (rawVol > 0 && rawVol - rawVol === 0) {
      accVol += rawVol
      accPv += ((b.high + b.low + c) / 3 - anchor) * rawVol
    }
    accD += d; accD2 += d * d
    pVol[k + 1] = accVol; pPv[k + 1] = accPv; pD[k + 1] = accD; pD2[k + 1] = accD2
  }
}

function trueRange(h: number, l: number, prevClose: number): number {
  const hl = h - l
  const hc = h >= prevClose ? h - prevClose : prevClose - h
  const lc = l >= prevClose ? l - prevClose : prevClose - l
  return hl > hc ? (hl > lc ? hl : lc) : (hc > lc ? hc : lc)
}

/** 共享 O(N) 核心计算循环（状态机模式止于 windowEndV；惰性指标模式写满紧凑 Float64Array）。 */
function runDvZScoreCore(
  bars: readonly Kline[], validIndices: Int32Array, allValid: boolean, M: number,
  windowStartV: number, windowEndV: number, requestedBaseUnits: number, budget: number, cycle: number,
  lotRule: DvZScoreLotRule, dir: number, isIntraday: boolean, strictCausal: boolean, dcaSliceBudget: number,
  st: SimExecState | null, metricBufs: IndicatorBuffers | null,
): void {
  const D = DV_ZSCORE_DEFAULTS
  const erWin = D.erWindow, hvS = D.hvShort, hvL = D.hvLong, nMin = D.nMin, nMax = D.nMax, nSpan = nMax - nMin
  const atrP = D.atrPeriod, atrPm1 = atrP - 1, eps = D.EPS, invAtrP = 1 / atrP
  const invHvS = 1 / hvS, invHvSm1 = 1 / (hvS - 1), invHvL = 1 / hvL, invHvLm1 = 1 / (hvL - 1)
  const deepDelta = D.stepDeltaZ * 3
  const calcStartV = Math.max(Math.max(hvL, nMax, erWin), windowStartV - 1)
  const endLimit = metricBufs !== null ? M : windowEndV + 1

  const lrRing = new Float64Array(128), natrRing = new Float64Array(128)
  const absDiffRing = new Float64Array(32), closeRing = new Float64Array(32)
  const b0 = bars[allValid ? 0 : validIndices[0]!]!
  let prevClose = b0.close, trNow = b0.high - b0.low, trPrev = 0, trSeed = trNow, atrNow = 0, atrPrev = 0
  let pathSum = 0, lrSumS = 0, lrSumSqS = 0, lrSumL = 0, lrSumSqL = 0, natrSum = 0, natrCount = 0

  const logStart = calcStartV - hvL, hvSStart = calcStartV - hvS, erStart = calcStartV - erWin
  let vWarm = 1

  // 预热快路径：logStart 之前只推 Wilder ATR，跳过全部 Math.log 与环缓冲写入
  if (logStart > atrPm1 + 1) {
    for (; vWarm <= atrPm1; vWarm += 1) {
      const b = bars[allValid ? vWarm : validIndices[vWarm]!]!
      trPrev = trNow
      trNow = trueRange(b.high, b.low, prevClose)
      trSeed += trNow
      if (vWarm === atrPm1) atrNow = trSeed * invAtrP
      prevClose = b.close
    }
    for (; vWarm < logStart; vWarm += 1) {
      const b = bars[allValid ? vWarm : validIndices[vWarm]!]!
      trPrev = trNow; atrPrev = atrNow
      trNow = trueRange(b.high, b.low, prevClose)
      atrNow = (atrNow * atrPm1 + trNow) * invAtrP
      prevClose = b.close
    }
  }

  // 预热尾段（至多 120 根）：精确填充环缓冲与滚动和
  for (; vWarm < calcStartV; vWarm += 1) {
    const b = bars[allValid ? vWarm : validIndices[vWarm]!]!
    const c = b.close
    trPrev = trNow; atrPrev = atrNow
    trNow = trueRange(b.high, b.low, prevClose)
    if (vWarm < atrPm1) {
      trSeed += trNow
    } else {
      atrNow = vWarm === atrPm1 ? (trSeed + trNow) * invAtrP : (atrNow * atrPm1 + trNow) * invAtrP
      if (vWarm >= logStart) {
        const nv = atrNow / c
        natrRing[vWarm & 127] = nv; natrSum += nv; natrCount += 1
      }
    }
    if (vWarm >= logStart) {
      const lr = Math.log(c / prevClose)
      lrRing[vWarm & 127] = lr; lrSumL += lr; lrSumSqL += lr * lr
      if (vWarm >= hvSStart) { lrSumS += lr; lrSumSqS += lr * lr }
    }
    if (vWarm >= erStart) {
      const ad = c >= prevClose ? c - prevClose : prevClose - c
      absDiffRing[vWarm & 31] = ad; pathSum += ad; closeRing[vWarm & 31] = c
    }
    prevClose = c
  }

  const bufLen = CHUNK_SIZE + nMax + 1
  const pPv = new Float64Array(bufLen), pVol = new Float64Array(bufLen)
  const pD = new Float64Array(bufLen), pD2 = new Float64Array(bufLen)
  let hasPrevSnap = false, prevMu = 0, prevSigma = 0, prevTheta = 0
  const prevSnap: BarSnap = { mu: 0, sigma: 0, z: 0, theta: 0, vsi: 0, rHv: 0, rAtr: 0, atr: 0, windowN: nMax }
  const curSnap: BarSnap = { mu: 0, sigma: 0, z: 0, theta: 0, vsi: 0, rHv: 0, rAtr: 0, atr: 0, windowN: nMax }
  const fillSnap: BarSnap = { mu: 0, sigma: 0, z: 0, theta: 0, vsi: 0, rHv: 0, rAtr: 0, atr: 0, windowN: nMax }
  let nextChunk = calcStartV, base = 0, anchor = 0

  for (let v = calcStartV; v < endLimit; v += 1) {
    if (v === nextChunk) {
      const chunkEnd = v + CHUNK_SIZE < endLimit ? v + CHUNK_SIZE : endLimit
      base = v - nMax
      anchor = bars[allValid ? v : validIndices[v]!]!.close
      fillChunkPrefixes(bars, validIndices, allValid, base, chunkEnd - base, anchor, pPv, pVol, pD, pD2)
      nextChunk = chunkEnd
      if (v > calcStartV) {
        const rv = v - 1
        let ps = 0, sS = 0, sqS = 0, sL = 0, sqL = 0, ns = 0
        for (let k = rv - erWin + 1; k <= rv; k += 1) ps += absDiffRing[k & 31]!
        for (let k = rv - hvS + 1; k <= rv; k += 1) { const x = lrRing[k & 127]!; sS += x; sqS += x * x }
        for (let k = rv - hvL + 1; k <= rv; k += 1) { const x = lrRing[k & 127]!; sL += x; sqL += x * x }
        const natrStart = rv - hvL + 1 > atrPm1 ? rv - hvL + 1 : atrPm1
        for (let k = natrStart; k <= rv; k += 1) ns += natrRing[k & 127]!
        pathSum = ps; lrSumS = sS; lrSumSqS = sqS; lrSumL = sL; lrSumSqL = sqL; natrSum = ns; natrCount = rv - natrStart + 1
      }
    }

    const origIdx = allValid ? v : validIndices[v]!
    const bar = bars[origIdx]!
    const c = bar.close, prevBarClose = prevClose, erOldClose = closeRing[(v - erWin) & 31]!
    trPrev = trNow; atrPrev = atrNow
    trNow = trueRange(bar.high, bar.low, prevClose)

    const ad = c >= prevClose ? c - prevClose : prevClose - c
    const oldAd = absDiffRing[(v - erWin) & 31]!
    absDiffRing[v & 31] = ad; pathSum += ad - oldAd

    const lr = Math.log(c / prevClose)
    const oldLrS = lrRing[(v - hvS) & 127]!, oldLrL = lrRing[(v - hvL) & 127]!
    lrRing[v & 127] = lr
    lrSumS += lr - oldLrS; lrSumSqS += lr * lr - oldLrS * oldLrS
    lrSumL += lr - oldLrL; lrSumSqL += lr * lr - oldLrL * oldLrL

    atrNow = (atrNow * atrPm1 + trNow) * invAtrP
    const natrNow = atrNow / c
    if (v >= atrPm1 + hvL) natrSum -= natrRing[(v - hvL) & 127]!
    else natrCount += 1
    natrRing[v & 127] = natrNow; natrSum += natrNow
    closeRing[v & 31] = c; prevClose = c

    // 模块一：ER -> N_t -> 局部平移前缀和 VWAP/SMA
    const netChange = c >= erOldClose ? c - erOldClose : erOldClose - c
    const er = clamp(netChange / (pathSum + eps), 0, 1)
    const nT = clamp(Math.round(nMax - er * nSpan), nMin, nMax)
    const hi = v - base + 1, lo = hi - nT
    const volSum = pVol[hi]! - pVol[lo]!, sumD = pD[hi]! - pD[lo]!, sumD2 = pD2[hi]! - pD2[lo]!
    const mu = volSum > 0 ? anchor + (pPv[hi]! - pPv[lo]!) / volSum : anchor + sumD / nT

    // 模块二：平移展开样本标准差 + 相消精确回退
    const dMu = mu - anchor
    let devSqSum = sumD2 - 2 * dMu * sumD + nT * dMu * dMu
    if (devSqSum < 0 || (sumD2 > 0 && devSqSum <= sumD2 * 1e-6)) {
      devSqSum = 0
      for (let j = v - nT + 1; j <= v; j += 1) { const delta = bars[allValid ? j : validIndices[j]!]!.close - mu; devSqSum += delta * delta }
    }
    const sampleStd = Math.sqrt((devSqSum > 0 ? devSqSum : 0) / (nT > 1 ? nT - 1 : 1))
    const floorSig = D.sigmaFloorRatio * mu
    const sigma = sampleStd > floorSig ? sampleStd : floorSig
    const z = sigma > 0 ? (c - mu) / sigma : 0

    // 模块三：HV20 / HV120 + NATR / SMA120(NATR) -> VSI -> theta
    const varS = (lrSumSqS - lrSumS * lrSumS * invHvS) * invHvSm1
    const stdS = varS < 0 || (lrSumSqS > 0 && varS <= lrSumSqS * 1e-8) ? exactRingSampleStd(lrRing, 127, v, hvS) : Math.sqrt(varS > 0 ? varS : 0)
    const varL = (lrSumSqL - lrSumL * lrSumL * invHvL) * invHvLm1
    const stdL = varL < 0 || (lrSumSqL > 0 && varL <= lrSumSqL * 1e-8) ? exactRingSampleStd(lrRing, 127, v, hvL) : Math.sqrt(varL > 0 ? varL : 0)
    const hvShortVal = stdS * SQRT_252, hvLongVal = stdL * SQRT_252
    const rHv = hvShortVal === 0 && hvLongVal === 0 ? 0 : hvShortVal / (hvLongVal > eps ? hvLongVal : eps)
    const natrLong = natrCount > 0 ? natrSum / natrCount : 0
    const rAtr = natrNow === 0 && natrLong === 0 ? 0 : natrNow / (natrLong > eps ? natrLong : eps)
    const vsi = D.vsiWHv * rHv + D.vsiWAtr * rAtr
    const theta = clamp(D.thetaBase * ((vsi > 0 ? vsi : 0) ** D.thetaGamma), D.thetaMin, D.thetaMax)

    if (v >= windowStartV) {
      const off = v - windowStartV
      if (metricBufs !== null) {
        metricBufs.mu[off] = mu; metricBufs.sigma[off] = sigma; metricBufs.z[off] = z
        metricBufs.rHv[off] = rHv; metricBufs.rAtr[off] = rAtr; metricBufs.atr[off] = atrNow
        metricBufs.vsi[off] = vsi; metricBufs.theta[off] = theta; metricBufs.windowN[off] = nT
        const lMu = isIntraday && hasPrevSnap ? prevMu : mu
        const lSig = isIntraday && hasPrevSnap ? prevSigma : sigma
        const lTh = isIntraday && hasPrevSnap ? prevTheta : theta
        const buyTrig = lMu + dir * lTh * lSig, deepTrig = lMu + dir * (lTh + deepDelta) * lSig
        metricBufs.buyTriggerLine[off] = buyTrig > 0 ? buyTrig : Number.NaN
        metricBufs.deepTriggerLine[off] = deepTrig > 0 ? deepTrig : Number.NaN
      }
      if (st !== null) {
        if (v === windowStartV) {
          const resolved = resolveDvZScoreBaseUnits({ requestedBaseUnits, budget, cycle, refPrice: isIntraday && hasPrevSnap ? prevMu : mu, lotRule })
          st.baseUnits = resolved.effectiveBaseUnits; st.autoBaseUnits = resolved.autoBaseUnits
          st.baseUnitValue = budget / st.baseUnits
          st.maxSingleValue = Math.min(budget, Math.max(st.baseUnitValue, Math.min(3 * st.baseUnitValue, D.maxSingleFlexCapPct * budget)))
        }
        writeSnap(curSnap, mu, sigma, z, theta, vsi, rHv, rAtr, atrNow, nT)
        stepCycleStateMachine(
          st, v, origIdx, windowStartV, M, bar, prevBarClose, curSnap, prevSnap, fillSnap,
          hasPrevSnap, isIntraday, strictCausal, dcaSliceBudget, trNow, trPrev, atrNow, atrPrev,
        )
        st.winAvgCost[off] = st.sharesHeld > 0 ? st.avgCost : Number.NaN
        st.winInvPct[off] = (st.totalInvested / budget) * 100
      }
    }
    prevMu = mu; prevSigma = sigma; prevTheta = theta
    if (st !== null && v < windowEndV) writeSnap(prevSnap, mu, sigma, z, theta, vsi, rHv, rAtr, atrNow, nT)
    hasPrevSnap = true
  }
}

function defineLazyMetric(metrics: DvZScoreMetrics, key: keyof DvZScoreMetrics, build: () => Array<number | undefined>): void {
  Object.defineProperty(metrics, key, {
    enumerable: true,
    configurable: true,
    get() {
      const arr = build()
      Object.defineProperty(metrics, key, { value: arr, writable: true, enumerable: true, configurable: true })
      return arr
    },
    set(val: Array<number | undefined>) {
      Object.defineProperty(metrics, key, { value: val, writable: true, enumerable: true, configurable: true })
    },
  })
}

function makeBlankMetrics(len: number): DvZScoreMetrics {
  const metrics = {} as DvZScoreMetrics
  for (const key of ALL_METRIC_KEYS) defineLazyMetric(metrics, key, () => new Array<number | undefined>(len).fill(undefined))
  return metrics
}

function expandMetricBuffer(
  len: number, M: number, windowStartV: number, bufEndV: number, validIndices: Int32Array, allValid: boolean,
  buf: Float64Array, postVal: number | undefined,
): Array<number | undefined> {
  const arr = new Array<number | undefined>(len)
  if (allValid) {
    for (let i = 0; i < windowStartV; i += 1) arr[i] = undefined
    for (let v = windowStartV; v <= bufEndV; v += 1) { const x = buf[v - windowStartV]!; arr[v] = x - x === 0 ? x : undefined }
    for (let v = bufEndV + 1; v < M; v += 1) arr[v] = postVal
    for (let i = M; i < len; i += 1) arr[i] = undefined
    return arr
  }
  arr.fill(undefined)
  for (let v = windowStartV; v <= bufEndV; v += 1) { const x = buf[v - windowStartV]!; if (x - x === 0) arr[validIndices[v]!] = x }
  if (postVal !== undefined) for (let v = bufEndV + 1; v < M; v += 1) arr[validIndices[v]!] = postVal
  return arr
}

/** 完整执行 DV-ZScore 模型与分批建仓状态机（O(N) 局部锚点前缀和 + 环形缓冲 + 惰性指标序列物化）。 */
export function simulateDvZScore(
  bars: readonly Kline[],
  params: Readonly<Record<string, number>> = {},
  context?: IndicatorComputeContext,
  options: DvZScoreSimulateOptions = {},
): DvZScoreSimulationResult {
  const len = Array.isArray(bars) ? bars.length : 0
  const D = DV_ZSCORE_DEFAULTS
  const strictCausal = options.strictCausal === true
  const isShort = resolveIntParam(params, 'side', D.defaultSide, 0, 1) === 1
  const dir = isShort ? 1 : -1
  const side: DvZScoreSide = isShort ? 'short' : 'long'
  const isIntraday = resolveIntParam(params, 'triggerMode', D.defaultTriggerMode, 0, 1) === 1
  const triggerMode: DvZScoreTriggerMode = isIntraday ? 'intraday' : 'close'
  const budget = resolveIntParam(params, 'budget', D.defaultBudget, 1, 1_000_000_000)
  const cycle = resolveIntParam(params, 'cycle', D.defaultCycle, 10, 500)
  const requestedBaseUnits = resolveIntParam(params, 'baseUnits', D.defaultBaseUnits, 0, 50)
  const startDay = resolveIntParam(params, 'startDay', D.defaultStartDay, 0, 20_991_231)
  const continuous = resolveIntParam(params, 'continuous', D.defaultContinuous, 0, 1) === 1
  const lotRule = resolveDvZScoreLotRule(context)
  const warmupUnits = resolveDvZScoreBaseUnits({ requestedBaseUnits, budget, cycle, refPrice: null, lotRule })
  const rejects: DvZScoreRejectCounts = { notOversold: 0, frozen: 0, limitDown: 0, cooldown: 0, priceStep: 0, panicDecel: 0, insufficientLot: 0 }

  // 因果停牌过滤：全有效快路径零 Int32Array 分配，仅首次遇无效/停牌柱时惰性建索引表。
  let validIndices: Int32Array = EMPTY_I32
  let allValid = true, M = 0, seenPositiveVolume = false
  for (let i = 0; i < len; i += 1) {
    const bar = bars[i]
    let keep = isValidOhlc(bar)
    if (keep) {
      const vol = bar!.volume
      if (vol > 0 && vol - vol === 0) seenPositiveVolume = true
      else if (seenPositiveVolume) {
        if (strictCausal || i !== len - 1) keep = false
        else {
          const prevBar = M > 0 ? bars[allValid ? M - 1 : validIndices[M - 1]!] : undefined
          if (prevBar !== undefined && bar!.open === prevBar.close && bar!.high === prevBar.close && bar!.low === prevBar.close && bar!.close === prevBar.close) keep = false
        }
      }
    }
    if (keep) { if (!allValid) validIndices[M] = i; M += 1 }
    else if (allValid) {
      allValid = false
      validIndices = new Int32Array(len)
      for (let k = 0; k < M; k += 1) validIndices[k] = k
    }
  }

  if (M < DV_ZSCORE_WARMUP_BARS) {
    return {
      side, triggerMode, status: 'WARMUP', validBarCount: M, windowStartBarIndex: null, windowEndBarIndex: null,
      budget, cycle, baseUnits: warmupUnits.effectiveBaseUnits, autoBaseUnits: warmupUnits.autoBaseUnits,
      lotRule, continuous, totalInvested: 0, cashRemaining: budget, sharesHeld: 0, avgCost: null,
      utilizationPct: 0, dcaAvgCost: null, costAdvBps: null, modelMaxDrawdownPct: 0, dcaMaxDrawdownPct: 0,
      events: [], rejects, metrics: makeBlankMetrics(len), markers: [],
    }
  }

  const warmupStartV = DV_ZSCORE_WARMUP_BARS - 1
  let windowStartV = -1, windowEndV = -1
  if (startDay >= 20_000_101 && startDay <= 20_991_231) {
    const startMs = startDayToUtcMs(startDay)
    for (let v = 0; v < M; v += 1) {
      const ot = bars[allValid ? v : validIndices[v]!]!.openTime
      if (startMs !== null ? ot >= startMs : utcDayNum(ot) >= startDay) { windowStartV = Math.max(warmupStartV, v); break }
    }
    if (windowStartV >= warmupStartV && windowStartV < M) windowEndV = Math.min(M - 1, windowStartV + cycle - 1)
    else windowStartV = -1
  } else {
    windowStartV = strictCausal ? warmupStartV : Math.max(warmupStartV, M - cycle)
    windowEndV = M - 1
  }

  const dcaScheduledSlots = windowStartV >= 0 && windowEndV >= windowStartV ? Math.floor((windowEndV - windowStartV) / 5) + 1 : 0
  const dcaSliceBudget = strictCausal ? (windowStartV >= 0 ? budget : 0) : (dcaScheduledSlots > 0 ? budget / dcaScheduledSlots : 0)
  const winLen = windowStartV >= 0 ? windowEndV - windowStartV + 1 : 0
  const winAvgCost = new Float64Array(winLen), winInvPct = new Float64Array(winLen)

  const st: SimExecState = {
    bars, side, isShort, dir, budget, continuous, lotRule, rejects, events: [], markers: [], winAvgCost, winInvPct,
    baseUnits: warmupUnits.effectiveBaseUnits, autoBaseUnits: warmupUnits.autoBaseUnits,
    baseUnitValue: budget / warmupUnits.effectiveBaseUnits, maxSingleValue: budget, status: 'ACTIVE',
    cashRemaining: budget, totalInvested: 0, sharesHeld: 0, avgCost: 0, lastBuyV: -1, lastBuyPrice: 0,
    freezeUntilV: -1, dcaInvested: 0, dcaShares: 0, modelMaxDrawdownPct: 0, dcaMaxDrawdownPct: 0,
  }

  let metrics: DvZScoreMetrics
  if (windowStartV >= 0) {
    runDvZScoreCore(
      bars, validIndices, allValid, M, windowStartV, windowEndV, requestedBaseUnits, budget, cycle,
      lotRule, dir, isIntraday, strictCausal, dcaSliceBudget, st, null,
    )
    const postCycleAvgCost = st.sharesHeld > 0 ? st.avgCost : undefined
    const postCycleInvPct = (st.totalInvested / budget) * 100
    metrics = {} as DvZScoreMetrics
    let cachedBufs: IndicatorBuffers | null = null
    const ensureBufs = (): IndicatorBuffers => {
      if (cachedBufs !== null) return cachedBufs
      const span = M - windowStartV
      const bufs = Object.fromEntries(INDICATOR_METRIC_KEYS.map(k => [k, new Float64Array(span)])) as IndicatorBuffers
      runDvZScoreCore(
        bars, validIndices, allValid, M, windowStartV, windowEndV, requestedBaseUnits, budget, cycle,
        lotRule, dir, isIntraday, strictCausal, 0, null, bufs,
      )
      cachedBufs = bufs
      return bufs
    }
    for (const key of INDICATOR_METRIC_KEYS) {
      defineLazyMetric(metrics, key, () => expandMetricBuffer(len, M, windowStartV, M - 1, validIndices, allValid, ensureBufs()[key], undefined))
    }
    defineLazyMetric(metrics, 'avgCostLine', () => expandMetricBuffer(len, M, windowStartV, windowEndV, validIndices, allValid, winAvgCost, postCycleAvgCost))
    defineLazyMetric(metrics, 'investedPctLine', () => expandMetricBuffer(len, M, windowStartV, windowEndV, validIndices, allValid, winInvPct, postCycleInvPct))
  } else {
    const resolved = resolveDvZScoreBaseUnits({ requestedBaseUnits, budget, cycle, refPrice: null, lotRule })
    st.baseUnits = resolved.effectiveBaseUnits; st.autoBaseUnits = resolved.autoBaseUnits
    metrics = makeBlankMetrics(len)
  }

  const finalAvgCost = st.sharesHeld > 0 ? st.avgCost : null
  const finalDcaAvg = st.dcaShares > 0 ? st.dcaInvested / st.dcaShares : null
  const finalCostAdvBps = finalAvgCost !== null && finalDcaAvg !== null && finalDcaAvg > 0
    ? ((dir * (finalAvgCost - finalDcaAvg)) / finalDcaAvg) * 10_000 : null

  return {
    side, triggerMode, status: st.status, validBarCount: M,
    windowStartBarIndex: windowStartV >= 0 ? (allValid ? windowStartV : validIndices[windowStartV]!) : null,
    windowEndBarIndex: windowEndV >= 0 ? (allValid ? windowEndV : validIndices[windowEndV]!) : null,
    budget, cycle, baseUnits: st.baseUnits, autoBaseUnits: st.autoBaseUnits, lotRule, continuous,
    totalInvested: st.totalInvested, cashRemaining: st.cashRemaining, sharesHeld: st.sharesHeld, avgCost: finalAvgCost,
    utilizationPct: (st.totalInvested / budget) * 100, dcaAvgCost: finalDcaAvg, costAdvBps: finalCostAdvBps,
    modelMaxDrawdownPct: st.modelMaxDrawdownPct, dcaMaxDrawdownPct: st.dcaMaxDrawdownPct,
    events: st.events, rejects, metrics, markers: st.markers,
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
    { key: 'side', label: '建仓方向', default: DV_ZSCORE_DEFAULTS.defaultSide, min: 0, max: 1, optionsSource: 'long-short' },
    { key: 'triggerMode', label: '触发时机', default: DV_ZSCORE_DEFAULTS.defaultTriggerMode, min: 0, max: 1, optionsSource: 'trigger-mode' },
    { key: 'budget', label: '总建仓金额', default: DV_ZSCORE_DEFAULTS.defaultBudget, min: 1, max: 1_000_000_000 },
    { key: 'cycle', label: '建仓周期(日)', default: DV_ZSCORE_DEFAULTS.defaultCycle, min: 10, max: 500 },
    { key: 'baseUnits', label: '基准份数(0自动)', default: DV_ZSCORE_DEFAULTS.defaultBaseUnits, min: 0, max: 50 },
    { key: 'startDay', label: '起始日(0近N日)', default: DV_ZSCORE_DEFAULTS.defaultStartDay, min: 0, max: 20_991_231 },
    { key: 'continuous', label: '连续加码模式', default: DV_ZSCORE_DEFAULTS.defaultContinuous, min: 0, max: 1, optionsSource: 'on-off' },
  ],
  compute(bars, params, context): IndicatorOutput[] {
    const sim = simulateDvZScore(bars, params, context)
    const isShort = sim.side === 'short'
    const accent = isShort ? { light: '#e11d48', dark: '#fb7185' } : { light: '#2563eb', dark: '#60a5fa' }
    const avgPalette = isShort ? { light: '#be123c', dark: '#fda4af' } : { light: '#0d9488', dark: '#2dd4bf' }
    const invPalette = isShort ? { light: '#e11d48', dark: '#fb7185' } : { light: '#0d9488', dark: '#2dd4bf' }
    const line = (key: string, themeColor: { light: string; dark: string }, values: Array<number | undefined>, extra: Partial<IndicatorOutput>): IndicatorOutput =>
      ({ key, kind: 'line', color: themeColor.light, themeColor, values, ...extra })

    return [
      line('均价锚', { light: '#d97706', dark: '#f59e0b' }, sim.metrics.mu, { lineWidth: 1.5, precision: 2 }),
      line(isShort ? '高空线' : '低吸线', accent, sim.metrics.buyTriggerLine, { lineWidth: 1.5, lineStyle: 'dashed', showLastValue: true, precision: 2 }),
      line(isShort ? '极涨线' : '深跌线', { light: '#7c3aed', dark: '#a78bfa' }, sim.metrics.deepTriggerLine, { lineWidth: 1, lineStyle: 'dotted', hideReadout: true, precision: 2 }),
      line(isShort ? '做空均价' : '建仓均价', avgPalette, sim.metrics.avgCostLine, { lineWidth: 2, showLastValue: true, precision: 2, markers: sim.markers }),
      line('Z', { light: '#475569', dark: '#94a3b8' }, sim.metrics.z, { readoutOnly: true, precision: 2 }),
      line('VSI', { light: '#6366f1', dark: '#818cf8' }, sim.metrics.vsi, { readoutOnly: true, precision: 2 }),
      line('已投%', invPalette, sim.metrics.investedPctLine, { readoutOnly: true, precision: 1 }),
    ]
  },
}
