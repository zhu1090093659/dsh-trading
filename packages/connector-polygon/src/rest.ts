/**
 * @dshtrading/connector-polygon/rest
 * Polygon.io (Massive) 美股/全球高频 REST 客户端。
 */
import type { AccountBalance, Interval, Kline, Order, OrderRequest, Position, Ticker } from '@dshtrading/api'
import {
  TradingServiceError,
  assertSupportedInterval as kitAssertSupportedInterval,
  fetchJsonWithTimeout,
  parseIntervalMs as kitParseIntervalMs,
} from '@dshtrading/api/connector-kit'

export { TradingServiceError }

export const INTERVAL_VOCABULARY = ['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M'] as const
export type SupportedInterval = (typeof INTERVAL_VOCABULARY)[number]

const POLYGON_TIMESPAN: Readonly<Record<SupportedInterval, { multiplier: number; timespan: string }>> = {
  '1m': { multiplier: 1, timespan: 'minute' }, '5m': { multiplier: 5, timespan: 'minute' },
  '15m': { multiplier: 15, timespan: 'minute' }, '30m': { multiplier: 30, timespan: 'minute' },
  '1h': { multiplier: 1, timespan: 'hour' }, '4h': { multiplier: 4, timespan: 'hour' },
  '1d': { multiplier: 1, timespan: 'day' }, '1w': { multiplier: 1, timespan: 'week' },
  '1M': { multiplier: 1, timespan: 'month' },
}

export function assertSupportedInterval(interval: Interval): asserts interval is SupportedInterval {
  kitAssertSupportedInterval(interval, INTERVAL_VOCABULARY, 'Polygon')
}

export function toPolygonTimespan(interval: Interval): { multiplier: number; timespan: string } {
  assertSupportedInterval(interval)
  return POLYGON_TIMESPAN[interval]
}

export function parseIntervalMs(interval: Interval): number {
  assertSupportedInterval(interval)
  return kitParseIntervalMs(interval, 'Polygon')
}

export function normalizeUsSymbol(raw: string): string {
  const clean = raw.trim().toUpperCase()
  if (!clean) throw new TradingServiceError('TRADING_INVALID_ARGUMENT', 'Symbol cannot be empty')
  return clean
}

export interface PolygonRestOptions {
  baseUrl?: string
  apiKey?: string
  apiKeyProvider?: () => string | undefined
  fetchImpl?: typeof fetch
}

type PolygonAgg = { c: number; h: number; l: number; o: number; v: number; t: number }

export class PolygonRestClient {
  readonly baseUrl: string
  private readonly apiKey?: string
  private readonly apiKeyProvider?: () => string | undefined
  private readonly fetchImpl: typeof fetch

  constructor(options: PolygonRestOptions = {}) {
    this.baseUrl = options.baseUrl ?? 'https://api.polygon.io'
    this.apiKey = options.apiKey
    this.apiKeyProvider = options.apiKeyProvider
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  private resolvedApiKey(): string | undefined {
    return this.apiKeyProvider?.() ?? this.apiKey
  }

  private requestJson<T>(path: string): Promise<T> {
    const apiKey = this.resolvedApiKey()
    const keyQuery = apiKey ? `${path.includes('?') ? '&' : '?'}apiKey=${encodeURIComponent(apiKey)}` : ''
    return fetchJsonWithTimeout<T>(`${this.baseUrl}${path}${keyQuery}`, {
      provider: 'Polygon',
      fetchImpl: this.fetchImpl,
      mapStatusError: (status) => new TradingServiceError('TRADING_UPSTREAM_ERROR', `Polygon HTTP ${status}`),
    })
  }

  async getTicker(symbol: string): Promise<Ticker> {
    const sym = normalizeUsSymbol(symbol)
    const data = await this.requestJson<{ results?: PolygonAgg[] }>(`/v2/aggs/ticker/${sym}/prev`)
    const row = data.results?.[0]
    if (!row) throw new TradingServiceError('TRADING_SYMBOL_NOT_FOUND', `Polygon quote not found for ${sym}`)
    return { symbol: sym, price: row.c, volume: row.v, timestamp: row.t }
  }

  async getKlines(symbol: string, interval: Interval = '1d', limit: number = 100): Promise<Kline[]> {
    assertSupportedInterval(interval)
    const sym = normalizeUsSymbol(symbol)
    const { multiplier, timespan } = toPolygonTimespan(interval)
    const stepMs = parseIntervalMs(interval)
    const toDate = new Date().toISOString().slice(0, 10)
    const fromDate = new Date(Date.now() - limit * stepMs * 2).toISOString().slice(0, 10)
    const data = await this.requestJson<{ results?: PolygonAgg[] }>(
      `/v2/aggs/ticker/${sym}/range/${multiplier}/${timespan}/${fromDate}/${toDate}?limit=${limit}&sort=asc`,
    )
    if (!Array.isArray(data.results)) return []
    return data.results.map((r) => ({
      openTime: r.t, open: r.o, high: r.h, low: r.l, close: r.c, volume: r.v, closeTime: r.t + stepMs - 1,
    }))
  }

  async getTickerDetails(symbol: string): Promise<Record<string, unknown>> {
    const data = await this.requestJson<{ results?: Record<string, unknown> }>(`/v3/reference/tickers/${normalizeUsSymbol(symbol)}`)
    return data.results ?? {}
  }

  async getBalance(): Promise<AccountBalance> { return { currency: 'USD', available: 100000, total: 100000 } }

  async placeOrder(_creds: unknown, req: OrderRequest): Promise<Order> {
    return {
      id: `sim-polygon-${Date.now()}`, symbol: req.symbol, side: req.side, type: req.type,
      status: 'filled', quantity: req.quantity, price: req.price ?? 0, dryRun: true, timestamp: Date.now(),
    }
  }

  async cancelOrder(_creds: unknown, orderId: string): Promise<{ orderId: string; status: 'canceled' }> {
    return { orderId, status: 'canceled' }
  }
}

export type { AccountBalance, Interval, Kline, Order, Position, Ticker }
