/**
 * Shared helpers for QuoteStage, MultiQuoteStage, MultiQuoteCell, and MultiQuoteSymbolPicker.
 */
import { ColorType, CrosshairMode, LineStyle } from 'lightweight-charts'
import { AXIS_FONT_FAMILY, AXIS_FONT_SIZE, AXIS_SCALE_MARGIN } from './axis-width.ts'
import type { MarketLocaleKey } from './contract.ts'
import {
  FIVE_DAY_INTERVAL, fiveDayDayStarts, fiveDayDisplayRange, toFiveDayBars, type FiveDayBar,
} from './five-day-series.ts'
import { INTRADAY_VIEW_INTERVAL } from './multi-quote-intraday.ts'
import { rowsFor, type Watchlists } from './store.ts'
import type { Instrument, Kline, MarketId, Ticker } from './types.ts'
import { fiveDayVolumeTierBarAux } from './volume-tier-bar-aux.ts'

export const INTERVAL_LOCALE_KEY: Record<string, MarketLocaleKey> = {
  '1m': 'interval.1m',
  '3m': 'interval.3m',
  '5m': 'interval.5m',
  '10m': 'interval.10m',
  '15m': 'interval.15m',
  '30m': 'interval.30m',
  '1h': 'interval.1h',
  '4h': 'interval.4h',
  '1d': 'interval.1d',
  '1w': 'interval.1w',
  '1M': 'interval.1M',
  '5d': 'interval.5d',
  [INTRADAY_VIEW_INTERVAL]: 'multiQuote.interval.intraday',
}

export function resolveDisplayName(
  instrument: Instrument | null | undefined,
  ticker: Ticker | null | undefined,
  symbol: string | undefined,
): string {
  const rawName = instrument?.name
  const isPlaceholder = !rawName || rawName === symbol || /\(A股\)|\(港股\)/.test(rawName) // i18n-allow: 数据源占位名匹配谓词（"xx (A股)"），非 UI 文案
  const tickerName = (ticker as { name?: string } | null | undefined)?.name
  return !isPlaceholder ? rawName : (tickerName || rawName || symbol || '')
}

export function flattenWatchlists(watchlists: Watchlists, markets: readonly MarketId[]): Instrument[] {
  const out: Instrument[] = []
  const seen = new Set<string>()
  for (const market of markets) {
    for (const row of rowsFor(watchlists, market)) {
      const key = `${row.market}:${row.symbol}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(row)
    }
  }
  return out
}

export interface FiveDaySliceResult {
  fiveDayBars: FiveDayBar[] | null
  seriesKlines: Kline[] | null
  fiveDayProps: { dayStarts: number[] } | undefined
  fiveDayBarAux: ReturnType<typeof fiveDayVolumeTierBarAux> | undefined
}

export function deriveFiveDaySlice(
  klines: Kline[] | null,
  klinesInterval: string | null,
  activeInterval: string,
  market: MarketId | undefined,
  displayDays: number,
): FiveDaySliceResult {
  const fiveDayBars = activeInterval === FIVE_DAY_INTERVAL && klinesInterval === FIVE_DAY_INTERVAL && klines !== null && market !== undefined
    ? toFiveDayBars(market, klines)
    : null
  if (klines === null || fiveDayBars === null) {
    return { fiveDayBars: null, seriesKlines: klines, fiveDayProps: undefined, fiveDayBarAux: undefined }
  }
  const range = fiveDayDisplayRange(fiveDayBars, displayDays)
  const offset = klines.length - fiveDayBars.length
  const seriesKlines = range.start === 0 && offset === 0
    ? klines
    : klines.slice(range.start + offset, range.end + offset)
  const windowBars = fiveDayBars.length === 0 ? null : fiveDayBars.slice(range.start, range.end)
  return {
    fiveDayBars,
    seriesKlines,
    fiveDayProps: windowBars === null ? undefined : { dayStarts: fiveDayDayStarts(windowBars).map(ms => Math.floor(ms / 1000)) },
    fiveDayBarAux: windowBars === null ? undefined : fiveDayVolumeTierBarAux(windowBars.map(b => b.tier)),
  }
}

export const TIME_SCALE_GEOMETRY = {
  rightOffset: 6,
  barSpacing: 9,
  minBarSpacing: 0.5,
  fixLeftEdge: true,
  fixRightEdge: true,
  shiftVisibleRangeOnNewBar: true,
} as const

export function getChartThemeVisualOptions(dark: boolean) {
  const c = dark
    ? { bg: '#131722', text: '#787b86', sep: '#2a2e39', sepHov: '#363a45', gridV: '#1e222d', gridH: '#1e222d', border: '#2a2e39', cross: '#787b86', labelBg: '#2a2e39' }
    : { bg: '#ffffff', text: '#5f6672', sep: '#e3e6ea', sepHov: '#c8cdd4', gridV: '#f5f6f8', gridH: '#f0f2f5', border: '#e5e7eb', cross: '#8e95a3', labelBg: '#1a1e24' }
  const crossLine = { color: c.cross, width: 1 as const, style: LineStyle.Dashed, labelBackgroundColor: c.labelBg }
  const scaleMargins = { top: AXIS_SCALE_MARGIN, bottom: AXIS_SCALE_MARGIN }
  return {
    layout: {
      background: { type: ColorType.Solid, color: c.bg },
      textColor: c.text,
      fontSize: AXIS_FONT_SIZE,
      fontFamily: AXIS_FONT_FAMILY,
      panes: { separatorColor: c.sep, separatorHoverColor: c.sepHov, enableResize: true },
    },
    grid: { vertLines: { color: c.gridV }, horzLines: { color: c.gridH } },
    leftPriceScale: { visible: true, borderColor: c.border, scaleMargins, entireTextOnly: true },
    rightPriceScale: { borderColor: c.border, scaleMargins, entireTextOnly: true },
    timeScale: { borderColor: c.border },
    crosshair: { mode: CrosshairMode.Normal, vertLine: { ...crossLine }, horzLine: { ...crossLine } },
  } as const
}

export function getChartThemeOptions(dark: boolean) {
  const visual = getChartThemeVisualOptions(dark)
  return { autoSize: true, ...visual, timeScale: { ...TIME_SCALE_GEOMETRY, ...visual.timeScale } }
}
