/**
 * 「ETF 托底」纯函数面：白名单解析、上游响应解析、规模/深度/广度计算。
 */
import type { EtfRescuePoint } from '@dshtrading/api'
import { isRecord, toFiniteNumber } from '@dshtrading/api/connector-kit'
import { unzipSync } from 'fflate'

export const ETF_RESCUE_START_DATE = '2023-01-01'
export const ETF_RESCUE_DEPTH_INDEX_CODE = '000300'

export interface EtfRescueBasket {
  readonly indexCode: string
  readonly indexName: string
  readonly depthLabel: string
  readonly exchange: 'sh' | 'sz'
  readonly listedSince: string
  readonly etfs: readonly string[]
}

export const ETF_RESCUE_BASKETS: readonly EtfRescueBasket[] = [
  { indexCode: '000016', indexName: '上证50', depthLabel: '上证50ETF', exchange: 'sh', listedSince: ETF_RESCUE_START_DATE, etfs: ['510050'] },
  { indexCode: '000300', indexName: '沪深300', depthLabel: '沪深300ETF', exchange: 'sh', listedSince: ETF_RESCUE_START_DATE, etfs: ['510300', '510310', '510330', '159919'] },
  { indexCode: '000510', indexName: '中证A500', depthLabel: '中证A500ETF', exchange: 'sh', listedSince: '2024-09-23', etfs: ['563360', '512050', '159338'] },
  { indexCode: '000905', indexName: '中证500', depthLabel: '中证500ETF', exchange: 'sh', listedSince: ETF_RESCUE_START_DATE, etfs: ['510500', '159922'] },
  { indexCode: '000852', indexName: '中证1000', depthLabel: '中证1000ETF', exchange: 'sh', listedSince: ETF_RESCUE_START_DATE, etfs: ['512100', '159845'] },
  { indexCode: '000688', indexName: '科创50', depthLabel: '科创50ETF', exchange: 'sh', listedSince: ETF_RESCUE_START_DATE, etfs: ['588000', '588080'] },
  { indexCode: '399006', indexName: '创业板指', depthLabel: '创业板ETF', exchange: 'sz', listedSince: ETF_RESCUE_START_DATE, etfs: ['159915'] },
]

export const ETF_RESCUE_OTHER_BASKETS: readonly EtfRescueBasket[] = ETF_RESCUE_BASKETS.filter((b) => b.indexCode !== ETF_RESCUE_DEPTH_INDEX_CODE)
export const ETF_RESCUE_ALL_SHARE_INDEX_CODE = '000985'
export const ETF_RESCUE_ALL_SHARE_BASKET: EtfRescueBasket = {
  indexCode: ETF_RESCUE_ALL_SHARE_INDEX_CODE, indexName: '中证全指', depthLabel: '全市场宽基ETF', exchange: 'sh',
  listedSince: ETF_RESCUE_START_DATE, etfs: [...new Set(ETF_RESCUE_BASKETS.flatMap((b) => b.etfs))],
}
export const ETF_RESCUE_INDEX_BASKETS: readonly EtfRescueBasket[] = [...ETF_RESCUE_BASKETS, ETF_RESCUE_ALL_SHARE_BASKET]
export const ETF_RESCUE_BASKET_CODES: readonly string[] = [...new Set(ETF_RESCUE_BASKETS.flatMap((b) => b.etfs))]
const ETF_RESCUE_SSE_CODES = ETF_RESCUE_BASKET_CODES.filter((c) => c.startsWith('5'))
const ETF_RESCUE_SZSE_CODES = ETF_RESCUE_BASKET_CODES.filter((c) => !c.startsWith('5'))

export const ETF_RESCUE_ETF_LISTED_SINCE: Readonly<Record<string, string>> = {
  '159338': '2024-10-14', '563360': '2024-10-15', '512050': '2024-11-15',
}

export const etfListedSince = (code: string): string => ETF_RESCUE_ETF_LISTED_SINCE[code] ?? ETF_RESCUE_START_DATE
export const expectedEtfCodesAt = (codes: readonly string[], date: string): readonly string[] => codes.filter((c) => etfListedSince(c) <= date)
export const expectedExchangeCodesAt = (exchange: 'sse' | 'szse', date: string): readonly string[] =>
  expectedEtfCodesAt(exchange === 'sse' ? ETF_RESCUE_SSE_CODES : ETF_RESCUE_SZSE_CODES, date)

export function hasCompleteExchangeShares(exchange: 'sse' | 'szse', date: string, shares: Readonly<Record<string, number>>): boolean {
  const expected = expectedExchangeCodesAt(exchange, date)
  return expected.length > 0 && expected.every((c) => { const v = shares[c]; return typeof v === 'number' && Number.isFinite(v) && v > 0 })
}

export const isEtfRescueBasketCode = (code: string): boolean => ETF_RESCUE_BASKET_CODES.includes(code)
export const findEtfRescueBasket = (indexCode: string): EtfRescueBasket | undefined => ETF_RESCUE_INDEX_BASKETS.find((b) => b.indexCode === indexCode)

export interface EtfRescueSymbol { readonly code: string; readonly market: 'SH' | 'SZ'; readonly canonical: string }
export interface EtfRescueResolution { readonly symbol: string; readonly basket: EtfRescueBasket | undefined }

export function normalizeEtfRescueSymbol(symbol: string): EtfRescueSymbol | undefined {
  const clean = symbol.trim().toUpperCase()
  const codeMatch = /(\d{6})/.exec(clean)
  if (codeMatch === null) return undefined
  const code = codeMatch[1] as string
  const suffix = /\.(SH|SZ|SS)$/.exec(clean)
  let market: 'SH' | 'SZ'
  if (suffix !== null) market = suffix[1] === 'SZ' ? 'SZ' : 'SH'
  else if (/^(SH|SZ)\d{6}$/.test(clean)) market = clean.startsWith('SZ') ? 'SZ' : 'SH'
  else {
    const basket = findEtfRescueBasket(code)
    market = basket ? (basket.exchange === 'sz' ? 'SZ' : 'SH') : (/^[569]/.test(code) ? 'SH' : 'SZ')
  }
  return { code, market, canonical: `${code}.${market}` }
}

export function resolveEtfRescueTarget(symbol: string): EtfRescueResolution {
  const parsed = normalizeEtfRescueSymbol(symbol)
  return parsed === undefined ? { symbol: symbol.trim().toUpperCase(), basket: undefined } : { symbol: parsed.canonical, basket: findEtfRescueBasket(parsed.code) }
}

export function tradingDateMs(date: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return Number.NaN
  const ms = Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)))
  return new Date(ms).toISOString().slice(0, 10) === date ? ms : Number.NaN
}

export const isTradingDate = (date: string): boolean => !Number.isNaN(tradingDateMs(date))
export const addDays = (date: string, days: number): string => new Date(tradingDateMs(date) + days * 86_400_000).toISOString().slice(0, 10)

export function parseSseEtfShares(payload: unknown, includeCode: (code: string) => boolean = isEtfRescueBasketCode): Record<string, number> {
  const result = (payload as { result?: unknown } | null | undefined)?.result
  if (!Array.isArray(result)) throw new Error('SSE ETF shares payload has no result[]')
  const shares: Record<string, number> = {}
  for (const raw of result) {
    if (!isRecord(raw)) continue
    const code = typeof raw.SEC_CODE === 'string' ? raw.SEC_CODE.trim() : ''
    const volume = toFiniteNumber(raw.TOT_VOL)
    if (/^\d{6}$/.test(code) && includeCode(code) && volume !== undefined && volume > 0) shares[code] = volume * 10_000
  }
  return shares
}

const XML_ENTITY: Readonly<Record<string, string>> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" }
const decodeEntities = (text: string): string => text.replace(/&(?:amp|lt|gt|quot|apos);/g, (e) => XML_ENTITY[e] ?? e)

function cellText(body: string): string | undefined {
  const m = /<t[^>]*>([\s\S]*?)<\/t>/.exec(body) ?? /<v>([\s\S]*?)<\/v>/.exec(body)
  return m === null ? undefined : decodeEntities(m[1] as string)
}

export function parseSzseSheetXml(xml: string, includeCode: (code: string) => boolean = isEtfRescueBasketCode): Record<string, Record<string, number>> {
  const byDate: Record<string, Record<string, number>> = {}
  for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: Record<string, string> = {}
    for (const cm of (rowMatch[1] ?? '').matchAll(/<c\s+r="([A-Z]+)\d+"[^>]*>([\s\S]*?)<\/c>/g)) {
      const text = cellText(cm[2] ?? '')
      if (text !== undefined) cells[cm[1] as string] = text
    }
    const date = (cells.A ?? '').trim()
    const code = (cells.B ?? '').trim()
    const shares = toFiniteNumber(cells.D)
    if (!isTradingDate(date) || !/^\d{6}$/.test(code) || !includeCode(code) || shares === undefined || shares <= 0) continue
    ;(byDate[date] ??= {})[code] = shares
  }
  return byDate
}

export function readXlsxSheet(xlsx: Uint8Array): string {
  const files = unzipSync(xlsx)
  const key = Object.keys(files).find((n) => /(^|\/)worksheets\/sheet1\.xml$/.test(n))
  const sheet = key === undefined ? undefined : files[key]
  if (sheet === undefined) throw new Error('xlsx archive has no worksheets/sheet1.xml')
  return new TextDecoder().decode(sheet)
}

export const parseSzseEtfShares = (xlsx: Uint8Array, includeCode: (code: string) => boolean = isEtfRescueBasketCode): Record<string, Record<string, number>> =>
  parseSzseSheetXml(readXlsxSheet(xlsx), includeCode)

export function parseFundNavPayload(payload: unknown): Record<string, number> {
  const data = (payload as { Data?: unknown } | null | undefined)?.Data
  if (!isRecord(data)) return {}
  const list = data.LSJZList
  if (list === undefined || list === null) return {}
  if (!Array.isArray(list)) throw new Error('fund lsjz payload has non-array LSJZList')
  const navs: Record<string, number> = {}
  for (const raw of list) {
    if (!isRecord(raw)) continue
    const date = typeof raw.FSRQ === 'string' ? raw.FSRQ.trim() : ''
    const nav = toFiniteNumber(raw.DWJZ)
    if (isTradingDate(date) && nav !== undefined && nav > 0) navs[date] = nav
  }
  return navs
}

export function parseTencentIndexCloses(payload: unknown, quoteKey: string): Record<string, number> {
  const data = (payload as { data?: unknown } | null | undefined)?.data
  if (!isRecord(data)) return {}
  const series = data[quoteKey]
  if (!isRecord(series)) return {}
  const list = Array.isArray(series.day) ? series.day : Array.isArray(series.qfqday) ? series.qfqday : undefined
  if (list === undefined) return {}
  const closes: Record<string, number> = {}
  for (const raw of list) {
    if (!Array.isArray(raw)) continue
    const date = typeof raw[0] === 'string' ? raw[0].trim() : ''
    const close = toFiniteNumber(raw[2])
    if (isTradingDate(date) && close !== undefined && close > 0) closes[date] = close
  }
  return closes
}

export interface IndexCalibrationReading {
  readonly close: number
  readonly floatMarketCap: number
  readonly source: 'push2-stock-get' | 'push2-ulist'
}

export function parseIndexCalibration(payload: unknown): IndexCalibrationReading | undefined {
  const data = (payload as { data?: unknown } | null | undefined)?.data
  if (!isRecord(data)) return undefined
  const f43 = toFiniteNumber(data.f43), f117 = toFiniteNumber(data.f117)
  if (f43 !== undefined && f43 > 0 && f117 !== undefined && f117 > 0) return { close: f43 / 100, floatMarketCap: f117, source: 'push2-stock-get' }
  if (Array.isArray(data.diff) && isRecord(data.diff[0])) {
    const f2 = toFiniteNumber(data.diff[0].f2), f21 = toFiniteNumber(data.diff[0].f21)
    if (f2 !== undefined && f2 > 0 && f21 !== undefined && f21 > 0) return { close: f2 / 100, floatMarketCap: f21, source: 'push2-ulist' }
  }
  return undefined
}

type NumberSeries = Readonly<Record<string, number>>
type SeriesByKey = Readonly<Record<string, NumberSeries>>

export function etfScaleAt(code: string, date: string, sharesByCode: SeriesByKey, navByCode: SeriesByKey): number | undefined {
  const shares = sharesByCode[code]?.[date], nav = navByCode[code]?.[date]
  return shares !== undefined && nav !== undefined && Number.isFinite(shares) && Number.isFinite(nav) && shares > 0 && nav > 0
    ? shares * nav : undefined
}

export function basketScaleAt(basket: EtfRescueBasket, date: string, sharesByCode: SeriesByKey, navByCode: SeriesByKey): { readonly scale: number; readonly contributors: number } | undefined {
  let scale = 0, contributors = 0
  for (const code of basket.etfs) {
    const v = etfScaleAt(code, date, sharesByCode, navByCode)
    if (v !== undefined) { scale += v; contributors += 1 }
  }
  return contributors === 0 ? undefined : { scale, contributors }
}

export interface EtfRescueSeries {
  readonly targetIndexCode: string
  readonly sharesByCode: SeriesByKey
  readonly navByCode: SeriesByKey
  readonly closeByIndex: SeriesByKey
  readonly kByIndex: NumberSeries
  readonly startDate?: string
  readonly endDate?: string
}

function completeBasketScaleAt(basket: EtfRescueBasket, date: string, sharesByCode: SeriesByKey, navByCode: SeriesByKey): { readonly scale: number; readonly contributors: number } | undefined {
  const expected = new Set(expectedEtfCodesAt(basket.etfs, date))
  let scale = 0, contributors = 0
  for (const code of basket.etfs) {
    const v = etfScaleAt(code, date, sharesByCode, navByCode)
    if (v === undefined) {
      if (expected.has(code)) return undefined
      continue
    }
    scale += v; contributors += 1
  }
  return { scale, contributors }
}

export function computeEtfRescuePoints(series: EtfRescueSeries): EtfRescuePoint[] {
  const startDate = series.startDate ?? ETF_RESCUE_START_DATE
  const target = findEtfRescueBasket(series.targetIndexCode)
  if (target === undefined) return []
  const targetCloses = series.closeByIndex[series.targetIndexCode] ?? {}
  const dates = Object.keys(targetCloses)
    .filter((d) => d >= startDate && (series.endDate === undefined || d <= series.endDate))
    .sort()
  const posFinite = (v: number | undefined): v is number => v !== undefined && Number.isFinite(v) && v > 0

  const points: EtfRescuePoint[] = []
  for (const date of dates) {
    if (date < target.listedSince) continue
    const targetClose = targetCloses[date], targetK = series.kByIndex[series.targetIndexCode]
    if (!posFinite(targetClose) || !posFinite(targetK)) continue
    const targetMcap = targetK * targetClose
    const targetBasket = completeBasketScaleAt(target, date, series.sharesByCode, series.navByCode)
    if (!targetBasket || targetBasket.contributors === 0 || !(targetBasket.scale > 0) || !(targetMcap > 0)) continue

    let breadthScale = 0, breadthContributors = 0, breadthMcap = 0, breadthComplete = true
    for (const other of ETF_RESCUE_OTHER_BASKETS) {
      if (date < other.listedSince) continue
      const close = (series.closeByIndex[other.indexCode] ?? {})[date], k = series.kByIndex[other.indexCode]
      const basket = posFinite(close) && posFinite(k) ? completeBasketScaleAt(other, date, series.sharesByCode, series.navByCode) : undefined
      if (basket === undefined) { breadthComplete = false; break }
      breadthMcap += k! * close!; breadthScale += basket.scale; breadthContributors += basket.contributors
    }
    if (!breadthComplete || breadthContributors === 0 || !(breadthMcap > 0) || !(breadthScale > 0)) continue
    const depthPct = (targetBasket.scale / targetMcap) * 100
    const breadthPct = (breadthScale / breadthMcap) * 100
    if (Number.isFinite(depthPct) && Number.isFinite(breadthPct) && depthPct > 0 && breadthPct > 0) {
      points.push({ date: tradingDateMs(date), depthPct, breadthPct })
    }
  }
  return points
}
