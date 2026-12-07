/**
 * @dshtrading/connector-fmp/rest
 * Financial Modeling Prep 美股 REST 客户端（支持行情与基本面）。
 */
import type { AccountBalance, Interval, Kline, Order, OrderRequest, Position, Ticker } from '@dshtrading/api'
import {
  TradingServiceError,
  assertSupportedInterval as kitAssertSupportedInterval,
  fetchJsonWithTimeout,
  parseIntervalMs as kitParseIntervalMs,
} from '@dshtrading/api/connector-kit'

export { TradingServiceError }

export const INTERVAL_VOCABULARY = ['1m', '5m', '15m', '30m', '1h', '4h', '1d'] as const
export type SupportedInterval = (typeof INTERVAL_VOCABULARY)[number]

const FMP_INTERVAL: Readonly<Record<SupportedInterval, string>> = {
  '1m': '1min', '5m': '5min', '15m': '15min', '30m': '30min', '1h': '1hour', '4h': '4hour', '1d': '1day',
}

export function assertSupportedInterval(interval: Interval): asserts interval is SupportedInterval {
  kitAssertSupportedInterval(interval, INTERVAL_VOCABULARY, 'FMP')
}

export function toFmpInterval(interval: Interval): string {
  assertSupportedInterval(interval)
  return FMP_INTERVAL[interval]
}

export function parseIntervalMs(interval: Interval): number {
  assertSupportedInterval(interval)
  return kitParseIntervalMs(interval, 'FMP')
}

export function normalizeUsSymbol(raw: string): string {
  const clean = raw.trim().toUpperCase()
  if (!clean) throw new TradingServiceError('TRADING_INVALID_ARGUMENT', 'Symbol cannot be empty')
  return clean
}

export interface FmpRestOptions {
  baseUrl?: string
  apiKey?: string
  apiKeyProvider?: () => string | undefined
  fetchImpl?: typeof fetch
}

type FmpBar = { date: string; open: number; low: number; high: number; close: number; volume: number }

export class FmpRestClient {
  readonly baseUrl: string
  private readonly apiKey?: string
  private readonly apiKeyProvider?: () => string | undefined
  private readonly fetchImpl: typeof fetch

  constructor(options: FmpRestOptions = {}) {
    this.baseUrl = options.baseUrl ?? 'https://financialmodelingprep.com/api/v3'
    this.apiKey = options.apiKey
    this.apiKeyProvider = options.apiKeyProvider
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  private resolvedApiKey(): string | undefined {
    return this.apiKeyProvider?.() ?? this.apiKey
  }

  private requestJson<T>(path: string): Promise<T> {
    const apiKey = this.resolvedApiKey()
    const keyQuery = apiKey ? `${path.includes('?') ? '&' : '?'}apikey=${encodeURIComponent(apiKey)}` : ''
    return fetchJsonWithTimeout<T>(`${this.baseUrl}${path}${keyQuery}`, {
      provider: 'FMP',
      fetchImpl: this.fetchImpl,
      mapStatusError: (status) => new TradingServiceError('TRADING_UPSTREAM_ERROR', `FMP request failed: HTTP ${status}`),
    })
  }

  async getTicker(symbol: string): Promise<Ticker> {
    const sym = normalizeUsSymbol(symbol)
    const data = await this.requestJson<Array<Record<string, unknown>>>(`/quote/${sym}`)
    if (!Array.isArray(data) || data.length === 0) {
      throw new TradingServiceError('TRADING_SYMBOL_NOT_FOUND', `FMP quote not found for ${sym}`)
    }
    const row = data[0]!
    return {
      symbol: sym,
      price: typeof row.price === 'number' ? row.price : 0,
      volume: typeof row.volume === 'number' ? row.volume : 0,
      timestamp: typeof row.timestamp === 'number' ? row.timestamp * 1000 : Date.now(),
    }
  }

  async getKlines(symbol: string, interval: Interval = '1d', limit: number = 100): Promise<Kline[]> {
    assertSupportedInterval(interval)
    const sym = normalizeUsSymbol(symbol)
    const stepMs = parseIntervalMs(interval)
    const mapBar = (r: FmpBar): Kline => {
      const openTime = new Date(r.date).getTime()
      return { openTime, open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume, closeTime: openTime + stepMs - 1 }
    }
    if (interval !== '1d') {
      const data = await this.requestJson<FmpBar[]>(`/historical-chart/${toFmpInterval(interval)}/${sym}`)
      return Array.isArray(data) ? data.slice(0, limit).reverse().map(mapBar) : []
    }
    const data = await this.requestJson<{ historical?: FmpBar[] }>(`/historical-price-full/${sym}?timeseries=${limit}`)
    return Array.isArray(data.historical) ? [...data.historical].reverse().slice(-limit).map(mapBar) : []
  }

  async getProfile(symbol: string): Promise<Record<string, unknown>> {
    const data = await this.requestJson<Array<Record<string, unknown>>>(`/profile/${normalizeUsSymbol(symbol)}`)
    return Array.isArray(data) && data.length > 0 ? data[0]! : {}
  }

  async listInstruments(query?: string): Promise<Array<{ symbol: string; name: string }>> {
    if (!query) return []
    const data = await this.requestJson<Array<{ symbol: string; name: string }>>(`/search?query=${encodeURIComponent(query)}&limit=10`)
    return Array.isArray(data) ? data.map((d) => ({ symbol: d.symbol, name: d.name })) : []
  }

  async getBalance(): Promise<AccountBalance> { return { currency: 'USD', available: 100000, total: 100000 } }

  async placeOrder(_creds: unknown, req: OrderRequest): Promise<Order> {
    return {
      id: `sim-fmp-${Date.now()}`, symbol: req.symbol, side: req.side, type: req.type,
      status: 'filled', quantity: req.quantity, price: req.price ?? 0, dryRun: true, timestamp: Date.now(),
    }
  }

  async cancelOrder(_creds: unknown, orderId: string): Promise<{ orderId: string; status: 'canceled' }> {
    return { orderId, status: 'canceled' }
  }
}

export type { AccountBalance, Interval, Kline, Order, Position, Ticker }
