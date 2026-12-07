/**
 * @dshtrading/connector-akshare/rest
 * AkShare A 股宏观与量化另类数据 REST 客户端。
 */

import type { Interval, Kline, Ticker } from '@dshtrading/api'
import {
  TradingServiceError,
  fetchJsonWithTimeout,
  toFiniteNumber,
} from '@dshtrading/api/connector-kit'

export { TradingServiceError }

export const INTERVAL_VOCABULARY = ['1m', '5m', '15m', '30m', '1h', '1d', '1w', '1M'] as const

const KLINES_INTERVAL_SPEC: Readonly<Record<string, { readonly klt: string; readonly stepMs: number }>> = {
  '5m': { klt: '5', stepMs: 5 * 60_000 },
  '15m': { klt: '15', stepMs: 15 * 60_000 },
  '30m': { klt: '30', stepMs: 30 * 60_000 },
  '1h': { klt: '60', stepMs: 60 * 60_000 },
  '1d': { klt: '101', stepMs: 24 * 60 * 60_000 },
  '1w': { klt: '102', stepMs: 7 * 24 * 60 * 60_000 },
  '1M': { klt: '103', stepMs: 30 * 24 * 60 * 60_000 },
}

export const SUPPORTED_KLINES_INTERVALS: readonly string[] = Object.keys(KLINES_INTERVAL_SPEC)

export function resolveKlinesInterval(interval: Interval): { readonly klt: string; readonly stepMs: number } {
  const spec = KLINES_INTERVAL_SPEC[interval]
  if (spec === undefined) {
    throw new TradingServiceError(
      'TRADING_UNSUPPORTED_INTERVAL',
      `AkShare/Eastmoney klines do not serve interval "${String(interval)}"; supported: ${SUPPORTED_KLINES_INTERVALS.join(', ')}`,
    )
  }
  return spec
}

export function toEastmoneySecid(symbol: string): { secid: string; canonical: string } {
  const clean = symbol.trim().toUpperCase()
  let code = clean
  let market = 'SH'
  if (clean.includes('.')) {
    const [rawCode = '', rawMarket = 'SH'] = clean.split('.')
    code = rawCode
    market = rawMarket
  } else if (code.startsWith('0') || code.startsWith('3')) {
    market = 'SZ'
  }
  const prefix = market === 'SH' ? '1' : '0'
  return { secid: `${prefix}.${code}`, canonical: `${code}.${market}` }
}

const QUOTE_FIELDS = 'f1,f2,f3,f5,f12,f13,f14,f18,f124'

interface QuoteListResponse {
  data?: { total?: number; diff?: Array<Record<string, unknown>> } | null
}

function quotePriceScale(decimalDigits: unknown): number {
  const digits = toFiniteNumber(decimalDigits)
  if (digits === undefined || !Number.isInteger(digits) || digits < 0 || digits > 6) return 100
  return 10 ** digits
}

export interface AkshareRestOptions {
  fetchImpl?: typeof fetch
}

export class AkshareRestClient {
  private readonly fetchImpl: typeof fetch

  constructor(options: AkshareRestOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  private requestJson<T>(url: string): Promise<T> {
    return fetchJsonWithTimeout<T>(url, {
      provider: 'Akshare',
      fetchImpl: this.fetchImpl,
      mapStatusError: (status, body) =>
        new TradingServiceError('TRADING_UPSTREAM_ERROR', `Akshare HTTP ${status}: ${body}`),
    })
  }

  async getTicker(symbol: string): Promise<Ticker> {
    const { secid, canonical } = toEastmoneySecid(symbol)
    const url = `https://push2.eastmoney.com/api/qt/ulist.np/get?secids=${secid}&fields=${QUOTE_FIELDS}`
    const res = await this.requestJson<QuoteListResponse>(url)
    const row = res.data?.diff?.[0]
    if (row === undefined) {
      throw new TradingServiceError('TRADING_SYMBOL_NOT_FOUND', `AkShare/Eastmoney quote not found: ${symbol}`)
    }

    const scale = quotePriceScale(row.f1)
    const rawPrice = toFiniteNumber(row.f2)
    const price = rawPrice !== undefined && rawPrice > 0 ? rawPrice / scale : 0
    const prevClose = toFiniteNumber(row.f18)
    const changePercent = toFiniteNumber(row.f3)
    const quoteTime = toFiniteNumber(row.f124)
    const name = typeof row.f14 === 'string' && row.f14.trim() ? row.f14.trim() : undefined

    return {
      symbol: canonical,
      ...(name ? { name } : {}),
      price,
      volume: toFiniteNumber(row.f5) ?? 0,
      timestamp: quoteTime !== undefined && quoteTime > 0 ? quoteTime * 1000 : Date.now(),
      ...(prevClose !== undefined && prevClose > 0 ? { prevClose: prevClose / scale } : {}),
      ...(changePercent !== undefined ? { changePercent: changePercent / 100 } : {}),
    }
  }

  async getKlines(symbol: string, interval: Interval = '1d', limit: number = 100): Promise<Kline[]> {
    const { klt, stepMs } = resolveKlinesInterval(interval)
    const { secid } = toEastmoneySecid(symbol)
    const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&klt=${klt}&fqt=1&lmt=${limit}&fields2=f51,f52,f53,f54,f55,f56`
    const res = await this.requestJson<{ data?: { klines?: string[] } }>(url)
    if (!res.data?.klines) return []

    return res.data.klines.map((line) => {
      const [rawTime = '', rawOpen = '', rawClose = '', rawHigh = '', rawLow = '', rawVol = ''] = line.split(',')
      const openTime = new Date(rawTime.replace(/-/g, '/')).getTime()
      return {
        openTime,
        open: parseFloat(rawOpen),
        close: parseFloat(rawClose),
        high: parseFloat(rawHigh),
        low: parseFloat(rawLow),
        volume: parseFloat(rawVol),
        closeTime: openTime + stepMs - 1,
      }
    })
  }

  async getSectorFundFlow(): Promise<Array<{ name: string; changePercent: number; mainNetInflow: number }>> {
    const url = 'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=10&po=1&np=1&fields=f12,f14,f3,f62&fs=m:90+t:2'
    const res = await this.requestJson<{ data?: { diff?: Array<{ f14: string; f3: number; f62: number }> } }>(url)
    return (res.data?.diff ?? []).map((item) => ({
      name: item.f14,
      changePercent: typeof item.f3 === 'number' ? item.f3 / 100 : 0,
      mainNetInflow: item.f62,
    }))
  }
}

export type { Interval, Kline, Ticker }
