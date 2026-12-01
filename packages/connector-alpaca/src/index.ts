/**
 * Alpaca 连接器插件（dsh-trading us 切片）：MarketDataService 与 TradeService。
 *
 * @module @dshtrading/connector-alpaca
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
import Schema from '@deepseek-ai/schemastery'
import type {
  AccountBalance,
  Disposable,
  Interval,
  Kline,
  MarketDataService,
  Order,
  OrderRequest,
  Orderbook,
  Position,
  Ticker,
  TradeFill,
  TradeService,
} from '@dshtrading/api'
import {
  type AlpacaCredentials,
  type AlpacaRestOptions,
  AlpacaRestClient,
  INTERVAL_VOCABULARY,
  TradingServiceError,
} from './rest.js'

export * from './rest.js'

export const name = 'dsh-trading-us-connector-alpaca'

export interface Config {
  enabled: boolean
  env: 'demo' | 'live'
  dryRun: boolean
  liveTrading: boolean
  apiKeyRef: string
  secretRef: string
  demoApiKeyRef: string
  demoSecretRef: string
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(false),
  env: Schema.union(['demo', 'live']).default('demo'),
  dryRun: Schema.boolean().default(true),
  liveTrading: Schema.boolean().default(false),
  apiKeyRef: Schema.string().default('ALPACA_API_KEY'),
  secretRef: Schema.string().default('ALPACA_SECRET_KEY'),
  demoApiKeyRef: Schema.string().default('ALPACA_PAPER_API_KEY'),
  demoSecretRef: Schema.string().default('ALPACA_PAPER_SECRET_KEY'),
})

export const inject = ['tools']

export const TRADING_US_MARKET_DATA_KEY = 'tradingUsMarketData'
export const TRADING_US_TRADE_KEY = 'tradingUsTrade'

/**
 * Alpaca 官方 `client_order_id` 规则：官方 OpenAPI 注明 `maxLength: 48`
 * （alpaca-docs 仓的 oas/broker/openapi.yaml；"Automatically generated if not sent"）。
 * 官方文档**没有**承诺重复 client_order_id 幂等：同 id 只在订单仍活跃时被拒（422），
 * 终态后可以再次使用——所以它只是第二层防护，跨时间 exactly-once 由本地意图台账保证。
 */
export const ALPACA_CLIENT_ORDER_ID_RULE = { prefix: 'dsht', maxLength: 48 } as const

/**
 * 台账账户定位：Alpaca 插件配置里没有非密账户字段（账户由 API key 决定），用稳定占位；
 * 环境（demo/live）承担账户区分。凭据轮换不进身份，因此不会让未知意图看起来是新意图。
 * 边界：把同一实例的凭据换到另一个 Alpaca 账户而 env 不变时台账无法区分——此时未知意图
 * 仍需人工/读对账推进（台账本身依旧拒绝自动重发，最坏结果是保守地不重发）。
 */
export const ALPACA_INTENT_ACCOUNT = 'default'

export interface CredentialResolverLike {
  resolve(ref: string): Promise<{ value: string } | undefined>
}

const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

export interface CredentialsContext {
  get(name: string): unknown
}

export interface ResolvedCredentialRefs {
  readonly apiKeyRef: string
  readonly secretRef: string
}

export function credentialRefsFor(config: Config, env: 'demo' | 'live' = config.env): ResolvedCredentialRefs {
  return env === 'demo'
    ? { apiKeyRef: config.demoApiKeyRef, secretRef: config.demoSecretRef }
    : { apiKeyRef: config.apiKeyRef, secretRef: config.secretRef }
}

export async function resolveCredentials(
  ctx: CredentialsContext,
  refs: ResolvedCredentialRefs,
  env: 'demo' | 'live',
): Promise<AlpacaCredentials | undefined> {
  const entries: Array<[string, string]> = [
    ['apiKey', refs.apiKeyRef],
    ['secret', refs.secretRef],
  ]

  const router = (ctx.get('tradingMarketRouter') as { getCredential?(p: string): Record<string, string> | undefined } | undefined) ?? undefined
  const routerCreds = router?.getCredential?.('alpaca')
  if (routerCreds?.apiKey && (routerCreds?.secretKey || routerCreds?.secret)) {
    return { key: routerCreds.apiKey, secret: routerCreds.secretKey || routerCreds.secret }
  }

  for (const [field, ref] of entries) {
    if (!CREDENTIAL_REF_PATTERN.test(ref)) {
      throw new TradingServiceError(
        'TRADING_CREDENTIALS_MISSING',
        `Alpaca ${env} credentials invalid: ${field} ref ${JSON.stringify(ref)} must match ^[A-Za-z_][A-Za-z0-9_]*$`,
      )
    }
  }

  const resolver = ctx.get('credentials') as CredentialResolverLike | undefined

  const resolved = await Promise.all(
    entries.map(async ([field, ref]) => {
      if (resolver !== undefined) {
        try {
          const res = await resolver.resolve(ref)
          if (res?.value) return { field, value: res.value }
        } catch {
          // ignore
        }
      }
      const envVal = process.env[ref]
      if (envVal) return { field, value: envVal }
      return { field, value: undefined }
    }),
  )

  const missing = resolved.filter((r) => !r.value).map((r) => r.field)
  if (missing.length > 0) {
    return undefined
  }

  const [apiKey, secret] = resolved.map((r) => r.value as string)
  return { key: apiKey, secret }
}

export class AlpacaMarketDataService extends Service implements MarketDataService {
  private readonly client: AlpacaRestClient
  private readonly getCredentials: () => Promise<AlpacaCredentials | undefined>

  constructor(
    ctx: Context,
    options: AlpacaRestOptions = {},
    getCredentials: () => Promise<AlpacaCredentials | undefined> = async () => undefined,
    serviceName: string = TRADING_US_MARKET_DATA_KEY,
  ) {
    super(ctx, serviceName)
    this.client = new AlpacaRestClient(options)
    this.getCredentials = getCredentials
  }

  async getTicker(symbol: string): Promise<Ticker> {
    const creds = await this.getCredentials()
    return this.client.getTicker(symbol, creds)
  }

  async getKlines(symbol: string, interval: Interval, limit?: number): Promise<Kline[]> {
    const creds = await this.getCredentials()
    return this.client.getKlines(symbol, interval, limit, creds)
  }

  async listInstruments(): Promise<Array<{ symbol: string; name?: string }>> {
    const creds = await this.getCredentials()
    return this.client.listInstruments(creds)
  }

  async getOrderbook(symbol: string): Promise<Orderbook> {
    const creds = await this.getCredentials()
    return this.client.getOrderbook(symbol, creds)
  }

  subscribeTicker(symbol: string, cb: (ticker: Ticker) => void, options?: { intervalMs?: number }): Disposable {
    const ms = Math.max(options?.intervalMs ?? 5_000, 500)
    const tick = (): void => {
      void this.getTicker(symbol).then(cb, () => {})
    }
    tick()
    const timer = setInterval(tick, ms)
    return { dispose: () => clearInterval(timer) }
  }
}

export class AlpacaTradeService extends Service implements TradeService {
  private readonly client: AlpacaRestClient
  /** 插件配置（服务缝闸门 P0：dryRun 强制模拟 / liveTrading 非权威镜像——实盘授权由 @dshtrading/authority 的人工签署平面裁定）。 */
  private readonly config: Config
  private readonly getCredentials: () => Promise<AlpacaCredentials>

  /**
   * 订单意图台账（实盘幂等前提；写 agent 自己的 trading home，不写授权平面）。
   * 环境进作用域：paper 与 live 是两套账户，同一 intentId 跨环境必须冲突而不是重发。
   */
  private readonly intents: OrderIntentLedger

  constructor(
    ctx: Context,
    options: AlpacaRestOptions & { config: Config },
    getCredentials: () => Promise<AlpacaCredentials>,
    serviceName: string = TRADING_US_TRADE_KEY,
  ) {
    super(ctx, serviceName)
    this.client = new AlpacaRestClient(options)
    this.config = options.config
    this.getCredentials = getCredentials
    this.intents = new OrderIntentLedger({
      provider: 'alpaca',
      environment: options.config.env,
      account: ALPACA_INTENT_ACCOUNT,
    })
  }

  async getBalance(): Promise<AccountBalance> {
    const creds = await this.getCredentials()
    return this.client.getBalance(creds)
  }

  async getBalances(): Promise<AccountBalance[]> {
    const creds = await this.getCredentials()
    const b = await this.client.getBalance(creds)
    return [b]
  }

  async placeOrder(order: OrderRequest): Promise<Order> {
    const requestedDryRun = order.dryRun ?? true
    if (!requestedDryRun && !liveTradingEnabled(this.config.liveTrading)) {
      throw new TradingServiceError(
        'TRADING_LIVE_TRADING_DISABLED',
        `Alpaca TradeService.placeOrder rejected: the request asks for real execution (dryRun=${String(order.dryRun)}) `
          + 'but the signed live-trading authority does not grant real execution (see @dshtrading/authority) — keep dryRun=true for a simulated fill.',
      )
    }
    if (requestedDryRun || this.config.dryRun) {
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
    const canonical = order.symbol.toUpperCase()
    const payload: OrderIntentPayload = {
      symbol: canonical,
      side: order.side,
      type: order.type,
      quantity: order.quantity,
      ...(order.price !== undefined ? { price: order.price } : {}),
    }
    // 持久意图台账：**先落盘、后触网**。submit 才继续；replay 直接回带；抛错即不触网。
    const decision = await this.intents.begin({ intentId: order.intentId, payload })
    if (decision.action === 'replay') {
      // 回执里的 status 是 venue 原样串（连接器自己的映射口径），这里按 api 词汇收窄。
      return { ...orderFromReceipt(decision.receipt), status: decision.receipt.status as Order['status'] }
    }
    // venue client order key（Alpaca 官方 client_order_id，≤48；永不进回执/DTO）。
    const clientOrderId = deriveVenueClientKey(decision.intentId, ALPACA_CLIENT_ORDER_ID_RULE)
    const creds = await this.getCredentials()
    const placed = await this.client.placeOrder(creds, {
      symbol: order.symbol,
      side: order.side.toUpperCase() as 'BUY' | 'SELL',
      type: order.type.toUpperCase() as 'MARKET' | 'LIMIT',
      quantity: order.quantity,
      price: order.price,
      clientOrderId,
    })
    // 只有真实非空 venue orderId 才会走到这里（rest 层缺 id 即抛错，不造 id）。
    await this.intents.confirm({ intentId: decision.intentId, payload, receipt: receiptFromOrder(placed) })
    return placed
  }

  async cancelOrder(orderId: string, _symbol?: string): Promise<void> {
    if (!liveTradingEnabled(this.config.liveTrading) || this.config.dryRun) {
      throw new TradingServiceError(
        'TRADING_LIVE_TRADING_DISABLED',
        'Alpaca TradeService.cancelOrder rejected at the service seam: cancel is a live action and requires a signed live-trading grant (see @dshtrading/authority) with dryRun=false.',
      )
    }
    const creds = await this.getCredentials()
    await this.client.cancelOrder(creds, orderId)
  }

  async getOrder(_symbol: string, id: string): Promise<Order> {
    const creds = await this.getCredentials()
    return this.client.getOrder(creds, id)
  }

  async getPositions(): Promise<Position[]> {
    try {
      const creds = await this.getCredentials()
      return await this.client.getPositions(creds)
    } catch {
      return []
    }
  }

  async listOpenOrders(symbol?: string): Promise<Order[]> {
    try {
      const creds = await this.getCredentials()
      return await this.client.listOpenOrders(creds, symbol)
    } catch {
      return []
    }
  }

  async listTradeFills(symbol?: string, limit?: number): Promise<TradeFill[]> {
    try {
      const creds = await this.getCredentials()
      return await this.client.listTradeFills(creds, symbol, limit)
    } catch {
      return []
    }
  }
}

export interface PlaceOrderArgs {
  readonly symbol: string
  readonly side: 'BUY' | 'SELL'
  readonly type: 'MARKET' | 'LIMIT'
  readonly quantity: number
  readonly price?: number
  readonly dryRun?: boolean
  /**
   * Stable idempotency id for a live order (required when dryRun=false, optional for
   * simulations). Retrying with the same id and the same normalized request returns the
   * recorded venue receipt instead of placing a second order; a different payload,
   * provider, environment or account under the same id is rejected as a conflict.
   */
  readonly intentId?: string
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
        `us_place_order rejected: real execution requested (dryRun=${String(args.dryRun)}) `
        + 'but live trading is disabled (no signed live-trading grant from the authority plane). Ask the operator to sign a live-trading grant, or keep dryRun=true.',
    }
  }
  if (requestedDryRun || config.dryRun) return { action: 'simulate' }
  return { action: 'live' }
}

export function createPlaceOrderTool(deps: { marketData: Pick<MarketDataService, 'getTicker'>; trade?: TradeService; config: Config }) {
  return defineTool({
    name: 'us_place_order',
    description: 'Place or simulate a US stock order via Alpaca. dryRun defaults to true for simulated execution.',
    parameters: {
      symbol: { type: 'string', required: true, description: 'US stock symbol, e.g. AAPL' },
      side: { type: 'string', enum: ['BUY', 'SELL'], required: true, description: 'Order side' },
      type: { type: 'string', enum: ['MARKET', 'LIMIT'], required: true, description: 'Order type' },
      quantity: { type: 'number', required: true, description: 'Number of shares (> 0)' },
      price: { type: 'number', description: 'Limit price; required when type=LIMIT' },
      dryRun: { type: 'boolean', default: true, description: 'Simulate order only (default true)' },
      intentId: {
        type: 'string',
        description:
          'Stable idempotency id, required when dryRun=false. Same id + same request returns the recorded receipt and never places a second order; a different payload/provider/environment/account under the same id is rejected (TRADING_INTENT_CONFLICT); an unresolved id stays blocked as unknown until reconciled.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(raw) {
      const args = raw as PlaceOrderArgs
      const verdict = evaluateOrderGate(deps.config, args)
      if (verdict.action === 'reject') {
        return JSON.stringify({ status: 'rejected', code: verdict.code, message: verdict.message })
      }
      if (verdict.action === 'simulate' || !deps.trade) {
        let referencePrice: number | undefined
        try {
          const t = await deps.marketData.getTicker(args.symbol)
          referencePrice = t.price
        } catch {
          // ignore
        }
        return JSON.stringify({
          status: 'filled',
          dryRun: true,
          id: `dry-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          symbol: args.symbol.toUpperCase(),
          side: args.side.toLowerCase(),
          type: args.type.toLowerCase(),
          quantity: args.quantity,
          ...(args.price ? { price: args.price } : {}),
          referencePrice,
          timestamp: Date.now(),
        })
      }
      const order = await deps.trade.placeOrder({
        symbol: args.symbol,
        side: args.side === 'SELL' ? 'sell' : 'buy',
        type: args.type === 'LIMIT' ? 'limit' : 'market',
        quantity: args.quantity,
        price: args.price,
        ...(args.intentId !== undefined ? { intentId: args.intentId } : {}),
        dryRun: false,
      })
      return JSON.stringify(order)
    },
  })
}

/**
 * 本连接器在路由层的 provider slug（路由层词汇 = 交易所 slug；
 * docs/guides/exchange-routing.md §2.2）。
 */
export const ROUTER_PROVIDER = 'alpaca'

export function routeAllows(ctx: Context, config: Config, market: string): boolean {
  if (!config.enabled) return false
  const router = (ctx as unknown as { get?: (key: string, strict?: boolean) => unknown }).get?.('tradingMarketRouter', false) as { activeProvider(m: string): string | undefined } | undefined
  if (router === undefined) return true
  return router.activeProvider(market) === ROUTER_PROVIDER
}

export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) return
  if (!routeAllows(ctx, config, 'us')) return

  const credRefs = credentialRefsFor(config)
  const getCreds = () => resolveCredentials(ctx as unknown as CredentialsContext, credRefs, config.env)
  const requireCreds = async () => {
    const creds = await getCreds()
    if (!creds) {
      throw new TradingServiceError(
        'TRADING_CREDENTIALS_MISSING',
        `Alpaca credentials missing for ${config.env}. Set ${credRefs.apiKeyRef} and ${credRefs.secretRef}.`,
      )
    }
    return creds
  }

  const marketData = new AlpacaMarketDataService(ctx, { env: config.env }, getCreds)
  const trade = new AlpacaTradeService(ctx, { env: config.env, config }, requireCreds)

  ctx.inject(['tools'], (ctx) => {
    const tools = ctx.tools as unknown as { register(d: unknown): void; get(n: string): unknown }
    const register = (t: ReturnType<typeof defineTool>) => {
      registerToolIfAbsent(tools, t)
    }

    register(defineTool({
      name: 'us_get_ticker',
      description: 'Get the latest trade price and quote for a US stock via Alpaca API.',
      parameters: { symbol: { type: 'string', required: true, description: 'US stock symbol, e.g. AAPL' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        return JSON.stringify(await marketData.getTicker(args.symbol))
      },
    }))

    register(defineTool({
      name: 'us_get_klines',
      description: 'Get recent public klines for a US stock via Alpaca API. Supports 5m/15m/30m/1h/1d/1w/1M.',
      parameters: {
        symbol: { type: 'string', required: true, description: 'US stock symbol, e.g. AAPL' },
        interval: { type: 'string', enum: INTERVAL_VOCABULARY, default: '1d', description: 'Interval' },
        limit: { type: 'integer', default: 100, description: 'Limit' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        const klines = await marketData.getKlines(args.symbol, (args.interval ?? '1d') as Interval, args.limit)
        return JSON.stringify(klines)
      },
    }))

    register(createPlaceOrderTool({ marketData, trade, config }))
  })
}
