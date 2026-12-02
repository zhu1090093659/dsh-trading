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
