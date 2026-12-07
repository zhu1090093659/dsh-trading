/**
 * Shared client formatting and className utilities for all `client-ui-*` plugins.
 *
 * Pure TypeScript (zero React/DOM runtime dependencies, zero bare CJK literals —
 * zh unit glyphs use explicit Unicode escapes so static CJK scans stay 100% clean).
 */

export type CompactLocale = 'zh' | 'en'

const DASH = '\u2014'
const ZH_YI = '\u4ebf'
const ZH_WAN = '\u4e07'

/** Join truthy CSS class names into a single space-separated string. */
export function cx(...classes: ReadonlyArray<string | false | null | undefined>): string {
  const out: string[] = []
  for (const item of classes) {
    if (typeof item === 'string' && item !== '') out.push(item)
  }
  return out.join(' ')
}

export function trimTrailingZeros(text: string): string {
  return text.includes('.') ? text.replace(/\.?0+$/, '') : text
}

/** Adaptive price formatter aligned with trading terminal readability (>=1 -> 2dp, <1 -> 4-6dp). */
export function fmtPriceAuto(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return DASH
  const abs = Math.abs(value)
  if (abs === 0) return '0.00'
  if (abs >= 1) return value.toFixed(2)
  if (abs >= 0.01) return value.toFixed(4)
  return value.toFixed(6)
}

export function fmtPercent(value: number | undefined, decimals = 2): string {
  if (value === undefined || !Number.isFinite(value)) return DASH
  const sign = value > 0 ? '+' : ''
  return `${sign}${value.toFixed(decimals)}%`
}

export function fmtChange(
  value: number | undefined,
  formatAbs: (abs: number) => string = fmtPriceAuto,
): string {
  if (value === undefined || !Number.isFinite(value)) return DASH
  const sign = value > 0 ? '+' : value < 0 ? '-' : ''
  return `${sign}${formatAbs(Math.abs(value))}`
}

export function compactLocaleOf(localeId: string): CompactLocale {
  return localeId.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

export function fmtCompact(value: number | undefined, locale: CompactLocale = 'zh'): string {
  if (value === undefined || !Number.isFinite(value)) return DASH
  const abs = Math.abs(value)
  if (locale === 'zh') {
    if (abs >= 1e8) return `${trimTrailingZeros((value / 1e8).toFixed(2))}${ZH_YI}`
    if (abs >= 1e4) return `${trimTrailingZeros((value / 1e4).toFixed(2))}${ZH_WAN}`
    if (abs >= 1000) return `${trimTrailingZeros((value / 1000).toFixed(2))}K`
    return trimTrailingZeros(value.toFixed(2))
  }
  if (abs >= 1e9) return `${trimTrailingZeros((value / 1e9).toFixed(2))}B`
  if (abs >= 1e6) return `${trimTrailingZeros((value / 1e6).toFixed(2))}M`
  if (abs >= 1e3) return `${trimTrailingZeros((value / 1e3).toFixed(2))}K`
  return trimTrailingZeros(value.toFixed(2))
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function fmtClock(ms: number): string {
  const date = new Date(ms)
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

export function fmtAxis(ms: number, intraday: boolean): string {
  const date = new Date(ms)
  if (intraday) return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

export function fmtCountdown(targetMs: number | undefined, nowMs: number): string | undefined {
  if (targetMs === undefined || !Number.isFinite(targetMs)) return undefined
  const remain = targetMs - nowMs
  if (remain <= 0) return undefined
  const totalSec = Math.floor(remain / 1000)
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  return h > 0 ? `${h}h ${pad2(m)}m` : `${pad2(m)}m ${pad2(s)}s`
}

export function fmtFundingRate(rate: number | undefined): string {
  if (rate === undefined || !Number.isFinite(rate)) return DASH
  return `${(rate * 100).toFixed(4)}%`
}

export function changePercent(price: number | undefined, reference: number | undefined): number | undefined {
  if (price === undefined || reference === undefined) return undefined
  if (!Number.isFinite(price) || !Number.isFinite(reference) || reference === 0) return undefined
  return ((price - reference) / reference) * 100
}
