/**
 * @dshtrading/connector-qmt/rest
 * 迅投 MiniQMT A 股券商实盘交易与行情客户端。
 */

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
  fetchJsonWithTimeout,
  fetchTextWithTimeout,
  toFiniteNumber,
} from '@dshtrading/api/connector-kit'

export { TradingServiceError }

export const INTERVAL_VOCABULARY = ['1m', '5m', '15m', '30m', '1h', '1d', '1w', '1M'] as const

export function toQmtCode(symbol: string): string {
  const clean = symbol.trim().toUpperCase()
  if (clean.includes('.')) return clean
  if (clean.startsWith('6') || clean.startsWith('5')) return `${clean}.SH`
  if (clean.startsWith('0') || clean.startsWith('3')) return `${clean}.SZ`
  if (clean.startsWith('8') || clean.startsWith('4')) return `${clean}.BJ`
  return `${clean}.SH`
}

const EM_QUOTE_FIELDS = 'f1,f2,f5,f124'

function quotePriceScale(decimalDigits: unknown): number {
  const digits = toFiniteNumber(decimalDigits)
  if (digits === undefined || !Number.isInteger(digits) || digits < 0 || digits > 6) return 100
  return 10 ** digits
}

function qmtSecid(qmtCode: string): string {
  const code = qmtCode.split('.')[0] ?? qmtCode
  return qmtCode.startsWith('6') || qmtCode.startsWith('5') ? `1.${code}` : `0.${code}`
}

export interface QmtRestOptions {
  gatewayUrl?: string | undefined
  accountId?: string | undefined
  fetchImpl?: typeof fetch | undefined
}

export class QmtRestClient {
  readonly gatewayUrl: string
  readonly accountId: string | undefined
  private readonly fetchImpl: typeof fetch

  constructor(options: QmtRestOptions = {}) {
    this.gatewayUrl = options.gatewayUrl ?? (process.env.QMT_GATEWAY_URL || 'http://127.0.0.1:5800')
    this.accountId = options.accountId ?? process.env.QMT_ACCOUNT_ID
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  private requestJson<T>(path: string, options: { method?: string; body?: string; headers?: Record<string, string> } = {}): Promise<T> {
    return fetchJsonWithTimeout<T>(`${this.gatewayUrl}${path}`, {
      provider: 'QMT',
      fetchImpl: this.fetchImpl,
      method: options.method,
      body: options.body,
      headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) },
      mapStatusError: (status, body) =>
        new TradingServiceError('TRADING_UPSTREAM_ERROR', `QMT HTTP ${status}: ${body}`),
    })
  }

  private async fetchEastmoneyFallbackJson<T>(url: string, label: string, cause: unknown, headers?: Record<string, string>): Promise<T> {
    const text = await fetchTextWithTimeout(url, {
      provider: label,
      fetchImpl: this.fetchImpl,
      headers,
      mapStatusError: (status, body) =>
        new TradingServiceError('TRADING_UPSTREAM_ERROR', `${label} HTTP ${status}: ${body}`, cause),
    })
    try {
      return JSON.parse(text) as T
    } catch (err) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `${label} returned a non-JSON body: ${String(err)}`, cause)
    }
  }

  async getTicker(symbol: string): Promise<Ticker> {
    const qmtCode = toQmtCode(symbol)
    let gatewayFailure: unknown
    try {
      const data = await this.requestJson<{
        code: number
        message?: string
        data?: { lastPrice: number; volume: number; timestamp?: number }
      }>(`/api/v1/market/ticker?symbol=${encodeURIComponent(qmtCode)}`)
      const price = toFiniteNumber(data.data?.lastPrice)
      if (data.code === 0 && data.data && price !== undefined && price > 0) {
        return {
          symbol: qmtCode,
          price,
          volume: toFiniteNumber(data.data.volume) ?? 0,
          timestamp: data.data.timestamp ?? Date.now(),
        }
      }
      gatewayFailure = new TradingServiceError(
        'TRADING_EXCHANGE_ERROR',
        `QMT getTicker failed: ${data.message ?? `gateway returned code ${data.code} without a usable quote payload`}`,
      )
    } catch (err) {
      gatewayFailure = err
    }

    return await this.quoteViaEastmoneyFallback(qmtCode, gatewayFailure)
  }

  private async quoteViaEastmoneyFallback(qmtCode: string, cause: unknown): Promise<Ticker> {
    const payload = await this.fetchEastmoneyFallbackJson<{ data?: { diff?: Array<Record<string, unknown>> } | null }>(
      `https://push2.eastmoney.com/api/qt/ulist.np/get?secids=${qmtSecid(qmtCode)}&fields=${EM_QUOTE_FIELDS}`,
      'Eastmoney fallback',
      cause,
      { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Referer': 'https://quote.eastmoney.com/' },
    )
    const row = payload.data?.diff?.[0]
    const rawPrice = toFiniteNumber(row?.f2)
    if (row === undefined || rawPrice === undefined || rawPrice <= 0) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `Eastmoney fallback returned no usable quote for ${qmtCode}`, cause)
    }
    const quoteTime = toFiniteNumber(row.f124)
    return {
      symbol: qmtCode,
      price: rawPrice / quotePriceScale(row.f1),
      volume: toFiniteNumber(row.f5) ?? 0,
      timestamp: quoteTime !== undefined && quoteTime > 0 ? quoteTime * 1000 : Date.now(),
    }
  }

  async getKlines(symbol: string, interval: Interval = '1d', limit: number = 100): Promise<Kline[]> {
    const qmtCode = toQmtCode(symbol)
    try {
      const data = await this.requestJson<{
        code: number
        data?: { klines?: Array<{ openTime: number; open: number; close: number; high: number; low: number; volume: number; closeTime?: number }> }
      }>(`/api/v1/market/klines?symbol=${encodeURIComponent(qmtCode)}&period=${interval}&limit=${limit}`)
      if (data.code === 0 && Array.isArray(data.data?.klines)) {
        return data.data.klines.map((bar) => ({ ...bar, closeTime: bar.closeTime ?? bar.openTime }))
      }
    } catch (err) {
      if (interval !== '1d') throw err
      const d = await this.fetchEastmoneyFallbackJson<{ data?: { klines?: string[] } }>(
        `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${qmtSecid(qmtCode)}&klt=101&fqt=1&lmt=${limit}&fields2=f51,f52,f53,f54,f55,f56`,
        'Eastmoney kline fallback',
        err,
      )
      if (!d.data?.klines) return []
      return d.data.klines.map((l) => {
        const [rawTime = '', rawOpen = '', rawClose = '', rawHigh = '', rawLow = '', rawVol = ''] = l.split(',')
        const openTime = new Date(rawTime.replace(/-/g, '/')).getTime()
        return {
          openTime,
          open: parseFloat(rawOpen),
          close: parseFloat(rawClose),
          high: parseFloat(rawHigh),
          low: parseFloat(rawLow),
          volume: parseFloat(rawVol),
          closeTime: openTime + 86400000 - 1,
        }
      })
    }
    return []
  }

  private requireAccountId(accountId: string | undefined, action: string): string {
    const acc = accountId ?? this.accountId
    if (!acc) throw new TradingServiceError('TRADING_AUTH_FAILED', `QMT: accountId is required to ${action}`)
    return acc
  }

  async getBalance(accountId?: string): Promise<AccountBalance> {
    const acc = this.requireAccountId(accountId, 'query balance')
    const res = await this.requestJson<{
      code: number
      message?: string
      data?: { cash?: number; total_asset?: number; frozen_cash?: number; currency?: string }
    }>(`/api/v1/trade/asset?account_id=${encodeURIComponent(acc)}`)
    if (res.code !== 0 || !res.data) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `QMT getBalance failed: ${res.message ?? `code ${res.code}`}`)
    }
    return {
      currency: res.data.currency ?? 'CNY',
      available: res.data.cash ?? 0,
      total: res.data.total_asset ?? res.data.cash ?? 0,
    }
  }

  async getPositions(accountId?: string): Promise<Position[]> {
    const acc = this.requireAccountId(accountId, 'query positions')
    const res = await this.requestJson<{
      code: number
      message?: string
      data?: Array<{ stock_code: string; volume: number; open_price: number }>
    }>(`/api/v1/trade/positions?account_id=${encodeURIComponent(acc)}`)
    if (res.code !== 0 || !Array.isArray(res.data)) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `QMT getPositions failed: ${res.message ?? `code ${res.code}`}`)
    }
    return res.data.map((p) => ({
      symbol: toQmtCode(p.stock_code),
      side: 'long' as const,
      size: p.volume,
      entryPrice: p.open_price,
      unrealizedPnl: 0,
    }))
  }

  async placeOrder(creds: { accountId?: string } | undefined, req: OrderRequest): Promise<Order> {
    const acc = this.requireAccountId(creds?.accountId, 'place order')
    const qmtCode = toQmtCode(req.symbol)
    const res = await this.requestJson<{
      code: number
      message?: string
      data?: { order_id: string; status?: string }
    }>('/api/v1/trade/order', {
      method: 'POST',
      body: JSON.stringify({
        account_id: acc,
        stock_code: qmtCode,
        order_type: req.type,
        order_side: req.side,
        price: req.price ?? 0,
        order_volume: req.quantity,
      }),
    })
    if (res.code !== 0 || !res.data?.order_id) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `QMT placeOrder failed: ${res.message ?? `code ${res.code}`}`)
    }
    return {
      id: res.data.order_id,
      symbol: qmtCode,
      side: req.side,
      type: req.type,
      status: (res.data.status as Order['status']) ?? 'new',
      quantity: req.quantity,
      price: req.price ?? 0,
      dryRun: false,
      timestamp: Date.now(),
    }
  }

  async cancelOrder(creds: { accountId?: string } | undefined, orderId: string): Promise<{ orderId: string; status: 'canceled' }> {
    const acc = this.requireAccountId(creds?.accountId, 'cancel order')
    const res = await this.requestJson<{ code: number; message?: string }>('/api/v1/trade/cancel', {
      method: 'POST',
      body: JSON.stringify({ account_id: acc, order_id: orderId }),
    })
    if (res.code !== 0) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `QMT cancelOrder failed: ${res.message ?? `code ${res.code}`}`)
    }
    return { orderId, status: 'canceled' }
  }
}

export type { AccountBalance, Interval, Kline, Order, Position, Ticker }
