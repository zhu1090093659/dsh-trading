import { getColorPalette, type ColorMode } from './color-mode.ts'
import { FIVE_DAY_INTERVAL } from './five-day-series.ts'
import { fmtPrice, priceDigits } from '@dshtrading/strategies'
import {
  changePercent,
  fmtAxis,
  fmtChange as fmtChangeBase,
  fmtClock,
  fmtCompact,
  fmtCountdown,
  fmtFundingRate,
  fmtPercent,
  type CompactLocale,
} from '../../../dsh-i18n/src/ui/formatters.ts'

export {
  changePercent,
  fmtAxis,
  fmtClock,
  fmtCompact,
  fmtCountdown,
  fmtFundingRate,
  fmtPercent,
  fmtPrice,
  priceDigits,
  type CompactLocale,
}

export function directionColor(value: number, mode: ColorMode = 'red-up'): string {
  const palette = getColorPalette(mode)
  if (value > 0) return palette.upColor
  if (value < 0) return palette.downColor
  return palette.flatColor
}

/** Signed absolute change string using @dshtrading/strategies adaptive tick precision. */
export function fmtChange(value: number | undefined): string {
  return fmtChangeBase(value, fmtPrice)
}

/**
 * 词典哨兵键（dshtrading.market 'fundamentals.scale'）→ 数值单位 locale。
 */
export function scaleLocaleOf(t: (key: 'fundamentals.scale', params?: Record<string, unknown>) => string): CompactLocale {
  const value = t('fundamentals.scale')
  if (value === '万') return 'zh' // i18n-allow: 哨兵值与 zh 词典字面量比对
  if (value === 'B') return 'en'
  console.warn(`[dsh-trading] unexpected fundamentals.scale sentinel: ${JSON.stringify(value)}; falling back to en units`)
  return 'en'
}

/** 分钟级级别集（轴口径：时刻刻度；KDAS 等日线语义动作不适用）。 */
export const INTRADAY_INTERVALS: ReadonlySet<string> = new Set([
  '1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', FIVE_DAY_INTERVAL,
])
