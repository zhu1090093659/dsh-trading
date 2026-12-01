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
  TradeService,
} from '@dshtrading/api'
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

  async getTicker(symbol: string): Promise<Ticker> {
    return this.client.getTicker(symbol)
  }

  async getKlines(symbol: string, interval: Interval = '1d', limit: number = 100): Promise<Kline[]> {
    return this.client.getKlines(symbol, interval, limit)
  }

  subscribeTicker(symbol: string, cb: (ticker: Ticker) => void, options?: { intervalMs?: number }): Disposable {
    const ms = Math.max(options?.intervalMs ?? 5_000, 1_000)
    const tick = (): void => {
      void this.getTicker(symbol).then(cb, () => {})
    }
    tick()
    const timer = setInterval(tick, ms)
    return { dispose: () => clearInterval(timer) }
  }
}

export class TigerTradeService extends Service implements TradeService {
  private readonly client: TigerRestClient
  /** 插件配置（服务缝闸门 P0：dryRun 强制模拟 / liveTrading 非权威镜像——实盘授权由 @dshtrading/authority 的人工签署平面裁定）。 */
  private readonly config: Config
  /**
   * 订单意图台账（实盘幂等前提；写 agent 自己的 trading home，不写授权平面）。
   *
   * **不发 venue client key**：Tiger 官方 OpenAPI 的 `trade_order` 业务参数里确实有
   * `user_mark`（官方 python SDK 的 `PlaceModifyOrderParams.user_mark`），但本连接器现在
   * 发的是 camelCase 键（`orderType`/`totalQuantity`/`limitPrice`），与官方模型的
   * snake_case 业务参数**尚未逐字对齐**——按「不猜字段」纪律，实测对齐之前不新增字段；
   * 幂等完全由本地台账保证（台账已保证未知不重发）。
   */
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

  async getBalance(): Promise<AccountBalance> {
    return this.client.getBalance()
  }

  async placeOrder(order: OrderRequest): Promise<Order> {
    // 服务缝闸门（P0 · 铁律 #3 修订版 [S4]）：三态检查下推到服务实现内第一步——
    // 绕过工具层直调本服务（动态包宿主半等）同样 fail-closed；工具层闸门保留（双保险）。
    const requestedDryRun = order.dryRun ?? true
    if (!requestedDryRun && !liveTradingEnabled(this.config.liveTrading)) {
      throw new TradingServiceError(
        'TRADING_LIVE_TRADING_DISABLED',
        `Tiger TradeService.placeOrder rejected: the request asks for real execution (dryRun=${String(order.dryRun)}) `
          + 'but the signed live-trading authority does not grant real execution (see @dshtrading/authority) — keep dryRun=true for a simulated fill.',
      )
    }
    if (requestedDryRun || this.config.dryRun) {
      // 闸门 ②：本地模拟回执（工具层另有带市价参照的富回执）。
      return {
        id: `dry-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        symbol: order.symbol,
        side: order.side,
        type: order.type,
        status: 'filled',
        ...(order.price !== undefined ? { price: order.price } : {}),
        quantity: order.quantity,
        dryRun: true,
        timestamp: Date.now(),
      }
    }
    // 闸门 ③：live（dryRun=false 且实盘已获授权）→ 真实下单。
    const payload: OrderIntentPayload = {
      symbol: order.symbol,
      side: order.side,
      type: order.type,
      quantity: order.quantity,
      ...(order.price !== undefined ? { price: order.price } : {}),
    }
    // 持久意图台账：**先落盘、后触网**（本连接器不发 venue client key，见类头注）。
    const decision = await this.intents.begin({ intentId: order.intentId, payload })
    if (decision.action === 'replay') {
      // 回执里的 status 是 venue 原样串（连接器自己的映射口径），这里按 api 词汇收窄。
      return { ...orderFromReceipt(decision.receipt), status: decision.receipt.status as Order['status'] }
    }
    const placed = await this.client.placeOrder(undefined, order)
    // rest 层在缺订单 id 时抛错（不编 id），所以能走到这里的都是真实 venue 句柄。
    await this.intents.confirm({ intentId: decision.intentId, payload, receipt: receiptFromOrder(placed) })
    return placed
  }

  async cancelOrder(orderId: string, _symbol?: string): Promise<void> {
    // 服务缝闸门（P0）：撤单是会改变交易所/券商真实状态的实盘动作，与真实下单同门槛
    // （授权平面已授予且未强制模拟），防「经撤单接口绕过下单闸门」。
    if (!liveTradingEnabled(this.config.liveTrading) || this.config.dryRun) {
      throw new TradingServiceError(
        'TRADING_LIVE_TRADING_DISABLED',
        'Tiger TradeService.cancelOrder rejected at the service seam: cancel is a live action and requires a signed live-trading grant (see @dshtrading/authority) with dryRun=false.',
      )
    }
    await this.client.cancelOrder(undefined, orderId)
  }

  /**
   * 单笔订单查询：Tiger 本切片的 REST 面只覆盖 trade_order / cancel_order，
   * 没有已核对的订单状态契约。按仓库惯例**显式拒绝**（TRADING_NOT_IMPLEMENTED），
   * 绝不返回编造的订单——base 的账户工具与 GUI 会把返回值当交易所真值消费。
   */
  async getOrder(_symbol: string, _id: string): Promise<Order> {
    throw new TradingServiceError(
      'TRADING_NOT_IMPLEMENTED',
      'Tiger: single-order lookup is not implemented in this slice (no verified order-status contract); do not treat a missing result as "no such order".',
    )
  }

  async getPositions(): Promise<Position[]> {
    return this.client.getPositions()
  }

  async getOrders(): Promise<Order[]> {
    return []
  }
}

export const ROUTER_PROVIDER = 'tiger'

/** router 凭据读取面（鸭式，连接器对 router 包零依赖，与 routeAllows 同纪律）。 */
interface RouterCredentialLike {
  getCredential?(provider: string): Record<string, string> | undefined
}

/**
 * RSA 私钥解析：设置中心 `dshtrading.credentials.tiger.privateKey`（router `getCredential`）
 * 优先、`process.env[config.privateKeyRef]` 兜底。值进 rest 层的 RSA2 签名
 * （src/rest.ts 的 generateTigerSignature），设置页写的键不是纯承诺。
 * tigerId 不走这里——它是非密账户标识，家是连接器 Config（`tigerId` / `TIGER_ID` 回落）。
 */
export function resolvePrivateKey(ctx: Context, config: Config): string | undefined {
  const router = (ctx as unknown as { get?: (key: string, strict?: boolean) => unknown }).get?.('tradingMarketRouter', false) as RouterCredentialLike | undefined
  return router?.getCredential?.(ROUTER_PROVIDER)?.privateKey || (config.privateKeyRef ? process.env[config.privateKeyRef] : undefined)
}

export function routeAllows(ctx: Context, config: Config, market: string): boolean {
  if (!config.enabled) return false
  const router = (ctx as unknown as { get?: (key: string, strict?: boolean) => unknown }).get?.('tradingMarketRouter', false) as { activeProvider(m: string): string | undefined } | undefined
  if (router === undefined) return true
  return router.activeProvider(market) === ROUTER_PROVIDER
}

export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) return
  if (!routeAllows(ctx, config, 'hk')) return

  const privateKey = resolvePrivateKey(ctx, config)
  // 只把有值的可选字段交给 rest 层：Config 的可选项类型是 `string | undefined`，
  // 而 TigerRestOptions 在 exactOptionalPropertyTypes 下不接受显式的 undefined。
  const credentials = {
    ...(config.tigerId === undefined ? {} : { tigerId: config.tigerId }),
    ...(config.accountId === undefined ? {} : { accountId: config.accountId }),
    ...(privateKey === undefined ? {} : { privateKey }),
  }
  const marketData = new TigerMarketDataService(ctx, credentials)
  const trade = new TigerTradeService(ctx, { ...credentials, config })

  ctx.inject(['tools'], (ctx) => {
    const tools = ctx.tools as unknown as { register(d: unknown): void; get(n: string): unknown }
    const register = (t: ReturnType<typeof defineTool>) => {
      registerToolIfAbsent(tools, t)
    }

    register(defineTool({
      name: 'hk_get_ticker',
      description: 'Get the latest trade price and quote for a HK/US stock via Tiger.',
      parameters: { symbol: { type: 'string', required: true, description: 'Stock symbol, e.g. 00700.HK' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        return JSON.stringify(await marketData.getTicker(args.symbol))
      },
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
        const klines = await marketData.getKlines(args.symbol, (args.interval ?? '1d') as Interval, args.limit)
        return JSON.stringify(klines)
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
        if (args.dryRun !== false) {
          let refPrice = args.price
          if (!refPrice || refPrice <= 0) {
            try {
              const t = await marketData.getTicker(args.symbol)
              refPrice = t.price
            } catch {
              refPrice = 0
            }
          }
          return JSON.stringify({
            id: `sim-tiger-${Date.now()}`,
            symbol: toTigerSymbol(args.symbol).canonical,
            side: args.side,
            type: args.type,
            status: 'filled',
            quantity: args.quantity,
            price: refPrice ?? 0,
            dryRun: true,
            timestamp: Date.now(),
          })
        }
        if (!liveTradingEnabled(config.liveTrading)) {
          return JSON.stringify({
            status: 'rejected',
            code: 'TRADING_LIVE_TRADING_DISABLED',
            message: 'Live trading is disabled on Tiger plugin.',
          })
        }
        const order = await trade.placeOrder({
          symbol: args.symbol,
          side: args.side as 'buy' | 'sell',
          type: args.type as 'market' | 'limit',
          quantity: args.quantity,
          ...(args.price === undefined ? {} : { price: args.price }),
          ...(typeof args.intentId === 'string' ? { intentId: args.intentId } : {}),
          dryRun: false,
        })
        return JSON.stringify(order)
      },
    }))

    register(defineTool({
      name: 'hk_cancel_order',
      description: 'Cancel a HK order on Tiger by order ID.',
      parameters: { ordId: { type: 'string', required: true, description: 'Order ID' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        const res = await trade.cancelOrder(args.ordId)
        return JSON.stringify(res)
      },
    }))

    register(defineTool({
      name: 'hk_get_balance',
      description: 'Get HK/US account balance via Tiger.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute() {
        const bal = await trade.getBalance()
        return JSON.stringify(bal)
      },
    }))
  })
}
