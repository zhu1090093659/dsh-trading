/**
 * @dshtrading/connector-longbridge
 * 长桥 (Longbridge) 港股连接器插件（提供 tradingHkMarketData 与 hk_* 工具）。
 */

import { liveTradingEnabled } from '@dshtrading/authority'
import {
  OrderIntentLedger,
  deriveVenueClientKey,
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
  LongbridgeRestClient,
  type LongbridgeRestOptions,
  INTERVAL_VOCABULARY,
  TradingServiceError,
  toLongbridgeSymbol,
} from './rest.js'

export * from './rest.js'

export const name = 'dsh-trading-hk-connector-longbridge'

export interface Config {
  enabled: boolean
  env: 'demo' | 'live'
  dryRun: boolean
  liveTrading: boolean
  appKeyRef: string
  appSecretRef: string
  accessTokenRef: string
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true).description('是否激活 Longbridge 连接器'),
  env: Schema.union(['demo', 'live'] as const).default('demo').description('运行环境'),
  dryRun: Schema.boolean().default(true).description('默认模拟下单'),
  liveTrading: Schema.boolean().default(false).description('是否允许实盘交易'),
  appKeyRef: Schema.string().default('LONGBRIDGE_APP_KEY').description('Longbridge App Key 环境变量名 (BYOK)'),
  appSecretRef: Schema.string().default('LONGBRIDGE_APP_SECRET').description('Longbridge App Secret 环境变量名'),
  accessTokenRef: Schema.string().default('LONGBRIDGE_ACCESS_TOKEN').description('Longbridge Access Token 环境变量名'),
})

export const TRADING_HK_MARKET_DATA_KEY = 'tradingHkMarketData'
export const TRADING_HK_TRADE_KEY = 'tradingHkTrade'
export const LONGBRIDGE_REMARK_RULE = { prefix: 'dsht', maxLength: 32 } as const
export const ROUTER_PROVIDER = 'longbridge'

export class LongbridgeMarketDataService extends Service implements MarketDataService {
  private readonly client: LongbridgeRestClient

  constructor(
    ctx: Context,
    options: LongbridgeRestOptions = {},
    serviceName: string = TRADING_HK_MARKET_DATA_KEY,
  ) {
    super(ctx, serviceName)
    this.client = new LongbridgeRestClient(options)
  }

  getTicker(symbol: string): Promise<Ticker> { return this.client.getTicker(symbol) }
  getKlines(symbol: string, interval: Interval = '1d', limit = 100): Promise<Kline[]> { return this.client.getKlines(symbol, interval, limit) }

  subscribeTicker(symbol: string, cb: (ticker: Ticker) => void, options?: { intervalMs?: number }): Disposable {
    return createPollingTickerSubscription(() => this.getTicker(symbol), cb, { intervalMs: options?.intervalMs })
  }
}

export class LongbridgeTradeService extends Service implements TradeService {
  private readonly client: LongbridgeRestClient
  private readonly config: Config
  private readonly intents: OrderIntentLedger

  constructor(
    ctx: Context,
    options: LongbridgeRestOptions & { config: Config },
    serviceName: string = TRADING_HK_TRADE_KEY,
  ) {
    super(ctx, serviceName)
    this.client = new LongbridgeRestClient(options)
    this.config = options.config
    this.intents = new OrderIntentLedger({
      provider: 'longbridge',
      environment: options.config.env,
      account: 'default',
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
      providerName: 'Longbridge',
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
    const remark = deriveVenueClientKey(decision.intentId, LONGBRIDGE_REMARK_RULE)
    const placed = await this.client.placeOrder(undefined, order, remark)
    await this.intents.confirm({ intentId: decision.intentId, payload, receipt: receiptFromOrder(placed) })
    return placed
  }

  async cancelOrder(orderId: string, _symbol?: string): Promise<void> {
    assertLiveCancelAllowed({
      configDryRun: this.config.dryRun,
      isLiveAllowed: liveTradingEnabled(this.config.liveTrading),
      providerName: 'Longbridge',
    })
    return this.client.cancelOrder(undefined, orderId) as unknown as void
  }

  async getOrder(_symbol: string, _id: string): Promise<Order> {
    throw new TradingServiceError(
      'TRADING_NOT_IMPLEMENTED',
      'Longbridge TradeService.getOrder is not implemented: this connector has no single-order status lookup. '
        + 'That means "not available", NOT "order not found".',
    )
  }
}

export function resolveCredentials(ctx: Context, config: Config): { appKey?: string; appSecret?: string; accessToken?: string } {
  const creds = resolveMarketRouter(ctx)?.getCredential?.(ROUTER_PROVIDER)
  return {
    appKey: creds?.appKey || process.env[config.appKeyRef],
    appSecret: creds?.appSecret || process.env[config.appSecretRef],
    accessToken: creds?.accessToken || process.env[config.accessTokenRef],
  }
}

export function routeAllows(ctx: Context, config: Config, market: string): boolean {
  return kitRouteAllows(ctx, config, market, ROUTER_PROVIDER)
}

export function apply(ctx: Context, config: Config): void {
  if (!routeAllows(ctx, config, 'hk')) return

  const creds = resolveCredentials(ctx, config)
  const marketData = new LongbridgeMarketDataService(ctx, creds)
  const trade = new LongbridgeTradeService(ctx, { ...creds, config })

  ctx.inject(['tools'], (ctx) => {
    const tools = ctx.tools as unknown as { register(d: unknown): void; get(n: string): unknown }
    const register = (t: ReturnType<typeof defineTool>) => { registerToolIfAbsent(tools, t) }

    register(defineTool({
      name: 'hk_get_ticker',
      description: 'Get the latest trade price and quote for a HK stock via Longbridge API.',
      parameters: { symbol: { type: 'string', required: true, description: 'HK stock symbol, e.g. 00700.HK' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) { return JSON.stringify(await marketData.getTicker(args.symbol)) },
    }))

    register(defineTool({
      name: 'hk_get_klines',
      description: 'Get recent public klines for a HK stock via Longbridge API. Supports 1m/5m/15m/30m/1h/1d/1w/1M.',
      parameters: {
        symbol: { type: 'string', required: true, description: 'HK stock symbol, e.g. 00700.HK' },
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
      description: 'Place or simulate a HK stock order via Longbridge.',
      parameters: {
        symbol: { type: 'string', required: true, description: 'HK symbol, e.g. 00700.HK' },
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
          providerSlug: 'lb',
          providerName: 'Longbridge',
          isLiveAllowed: liveTradingEnabled(config.liveTrading),
          normalizeSymbol: (sym) => toLongbridgeSymbol(sym).canonical,
          getRefPrice: async (sym) => {
            try { return (await marketData.getTicker(sym)).price } catch { return 0 }
          },
          submitLive: (req) => trade.placeOrder(req),
        })
      },
    }))

    register(defineTool({
      name: 'hk_cancel_order',
      description: 'Cancel a HK stock order on Longbridge by order ID; an already-terminal order is reported as such, not as an error.',
      parameters: { ordId: { type: 'string', required: true, description: 'Order ID' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) { return JSON.stringify(await trade.cancelOrder(args.ordId)) },
    }))

    register(defineTool({
      name: 'hk_get_balance',
      description: 'Get HK account balance via Longbridge.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute() { return JSON.stringify(await trade.getBalance()) },
    }))
  })
}
