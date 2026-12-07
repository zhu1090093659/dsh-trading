/**
 * @dshtrading/connector-qmt
 * 迅投 MiniQMT A 股券商实盘交易连接器插件。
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
import {
  assertLiveCancelAllowed,
  buildDryRunOrder,
  createPollingTickerSubscription,
  evaluateOrderGate,
  executePlaceOrderTool,
  routeAllows as kitRouteAllows,
} from '@dshtrading/api/connector-kit'
import Schema from '@deepseek-ai/schemastery'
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
  TradeFill,
  TradeService,
} from '@dshtrading/api'
import {
  INTERVAL_VOCABULARY,
  QmtRestClient,
  type QmtRestOptions,
  toQmtCode,
} from './rest.js'

export * from './rest.js'

export const name = 'dsh-trading-cn-connector-qmt'

export interface Config {
  enabled: boolean
  env: 'demo' | 'live'
  dryRun: boolean
  liveTrading: boolean
  gatewayUrl?: string
  accountId?: string
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true).description('是否激活 QMT 连接器'),
  env: Schema.union(['demo', 'live'] as const).default('demo').description('运行环境'),
  dryRun: Schema.boolean().default(true).description('默认模拟下单'),
  liveTrading: Schema.boolean().default(false).description('是否允许实盘交易'),
  gatewayUrl: Schema.string().default('http://127.0.0.1:5800').description('MiniQMT 本地网关地址'),
  accountId: Schema.string().description('资金账号'),
})

export const TRADING_CN_MARKET_DATA_KEY = 'tradingCnMarketData'
export const TRADING_CN_TRADE_KEY = 'tradingCnTrade'

export class QmtMarketDataService extends Service implements MarketDataService {
  private readonly client: QmtRestClient

  constructor(
    ctx: Context,
    options: QmtRestOptions = {},
    serviceName: string = TRADING_CN_MARKET_DATA_KEY,
  ) {
    super(ctx, serviceName)
    this.client = new QmtRestClient(options)
  }

  async getTicker(symbol: string): Promise<Ticker> {
    return this.client.getTicker(symbol)
  }

  async getKlines(symbol: string, interval: Interval = '1d', limit: number = 100): Promise<Kline[]> {
    return this.client.getKlines(symbol, interval, limit)
  }

  subscribeTicker(symbol: string, cb: (ticker: Ticker) => void, options?: { intervalMs?: number }): Disposable {
    return createPollingTickerSubscription(() => this.getTicker(symbol), cb, options)
  }
}

export class QmtTradeService extends Service implements TradeService {
  private readonly client: QmtRestClient
  /** 插件配置（服务缝闸门 P0：dryRun 强制模拟 / liveTrading 非权威镜像——实盘授权由 @dshtrading/authority 的人工签署平面裁定）。 */
  private readonly config: Config
  /**
   * 订单意图台账（实盘幂等前提；写 agent 自己的 trading home，不写授权平面）。
   *
   * **不发 venue client key**：QMT 官方 XtQuant 的 `order_stock` 有 `order_remark` 参数，
   * 但本连接器打的是本地 MiniQMT HTTP 网关（`/api/v1/trade/order`，契约不在本仓、也不是
   * 官方契约）——按「不猜字段」纪律不往网关请求体里加它没承诺过的键；
   * 幂等完全由本地台账保证（台账已保证未知不重发）。
   */
  private readonly intents: OrderIntentLedger

  constructor(
    ctx: Context,
    options: QmtRestOptions & { config: Config },
    serviceName: string = TRADING_CN_TRADE_KEY,
  ) {
    super(ctx, serviceName)
    this.client = new QmtRestClient(options)
    this.config = options.config
    this.intents = new OrderIntentLedger({
      provider: 'qmt',
      environment: options.config.env,
      account: options.config.accountId ?? 'default',
    })
  }

  async getBalance(): Promise<AccountBalance> {
    return this.client.getBalance()
  }

  async placeOrder(order: OrderRequest): Promise<Order> {
    const gate = evaluateOrderGate({
      orderDryRun: order.dryRun,
      configDryRun: this.config.dryRun,
      isLiveAllowed: liveTradingEnabled(this.config.liveTrading),
      providerName: 'QMT',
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
      providerName: 'QMT',
    })
    return this.client.cancelOrder(undefined, orderId) as unknown as void
  }

  async getPositions(): Promise<Position[]> {
    return this.client.getPositions()
  }

  async getBalances(): Promise<AccountBalance[]> {
    try {
      const b = await this.client.getBalance()
      return [b]
    } catch {
      return []
    }
  }

  async listOpenOrders(_symbol?: string): Promise<Order[]> {
    return []
  }

  async listTradeFills(_symbol?: string, _limit?: number): Promise<TradeFill[]> {
    return []
  }

  async getOrder(symbol: string, id: string): Promise<Order> {
    return {
      id,
      symbol,
      side: 'buy',
      type: 'limit',
      status: 'new',
      quantity: 0,
      dryRun: false,
      timestamp: Date.now(),
    }
  }
}

export const ROUTER_PROVIDER = 'qmt'

export function routeAllows(ctx: Context, config: Config, market: string): boolean {
  return kitRouteAllows(ctx, config, market, ROUTER_PROVIDER)
}

export function apply(ctx: Context, config: Config): void {
  if (!routeAllows(ctx, config, 'cn')) return

  const marketData = new QmtMarketDataService(ctx, { gatewayUrl: config.gatewayUrl, accountId: config.accountId })
  const trade = new QmtTradeService(ctx, { gatewayUrl: config.gatewayUrl, accountId: config.accountId , config })

  ctx.inject(['tools'], (ctx) => {
    const tools = ctx.tools as unknown as { register(d: unknown): void; get(n: string): unknown }
    const register = (t: ReturnType<typeof defineTool>) => {
      registerToolIfAbsent(tools, t)
    }

    register(defineTool({
      name: 'cn_get_ticker',
      description: 'Get the latest trade price and quote for an A-share stock via MiniQMT.',
      parameters: { symbol: { type: 'string', required: true, description: 'A-share stock symbol, e.g. 600519.SH' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        return JSON.stringify(await marketData.getTicker(args.symbol))
      },
    }))

    register(defineTool({
      name: 'cn_get_klines',
      description: 'Get recent public klines for an A-share stock via MiniQMT.',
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
      name: 'cn_place_order',
      description: 'Place or simulate an A-share order via MiniQMT gateway.',
      parameters: {
        symbol: { type: 'string', required: true, description: 'A-share symbol, e.g. 600519.SH' },
        side: { type: 'string', enum: ['buy', 'sell'], required: true, description: 'Side' },
        type: { type: 'string', enum: ['market', 'limit'], required: true, description: 'Type' },
        quantity: { type: 'number', required: true, description: 'Quantity (shares, e.g. 100)' },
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
          providerSlug: 'qmt',
          providerName: 'QMT',
          isLiveAllowed: liveTradingEnabled(config.liveTrading),
          normalizeSymbol: toQmtCode,
          getRefPrice: async (sym) => (await marketData.getTicker(sym)).price,
          submitLive: (req) => trade.placeOrder(req),
        })
      },
    }))

    register(defineTool({
      name: 'cn_cancel_order',
      description: 'Cancel an A-share order on QMT by order ID.',
      parameters: { ordId: { type: 'string', required: true, description: 'Order ID' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        const res = await trade.cancelOrder(args.ordId)
        return JSON.stringify(res)
      },
    }))

    register(defineTool({
      name: 'cn_get_balance',
      description: 'Get A-share account balance via QMT.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute() {
        const bal = await trade.getBalance()
        return JSON.stringify(bal)
      },
    }))
  })
}
