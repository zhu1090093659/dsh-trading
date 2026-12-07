/**
 * @dshtrading/connector-tiger
 * 老虎证券 (Tiger Trade) 港美股连接器插件。
 */

import { liveTradingEnabled } from '@dshtrading/authority'
import {
  OrderIntentLedger,
  orderFromReceipt,
  receiptFromOrder,
  type OrderIntentPayload,
} from '@dshtrading/authority/order-intents'
import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { registerToolIfAbsent } from '@dshtrading/api'
import type {
  AccountBalance,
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
  assertLiveCancelAllowed,
  buildDryRunOrder,
  createPollingTickerSubscription,
  evaluateOrderGate,
  executePlaceOrderTool,
  resolveMarketRouter,
  routeAllows as kitRouteAllows,
} from '@dshtrading/api/connector-kit'
import Schema from '@deepseek-ai/schemastery'
import {
  INTERVAL_VOCABULARY,
  TigerRestClient,
  toTigerSymbol,
  type TigerRestOptions,
  TradingServiceError,
} from './rest.js'

export * from './rest.js'

export const name = 'dsh-trading-hk-connector-tiger'

export interface Config {
  enabled: boolean
  env: 'demo' | 'live'
  dryRun: boolean
  liveTrading: boolean
  tigerId?: string
  privateKeyRef?: string
  accountId?: string
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true).description('是否激活 Tiger 连接器'),
  env: Schema.union(['demo', 'live'] as const).default('demo').description('运行环境'),
  dryRun: Schema.boolean().default(true).description('默认模拟下单'),
  liveTrading: Schema.boolean().default(false).description('是否允许实盘交易'),
  tigerId: Schema.string().description('Tiger ID'),
  privateKeyRef: Schema.string().default('TIGER_PRIVATE_KEY').description('Tiger RSA 私钥环境变量名 (PEM 格式)'),
  accountId: Schema.string().description('Tiger 账户 ID'),
})

export const TRADING_HK_MARKET_DATA_KEY = 'tradingHkMarketData'
export const TRADING_HK_TRADE_KEY = 'tradingHkTrade'
export const ROUTER_PROVIDER = 'tiger'

export class TigerMarketDataService extends Service implements MarketDataService {
  private readonly client: TigerRestClient

  constructor(
    ctx: Context,
    options: TigerRestOptions = {},
    serviceName: string = TRADING_HK_MARKET_DATA_KEY,
  ) {
    super(ctx, serviceName)
    this.client = new TigerRestClient(options)
  }

  getTicker(symbol: string): Promise<Ticker> { return this.client.getTicker(symbol) }
  getKlines(symbol: string, interval: Interval = '1d', limit = 100): Promise<Kline[]> { return this.client.getKlines(symbol, interval, limit) }

  subscribeTicker(symbol: string, cb: (ticker: Ticker) => void, options?: { intervalMs?: number }): Disposable {
    return createPollingTickerSubscription(() => this.getTicker(symbol), cb, { intervalMs: options?.intervalMs })
  }
}

export class TigerTradeService extends Service implements TradeService {
  private readonly client: TigerRestClient
  private readonly config: Config
  private readonly intents: OrderIntentLedger

  constructor(
    ctx: Context,
    options: TigerRestOptions & { config: Config },
    serviceName: string = TRADING_HK_TRADE_KEY,
  ) {
    super(ctx, serviceName)
    this.client = new TigerRestClient(options)
    this.config = options.config
    this.intents = new OrderIntentLedger({
      provider: 'tiger',
      environment: options.config.env,
      account: options.config.accountId ?? 'default',
    })
  }

  getBalance(): Promise<AccountBalance> { return this.client.getBalance() }
  getPositions(): Promise<Position[]> { return this.client.getPositions() }
  async getOrders(): Promise<Order[]> { return [] }

  async placeOrder(order: OrderRequest): Promise<Order> {
    const gate = evaluateOrderGate({
      orderDryRun: order.dryRun,
      configDryRun: this.config.dryRun,
      isLiveAllowed: liveTradingEnabled(this.config.liveTrading),
      providerName: 'Tiger',
    })
    if (gate.mode === 'dry-run') return buildDryRunOrder(order)

    const payload: OrderIntentPayload = {
      symbol: order.symbol,
      side: order.side,
      type: order.type,
      quantity: order.quantity,
      ...(order.price !== undefined ? { price: order.price } : {}),
    }
    const decision = await this.intents.begin({ intentId: order.intentId, payload })
    if (decision.action === 'replay') {
      return { ...orderFromReceipt(decision.receipt), status: decision.receipt.status as Order['status'] }
    }
    const placed = await this.client.placeOrder(undefined, order)
    await this.intents.confirm({ intentId: decision.intentId, payload, receipt: receiptFromOrder(placed) })
    return placed
  }

  async cancelOrder(orderId: string, _symbol?: string): Promise<void> {
    assertLiveCancelAllowed({
      configDryRun: this.config.dryRun,
      isLiveAllowed: liveTradingEnabled(this.config.liveTrading),
      providerName: 'Tiger',
    })
    await this.client.cancelOrder(undefined, orderId)
  }

  async getOrder(_symbol: string, _id: string): Promise<Order> {
    throw new TradingServiceError(
      'TRADING_NOT_IMPLEMENTED',
      'Tiger: single-order lookup is not implemented in this slice (no verified order-status contract); do not treat a missing result as "no such order".',
    )
  }
}

export function resolvePrivateKey(ctx: Context, config: Config): string | undefined {
  return resolveMarketRouter(ctx)?.getCredential?.(ROUTER_PROVIDER)?.privateKey
    || (config.privateKeyRef ? process.env[config.privateKeyRef] : undefined)
}

export function routeAllows(ctx: Context, config: Config, market: string): boolean {
  return kitRouteAllows(ctx, config, market, ROUTER_PROVIDER)
}

export function apply(ctx: Context, config: Config): void {
  if (!routeAllows(ctx, config, 'hk')) return

  const privateKey = resolvePrivateKey(ctx, config)
  const credentials = {
    ...(config.tigerId === undefined ? {} : { tigerId: config.tigerId }),
    ...(config.accountId === undefined ? {} : { accountId: config.accountId }),
    ...(privateKey === undefined ? {} : { privateKey }),
  }
  const marketData = new TigerMarketDataService(ctx, credentials)
  const trade = new TigerTradeService(ctx, { ...credentials, config })

  ctx.inject(['tools'], (ctx) => {
    const tools = ctx.tools as unknown as { register(d: unknown): void; get(n: string): unknown }
    const register = (t: ReturnType<typeof defineTool>) => { registerToolIfAbsent(tools, t) }

    register(defineTool({
      name: 'hk_get_ticker',
      description: 'Get the latest trade price and quote for a HK/US stock via Tiger.',
      parameters: { symbol: { type: 'string', required: true, description: 'Stock symbol, e.g. 00700.HK' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) { return JSON.stringify(await marketData.getTicker(args.symbol)) },
    }))

    register(defineTool({
      name: 'hk_get_klines',
      description: 'Get recent public klines for a HK/US stock via Tiger.',
      parameters: {
        symbol: { type: 'string', required: true, description: 'Stock symbol, e.g. 00700.HK' },
        interval: { type: 'string', enum: INTERVAL_VOCABULARY, default: '1d', description: 'Interval' },
        limit: { type: 'integer', default: 100, description: 'Limit' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        return JSON.stringify(await marketData.getKlines(args.symbol, (args.interval ?? '1d') as Interval, args.limit))
      },
    }))

    register(defineTool({
      name: 'hk_place_order',
      description: 'Place or simulate a HK/US stock order via Tiger Trade.',
      parameters: {
        symbol: { type: 'string', required: true, description: 'Symbol, e.g. 00700.HK' },
        side: { type: 'string', enum: ['buy', 'sell'], required: true, description: 'Side' },
        type: { type: 'string', enum: ['market', 'limit'], required: true, description: 'Type' },
        quantity: { type: 'number', required: true, description: 'Quantity (shares)' },
        price: { type: 'number', description: 'Limit price' },
        dryRun: { type: 'boolean', default: true, description: 'Dry run' },
        intentId: {
          type: 'string',
          description:
            'Stable idempotency id, required when dryRun=false. Same id + same request returns the recorded receipt and never places a second order; a different payload/provider/environment/account under the same id is rejected (TRADING_INTENT_CONFLICT); an unresolved id stays blocked as unknown until reconciled.',
        },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        return executePlaceOrderTool({
          args,
          providerSlug: 'tiger',
          providerName: 'Tiger',
          isLiveAllowed: liveTradingEnabled(config.liveTrading),
          normalizeSymbol: (sym) => toTigerSymbol(sym).canonical,
          getRefPrice: async (sym) => {
            try { return (await marketData.getTicker(sym)).price } catch { return 0 }
          },
          submitLive: (req) => trade.placeOrder(req),
        })
      },
    }))

    register(defineTool({
      name: 'hk_cancel_order',
      description: 'Cancel a HK order on Tiger by order ID.',
      parameters: { ordId: { type: 'string', required: true, description: 'Order ID' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) { return JSON.stringify(await trade.cancelOrder(args.ordId)) },
    }))

    register(defineTool({
      name: 'hk_get_balance',
      description: 'Get HK/US account balance via Tiger.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute() { return JSON.stringify(await trade.getBalance()) },
    }))
  })
}
