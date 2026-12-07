/**
 * @dshtrading/connector-ibkr
 * Interactive Brokers (盈透证券) 美股/全球连接器插件。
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
  routeAllows as kitRouteAllows,
} from '@dshtrading/api/connector-kit'
import Schema from '@deepseek-ai/schemastery'
import {
  IbkrRestClient,
  type IbkrRestOptions,
  INTERVAL_VOCABULARY,
  TradingServiceError,
  normalizeUsSymbol,
} from './rest.js'

export * from './rest.js'

export const name = 'dsh-trading-us-connector-ibkr'

export interface Config {
  enabled: boolean
  env: 'demo' | 'live'
  dryRun: boolean
  liveTrading: boolean
  gatewayUrl?: string
  accountId?: string
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true).description('是否激活 IBKR 连接器'),
  env: Schema.union(['demo', 'live'] as const).default('demo').description('运行环境'),
  dryRun: Schema.boolean().default(true).description('默认模拟下单'),
  liveTrading: Schema.boolean().default(false).description('是否允许实盘交易'),
  gatewayUrl: Schema.string().default('https://127.0.0.1:5000/v1/api').description('IBKR Client Portal 网关地址'),
  accountId: Schema.string().description('IBKR 账户 ID'),
})

export const TRADING_US_MARKET_DATA_KEY = 'tradingUsMarketData'
export const TRADING_US_TRADE_KEY = 'tradingUsTrade'
export const IBKR_CLIENT_ORDER_ID_RULE = { prefix: 'dsht', maxLength: 40 } as const
export const ROUTER_PROVIDER = 'ibkr'

export class IbkrMarketDataService extends Service implements MarketDataService {
  private readonly client: IbkrRestClient

  constructor(
    ctx: Context,
    options: IbkrRestOptions = {},
    serviceName: string = TRADING_US_MARKET_DATA_KEY,
  ) {
    super(ctx, serviceName)
    this.client = new IbkrRestClient(options)
  }

  getTicker(symbol: string): Promise<Ticker> { return this.client.getTicker(symbol) }
  getKlines(symbol: string, interval: Interval = '1d', limit = 100): Promise<Kline[]> { return this.client.getKlines(symbol, interval, limit) }

  subscribeTicker(symbol: string, cb: (ticker: Ticker) => void, options?: { intervalMs?: number }): Disposable {
    return createPollingTickerSubscription(() => this.getTicker(symbol), cb, { intervalMs: options?.intervalMs })
  }
}

export class IbkrTradeService extends Service implements TradeService {
  private readonly client: IbkrRestClient
  private readonly config: Config
  private readonly intents: OrderIntentLedger

  constructor(
    ctx: Context,
    options: IbkrRestOptions & { config: Config },
    serviceName: string = TRADING_US_TRADE_KEY,
  ) {
    super(ctx, serviceName)
    this.client = new IbkrRestClient(options)
    this.config = options.config
    this.intents = new OrderIntentLedger({
      provider: 'ibkr',
      environment: options.config.env,
      account: options.config.accountId ?? 'default',
    })
  }

  getBalance(): Promise<AccountBalance> { return this.client.getBalance() }
  getPositions(): Promise<Position[]> { return this.client.getPositions() }

  async placeOrder(order: OrderRequest): Promise<Order> {
    const gate = evaluateOrderGate({
      orderDryRun: order.dryRun,
      configDryRun: this.config.dryRun,
      isLiveAllowed: liveTradingEnabled(this.config.liveTrading),
      providerName: 'IBKR',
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
    const clientOrderId = deriveVenueClientKey(decision.intentId, IBKR_CLIENT_ORDER_ID_RULE)
    const placed = await this.client.placeOrder(undefined, order, clientOrderId)
    await this.intents.confirm({ intentId: decision.intentId, payload, receipt: receiptFromOrder(placed) })
    return placed
  }

  async cancelOrder(orderId: string, _symbol?: string): Promise<void> {
    assertLiveCancelAllowed({
      configDryRun: this.config.dryRun,
      isLiveAllowed: liveTradingEnabled(this.config.liveTrading),
      providerName: 'IBKR',
    })
    return this.client.cancelOrder(undefined, orderId) as unknown as void
  }

  async getOrder(_symbol: string, _id: string): Promise<Order> {
    throw new TradingServiceError(
      'TRADING_NOT_IMPLEMENTED',
      'IBKR TradeService.getOrder is not implemented: this connector has no single-order status lookup against the gateway ledger. '
        + 'That means "not available", NOT "order not found".',
    )
  }
}

export function routeAllows(ctx: Context, config: Config, market: string): boolean {
  return kitRouteAllows(ctx, config, market, ROUTER_PROVIDER)
}

export function apply(ctx: Context, config: Config): void {
  if (!routeAllows(ctx, config, 'us')) return

  const opts = { gatewayUrl: config.gatewayUrl, accountId: config.accountId }
  const marketData = new IbkrMarketDataService(ctx, opts)
  const trade = new IbkrTradeService(ctx, { ...opts, config })

  ctx.inject(['tools'], (ctx) => {
    const tools = ctx.tools as unknown as { register(d: unknown): void; get(n: string): unknown }
    const register = (t: ReturnType<typeof defineTool>) => { registerToolIfAbsent(tools, t) }

    register(defineTool({
      name: 'us_get_ticker',
      description: 'Get the latest trade price and quote for a US stock via IBKR.',
      parameters: { symbol: { type: 'string', required: true, description: 'US stock symbol, e.g. AAPL' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) { return JSON.stringify(await marketData.getTicker(args.symbol)) },
    }))

    register(defineTool({
      name: 'us_get_klines',
      description: 'Get recent public klines for a US stock via IBKR.',
      parameters: {
        symbol: { type: 'string', required: true, description: 'US stock symbol, e.g. AAPL' },
        interval: { type: 'string', enum: INTERVAL_VOCABULARY, default: '1d', description: 'Interval' },
        limit: { type: 'integer', default: 100, description: 'Limit' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        return JSON.stringify(await marketData.getKlines(args.symbol, (args.interval ?? '1d') as Interval, args.limit))
      },
    }))

    register(defineTool({
      name: 'us_place_order',
      description: 'Place a US stock order via Interactive Brokers, or simulate one.',
      parameters: {
        symbol: { type: 'string', required: true, description: 'US symbol, e.g. AAPL' },
        side: { type: 'string', enum: ['buy', 'sell'], required: true, description: 'Side' },
        type: { type: 'string', enum: ['market', 'limit'], required: true, description: 'Type' },
        quantity: { type: 'number', required: true, description: 'Quantity' },
        price: { type: 'number', description: 'Price' },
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
          providerSlug: 'ibkr',
          providerName: 'IBKR',
          isLiveAllowed: liveTradingEnabled(config.liveTrading),
          normalizeSymbol: normalizeUsSymbol,
          getRefPrice: async (sym) => {
            try { return (await marketData.getTicker(sym)).price } catch { return 0 }
          },
          submitLive: (req) => trade.placeOrder(req),
        })
      },
    }))

    register(defineTool({
      name: 'us_cancel_order',
      description: 'Cancel a US stock order on IBKR by order ID.',
      parameters: { ordId: { type: 'string', required: true, description: 'Order ID' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) { return JSON.stringify(await trade.cancelOrder(args.ordId)) },
    }))

    register(defineTool({
      name: 'us_get_balance',
      description: 'Get US account balance and purchasing power via IBKR.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute() { return JSON.stringify(await trade.getBalance()) },
    }))
  })
}
