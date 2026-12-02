/**
 * 多股同列纯计算工具：当日分时筛选、VWAP 均价、未来交易时段 whitespace 锚点、
 * 对称坐标范围与每格周期选项（零 DOM/React/网络依赖，vitest 直测）。
 */
import type { UTCTimestamp } from 'lightweight-charts'
import type { IndicatorOutput } from '@dshtrading/indicators'
import { chartIntervals } from './five-day-series.ts'
import { MARKET_TIMEZONE, marketLocalDay, marketLocalMinute } from './market-time.ts'
import type { Kline, KlineCapability, MarketId } from './types.ts'

/** 多股同列客户端分时视图周期键（与连接器 '1m'/'1d' 等区分）。 */
export const INTRADAY_VIEW_INTERVAL = 'intraday'

/** 常规分时交易时段（市场本地分钟 since 00:00）。 */
const INTRADAY_SESSION_SPANS: Partial<Record<MarketId, ReadonlyArray<readonly [number, number]>>> = {
  us: [[570, 960]],
  cn: [[570, 690], [780, 900]],
  hk: [[570, 720], [780, 960]],
}

const FUTURES_DAY_SPANS: ReadonlyArray<readonly [number, number]> = [[540, 615], [630, 690], [810, 900]]
const FUTURES_NIGHT_SPANS: ReadonlyArray<readonly [number, number]> = [[1260, 1380]]

/**
 * 从原始分钟 K 线中筛出「最近一个交易日」的分时序列。
 * - 股票/期货（有明确本地时区）：按最后一根 bar 的市场本地日历日筛选。
 * - crypto/global（7×24 / 跨时区连续交易，tz === null）：原样保留窗口内所有 bar。
 */
export function selectIntradayKlines(market: MarketId, klines: readonly Kline[]): Kline[] {
  if (klines.length === 0) return []
  const tz = MARKET_TIMEZONE[market]
  if (tz === null) return [...klines]
  const last = klines[klines.length - 1]
  if (last === undefined) return []
  const lastDay = marketLocalDay(tz, last.openTime)
  return klines.filter(bar => marketLocalDay(tz, bar.openTime) === lastDay)
}

/**
 * 盘中成交均价（VWAP）：累计 `((high + low + close) / 3) * volume / cumVolume`。
 * 累计成交量为 0（开盘竞价无量或停牌零量点）时对应位置返回 undefined，不造假均价。
 */
export function computeIntradayVwap(klines: readonly Kline[]): Array<number | undefined> {
  const out: Array<number | undefined> = []
  let cumAmount = 0
  let cumVolume = 0
  for (const bar of klines) {
    const vol = Number.isFinite(bar.volume) && bar.volume > 0 ? bar.volume : 0
    const typical = (bar.high + bar.low + bar.close) / 3
    if (vol > 0 && Number.isFinite(typical)) {
      cumAmount += typical * vol
      cumVolume += vol
    }
    out.push(cumVolume > 0 ? cumAmount / cumVolume : undefined)
  }
  return out
}

/**
 * 为分时图构造右侧未开盘时段的空白时间点（UTCTimestamp 升序），
 * 让轻量图表横轴呈现完整交易日（如 A 股 09:30 → 15:00），而不是把盘中前半天拉满全宽。
 * crypto/global 滚动/跨时区市场返回空数组；午休时段按时段表自然跳过。
 */
export function buildIntradayWhitespace(
  market: MarketId,
  klines: readonly Kline[],
  stepMinutes = 1,
): UTCTimestamp[] {
  const tz = MARKET_TIMEZONE[market]
  if (tz === null || klines.length === 0) return []
  const last = klines[klines.length - 1]
  if (last === undefined) return []

  const lastLocalMin = marketLocalMinute(tz, last.openTime)
  let spans: ReadonlyArray<readonly [number, number]> | undefined
  if (market === 'futures') {
    if (lastLocalMin >= 1200) spans = FUTURES_NIGHT_SPANS
    else if (lastLocalMin >= 480 && lastLocalMin <= 930) spans = FUTURES_DAY_SPANS
    else return []
  } else {
    spans = INTRADAY_SESSION_SPANS[market]
  }
  if (spans === undefined || spans.length === 0) return []

  const step = Math.max(1, Math.round(stepMinutes))
  const lastTimeSec = Math.floor(last.openTime / 1000)
  const out: UTCTimestamp[] = []
  let prevTs = lastTimeSec

  for (const [start, end] of spans) {
    for (let m = start; m <= end; m += step) {
      if (m <= lastLocalMin) continue
      const ts = Math.floor((last.openTime + (m - lastLocalMin) * 60_000) / 1000)
      if (ts > prevTs) {
        out.push(ts as UTCTimestamp)
        prevTs = ts
      }
    }
  }
  return out
}

export interface CellIntervalOptions {
  primary: string[]
  more: string[]
}

/**
 * 单格周期导航配置：主胶囊列（最多 3 个常用按钮）+ 「更多」下拉列表。
 * global 市场结构性不支持日K/周K，主栏改为分时 + 分钟粒度。
 */
export function cellIntervalOptions(
  market: MarketId,
  capabilities: readonly KlineCapability[] | undefined,
): CellIntervalOptions {
  const supported = chartIntervals(market, capabilities)
  if (market === 'global') {
    const primary = [INTRADAY_VIEW_INTERVAL, ...supported.filter(iv => iv === '5m' || iv === '15m')]
    return {
      primary,
      more: [],
    }
  }
  const primary = [INTRADAY_VIEW_INTERVAL, '1d', '1w']
  const primarySet = new Set(primary)
  return {
    primary,
    more: supported.filter(iv => !primarySet.has(iv)),
  }
}

/**
 * 将请求的周期校验收敛到目标市场合法集内；不支持时回落分时视图。
 */
export function resolveCellIntervalForMarket(
  requested: string,
  market: MarketId,
  capabilities: readonly KlineCapability[] | undefined,
): string {
  const opts = cellIntervalOptions(market, capabilities)
  if (opts.primary.includes(requested) || opts.more.includes(requested)) return requested
  return INTRADAY_VIEW_INTERVAL
}

export interface SymmetricPriceBounds {
  minValue: number
  maxValue: number
}

/**
 * 分时图围绕昨收基准价的对称上下界：保证 0.00% 与昨收水平虚线始终位于画布垂直中线。
 * 当数据极值等于昨收时保留 ±0.1% 的最小对称包络，防止零跨度塌缩。
 */
export function computeSymmetricBounds(
  bars: readonly { high: number; low: number; close: number }[],
  overlays: ReadonlyArray<{ outputs: readonly IndicatorOutput[] }>,
  ref: number | null | undefined,
): SymmetricPriceBounds | null {
  if (bars.length === 0 || ref === null || ref === undefined || !Number.isFinite(ref) || ref <= 0) {
    return null
  }
  let minVal = Number.POSITIVE_INFINITY
  let maxVal = Number.NEGATIVE_INFINITY
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]
    if (bar === undefined) continue
    if (Number.isFinite(bar.high) && bar.high > maxVal) maxVal = bar.high
    if (Number.isFinite(bar.low) && bar.low < minVal) minVal = bar.low
    for (const group of overlays) {
      for (const output of group.outputs) {
        if (output.readoutOnly === true) continue
        const v = output.values[i]
        if (v !== undefined && Number.isFinite(v)) {
          if (v > maxVal) maxVal = v
          if (v < minVal) minVal = v
        }
      }
    }
  }
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) return null
  const maxDelta = Math.max(Math.abs(maxVal - ref), Math.abs(ref - minVal), ref * 0.001)
  return { minValue: ref - maxDelta, maxValue: ref + maxDelta }
}

/**
 * 分时逻辑可视范围：开盘首根锚定 left edge（from = 0），右侧预留约 18px 等效逻辑槽，
 * 避免 15:00 / 16:00 等收盘时间刻度被右轴分隔线裁半。
 */
export function intradayVisibleLogicalRange(
  total: number,
  plotWidthPx: number,
): { from: number; to: number } | null {
  if (!Number.isFinite(total) || total <= 0) return null
  const safeWidth = Number.isFinite(plotWidthPx) && plotWidthPx > 120 ? plotWidthPx : 360
  const rightPadBars = Math.min(
    Math.max(2, Math.ceil((18 * total) / safeWidth)),
    Math.max(2, Math.ceil(total * 0.12)),
  )
  return { from: 0, to: total - 1 + rightPadBars }
}

export interface IntradayColorTick {
  readonly price: number
  readonly direction: 'up' | 'flat' | 'down'
}

/**
 * 分时左右双轴 5 档对称分色刻度（+max / +mid / 0.00% / -mid / -max），
 * 与 computeSymmetricBounds 保持同一套垂直比例。
 */
export function computeIntradayColorTicks(
  bounds: SymmetricPriceBounds | null,
  ref: number | null | undefined,
): IntradayColorTick[] {
  if (bounds === null || ref === null || ref === undefined || !Number.isFinite(ref) || ref <= 0) {
    return []
  }
  const half = Math.max(Math.abs(bounds.maxValue - ref), Math.abs(ref - bounds.minValue))
  if (!Number.isFinite(half) || half <= 0) return []
  return [
    { price: ref + half, direction: 'up' },
    { price: ref + half * 0.5, direction: 'up' },
    { price: ref, direction: 'flat' },
    { price: ref - half * 0.5, direction: 'down' },
    { price: ref - half, direction: 'down' },
  ]
}

/**
 * 分时午休分界竖线时间点：A 股/港股为 13:00（780 min），国内期货日盘为 13:30（810 min）；
 * 美股、crypto、global 及期货夜盘无午休分段，返回空数组。
 */
export function intradaySessionBreaks(
  market: MarketId,
  klines: readonly Kline[],
  whitespaceTimes: readonly UTCTimestamp[],
): UTCTimestamp[] {
  const tz = MARKET_TIMEZONE[market]
  if (tz === null || klines.length === 0) return []
  let breakMin: number | null = null
  if (market === 'cn' || market === 'hk') {
    breakMin = 780
  } else if (market === 'futures') {
    const last = klines[klines.length - 1]
    if (last === undefined) return []
    const lastMin = marketLocalMinute(tz, last.openTime)
    if (lastMin >= 480 && lastMin <= 930) breakMin = 810
  }
  if (breakMin === null) return []

  const firstBar = klines[0]
  if (firstBar === undefined || marketLocalMinute(tz, firstBar.openTime) >= breakMin) return []

  const timeline: UTCTimestamp[] = klines.map(k => Math.floor(k.openTime / 1000) as UTCTimestamp)
  const seen = new Set<number>(timeline as number[])
  for (const ts of whitespaceTimes) {
    if (!seen.has(ts as number)) {
      seen.add(ts as number)
      timeline.push(ts)
    }
  }
  for (const ts of timeline) {
    if (marketLocalMinute(tz, (ts as number) * 1000) >= breakMin) {
      return [ts]
    }
  }
  return []
}

const INTERVAL_TOLERANCE_SEC: Record<string, number> = {
  [INTRADAY_VIEW_INTERVAL]: 60,
  '1m': 60,
  '3m': 180,
  '5m': 300,
  '10m': 600,
  '15m': 900,
  '30m': 1800,
  '1h': 3600,
  '4h': 14400,
  '1d': 86400,
  '1w': 604800,
  '1M': 2678400,
  '5d': 300,
}

/** 根据周期键推导十字线时间对齐容差（秒）。 */
export function intervalToleranceSec(interval: string): number {
  return INTERVAL_TOLERANCE_SEC[interval] ?? 300
}

/**
 * 二分查找升序 bars 中与 targetTime 最接近且差值不超过 maxDiffSec 的下标。
 */
export function matchSyncedBarIndex(
  bars: readonly { time: UTCTimestamp }[],
  targetTime: UTCTimestamp,
  maxDiffSec: number,
): number | null {
  if (bars.length === 0 || !Number.isFinite(maxDiffSec) || maxDiffSec < 0) return null
  const target = targetTime as number
  let lo = 0
  let hi = bars.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if ((bars[mid]!.time as number) < target) lo = mid + 1
    else hi = mid
  }
  let bestIdx: number | null = null
  let bestDiff = Number.POSITIVE_INFINITY
  for (const idx of [lo - 1, lo]) {
    if (idx < 0 || idx >= bars.length) continue
    const diff = Math.abs((bars[idx]!.time as number) - target)
    if (diff <= maxDiffSec && diff < bestDiff) {
      bestDiff = diff
      bestIdx = idx
    }
  }
  return bestIdx
}
