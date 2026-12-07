/**
 * @dshtrading/connector-tushare/rest
 * Tushare Pro A 股 REST 客户端（支持日/分钟线与估值财务分析）。
 */

import type {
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
  parseIntervalMs as kitParseIntervalMs,
} from '@dshtrading/api/connector-kit'

export { TradingServiceError }

export const INTERVAL_VOCABULARY = ['1m', '5m', '15m', '30m', '1h', '1d', '1w', '1M'] as const

export function toTushareCode(symbol: string): string {
  const clean = symbol.trim().toUpperCase()
  if (clean.includes('.')) return clean
  if (clean.startsWith('6') || clean.startsWith('5') || clean.startsWith('9')) return `${clean}.SH`
  if (clean.startsWith('0') || clean.startsWith('3') || clean.startsWith('1')) return `${clean}.SZ`
  if (clean.startsWith('8') || clean.startsWith('4')) return `${clean}.BJ`
  return `${clean}.SH`
}

export function parseIntervalMs(interval: Interval): number {
  return kitParseIntervalMs(interval, 'Tushare')
}

export interface TushareRestOptions {
  baseUrl?: string | undefined
  token?: string | undefined
  tokenProvider?: (() => string | undefined) | undefined
  fetchImpl?: typeof fetch | undefined
}

function parseYyyyMmDd(tradeDate: string, hour: number, minute: number): number {
  const year = parseInt(tradeDate.slice(0, 4), 10)
  const month = parseInt(tradeDate.slice(4, 6), 10) - 1
  const day = parseInt(tradeDate.slice(6, 8), 10)
  return new Date(year, month, day, hour, minute, 0).getTime()
}

export class TushareRestClient {
  readonly baseUrl: string
  private readonly token: string | undefined
  private readonly tokenProvider: (() => string | undefined) | undefined
  private readonly fetchImpl: typeof fetch

  constructor(options: TushareRestOptions = {}) {
    this.baseUrl = options.baseUrl ?? 'http://api.tushare.pro'
    this.token = options.token
    this.tokenProvider = options.tokenProvider
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  private async requestApi<T>(apiName: string, params: Record<string, unknown> = {}, fields?: string): Promise<T[]> {
    const token = this.tokenProvider?.() ?? this.token
    if (!token) {
      throw new TradingServiceError(
        'TRADING_CREDENTIALS_MISSING',
        'Tushare token missing. Please set TUSHARE_TOKEN in environment or credentials.',
      )
    }

    const data = await fetchJsonWithTimeout<{
      code: number
      msg: string | null
      data?: { fields: string[]; items: unknown[][] }
    }>(this.baseUrl, {
      provider: 'Tushare',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_name: apiName, token, params, fields: fields ?? '' }),
      fetchImpl: this.fetchImpl,
      mapStatusError: (status, body) =>
        new TradingServiceError('TRADING_UPSTREAM_ERROR', `Tushare HTTP ${status}: ${body}`),
    })

    if (data.code !== 0 || !data.data) {
      throw new TradingServiceError(
        'TRADING_EXCHANGE_ERROR',
        `Tushare API error (code ${data.code}): ${data.msg ?? 'unknown error'}`,
      )
    }

    const { fields: fieldNames, items } = data.data
    return items.map((row) => {
      const obj: Record<string, unknown> = {}
      fieldNames.forEach((name, idx) => { obj[name] = row[idx] })
      return obj as T
    })
  }

  async getTicker(symbol: string): Promise<Ticker> {
    const tsCode = toTushareCode(symbol)
    const items = await this.requestApi<{
      ts_code: string; trade_date: string; close: number; vol: number
    }>('daily', { ts_code: tsCode, limit: 1 })
    const latest = items[0]
    if (latest === undefined) {
      throw new TradingServiceError('TRADING_SYMBOL_NOT_FOUND', `Tushare daily data not found for ${symbol}`)
    }
    return {
      symbol: tsCode,
      price: latest.close,
      volume: latest.vol,
      timestamp: parseYyyyMmDd(latest.trade_date, 15, 0),
    }
  }

  async getKlines(symbol: string, interval: Interval = '1d', limit: number = 100): Promise<Kline[]> {
    const tsCode = toTushareCode(symbol)
    const stepMs = parseIntervalMs(interval)

    if (['1m', '5m', '15m', '30m', '1h'].includes(interval)) {
      const freq = interval === '1h' ? '60min' : `${interval.replace('m', '')}min`
      const items = await this.requestApi<{
        trade_time: string; open: number; close: number; high: number; low: number; vol: number
      }>('stk_mins', { ts_code: tsCode, freq }, 'trade_time,open,close,high,low,vol')
      return items.slice(0, limit).reverse().map((item) => {
        const openTime = new Date(item.trade_time.replace(/-/g, '/')).getTime()
        return { openTime, open: item.open, high: item.high, low: item.low, close: item.close, volume: item.vol, closeTime: openTime + stepMs - 1 }
      })
    }

    const apiName = interval === '1w' ? 'weekly' : interval === '1M' ? 'monthly' : 'daily'
    const items = await this.requestApi<{
      trade_date: string; open: number; close: number; high: number; low: number; vol: number
    }>(apiName, { ts_code: tsCode }, 'trade_date,open,high,low,close,vol')
    return items.slice(0, limit).reverse().map((item) => {
      const openTime = parseYyyyMmDd(item.trade_date, 9, 30)
      return { openTime, open: item.open, high: item.high, low: item.low, close: item.close, volume: item.vol, closeTime: openTime + stepMs - 1 }
    })
  }

  async getDailyBasic(symbol: string): Promise<Record<string, unknown>> {
    const tsCode = toTushareCode(symbol)
    const items = await this.requestApi<Record<string, unknown>>('daily_basic', { ts_code: tsCode, limit: 1 })
    return items[0] ?? {}
  }

  async placeOrder(_creds: unknown, req: OrderRequest): Promise<Order> {
    return {
      id: `sim-ts-${Date.now()}`,
      symbol: toTushareCode(req.symbol),
      side: req.side,
      type: req.type,
      status: 'filled',
      quantity: req.quantity,
      price: req.price ?? 0,
      dryRun: true,
      timestamp: Date.now(),
    }
  }

  async cancelOrder(_creds: unknown, orderId: string): Promise<{ orderId: string; status: 'canceled' }> {
    return { orderId, status: 'canceled' }
  }
}

export type { Interval, Kline, Order, Position, Ticker }
