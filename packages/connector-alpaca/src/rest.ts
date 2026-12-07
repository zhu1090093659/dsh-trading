/**
 * Alpaca REST 客户端 —— 美股市场 (us) 行情与交易数据面。
 *
 * @module @dshtrading/connector-alpaca/rest
 */

import type {
  AccountBalance,
  Interval,
  Kline,
  Order,
  Orderbook,
  Position,
  Ticker,
  TradeFill,
} from '@dshtrading/api'
import {
  DEFAULT_CONNECTOR_TIMEOUT_MS,
  TradingServiceError,
  fetchTextWithTimeout,
  isRecord,
  parseIntervalMs,
} from '@dshtrading/api/connector-kit'

export { TradingServiceError }

export interface AlpacaRestOptions {
  dataBaseUrl?: string
  tradingBaseUrl?: string
  env?: 'demo' | 'live'
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export interface AlpacaCredentials {
  readonly key: string
  readonly secret: string
}

export const INTERVAL_TO_ALPACA: Record<Interval, string> = {
  '1m': '1Min',
  '5m': '5Min',
  '15m': '15Min',
  '30m': '30Min',
  '1h': '1Hour',
  '4h': '4Hour',
  '1d': '1Day',
  '1w': '1Week',
  '1M': '1Month',
}

export const INTERVAL_VOCABULARY = Object.keys(INTERVAL_TO_ALPACA) as Interval[]

export function normalizeUsSymbol(raw: string): string {
  const s = raw.trim().toUpperCase()
  if (!/^[A-Z]{1,10}(\.[A-Z]{1,4})?$/.test(s)) {
    throw new TradingServiceError('TRADING_UNSUPPORTED_SYMBOL', `Alpaca: malformed US symbol ${JSON.stringify(raw)}`)
  }
  return s
}

function mapAlpacaStatusError(status: number, bodyText: string): TradingServiceError {
  let msg = bodyText
  try {
    const parsed: unknown = JSON.parse(bodyText)
    if (isRecord(parsed) && 'message' in parsed) msg = String(parsed.message)
  } catch {
    // keep raw text
  }
  if (status === 401 || status === 403) {
    return new TradingServiceError('TRADING_AUTH_FAILED', `Alpaca auth failed (${status}): ${msg}`)
  }
  if (status === 429) {
    return new TradingServiceError('TRADING_RATE_LIMITED', `Alpaca rate limited (429): ${msg}`)
  }
  if (status === 404) {
    return new TradingServiceError('TRADING_UNSUPPORTED_SYMBOL', `Alpaca not found (404): ${msg}`)
  }
  if (status === 422) {
    const code = /insufficient|buying power|balance/i.test(msg)
      ? 'TRADING_INSUFFICIENT_BALANCE'
      : 'TRADING_EXCHANGE_ERROR'
    return new TradingServiceError(code, `Alpaca ${code === 'TRADING_INSUFFICIENT_BALANCE' ? 'balance error' : 'invalid parameters'} (422): ${msg}`)
  }
  return new TradingServiceError('TRADING_EXCHANGE_ERROR', `Alpaca HTTP ${status}: ${msg}`)
}

function parseAlpacaOrder(data: Record<string, unknown>, fallbackId = ''): Order {
  const rawStatus = String(data.status ?? 'new').toLowerCase()
  const status: Order['status'] = rawStatus === 'filled' ? 'filled'
    : rawStatus === 'canceled' ? 'canceled'
    : rawStatus === 'partially_filled' ? 'partially_filled'
    : 'new'
  return {
    id: String(data.id ?? fallbackId),
    symbol: normalizeUsSymbol(String(data.symbol ?? '')),
    side: String(data.side ?? 'buy').toLowerCase() === 'sell' ? 'sell' : 'buy',
    type: String(data.type ?? 'market').toLowerCase() === 'limit' ? 'limit' : 'market',
    status,
    price: data.limit_price !== undefined ? Number(data.limit_price) : undefined,
    quantity: Number(data.qty ?? 0),
    filledQuantity: Number(data.filled_qty ?? 0),
    dryRun: false,
    timestamp: data.created_at ? new Date(String(data.created_at)).getTime() : Date.now(),
  }
}

export class AlpacaRestClient {
  private readonly dataBaseUrl: string
  private readonly tradingBaseUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(options: AlpacaRestOptions = {}) {
    this.dataBaseUrl = (options.dataBaseUrl ?? 'https://data.alpaca.markets/v2').replace(/\/+$/, '')
    const defaultTrading = options.env === 'live'
      ? 'https://api.alpaca.markets/v2'
      : 'https://paper-api.alpaca.markets/v2'
    this.tradingBaseUrl = (options.tradingBaseUrl ?? defaultTrading).replace(/\/+$/, '')
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CONNECTOR_TIMEOUT_MS
  }

  private async request(
    baseUrl: string,
    path: string,
    init: RequestInit = {},
    credentials?: AlpacaCredentials,
  ): Promise<unknown> {
    const url = baseUrl + (path.startsWith('/') ? path : '/' + path)
    const headers: Record<string, string> = {
      accept: 'application/json',
      ...(credentials?.key && credentials?.secret
        ? { 'APCA-API-KEY-ID': credentials.key, 'APCA-API-SECRET-KEY': credentials.secret }
        : {}),
      ...(init.headers as Record<string, string> | undefined),
    }
    const text = await fetchTextWithTimeout(url, {
      provider: 'Alpaca',
      fetchImpl: this.fetchImpl,
      method: init.method ?? 'GET',
      headers,
      body: typeof init.body === 'string' ? init.body : undefined,
      timeoutMs: this.timeoutMs,
      mapStatusError: mapAlpacaStatusError,
    })
    if (text.trim() === '') return undefined
    try {
      return JSON.parse(text) as unknown
    } catch (error) {
      throw new TradingServiceError(
        'TRADING_NETWORK',
        error instanceof Error ? error.message : String(error),
        error,
      )
    }
  }

  async getTicker(symbol: string, credentials?: AlpacaCredentials): Promise<Ticker> {
    const sym = normalizeUsSymbol(symbol)
    const [tradeRes, quoteRes] = await Promise.allSettled([
      this.request(this.dataBaseUrl, `/stocks/${sym}/trades/latest?feed=iex`, { method: 'GET' }, credentials),
      this.request(this.dataBaseUrl, `/stocks/${sym}/quotes/latest?feed=iex`, { method: 'GET' }, credentials),
    ])
    if (tradeRes.status === 'rejected' && quoteRes.status === 'rejected') throw tradeRes.reason

    let price = 0
    let timestamp = Date.now()
    if (tradeRes.status === 'fulfilled') {
      const trade = (tradeRes.value as { trade?: { p?: number; t?: string } })?.trade
      if (typeof trade?.p === 'number') price = trade.p
      if (typeof trade?.t === 'string') timestamp = new Date(trade.t).getTime()
    }

    let bid: number | undefined
    let ask: number | undefined
    if (quoteRes.status === 'fulfilled') {
      const quote = (quoteRes.value as { quote?: { bp?: number; ap?: number; t?: string } })?.quote
      if (typeof quote?.bp === 'number' && quote.bp > 0) bid = quote.bp
      if (typeof quote?.ap === 'number' && quote.ap > 0) ask = quote.ap
      if (price === 0 && bid !== undefined && ask !== undefined) {
        price = (bid + ask) / 2
        if (typeof quote?.t === 'string') timestamp = new Date(quote.t).getTime()
      }
    }

    return {
      symbol: sym,
      price,
      timestamp,
      ...(bid !== undefined ? { bid } : {}),
      ...(ask !== undefined ? { ask } : {}),
    }
  }

  async getKlines(symbol: string, interval: Interval, limit = 100, credentials?: AlpacaCredentials): Promise<Kline[]> {
    const sym = normalizeUsSymbol(symbol)
    const tf = INTERVAL_TO_ALPACA[interval]
    if (!tf) {
      throw new TradingServiceError('TRADING_UNSUPPORTED_INTERVAL', `Alpaca: unsupported interval ${String(interval)}`)
    }
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 1000)
    const path = `/stocks/bars?symbols=${sym}&timeframe=${tf}&limit=${safeLimit}&feed=iex&adjustment=split`
    const body = await this.request(this.dataBaseUrl, path, { method: 'GET' }, credentials) as {
      bars?: Record<string, Array<{ t: string; o: number; h: number; l: number; c: number; v: number }>>
    }
    const duration = parseIntervalMs(interval, 'Alpaca')
    return (body?.bars?.[sym] ?? []).map((bar) => {
      const openTime = new Date(bar.t).getTime()
      return {
        openTime,
        open: Number(bar.o),
        high: Number(bar.h),
        low: Number(bar.l),
        close: Number(bar.c),
        volume: Number(bar.v),
        closeTime: openTime + duration - 1,
      }
    })
  }

  async listInstruments(credentials?: AlpacaCredentials): Promise<Array<{ symbol: string; name?: string }>> {
    const body = await this.request(this.tradingBaseUrl, '/assets?status=active&asset_class=us_equity', { method: 'GET' }, credentials)
    if (!Array.isArray(body)) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', 'Alpaca assets: invalid response shape')
    }
    const result: Array<{ symbol: string; name?: string }> = []
    for (const item of body) {
      if (item && item.tradable && typeof item.symbol === 'string' && item.symbol) {
        result.push({ symbol: item.symbol, ...(item.name ? { name: String(item.name) } : {}) })
      }
    }
    return result
  }

  async getOrderbook(symbol: string, credentials?: AlpacaCredentials): Promise<Orderbook> {
    const sym = normalizeUsSymbol(symbol)
    const quoteRes = await this.request(this.dataBaseUrl, `/stocks/${sym}/quotes/latest?feed=iex`, { method: 'GET' }, credentials) as {
      quote?: { bp?: number; ap?: number; bs?: number; as?: number; t?: string }
    }
    const q = quoteRes?.quote
    return {
      symbol: sym,
      bids: typeof q?.bp === 'number' && q.bp > 0 ? [{ price: q.bp, amount: Number(q.bs ?? 100) }] : [],
      asks: typeof q?.ap === 'number' && q.ap > 0 ? [{ price: q.ap, amount: Number(q.as ?? 100) }] : [],
      timestamp: q?.t ? new Date(q.t).getTime() : Date.now(),
    }
  }

  async getBalance(credentials: AlpacaCredentials): Promise<AccountBalance> {
    const data = await this.request(this.tradingBaseUrl, '/account', { method: 'GET' }, credentials) as Record<string, unknown>
    const cash = Number(data.cash ?? data.buying_power ?? 0)
    const total = Number(data.portfolio_value ?? cash)
    return { asset: String(data.currency ?? 'USD'), free: cash, locked: Math.max(total - cash, 0) }
  }

  async getPositions(credentials: AlpacaCredentials): Promise<Position[]> {
    const body = await this.request(this.tradingBaseUrl, '/positions', { method: 'GET' }, credentials)
    if (!Array.isArray(body)) return []
    return body.map((item: Record<string, unknown>) => {
      const qty = Number(item.qty ?? 0)
      return {
        symbol: normalizeUsSymbol(String(item.symbol ?? '')),
        side: qty >= 0 ? 'long' : 'short',
        size: Math.abs(qty),
        entryPrice: Number(item.avg_entry_price ?? 0),
        markPrice: Number(item.current_price ?? 0),
        unrealizedPnl: Number(item.unrealized_pl ?? 0),
        timestamp: Date.now(),
      }
    })
  }

  async listOpenOrders(credentials: AlpacaCredentials, symbol?: string): Promise<Order[]> {
    const symQuery = symbol ? `&symbols=${normalizeUsSymbol(symbol)}` : ''
    const body = await this.request(this.tradingBaseUrl, `/orders?status=open${symQuery}`, { method: 'GET' }, credentials)
    if (!Array.isArray(body)) return []
    return body.map((data: Record<string, unknown>) => parseAlpacaOrder(data))
  }

  async listTradeFills(credentials: AlpacaCredentials, symbol?: string, limit = 50): Promise<TradeFill[]> {
    const body = await this.request(this.tradingBaseUrl, `/account/activities/FILL?page_size=${Math.min(limit, 100)}`, { method: 'GET' }, credentials)
    if (!Array.isArray(body)) return []
    const sym = symbol ? normalizeUsSymbol(symbol) : undefined
    const fills: TradeFill[] = []
    for (const data of body) {
      const itemSym = normalizeUsSymbol(String(data.symbol ?? ''))
      if (sym && itemSym !== sym) continue
      fills.push({
        id: String(data.id ?? ''),
        symbol: itemSym,
        side: String(data.side ?? 'buy').toLowerCase() === 'sell' ? 'sell' : 'buy',
        price: Number(data.price ?? 0),
        amount: Number(data.qty ?? 0),
        timestamp: data.transaction_time ? new Date(String(data.transaction_time)).getTime() : Date.now(),
      })
    }
    return fills
  }

  async placeOrder(credentials: AlpacaCredentials, req: {
    symbol: string
    side: 'BUY' | 'SELL'
    type: 'MARKET' | 'LIMIT'
    quantity: number
    price?: number
    clientOrderId?: string
  }): Promise<Order> {
    const sym = normalizeUsSymbol(req.symbol)
    const body: Record<string, unknown> = {
      symbol: sym,
      qty: String(req.quantity),
      side: req.side.toLowerCase(),
      type: req.type.toLowerCase(),
      time_in_force: 'gtc',
      ...(req.type === 'LIMIT' && req.price !== undefined ? { limit_price: String(req.price) } : {}),
      ...(req.clientOrderId !== undefined ? { client_order_id: req.clientOrderId } : {}),
    }
    const data = await this.request(this.tradingBaseUrl, '/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, credentials) as Record<string, unknown>

    const id = typeof data?.id === 'string' && data.id.trim() !== '' ? data.id : undefined
    if (id === undefined) {
      throw new TradingServiceError(
        'TRADING_EXCHANGE_ERROR',
        `Alpaca place order for ${sym}: response carries no real order id — the order is not confirmed`,
      )
    }

    return {
      id,
      symbol: sym,
      side: req.side.toLowerCase() === 'sell' ? 'sell' : 'buy',
      type: req.type.toLowerCase() === 'limit' ? 'limit' : 'market',
      quantity: req.quantity,
      ...(req.price !== undefined ? { price: req.price } : {}),
      status: String(data.status ?? 'pending') as Order['status'],
      dryRun: false,
      timestamp: Date.now(),
    }
  }

  async cancelOrder(credentials: AlpacaCredentials, orderId: string): Promise<void> {
    try {
      await this.request(this.tradingBaseUrl, `/orders/${orderId}`, { method: 'DELETE' }, credentials)
    } catch (err) {
      if (err instanceof TradingServiceError && err.code === 'TRADING_UNSUPPORTED_SYMBOL') return
      throw err
    }
  }

  async getOrder(credentials: AlpacaCredentials, orderId: string): Promise<Order> {
    const data = await this.request(this.tradingBaseUrl, `/orders/${orderId}`, { method: 'GET' }, credentials) as Record<string, unknown>
    return parseAlpacaOrder(data, orderId)
  }
}

export type { AccountBalance, Interval, Kline, Order, Orderbook, Position, Ticker, TradeFill }
