/**
 * @dshtrading/connector-finnhub/rest
 * Finnhub 美股/外汇/加密 REST 客户端（支持 Quote 与 Candles）。
 */
import type { AccountBalance, Interval, Kline, Order, OrderRequest, Position, StockFundamentals, Ticker } from '@dshtrading/api'
import {
  TradingServiceError,
  fetchJsonWithTimeout,
  parseIntervalSeconds as kitParseIntervalSeconds,
} from '@dshtrading/api/connector-kit'

export { TradingServiceError }

export const INTERVAL_VOCABULARY = ['1m', '5m', '15m', '30m', '1h', '1d', '1w', '1M'] as const

const FINNHUB_RESOLUTION: Readonly<Record<string, string>> = {
  '1m': '1', '5m': '5', '15m': '15', '30m': '30', '1h': '60', '1d': 'D', '1w': 'W', '1M': 'M',
}

export function toFinnhubResolution(interval: Interval): string {
  const mapped = FINNHUB_RESOLUTION[interval]
  if (mapped === undefined) {
    throw new TradingServiceError('TRADING_UNSUPPORTED_INTERVAL', `Finnhub: unsupported interval "${interval}"`)
  }
  return mapped
}

export function parseIntervalSeconds(interval: Interval): number {
  return kitParseIntervalSeconds(interval, 'Finnhub')
}

export function normalizeUsSymbol(raw: string): string {
  const clean = raw.trim().toUpperCase()
  if (!clean) throw new TradingServiceError('TRADING_INVALID_ARGUMENT', 'Symbol cannot be empty')
  return clean
}

export interface FinnhubRestOptions {
  baseUrl?: string
  apiKey?: string
  apiKeyProvider?: () => string | undefined
  fetchImpl?: typeof fetch
}

export class FinnhubRestClient {
  readonly baseUrl: string
  private readonly apiKey?: string
  private readonly apiKeyProvider?: () => string | undefined
  private readonly fetchImpl: typeof fetch

  constructor(options: FinnhubRestOptions = {}) {
    this.baseUrl = options.baseUrl ?? 'https://finnhub.io/api/v1'
    this.apiKey = options.apiKey
    this.apiKeyProvider = options.apiKeyProvider
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  private resolvedApiKey(): string | undefined {
    return this.apiKeyProvider?.() ?? this.apiKey
  }

  private requestJson<T>(path: string): Promise<T> {
    const apiKey = this.resolvedApiKey()
    const tokenQuery = apiKey ? `${path.includes('?') ? '&' : '?'}token=${encodeURIComponent(apiKey)}` : ''
    return fetchJsonWithTimeout<T>(`${this.baseUrl}${path}${tokenQuery}`, {
      provider: 'Finnhub',
      fetchImpl: this.fetchImpl,
      mapStatusError: (status) => new TradingServiceError('TRADING_UPSTREAM_ERROR', `Finnhub request failed: HTTP ${status}`),
    })
  }

  async getTicker(symbol: string): Promise<Ticker> {
    const sym = normalizeUsSymbol(symbol)
    const data = await this.requestJson<{ c?: number; t?: number }>(`/quote?symbol=${sym}`)
    if (data.c === undefined || data.c === 0) {
      throw new TradingServiceError('TRADING_SYMBOL_NOT_FOUND', `Finnhub quote not found for ${sym}`)
    }
    return { symbol: sym, price: data.c, timestamp: typeof data.t === 'number' && data.t > 0 ? data.t * 1000 : Date.now() }
  }

  async getKlines(symbol: string, interval: Interval = '1d', limit: number = 100): Promise<Kline[]> {
    const sym = normalizeUsSymbol(symbol)
    const resolution = toFinnhubResolution(interval)
    const stepSec = parseIntervalSeconds(interval)
    const nowSec = Math.floor(Date.now() / 1000)
    const data = await this.requestJson<{ s: string; c?: number[]; h?: number[]; l?: number[]; o?: number[]; t?: number[]; v?: number[] }>(
      `/stock/candle?symbol=${sym}&resolution=${resolution}&from=${nowSec - limit * stepSec * 2}&to=${nowSec}`,
    )
    if (data.s !== 'ok' || !Array.isArray(data.t) || data.t.length === 0) return []
    const startIdx = data.t.length - Math.min(data.t.length, limit)
    const klines: Kline[] = []
    for (let i = startIdx; i < data.t.length; i++) {
      const openTime = data.t[i]! * 1000
      klines.push({
        openTime, open: data.o?.[i] ?? 0, high: data.h?.[i] ?? 0, low: data.l?.[i] ?? 0,
        close: data.c?.[i] ?? 0, volume: data.v?.[i] ?? 0, closeTime: openTime + stepSec * 1000 - 1,
      })
    }
    return klines
  }

  async getNews(symbol: string): Promise<Array<Record<string, unknown>>> {
    const sym = normalizeUsSymbol(symbol)
    const today = new Date().toISOString().slice(0, 10)
    const from = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10)
    const data = await this.requestJson<Array<Record<string, unknown>>>(`/company-news?symbol=${sym}&from=${from}&to=${today}`)
    return Array.isArray(data) ? data.slice(0, 10) : []
  }

  async getFundamentals(symbol: string): Promise<StockFundamentals> {
    const sym = normalizeUsSymbol(symbol)
    const data = await this.requestJson<{ metric?: Record<string, number> }>(`/stock/metric?symbol=${sym}&metric=all`).catch(() => ({ metric: undefined }))
    const m = data?.metric ?? {}
    return {
      symbol: sym, peTtm: m.peNormalizedAnnual ?? m.peTTM ?? m.peBasicExclExtraTTM,
      pb: m.pbAnnual ?? m.pbTTM, ps: m.psTTM ?? m.psAnnual, dividendYield: m.dividendYieldIndicatedAnnual,
      fiftyTwoWeekHigh: m['52WeekHigh'], fiftyTwoWeekLow: m['52WeekLow'],
      marketCap: m.marketCapitalization ? m.marketCapitalization * 1_000_000 : undefined, timestamp: Date.now(),
    }
  }

  async listInstruments(query?: string): Promise<Array<{ symbol: string; name: string }>> {
    if (!query) return []
    const data = await this.requestJson<{ result?: Array<{ symbol: string; description: string }> }>(`/search?q=${encodeURIComponent(query)}`)
    return (data.result ?? []).map((r) => ({ symbol: r.symbol, name: r.description }))
  }

  async getBalance(): Promise<AccountBalance> { return { currency: 'USD', available: 100000, total: 100000 } }

  async placeOrder(_creds: unknown, req: OrderRequest): Promise<Order> {
    return {
      id: `sim-finnhub-${Date.now()}`, symbol: req.symbol, side: req.side, type: req.type,
      status: 'filled', quantity: req.quantity, price: req.price ?? 0, dryRun: true, timestamp: Date.now(),
    }
  }

  async cancelOrder(_creds: unknown, orderId: string): Promise<{ orderId: string; status: 'canceled' }> {
    return { orderId, status: 'canceled' }
  }
}

export type { AccountBalance, Interval, Kline, Order, Position, Ticker }
