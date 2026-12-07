/**
 * @dshtrading/connector-tushare
 * Tushare Pro A 股量化连接器插件（提供 tradingCnMarketData 与 cn_* 分析工具）。
 */

import { liveTradingEnabled } from '@dshtrading/authority'
import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { registerToolIfAbsent } from '@dshtrading/api'
import {
  assertLiveCancelAllowed,
  buildDryRunOrder,
  createPollingTickerSubscription,
  evaluateOrderGate,
  resolveMarketRouter,
  routeAllows as kitRouteAllows,
} from '@dshtrading/api/connector-kit'
import Schema from '@deepseek-ai/schemastery'
import type {
  Disposable,
  Interval,
  Kline,
  MarketDataService,
  Order,
  OrderRequest,
  Position,
  Ticker,
  TradeService,
} from '@dshtrading/api'
import {
  TushareRestClient,
  type TushareRestOptions,
  INTERVAL_VOCABULARY,
  TradingServiceError,
} from './rest.js'

export * from './rest.js'

export const name = 'dsh-trading-cn-connector-tushare'

export interface Config {
  enabled: boolean
  dryRun: boolean
  liveTrading: boolean
  tokenRef: string
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true).description('是否激活 Tushare 连接器'),
  dryRun: Schema.boolean().default(true).description('默认模拟下单'),
  liveTrading: Schema.boolean().default(false).description('是否允许实盘交易'),
  tokenRef: Schema.string().default('TUSHARE_TOKEN').description('Tushare Pro Token 环境变量名 (BYOK)'),
})

export const TRADING_CN_MARKET_DATA_KEY = 'tradingCnMarketData'
export const TRADING_CN_TRADE_KEY = 'tradingCnTrade'

export class TushareMarketDataService extends Service implements MarketDataService {
  private readonly client: TushareRestClient

  constructor(
    ctx: Context,
    options: TushareRestOptions = {},
    serviceName: string = TRADING_CN_MARKET_DATA_KEY,
  ) {
    super(ctx, serviceName)
    this.client = new TushareRestClient(options)
  }

  async getTicker(symbol: string): Promise<Ticker> {
    return this.client.getTicker(symbol)
  }

  async getKlines(symbol: string, interval: Interval = '1d', limit: number = 100): Promise<Kline[]> {
    return this.client.getKlines(symbol, interval, limit)
  }

  async getDailyBasic(symbol: string): Promise<Record<string, unknown>> {
    return this.client.getDailyBasic(symbol)
  }

  subscribeTicker(symbol: string, cb: (ticker: Ticker) => void, options?: { intervalMs?: number }): Disposable {
    return createPollingTickerSubscription(() => this.getTicker(symbol), cb, options)
  }
}

export class TushareTradeService extends Service implements TradeService {
  private readonly client: TushareRestClient
  private readonly config: Config

  constructor(
    ctx: Context,
    options: TushareRestOptions & { config: Config },
    serviceName: string = TRADING_CN_TRADE_KEY,
  ) {
    super(ctx, serviceName)
    this.client = new TushareRestClient(options)
    this.config = options.config
  }

  async placeOrder(order: OrderRequest): Promise<Order> {
    const gate = evaluateOrderGate({
      orderDryRun: order.dryRun,
      configDryRun: this.config.dryRun,
      isLiveAllowed: liveTradingEnabled(this.config.liveTrading),
      providerName: 'Tushare',
    })
    if (gate.mode === 'dry-run') return buildDryRunOrder(order)
    return this.client.placeOrder(undefined, order)
  }

  async cancelOrder(orderId: string, _symbol?: string): Promise<void> {
    assertLiveCancelAllowed({
      configDryRun: this.config.dryRun,
      isLiveAllowed: liveTradingEnabled(this.config.liveTrading),
      providerName: 'Tushare',
    })
    return this.client.cancelOrder(undefined, orderId) as unknown as void
  }

  async getOrder(_symbol: string, _id: string): Promise<Order> {
    throw new TradingServiceError(
      'TRADING_NOT_IMPLEMENTED',
      'Tushare TradeService.getOrder is not implemented: Tushare is a market-data service and this connector has no trading-account channel. '
        + 'That means "not available", NOT "order not found".',
    )
  }

  async getPositions(): Promise<Position[]> {
    throw new TradingServiceError(
      'TRADING_NOT_IMPLEMENTED',
      'Tushare TradeService.getPositions is not implemented: Tushare is a market-data service and this connector has no trading-account channel. '
        + 'That means "not available", NOT "no positions".',
    )
  }
}

export const ROUTER_PROVIDER = 'tushare'

export function routeAllows(ctx: Context, config: Config, market: string): boolean {
  return kitRouteAllows(ctx, config, market, ROUTER_PROVIDER)
}

export function createTokenProvider(ctx: Context, tokenRef: string): () => string | undefined {
  return () => resolveMarketRouter(ctx)?.getCredential?.(ROUTER_PROVIDER)?.token || process.env[tokenRef]
}

export function apply(ctx: Context, config: Config): void {
  if (!routeAllows(ctx, config, 'cn')) return

  const tokenProvider = createTokenProvider(ctx, config.tokenRef)
  const marketData = new TushareMarketDataService(ctx, { tokenProvider })
  new TushareTradeService(ctx, { tokenProvider, config })

  ctx.inject(['tools'], (ctx) => {
    const tools = ctx.tools as unknown as { register(d: unknown): void; get(n: string): unknown }
    const register = (t: ReturnType<typeof defineTool>) => {
      registerToolIfAbsent(tools, t)
    }

    register(defineTool({
      name: 'cn_get_ticker',
      description: 'Get the latest trade price and quote for an A-share stock via Tushare Pro API.',
      parameters: { symbol: { type: 'string', required: true, description: 'A-share stock symbol, e.g. 600519.SH' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        return JSON.stringify(await marketData.getTicker(args.symbol))
      },
    }))

    register(defineTool({
      name: 'cn_get_klines',
      description: 'Get recent public klines for an A-share stock via Tushare Pro API. Supports 1m/5m/15m/30m/1h/1d/1w/1M.',
      parameters: {
        symbol: { type: 'string', required: true, description: 'A-share stock symbol, e.g. 600519.SH' },
        interval: { type: 'string', enum: INTERVAL_VOCABULARY, default: '1d', description: 'Interval' },
        limit: { type: 'integer', default: 100, description: 'Limit' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        const klines = await marketData.getKlines(args.symbol, (args.interval ?? '1d') as Interval, args.limit)
        return JSON.stringify(klines)
      },
    }))

    register(defineTool({
      name: 'cn_get_valuation',
      description: 'Get daily valuation metrics (PE, PB, turnover rate, total market cap) for an A-share stock via Tushare Pro.',
      parameters: { symbol: { type: 'string', required: true, description: 'A-share stock symbol, e.g. 600519.SH' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        const basic = await marketData.getDailyBasic(args.symbol)
        return JSON.stringify(basic)
      },
    }))
  })
}
