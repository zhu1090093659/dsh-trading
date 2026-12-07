/**
 * @dshtrading/connector-finnhub
 * Finnhub 美股连接器插件（提供 tradingUsMarketData 与 us_* 行情/新闻工具）。
 */
import { liveTradingEnabled } from '@dshtrading/authority'
import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import {
  registerToolIfAbsent,
  type AccountBalance, type Disposable, type Interval, type Kline, type MarketDataService,
  type Order, type OrderRequest, type Position, type StockFundamentals, type Ticker, type TradeService,
} from '@dshtrading/api'
import {
  assertLiveCancelAllowed, buildDryRunOrder, createApiKeyProvider as kitCreateApiKeyProvider,
  createPollingTickerSubscription, evaluateOrderGate, routeAllows as kitRouteAllows,
} from '@dshtrading/api/connector-kit'
import { FinnhubRestClient, type FinnhubRestOptions, INTERVAL_VOCABULARY, TradingServiceError } from './rest.js'

export * from './rest.js'

export const name = 'dsh-trading-us-connector-finnhub'
export const ROUTER_PROVIDER = 'finnhub'
export const TRADING_US_MARKET_DATA_KEY = 'tradingUsMarketData'
export const TRADING_US_TRADE_KEY = 'tradingUsTrade'

export interface Config {
  enabled: boolean
  dryRun: boolean
  liveTrading: boolean
  apiKeyRef: string
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true).description('是否激活 Finnhub 连接器'),
  dryRun: Schema.boolean().default(true).description('默认模拟下单'),
  liveTrading: Schema.boolean().default(false).description('是否允许实盘交易'),
  apiKeyRef: Schema.string().default('FINNHUB_API_KEY').description('Finnhub API Key 环境变量名 (BYOK)'),
})

export class FinnhubMarketDataService extends Service implements MarketDataService {
  private readonly client: FinnhubRestClient
  constructor(ctx: Context, options: FinnhubRestOptions = {}, serviceName: string = TRADING_US_MARKET_DATA_KEY) {
    super(ctx, serviceName)
    this.client = new FinnhubRestClient(options)
  }
  getTicker(symbol: string): Promise<Ticker> { return this.client.getTicker(symbol) }
  getKlines(symbol: string, interval: Interval = '1d', limit: number = 100): Promise<Kline[]> { return this.client.getKlines(symbol, interval, limit) }
  getNews(symbol: string): Promise<Array<Record<string, unknown>>> { return this.client.getNews(symbol) }
  listInstruments(query?: string): Promise<Array<{ symbol: string; name: string }>> { return this.client.listInstruments(query) }
  getFundamentals(symbol: string): Promise<StockFundamentals> { return this.client.getFundamentals(symbol) }
  subscribeTicker(symbol: string, cb: (ticker: Ticker) => void, options?: { intervalMs?: number }): Disposable {
    return createPollingTickerSubscription(() => this.getTicker(symbol), cb, options)
  }
}

export class FinnhubTradeService extends Service implements TradeService {
  private readonly client: FinnhubRestClient
  private readonly config: Config
  constructor(ctx: Context, options: FinnhubRestOptions & { config: Config }, serviceName: string = TRADING_US_TRADE_KEY) {
    super(ctx, serviceName)
    this.client = new FinnhubRestClient(options)
    this.config = options.config
  }
  getBalance(): Promise<AccountBalance> { return this.client.getBalance() }
  async placeOrder(order: OrderRequest): Promise<Order> {
    const outcome = evaluateOrderGate({
      orderDryRun: order.dryRun, configDryRun: this.config.dryRun,
      isLiveAllowed: liveTradingEnabled(this.config.liveTrading), providerName: 'Finnhub',
    })
    if (outcome.mode === 'dry-run') return buildDryRunOrder(order)
    return this.client.placeOrder(undefined, order)
  }
  async cancelOrder(orderId: string, _symbol?: string): Promise<void> {
    assertLiveCancelAllowed({ configDryRun: this.config.dryRun, isLiveAllowed: liveTradingEnabled(this.config.liveTrading), providerName: 'Finnhub' })
    return this.client.cancelOrder(undefined, orderId) as unknown as void
  }
  async getOrder(_symbol: string, _id: string): Promise<Order> {
    throw new TradingServiceError(
      'TRADING_NOT_IMPLEMENTED',
      'Finnhub TradeService.getOrder is not implemented: this connector has no single-order status lookup. That means "not available", NOT "order not found".',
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
  const marketData = new FinnhubMarketDataService(ctx, { apiKeyProvider })
  new FinnhubTradeService(ctx, { apiKeyProvider, config })

  ctx.inject(['tools'], (ctx) => {
    const tools = ctx.tools as unknown as { register(d: unknown): void; get(n: string): unknown }
    const register = (t: ReturnType<typeof defineTool>) => { registerToolIfAbsent(tools, t) }

    register(defineTool({
      name: 'us_get_ticker',
      description: 'Get the latest trade price and quote for a US stock via Finnhub API.',
      parameters: { symbol: { type: 'string', required: true, description: 'US stock symbol, e.g. AAPL' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) { return JSON.stringify(await marketData.getTicker(args.symbol)) },
    }))

    register(defineTool({
      name: 'us_get_klines',
      description: 'Get recent public klines for a US stock via Finnhub API. Supports 1m/5m/15m/30m/1h/1d/1w/1M.',
      parameters: {
        symbol: { type: 'string', required: true, description: 'US stock symbol, e.g. AAPL' },
        interval: { type: 'string', enum: INTERVAL_VOCABULARY, default: '1d', description: 'Interval' },
        limit: { type: 'integer', default: 100, description: 'Limit' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) { return JSON.stringify(await marketData.getKlines(args.symbol, (args.interval ?? '1d') as Interval, args.limit)) },
    }))

    register(defineTool({
      name: 'us_get_news',
      description: 'Get recent company news and market headlines for a US stock via Finnhub.',
      parameters: { symbol: { type: 'string', required: true, description: 'US stock symbol, e.g. AAPL' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) { return JSON.stringify(await marketData.getNews(args.symbol)) },
    }))
  })
}
