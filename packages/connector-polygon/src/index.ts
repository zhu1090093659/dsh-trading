/**
 * @dshtrading/connector-polygon
 * Polygon.io (Massive) 美股高频连接器插件（提供 tradingUsMarketData 与 us_* 工具）。
 */
import { liveTradingEnabled } from '@dshtrading/authority'
import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import {
  registerToolIfAbsent,
  type AccountBalance, type Disposable, type Interval, type Kline, type MarketDataService,
  type Order, type OrderRequest, type Position, type Ticker, type TradeService,
} from '@dshtrading/api'
import {
  assertLiveCancelAllowed, buildDryRunOrder, createApiKeyProvider as kitCreateApiKeyProvider,
  createPollingTickerSubscription, evaluateOrderGate, routeAllows as kitRouteAllows,
} from '@dshtrading/api/connector-kit'
import { INTERVAL_VOCABULARY, PolygonRestClient, type PolygonRestOptions, TradingServiceError } from './rest.js'

export * from './rest.js'

export const name = 'dsh-trading-us-connector-polygon'
export const ROUTER_PROVIDER = 'polygon'
export const TRADING_US_MARKET_DATA_KEY = 'tradingUsMarketData'
export const TRADING_US_TRADE_KEY = 'tradingUsTrade'

export interface Config {
  enabled: boolean
  dryRun: boolean
  liveTrading: boolean
  apiKeyRef: string
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true).description('是否激活 Polygon 连接器'),
  dryRun: Schema.boolean().default(true).description('默认模拟下单'),
  liveTrading: Schema.boolean().default(false).description('是否允许实盘交易'),
  apiKeyRef: Schema.string().default('POLYGON_API_KEY').description('Polygon API Key 环境变量名 (BYOK)'),
})

export class PolygonMarketDataService extends Service implements MarketDataService {
  private readonly client: PolygonRestClient
  constructor(ctx: Context, options: PolygonRestOptions = {}, serviceName: string = TRADING_US_MARKET_DATA_KEY) {
    super(ctx, serviceName)
    this.client = new PolygonRestClient(options)
  }
  getTicker(symbol: string): Promise<Ticker> { return this.client.getTicker(symbol) }
  getKlines(symbol: string, interval: Interval = '1d', limit: number = 100): Promise<Kline[]> { return this.client.getKlines(symbol, interval, limit) }
  getDetails(symbol: string): Promise<Record<string, unknown>> { return this.client.getTickerDetails(symbol) }
  subscribeTicker(symbol: string, cb: (ticker: Ticker) => void, options?: { intervalMs?: number }): Disposable {
    return createPollingTickerSubscription(() => this.getTicker(symbol), cb, options)
  }
}

export class PolygonTradeService extends Service implements TradeService {
  private readonly client: PolygonRestClient
  private readonly config: Config
  constructor(ctx: Context, options: PolygonRestOptions & { config: Config }, serviceName: string = TRADING_US_TRADE_KEY) {
    super(ctx, serviceName)
    this.client = new PolygonRestClient(options)
    this.config = options.config
  }
  getBalance(): Promise<AccountBalance> { return this.client.getBalance() }
  async placeOrder(order: OrderRequest): Promise<Order> {
    const outcome = evaluateOrderGate({
      orderDryRun: order.dryRun, configDryRun: this.config.dryRun,
      isLiveAllowed: liveTradingEnabled(this.config.liveTrading), providerName: 'Polygon',
    })
    if (outcome.mode === 'dry-run') return buildDryRunOrder(order)
    return this.client.placeOrder(undefined, order)
  }
  async cancelOrder(orderId: string, _symbol?: string): Promise<void> {
    assertLiveCancelAllowed({ configDryRun: this.config.dryRun, isLiveAllowed: liveTradingEnabled(this.config.liveTrading), providerName: 'Polygon' })
    return this.client.cancelOrder(undefined, orderId) as unknown as void
  }
  async getOrder(_symbol: string, _id: string): Promise<Order> {
    throw new TradingServiceError(
      'TRADING_NOT_IMPLEMENTED',
      'Polygon TradeService.getOrder is not implemented: this connector has no single-order status lookup. That means "not available", NOT "order not found".',
    )
  }
  async getPositions(): Promise<Position[]> { return [] }
  async getOrders(): Promise<Order[]> { return [] }
}

export function routeAllows(ctx: Context, config: Config, market: string): boolean {
  return kitRouteAllows(ctx, config, market, ROUTER_PROVIDER)
}

export function createApiKeyProvider(ctx: Context, config: Config): () => string | undefined {
  return kitCreateApiKeyProvider(ctx, config, ROUTER_PROVIDER)
}

export function apply(ctx: Context, config: Config): void {
  if (!routeAllows(ctx, config, 'us')) return
  const apiKeyProvider = createApiKeyProvider(ctx, config)
  const marketData = new PolygonMarketDataService(ctx, { apiKeyProvider })
  new PolygonTradeService(ctx, { apiKeyProvider, config })

  ctx.inject(['tools'], (ctx) => {
    const tools = ctx.tools as unknown as { register(d: unknown): void; get(n: string): unknown }
    const register = (t: ReturnType<typeof defineTool>) => { registerToolIfAbsent(tools, t) }

    register(defineTool({
      name: 'us_get_ticker',
      description: 'Get the previous trading day close aggregate for a US stock via Polygon.io API (/v2/aggs/ticker/<SYM>/prev). price is the previous session close (adjusted by default) and timestamp is the aggregate window start in Unix milliseconds — not a realtime quote.',
      parameters: { symbol: { type: 'string', required: true, description: 'US stock symbol, e.g. AAPL' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) { return JSON.stringify(await marketData.getTicker(args.symbol)) },
    }))

    register(defineTool({
      name: 'us_get_klines',
      description: 'Get recent public klines for a US stock via Polygon.io API. Supports 1m/5m/15m/30m/1h/4h/1d/1w/1M.',
      parameters: {
        symbol: { type: 'string', required: true, description: 'US stock symbol, e.g. AAPL' },
        interval: { type: 'string', enum: INTERVAL_VOCABULARY, default: '1d', description: 'Interval' },
        limit: { type: 'integer', default: 100, description: 'Limit' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) { return JSON.stringify(await marketData.getKlines(args.symbol, (args.interval ?? '1d') as Interval, args.limit)) },
    }))

    register(defineTool({
      name: 'us_get_ticker_details',
      description: 'Get company details, exchange, market cap, and share counts via Polygon.io.',
      parameters: { symbol: { type: 'string', required: true, description: 'US stock symbol, e.g. AAPL' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) { return JSON.stringify(await marketData.getDetails(args.symbol)) },
    }))
  })
}
