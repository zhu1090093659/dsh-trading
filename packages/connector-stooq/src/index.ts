/**
 * Stooq 连接器插件（dsh-trading us 切片）。
 * @module @dshtrading/connector-stooq
 */
import { liveTradingEnabled } from '@dshtrading/authority'
import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import type { Disposable, Interval, Kline, MarketDataService, Ticker } from '@dshtrading/api'
import { buildDryRunOrder, createPollingTickerSubscription } from '@dshtrading/api/connector-kit'
import { INTERVAL_VOCABULARY, type StooqRestOptions, StooqRestClient, TradingServiceError, normalizeStooqSymbol } from './rest.js'

export * from './rest.js'

export const name = 'dsh-trading-us-connector-stooq'
export const TRADING_US_MARKET_DATA_KEY = 'tradingUsMarketData'
export const inject = ['tools']

export interface Config { dryRun: boolean; liveTrading: boolean }
export const Config: Schema<Config> = Schema.object({
  dryRun: Schema.boolean().default(true),
  liveTrading: Schema.boolean().default(false),
})

export interface SubscribeTickerOptions { readonly intervalMs?: number }

export class StooqMarketDataService extends Service implements MarketDataService {
  private readonly client: StooqRestClient
  constructor(ctx: Context, options: StooqRestOptions = {}, serviceName: string = TRADING_US_MARKET_DATA_KEY) {
    super(ctx, serviceName)
    this.client = new StooqRestClient(options)
  }
  getTicker(symbol: string): Promise<Ticker> { return this.client.getTicker(symbol) }
  getKlines(symbol: string, interval: Interval, limit?: number): Promise<Kline[]> {
    return this.client.getHistorical(symbol, interval).then((all) => typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? all.slice(-limit) : all)
  }
  subscribeTicker(symbol: string, cb: (ticker: Ticker) => void, options?: SubscribeTickerOptions): Disposable {
    return createPollingTickerSubscription(() => this.client.getTicker(symbol), cb, { intervalMs: options?.intervalMs, minIntervalMs: 250 })
  }
}

export interface PlaceOrderArgs {
  readonly symbol: string; readonly side: 'BUY' | 'SELL'; readonly type: 'MARKET' | 'LIMIT'
  readonly quantity: number; readonly price?: number; readonly dryRun?: boolean
}

export type OrderGateVerdict =
  | { action: 'reject'; code: 'TRADING_LIVE_TRADING_DISABLED'; message: string }
  | { action: 'simulate' }
  | { action: 'live' }

export function evaluateOrderGate(config: Config, args: PlaceOrderArgs): OrderGateVerdict {
  const requestedDryRun = args.dryRun ?? true
  if (!requestedDryRun && !liveTradingEnabled(config.liveTrading)) {
    return {
      action: 'reject',
      code: 'TRADING_LIVE_TRADING_DISABLED',
      message:
        `us_place_order rejected: the call requests real execution (dryRun=${String(args.dryRun)}) `
        + 'but live trading is disabled (no signed live-trading grant from the authority plane). Ask the operator to sign a live-trading grant (packages/authority/bin/sign-live-trading.mjs) '
        + 'after confirmation, or keep dryRun=true for a simulated fill.',
    }
  }
  return requestedDryRun || config.dryRun ? { action: 'simulate' } : { action: 'live' }
}

function validatePlaceOrderArgs(args: PlaceOrderArgs): void {
  if (typeof args.symbol !== 'string' || !args.symbol.trim()) throw new Error('us_place_order: invalid symbol — expected a US ticker like AAPL or aapl.us')
  try { normalizeStooqSymbol(args.symbol) } catch (cause) {
    throw new Error(`us_place_order: invalid symbol ${JSON.stringify(args.symbol)} — expected a US ticker like AAPL`, { cause })
  }
  if (args.side !== 'BUY' && args.side !== 'SELL') throw new Error(`us_place_order: invalid side ${JSON.stringify(args.side)} — expected BUY or SELL`)
  if (args.type !== 'MARKET' && args.type !== 'LIMIT') throw new Error(`us_place_order: invalid type ${JSON.stringify(args.type)} — expected MARKET or LIMIT`)
  if (typeof args.quantity !== 'number' || !Number.isFinite(args.quantity) || args.quantity <= 0) {
    throw new Error(`us_place_order: invalid quantity ${JSON.stringify(args.quantity)} — expected a positive number`)
  }
  if (args.type === 'LIMIT' && (typeof args.price !== 'number' || !Number.isFinite(args.price) || args.price <= 0)) {
    throw new Error('us_place_order: LIMIT orders require a positive price')
  }
}

export interface DryRunReference {
  source: 'stooq-daily-close'; price?: number; volume?: number; timestamp?: number; unavailable?: string
}

export async function buildDryRunReceipt(args: PlaceOrderArgs, marketData: Pick<MarketDataService, 'getTicker'>): Promise<string> {
  const symbol = normalizeStooqSymbol(args.symbol)
  let reference: DryRunReference
  try {
    const ticker = await marketData.getTicker(symbol)
    reference = { source: 'stooq-daily-close', price: ticker.price, volume: ticker.volume, timestamp: ticker.timestamp }
  } catch (error) {
    reference = { source: 'stooq-daily-close', unavailable: error instanceof Error ? error.message : String(error) }
  }
  const base = buildDryRunOrder({
    symbol: symbol.toUpperCase(), side: args.side.toLowerCase() as 'buy' | 'sell', type: args.type.toLowerCase() as 'market' | 'limit',
    quantity: args.quantity, ...(args.type === 'LIMIT' ? { price: args.price } : {}),
  })
  return JSON.stringify({
    ...base,
    note: 'DRY-RUN — simulated fill; no order was sent to any broker. Stooq is a data source only (no trading API); the reference price is the latest daily close, which does not reflect pre/post-market moves.',
    reference,
  })
}

export interface PlaceOrderToolDeps {
  readonly marketData: Pick<MarketDataService, 'getTicker'>
  readonly config: Config
}

export function createPlaceOrderTool(deps: PlaceOrderToolDeps) {
  return defineTool({
    name: 'us_place_order',
    description:
      'Place a US stock order, or simulate one. dryRun defaults to true and returns a DRY-RUN simulated fill receipt '
      + 'referencing the latest Stooq daily close. Real execution (dryRun=false) requires a signed live-trading grant (see @dshtrading/authority) '
      + 'plus user approval, and is not implemented yet in this slice (Stooq has no trading API).',
    parameters: {
      symbol: { type: 'string', required: true, description: 'US stock ticker, e.g. AAPL or aapl.us' },
      side: { type: 'string', enum: ['BUY', 'SELL'], required: true, description: 'Order side' },
      type: { type: 'string', enum: ['MARKET', 'LIMIT'], required: true, description: 'Order type' },
      quantity: { type: 'number', required: true, description: 'Share quantity (whole shares), must be > 0' },
      price: { type: 'number', description: 'Limit price; required when type=LIMIT' },
      dryRun: { type: 'boolean', description: 'true (default) = simulate only and return a DRY-RUN receipt; false = request real execution (gated by the signed live-trading authority and user approval)', default: true },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(raw) {
      const r = (raw ?? {}) as PlaceOrderArgs
      const args: PlaceOrderArgs = { ...r, symbol: typeof r.symbol === 'string' ? r.symbol.trim() : (undefined as unknown as string) }
      validatePlaceOrderArgs(args)
      const verdict = evaluateOrderGate(deps.config, args)
      if (verdict.action === 'reject') return JSON.stringify({ status: 'rejected', code: verdict.code, message: verdict.message })
      if (verdict.action === 'simulate') return buildDryRunReceipt(args, deps.marketData)
      throw new TradingServiceError(
        'TRADING_NOT_IMPLEMENTED',
        'us_place_order: live order execution is not implemented in this slice — Stooq provides market data only; a broker API (e.g. Alpaca/IBKR) is a follow-up. Keep dryRun=true for simulated fills.',
      )
    },
  })
}

export function apply(ctx: Context, config: Config): void {
  new StooqMarketDataService(ctx)
  ctx.inject(['tradingUsMarketData'], (ctx) => {
    const marketData = ctx.tradingUsMarketData
    ctx.tools.register(defineTool({
      name: 'us_get_ticker',
      description: 'Get the latest market snapshot for a US stock via Stooq. The original Stooq quote endpoint is gone, so this returns the latest DAILY close (price, volume, close time) and does not reflect intraday or pre/post-market moves. No credentials required; personal/non-commercial use per stooq.com terms.',
      parameters: { symbol: { type: 'string', required: true, description: 'US stock ticker, e.g. AAPL or aapl.us (normalized internally)' } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) { return JSON.stringify(await marketData.getTicker(args.symbol)) },
    }))
    ctx.tools.register(defineTool({
      name: 'us_get_klines',
      description: 'Get recent OHLCV candles for a US stock via Stooq. Supported intervals: 1/5/15/30 minute (intraday availability depends on Stooq policy), 1h, 1d, 1w, 1M. No credentials required; personal/non-commercial use per stooq.com terms.',
      parameters: {
        symbol: { type: 'string', required: true, description: 'US stock ticker, e.g. AAPL or aapl.us (normalized internally)' },
        interval: { type: 'string', enum: INTERVAL_VOCABULARY, description: 'Kline interval (Stooq-supported subset)', default: '1d' },
        limit: { type: 'integer', description: 'Number of most recent candles to return (1-1000; Stooq returns full history and the tool trims)', default: 100 },
      },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) { return JSON.stringify(await marketData.getKlines(args.symbol, (args.interval ?? '1d') as Interval, args.limit ?? 100)) },
    }))
    ctx.tools.register(createPlaceOrderTool({ marketData, config }))
  })
}
