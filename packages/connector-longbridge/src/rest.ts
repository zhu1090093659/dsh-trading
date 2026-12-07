import * as crypto from 'node:crypto'
import type {
  AccountBalance,
  Interval,
  Kline,
  Order,
  OrderRequest,
  Position,
  Ticker,
} from '@dshtrading/api'
import {
  TradingServiceError,
  assertSupportedInterval as kitAssertSupportedInterval,
  fetchJsonWithTimeout,
  parseIntervalMs as kitParseIntervalMs,
} from '@dshtrading/api/connector-kit'

export { TradingServiceError }

export const INTERVAL_VOCABULARY = ['1m', '5m', '15m', '30m', '1h', '1d', '1w', '1M'] as const

export type SupportedInterval = (typeof INTERVAL_VOCABULARY)[number]

const PERIOD_MAP: Record<SupportedInterval, string> = {
  '1m': '1m',
  '5m': '5m',
  '15m': '15m',
  '30m': '30m',
  '1h': '60m',
  '1d': 'day',
  '1w': 'week',
  '1M': 'month',
}

export function assertSupportedInterval(interval: Interval): asserts interval is SupportedInterval {
  try {
    kitAssertSupportedInterval(interval, INTERVAL_VOCABULARY, 'Longbridge')
  } catch {
    throw new TradingServiceError(
      'TRADING_UNSUPPORTED_INTERVAL',
      `Longbridge upstream does not serve interval "${interval}"; supported: ${INTERVAL_VOCABULARY.join(', ')}`,
    )
  }
}

export function toLongbridgePeriod(interval: Interval): string {
  assertSupportedInterval(interval)
  return PERIOD_MAP[interval]
}

export function parseIntervalMs(interval: Interval): number {
  assertSupportedInterval(interval)
  return kitParseIntervalMs(interval, 'Longbridge')
}

export function toLongbridgeSymbol(raw: string): { symbol: string; canonical: string } {
  const clean = raw.trim().toUpperCase()
  if (clean.endsWith('.HK')) {
    const num = clean.replace('.HK', '').padStart(5, '0')
    return { symbol: `${num}.HK`, canonical: `${num}.HK` }
  }
  if (/^\d{1,5}$/.test(clean)) {
    const num = clean.padStart(5, '0')
    return { symbol: `${num}.HK`, canonical: `${num}.HK` }
  }
  return { symbol: clean, canonical: clean }
}

export function generateLongbridgeSignature(
  appSecret: string,
  method: string,
  pathWithQuery: string,
  headers: { authorization: string; 'x-api-key': string; 'x-timestamp': string | number },
  body = '',
): string {
  const methodUpper = method.toUpperCase()
  const path = pathWithQuery.startsWith('/') ? pathWithQuery : `/${pathWithQuery}`
  const signedHeaders = 'authorization;x-api-key;x-timestamp'
  const canonicalHeaders = `authorization:${headers.authorization}\nx-api-key:${headers['x-api-key']}\nx-timestamp:${String(headers['x-timestamp'])}\n`
  const bodyHash = crypto.createHash('sha256').update(body, 'utf8').digest('hex')
  const canonicalRequest = `${methodUpper}\n${path}\n${canonicalHeaders}\n${signedHeaders}\n${bodyHash}`
  const signatureHex = crypto.createHmac('sha256', appSecret).update(canonicalRequest, 'utf8').digest('hex')
  return `HMAC-SHA256 SignedHeaders=${signedHeaders}, Signature=${signatureHex}`
}

export interface LongbridgeRestOptions {
  baseUrl?: string
  appKey?: string
  appSecret?: string
  accessToken?: string
  fetchImpl?: typeof fetch
}

export class LongbridgeRestClient {
  readonly baseUrl: string
  readonly appKey?: string
  readonly appSecret?: string
  readonly accessToken?: string
  private readonly fetchImpl: typeof fetch

  constructor(options: LongbridgeRestOptions = {}) {
    this.baseUrl = options.baseUrl ?? (process.env.LONGBRIDGE_API_URL || 'https://openapi.longportapp.com')
    this.appKey = options.appKey ?? process.env.LONGBRIDGE_APP_KEY
    this.appSecret = options.appSecret ?? process.env.LONGBRIDGE_APP_SECRET
    this.accessToken = options.accessToken ?? process.env.LONGBRIDGE_ACCESS_TOKEN
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  private requireAuth(op: string): void {
    if (!this.appKey || !this.accessToken) {
      throw new TradingServiceError('TRADING_AUTH_FAILED', `Longbridge: appKey and accessToken are required for ${op}`)
    }
  }

  private requestJson<T>(path: string, options: RequestInit = {}): Promise<T> {
    const method = (options.method ?? 'GET').toUpperCase()
    const timestamp = Date.now().toString()
    const bodyStr = options.body ? String(options.body) : ''
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(options.headers as Record<string, string> | undefined),
    }
    if (this.accessToken) {
      headers.authorization = this.accessToken.startsWith('Bearer ') ? this.accessToken : `Bearer ${this.accessToken}`
    }
    if (this.appKey) {
      headers['x-api-key'] = this.appKey
      headers['x-timestamp'] = timestamp
      if (this.appSecret && headers.authorization) {
        headers['x-api-signature'] = generateLongbridgeSignature(
          this.appSecret,
          method,
          path,
          { authorization: headers.authorization, 'x-api-key': this.appKey, 'x-timestamp': timestamp },
          bodyStr,
        )
      }
    }
    return fetchJsonWithTimeout<T>(`${this.baseUrl}${path}`, {
      provider: 'Longbridge',
      fetchImpl: this.fetchImpl,
      method,
      headers,
      body: options.body !== undefined ? bodyStr : undefined,
      mapStatusError: (status, bodyText) =>
        new TradingServiceError('TRADING_UPSTREAM_ERROR', `Longbridge HTTP ${status}: ${bodyText}`),
    })
  }

  async getTicker(symbol: string): Promise<Ticker> {
    const { symbol: lbSymbol, canonical } = toLongbridgeSymbol(symbol)
    const data = await this.requestJson<{
      code: number
      data?: Array<{ symbol: string; last_done: string; volume: string; timestamp: number }>
    }>(`/v1/quote/realtime?symbol=${encodeURIComponent(lbSymbol)}`)
    if (data.code !== 0 || !data.data || data.data.length === 0) {
      throw new TradingServiceError('TRADING_SYMBOL_NOT_FOUND', `Longbridge quote not found for ${symbol}`)
    }
    const row = data.data[0]
    return {
      symbol: canonical,
      price: parseFloat(row.last_done || '0'),
      volume: parseFloat(row.volume || '0'),
      timestamp: row.timestamp ? row.timestamp * 1000 : Date.now(),
    }
  }

  async getKlines(symbol: string, interval: Interval = '1d', limit = 100): Promise<Kline[]> {
    assertSupportedInterval(interval)
    const { symbol: lbSymbol } = toLongbridgeSymbol(symbol)
    const period = toLongbridgePeriod(interval)
    const stepMs = parseIntervalMs(interval)
    const data = await this.requestJson<{
      code: number
      data?: {
        candlesticks?: Array<{ open: string; close: string; high: string; low: string; volume: string; timestamp: number }>
      }
    }>(`/v1/quote/candlesticks?symbol=${encodeURIComponent(lbSymbol)}&period=${period}&count=${limit}`)
    if (data.code !== 0 || !data.data?.candlesticks) return []
    return data.data.candlesticks.map((c) => {
      const openTime = c.timestamp * 1000
      return {
        openTime,
        open: parseFloat(c.open),
        high: parseFloat(c.high),
        low: parseFloat(c.low),
        close: parseFloat(c.close),
        volume: parseFloat(c.volume),
        closeTime: openTime + stepMs - 1,
      }
    })
  }

  async getBalance(): Promise<AccountBalance> {
    this.requireAuth('getBalance')
    const res = await this.requestJson<{
      code: number
      message?: string
      data?: { list?: Array<{ total_cash?: string; net_assets?: string; currency?: string }> }
    }>('/v1/asset/account')
    const first = res.data?.list?.[0]
    if (res.code !== 0 || first === undefined) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', 'Longbridge getBalance failed: ' + (res.message ?? ('code ' + res.code)))
    }
    const cash = parseFloat(first.total_cash || '0')
    const netAssets = parseFloat(first.net_assets || first.total_cash || '0')
    return { asset: first.currency ?? 'HKD', free: cash, locked: Math.max(netAssets - cash, 0) }
  }

  async getPositions(): Promise<Position[]> {
    this.requireAuth('getPositions')
    throw new TradingServiceError(
      'TRADING_NOT_IMPLEMENTED',
      'Longbridge TradeService.getPositions is not available: @dshtrading/api Position requires side (long|short) and '
        + 'timestamp, and the Longbridge stock-position snapshot provides neither. The documented endpoint GET '
        + '/v1/asset/stock answers data.list[].stock_info[] with only symbol, symbol_name, currency, quantity, market, '
        + 'available_quantity, cost_price and init_quantity (the official SDK StockPosition carries the same field set). '
        + 'quantity is a holding count rather than a signed size, so direction cannot be derived, and there is no open '
        + 'time to report. That means "not available", NOT "no positions".',
    )
  }

  async placeOrder(_creds: unknown, req: OrderRequest, remark?: string): Promise<Order> {
    this.requireAuth('placeOrder')
    const { symbol: lbSymbol, canonical } = toLongbridgeSymbol(req.symbol)
    const res = await this.requestJson<{
      code: number
      message?: string
      data?: { order_id?: string }
    }>('/v1/trade/order', {
      method: 'POST',
      body: JSON.stringify({
        symbol: lbSymbol,
        order_type: req.type === 'market' ? 'MO' : 'LO',
        side: req.side === 'buy' ? 'Buy' : 'Sell',
        submitted_quantity: String(req.quantity),
        submitted_price: req.price ? String(req.price) : undefined,
        time_in_force: 'Day',
        ...(remark !== undefined ? { remark } : {}),
      }),
    })
    if (res.code !== 0 || !res.data?.order_id) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `Longbridge placeOrder failed: ${res.message ?? `code ${res.code}`}`)
    }
    return {
      id: res.data.order_id,
      symbol: canonical,
      side: req.side,
      type: req.type,
      status: 'new',
      quantity: req.quantity,
      price: req.price ?? 0,
      dryRun: false,
      timestamp: Date.now(),
    }
  }

  async cancelOrder(_creds: unknown, orderId: string): Promise<{ orderId: string; status: 'canceled' }> {
    this.requireAuth('cancelOrder')
    const res = await this.requestJson<{ code: number; message?: string }>(`/v1/trade/order?order_id=${encodeURIComponent(orderId)}`, {
      method: 'DELETE',
    })
    if (res.code !== 0) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `Longbridge cancelOrder failed: ${res.message ?? `code ${res.code}`}`)
    }
    return { orderId, status: 'canceled' }
  }
}

export type { AccountBalance, Interval, Kline, Order, Position, Ticker }
