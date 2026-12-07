/**
 * Pure multi-quote intraday math: latest-day filtering, VWAP, future-session whitespace,
 * symmetric price bounds, colored ticks, session break timestamps, and synced crosshair matching.
 */
import type { UTCTimestamp } from 'lightweight-charts'
import type { IndicatorOutput } from '@dshtrading/indicators'
import { chartIntervals } from './five-day-series.ts'
import { MARKET_TIMEZONE, marketLocalDay, marketLocalMinute } from './market-time.ts'
import type { Kline, KlineCapability, MarketId } from './types.ts'

export const INTRADAY_VIEW_INTERVAL = 'intraday'

const INTRADAY_SESSION_SPANS: Partial<Record<MarketId, ReadonlyArray<readonly [number, number]>>> = {
  us: [[570, 960]], cn: [[570, 690], [780, 900]], hk: [[570, 720], [780, 960]],
}
const FUTURES_DAY_SPANS: ReadonlyArray<readonly [number, number]> = [[540, 615], [630, 690], [810, 900]]
const FUTURES_NIGHT_SPANS: ReadonlyArray<readonly [number, number]> = [[1260, 1380]]

export function selectIntradayKlines(market: MarketId, klines: readonly Kline[]): Kline[] {
  if (klines.length === 0) return []
  const tz = MARKET_TIMEZONE[market]
  if (tz === null) return [...klines]
  const lastDay = marketLocalDay(tz, klines[klines.length - 1]!.openTime)
  return klines.filter(b => marketLocalDay(tz, b.openTime) === lastDay)
}

export function computeIntradayVwap(klines: readonly Kline[]): Array<number | undefined> {
  const out: Array<number | undefined> = []
  let cumAmt = 0
  let cumVol = 0
  for (const bar of klines) {
    const vol = Number.isFinite(bar.volume) && bar.volume > 0 ? bar.volume : 0
    const typical = (bar.high + bar.low + bar.close) / 3
    if (vol > 0 && Number.isFinite(typical)) { cumAmt += typical * vol; cumVol += vol }
    out.push(cumVol > 0 ? cumAmt / cumVol : undefined)
  }
  return out
}

export function buildIntradayWhitespace(market: MarketId, klines: readonly Kline[], stepMinutes = 1): UTCTimestamp[] {
  const tz = MARKET_TIMEZONE[market]
  if (tz === null || klines.length === 0) return []
  const last = klines[klines.length - 1]!
  const lastMin = marketLocalMinute(tz, last.openTime)
  const spans = market === 'futures'
    ? (lastMin >= 1200 ? FUTURES_NIGHT_SPANS : lastMin >= 480 && lastMin <= 930 ? FUTURES_DAY_SPANS : undefined)
    : INTRADAY_SESSION_SPANS[market]
  if (!spans?.length) return []
  const step = Math.max(1, Math.round(stepMinutes))
  const out: UTCTimestamp[] = []
  let prevTs = Math.floor(last.openTime / 1000)
  for (const [start, end] of spans) {
    for (let m = start; m <= end; m += step) {
      if (m <= lastMin) continue
      const ts = Math.floor((last.openTime + (m - lastMin) * 60_000) / 1000)
      if (ts > prevTs) { out.push(ts as UTCTimestamp); prevTs = ts }
    }
  }
  return out
}

export interface CellIntervalOptions { primary: string[]; more: string[] }

export function cellIntervalOptions(market: MarketId, capabilities: readonly KlineCapability[] | undefined): CellIntervalOptions {
  const supported = chartIntervals(market, capabilities)
  if (market === 'global') return { primary: [INTRADAY_VIEW_INTERVAL, ...supported.filter(iv => iv === '5m' || iv === '15m')], more: [] }
  const primary = [INTRADAY_VIEW_INTERVAL, '1d', '1w']
  const primarySet = new Set(primary)
  return { primary, more: supported.filter(iv => !primarySet.has(iv)) }
}

export function resolveCellIntervalForMarket(requested: string, market: MarketId, capabilities: readonly KlineCapability[] | undefined): string {
  const opts = cellIntervalOptions(market, capabilities)
  return opts.primary.includes(requested) || opts.more.includes(requested) ? requested : INTRADAY_VIEW_INTERVAL
}

export interface SymmetricPriceBounds { minValue: number; maxValue: number }

export function computeSymmetricBounds(
  bars: readonly { high: number; low: number; close: number }[],
  overlays: ReadonlyArray<{ outputs: readonly IndicatorOutput[] }>,
  ref: number | null | undefined,
): SymmetricPriceBounds | null {
  if (bars.length === 0 || ref == null || !Number.isFinite(ref) || ref <= 0) return null
  let minVal = Number.POSITIVE_INFINITY
  let maxVal = Number.NEGATIVE_INFINITY
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]!
    if (Number.isFinite(b.high) && b.high > maxVal) maxVal = b.high
    if (Number.isFinite(b.low) && b.low < minVal) minVal = b.low
    for (const g of overlays) {
      for (const o of g.outputs) {
        if (o.readoutOnly === true) continue
        const v = o.values[i]
        if (v !== undefined && Number.isFinite(v)) { if (v > maxVal) maxVal = v; if (v < minVal) minVal = v }
      }
    }
  }
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) return null
  const delta = Math.max(Math.abs(maxVal - ref), Math.abs(ref - minVal), ref * 0.001)
  return { minValue: ref - delta, maxValue: ref + delta }
}

export function intradayVisibleLogicalRange(total: number, plotWidthPx: number): { from: number; to: number } | null {
  if (!Number.isFinite(total) || total <= 0) return null
  const safeW = Number.isFinite(plotWidthPx) && plotWidthPx > 120 ? plotWidthPx : 360
  const pad = Math.min(Math.max(2, Math.ceil((18 * total) / safeW)), Math.max(2, Math.ceil(total * 0.12)))
  return { from: 0, to: total - 1 + pad }
}

export interface IntradayColorTick { readonly price: number; readonly direction: 'up' | 'flat' | 'down' }

export function computeIntradayColorTicks(bounds: SymmetricPriceBounds | null, ref: number | null | undefined): IntradayColorTick[] {
  if (bounds === null || ref == null || !Number.isFinite(ref) || ref <= 0) return []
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

export function intradaySessionBreaks(market: MarketId, klines: readonly Kline[], whitespaceTimes: readonly UTCTimestamp[]): UTCTimestamp[] {
  const tz = MARKET_TIMEZONE[market]
  if (tz === null || klines.length === 0) return []
  let breakMin: number | null = market === 'cn' || market === 'hk' ? 780 : null
  if (market === 'futures') {
    const lastMin = marketLocalMinute(tz, klines[klines.length - 1]!.openTime)
    if (lastMin >= 480 && lastMin <= 930) breakMin = 810
  }
  if (breakMin === null || marketLocalMinute(tz, klines[0]!.openTime) >= breakMin) return []
  const timeline: UTCTimestamp[] = klines.map(k => Math.floor(k.openTime / 1000) as UTCTimestamp)
  const seen = new Set<number>(timeline as number[])
  for (const ts of whitespaceTimes) if (!seen.has(ts as number)) { seen.add(ts as number); timeline.push(ts) }
  const hit = timeline.find(ts => marketLocalMinute(tz, (ts as number) * 1000) >= breakMin!)
  return hit !== undefined ? [hit] : []
}

const INTERVAL_TOLERANCE_SEC: Record<string, number> = {
  [INTRADAY_VIEW_INTERVAL]: 60, '1m': 60, '3m': 180, '5m': 300, '10m': 600, '15m': 900,
  '30m': 1800, '1h': 3600, '4h': 14400, '1d': 86400, '1w': 604800, '1M': 2678400, '5d': 300,
}

export const intervalToleranceSec = (interval: string): number => INTERVAL_TOLERANCE_SEC[interval] ?? 300

export function matchSyncedBarIndex(bars: readonly { time: UTCTimestamp }[], targetTime: UTCTimestamp, maxDiffSec: number): number | null {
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
    if (diff <= maxDiffSec && diff < bestDiff) { bestDiff = diff; bestIdx = idx }
  }
  return bestIdx
}
