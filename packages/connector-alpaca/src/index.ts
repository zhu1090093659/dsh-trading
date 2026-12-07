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
  assertLiveCancelAllowed,
  buildDryRunOrder,
  createPollingTickerSubscription,
  evaluateOrderGate as evaluateServiceOrderGate,
  resolveCredentialEntries,
  resolveMarketRouter,
  routeAllows as kitRouteAllows,
  type CredentialResolverLike,
} from '@dshtrading/api/connector-kit'
import Schema from '@deepseek-ai/schemastery'
import {
  type AlpacaCredentials,
  type AlpacaRestOptions,
  AlpacaRestClient,
  INTERVAL_VOCABULARY,
  TradingServiceError,
} from './rest.js'

export * from './rest.js'
export type { CredentialResolverLike }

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
export const ALPACA_CLIENT_ORDER_ID_RULE = { prefix: 'dsht', maxLength: 48 } as const
export const ALPACA_INTENT_ACCOUNT = 'default'
export const ROUTER_PROVIDER = 'alpaca'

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
  const routerCreds = resolveMarketRouter(ctx as unknown as Context)?.getCredential?.('alpaca')
  if (routerCreds?.apiKey && (routerCreds.secretKey || routerCreds.secret)) {
    return { key: routerCreds.apiKey, secret: routerCreds.secretKey || routerCreds.secret }
  }
  const resolved = await resolveCredentialEntries(
    ctx as unknown as Context,
    { apiKey: refs.apiKeyRef, secret: refs.secretRef },
    { providerName: 'Alpaca', envLabel: env },
  )
  return resolved ? { key: resolved.apiKey, secret: resolved.secret } : undefined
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
    return this.client.getTicker(symbol, await this.getCredentials())
  }

  async getKlines(symbol: string, interval: Interval, limit?: number): Promise<Kline[]> {
    return this.client.getKlines(symbol, interval, limit, await this.getCredentials())
  }

  async listInstruments(): Promise<Array<{ symbol: string; name?: string }>> {
    return this.client.listInstruments(await this.getCredentials())
  }

  async getOrderbook(symbol: string): Promise<Orderbook> {
    return this.client.getOrderbook(symbol, await this.getCredentials())
  }

  subscribeTicker(symbol: string, cb: (ticker: Ticker) => void, options?: { intervalMs?: number }): Disposable {
    return createPollingTickerSubscription(() => this.getTicker(symbol), cb, {
      intervalMs: options?.intervalMs,
      minIntervalMs: 500,
    })
  }
}

export class AlpacaTradeService extends Service implements TradeService {
  private readonly client: AlpacaRestClient
  private readonly config: Config
  private readonly getCredentials: () => Promise<AlpacaCredentials>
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
    return this.client.getBalance(await this.getCredentials())
  }

  async getBalances(): Promise<AccountBalance[]> {
    return [await this.getBalance()]
  }

  async placeOrder(order: OrderRequest): Promise<Order> {
    const gate = evaluateServiceOrderGate({
      orderDryRun: order.dryRun,
      configDryRun: this.config.dryRun,
      isLiveAllowed: liveTradingEnabled(this.config.liveTrading),
      providerName: 'Alpaca',
    })
    if (gate.mode === 'dry-run') return buildDryRunOrder(order)

    const payload: OrderIntentPayload = {
      symbol: order.symbol.toUpperCase(),
      side: order.side,
      type: order.type,
      quantity: order.quantity,
      ...(order.price !== undefined ? { price: order.price } : {}),
    }
    const decision = await this.intents.begin({ intentId: order.intentId, payload })
    if (decision.action === 'replay') {
      return { ...orderFromReceipt(decision.receipt), status: decision.receipt.status as Order['status'] }
    }
    const clientOrderId = deriveVenueClientKey(decision.intentId, ALPACA_CLIENT_ORDER_ID_RULE)
    const placed = await this.client.placeOrder(await this.getCredentials(), {
      symbol: order.symbol,
      side: order.side.toUpperCase() as 'BUY' | 'SELL',
      type: order.type.toUpperCase() as 'MARKET' | 'LIMIT',
      quantity: order.quantity,
      price: order.price,
      clientOrderId,
    })
    await this.intents.confirm({ intentId: decision.intentId, payload, receipt: receiptFromOrder(placed) })
    return placed
  }

  async cancelOrder(orderId: string, _symbol?: string): Promise<void> {
    assertLiveCancelAllowed({
      configDryRun: this.config.dryRun,
      isLiveAllowed: liveTradingEnabled(this.config.liveTrading),
      providerName: 'Alpaca',
    })
    await this.client.cancelOrder(await this.getCredentials(), orderId)
  }

  async getOrder(_symbol: string, id: string): Promise<Order> {
    return this.client.getOrder(await this.getCredentials(), id)
  }

  async getPositions(): Promise<Position[]> {
    try { return await this.client.getPositions(await this.getCredentials()) } catch { return [] }
  }

  async listOpenOrders(symbol?: string): Promise<Order[]> {
    try { return await this.client.listOpenOrders(await this.getCredentials(), symbol) } catch { return [] }
  }

  async listTradeFills(symbol?: string, limit?: number): Promise<TradeFill[]> {
    try { return await this.client.listTradeFills(await this.getCredentials(), symbol, limit) } catch { return [] }
  }
}

export interface PlaceOrderArgs {
  readonly symbol: string
  readonly side: 'BUY' | 'SELL'
  readonly type: 'MARKET' | 'LIMIT'
  readonly quantity: number
  readonly price?: number
  readonly dryRun?: boolean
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
        try { referencePrice = (await deps.marketData.getTicker(args.symbol)).price } catch { /* ignore */ }
        return JSON.stringify({
          ...buildDryRunOrder({
            symbol: args.symbol.toUpperCase(),
            side: args.side === 'SELL' ? 'sell' : 'buy',
            type: args.type === 'LIMIT' ? 'limit' : 'market',
            quantity: args.quantity,
            ...(args.price ? { price: args.price } : {}),
          }),
          referencePrice,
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

export function routeAllows(ctx: Context, config: Config, market: string): boolean {
  return kitRouteAllows(ctx, config, market, ROUTER_PROVIDER)
}

export function apply(ctx: Context, config: Config): void {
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
    const register = (t: ReturnType<typeof defineTool>) => { registerToolIfAbsent(tools, t) }

    register(defineTool({
      name: 'us_get_ticker',
      description: 'Get the latest trade price and quote for a US stock via Alpaca API.',
      parameters: { symbol: { type: 'string', required: true, description: 'US stock symbol, e.g. AAPL' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) { return JSON.stringify(await marketData.getTicker(args.symbol)) },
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
        return JSON.stringify(await marketData.getKlines(args.symbol, (args.interval ?? '1d') as Interval, args.limit))
      },
    }))

    register(createPlaceOrderTool({ marketData, trade, config }))
  })
}
