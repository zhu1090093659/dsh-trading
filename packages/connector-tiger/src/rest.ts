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
import { TradingServiceError, fetchJsonWithTimeout } from '@dshtrading/api/connector-kit'

export { TradingServiceError }

export const INTERVAL_VOCABULARY = ['1m', '5m', '15m', '30m', '1h', '1d', '1w', '1M'] as const

export function toTigerSymbol(raw: string): { symbol: string; canonical: string; secType: 'STK' } {
  const clean = raw.trim().toUpperCase()
  if (!clean) throw new TradingServiceError('TRADING_INVALID_ARGUMENT', 'Symbol cannot be empty')
  if (clean.includes('.')) return { symbol: clean.split('.')[0], canonical: clean, secType: 'STK' }
  if (/^\d{5}$/.test(clean)) return { symbol: clean, canonical: `${clean}.HK`, secType: 'STK' }
  return { symbol: clean, canonical: clean, secType: 'STK' }
}

export function generateTigerSignature(params: Record<string, string>, privateKeyPem: string): string {
  const sortedKeys = Object.keys(params).filter((k) => k !== 'sign' && params[k] !== undefined && params[k] !== '').sort()
  const content = sortedKeys.map((k) => `${k}=${params[k]}`).join('&')
  const sign = crypto.createSign('RSA-SHA256')
  sign.update(content, 'utf8')
  sign.end()
  return sign.sign(privateKeyPem, 'base64')
}

export interface TigerRestOptions {
  baseUrl?: string
  tigerId?: string
  privateKey?: string
  accountId?: string
  fetchImpl?: typeof fetch
}

export class TigerRestClient {
  readonly baseUrl: string
  readonly tigerId?: string
  readonly privateKey?: string
  readonly accountId?: string
  private readonly fetchImpl: typeof fetch

  constructor(options: TigerRestOptions = {}) {
    this.baseUrl = options.baseUrl ?? (process.env.TIGER_API_URL || 'https://openapi.itiger.com/gateway')
    this.tigerId = options.tigerId ?? process.env.TIGER_ID
    this.privateKey = options.privateKey ?? process.env.TIGER_PRIVATE_KEY
    this.accountId = options.accountId ?? process.env.TIGER_ACCOUNT_ID
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  private requirePrivateKey(op: string): void {
    if (!this.privateKey) {
      throw new TradingServiceError('TRADING_AUTH_FAILED', `Tiger: privateKey (RSA PEM) is required for ${op}`)
    }
  }

  private requestJson<T>(bizContent: Record<string, unknown>, method: string): Promise<T> {
    const rawParams: Record<string, string> = {
      tiger_id: this.tigerId ?? 'demo',
      method,
      charset: 'UTF-8',
      sign_type: 'RSA2',
      timestamp: new Date().toISOString().replace('T', ' ').slice(0, 19),
      version: '1.0',
      biz_content: JSON.stringify(bizContent),
    }
    if (this.privateKey) {
      try {
        rawParams.sign = generateTigerSignature(rawParams, this.privateKey)
      } catch (err) {
        throw new TradingServiceError(
          'TRADING_AUTH_FAILED',
          `Tiger RSA signature generation failed: ${err instanceof Error ? err.message : String(err)}`,
          err,
        )
      }
    }
    return fetchJsonWithTimeout<T>(this.baseUrl, {
      provider: 'Tiger',
      fetchImpl: this.fetchImpl,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rawParams),
      mapStatusError: (status, bodyText) =>
        new TradingServiceError('TRADING_UPSTREAM_ERROR', `Tiger HTTP ${status}: ${bodyText}`),
    })
  }

  async getTicker(symbol: string): Promise<Ticker> {
    const { symbol: sym, canonical } = toTigerSymbol(symbol)
    const data = await this.requestJson<{
      code: number
      message?: string
      data?: Array<{ symbol: string; latestPrice: number; volume: number; timestamp: number }>
    }>({ symbols: [sym] }, 'quote_real_time')
    if (data.code !== 0) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `Tiger getTicker failed: ${data.message ?? `code ${data.code}`}`)
    }
    const row = Array.isArray(data.data) ? data.data[0] : undefined
    if (!row || !Number.isFinite(row.latestPrice) || row.latestPrice <= 0) {
      throw new TradingServiceError(
        'TRADING_EXCHANGE_ERROR',
        `Tiger getTicker: response carries no usable quote for ${canonical} (${JSON.stringify(data)})`,
      )
    }
    return { symbol: canonical, price: row.latestPrice, volume: row.volume, timestamp: row.timestamp }
  }

  async getKlines(symbol: string, interval: Interval = '1d', limit = 100): Promise<Kline[]> {
    const { symbol: sym } = toTigerSymbol(symbol)
    const data = await this.requestJson<{
      code: number
      message?: string
      data?: Array<{ items?: Array<{ time: number; open: number; close: number; high: number; low: number; volume: number }> }>
    }>({ symbols: [sym], period: interval, limit }, 'kline_quote')
    if (data.code !== 0) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `Tiger getKlines failed: ${data.message ?? `code ${data.code}`}`)
    }
    if (!Array.isArray(data.data)) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `Tiger getKlines: unrecognizable payload (${JSON.stringify(data)})`)
    }
    if (data.data.length === 0) return []
    const items = data.data[0]?.items
    if (!Array.isArray(items)) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `Tiger getKlines: response carries no items array (${JSON.stringify(data)})`)
    }
    return items.map((r) => ({
      openTime: r.time,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume,
      closeTime: r.time + 86400000 - 1,
    }))
  }

  async getBalance(): Promise<AccountBalance> {
    this.requirePrivateKey('getBalance')
    const res = await this.requestJson<{
      code: number
      message?: string
      data?: { cash?: number; netLiquidation?: number; currency?: string }
    }>({ account: this.accountId }, 'user_asset')
    if (res.code !== 0 || !res.data) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `Tiger getBalance failed: ${res.message ?? `code ${res.code}`}`)
    }
    return {
      currency: res.data.currency ?? 'HKD',
      available: res.data.cash ?? 0,
      total: res.data.netLiquidation ?? res.data.cash ?? 0,
    }
  }

  async getPositions(): Promise<Position[]> {
    this.requirePrivateKey('getPositions')
    const res = await this.requestJson<{
      code: number
      message?: string
      data?: Array<{ symbol: string; quantity: number; averageCost: number; unrealizedPnl: number }>
    }>({ account: this.accountId }, 'positions')
    if (res.code !== 0 || !Array.isArray(res.data)) return []
    return res.data.map((p) => ({
      symbol: toTigerSymbol(p.symbol).canonical,
      quantity: p.quantity,
      entryPrice: p.averageCost,
      unrealizedPnl: p.unrealizedPnl,
    }))
  }

  async placeOrder(_creds: unknown, req: OrderRequest): Promise<Order> {
    this.requirePrivateKey('placeOrder')
    const { symbol: sym, canonical } = toTigerSymbol(req.symbol)
    const res = await this.requestJson<{
      code: number
      message?: string
      data?: { id?: string; orderId?: string; status?: string }
    }>({
      account: this.accountId,
      symbol: sym,
      action: req.side.toUpperCase(),
      orderType: req.type === 'market' ? 'MKT' : 'LMT',
      totalQuantity: req.quantity,
      limitPrice: req.price,
    }, 'trade_order')
    if (res.code !== 0) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `Tiger placeOrder failed: ${res.message ?? `code ${res.code}`}`)
    }
    const payload = res.data
    if (payload === undefined) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', 'Tiger placeOrder: response carries no data payload — the order is not confirmed')
    }
    const id = payload.id ?? payload.orderId
    if (typeof id !== 'string' || id.trim() === '') {
      throw new TradingServiceError(
        'TRADING_EXCHANGE_ERROR',
        `Tiger placeOrder: response carries no real order id (${JSON.stringify(res.data)}) — the order is not confirmed`,
      )
    }
    return {
      id,
      symbol: canonical,
      side: req.side,
      type: req.type,
      status: (payload.status?.toLowerCase() as Order['status']) ?? 'new',
      quantity: req.quantity,
      price: req.price ?? 0,
      dryRun: false,
      timestamp: Date.now(),
    }
  }

  async cancelOrder(_creds: unknown, orderId: string): Promise<{ orderId: string; status: 'canceled' }> {
    this.requirePrivateKey('cancelOrder')
    const res = await this.requestJson<{ code: number; message?: string }>({ account: this.accountId, orderId }, 'cancel_order')
    if (res.code !== 0) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `Tiger cancelOrder failed: ${res.message ?? `code ${res.code}`}`)
    }
    return { orderId, status: 'canceled' }
  }
}

export type { AccountBalance, Interval, Kline, Order, Position, Ticker }
