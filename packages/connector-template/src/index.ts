/**
 * 【模板】交易所连接器插件入口骨架 —— 由生成器展开为新交易所插件后逐项填充。
 * 生成器：node scripts/new-connector.mjs --slug bybit --title Bybit
 *
 * @module @dshtrading/connector-__EXCHANGE_SLUG__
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
import Schema from '@deepseek-ai/schemastery'
import { registerToolIfAbsent } from '@dshtrading/api'
import type {
  AccountBalance,
  Disposable,
  Interval,
  Kline,
  MarketDataService,
  Order,
  OrderRequest,
  OrderStatus,
  Position,
  Ticker,
  TradeService,
} from '@dshtrading/api'
import {
  assertLiveCancelAllowed,
  buildDryRunOrder,
  createPollingTickerSubscription,
  evaluateOrderGate as evaluateServiceOrderGate,
  resolveCredentialEntries,
  type CredentialResolverLike,
} from '@dshtrading/api/connector-kit'
import {
  type ExchangeCredentials,
  type ExchangeRestOptions,
  ExchangeRestClient,
  TradingServiceError,
} from './rest.js'

export * from './rest.js'
export type { CredentialResolverLike }

const MARKET = '__MARKET__'
const MARKET_CAP = '__MARKET_CAP__'
const EXCHANGE_SLUG = '__EXCHANGE_SLUG__'
const EXCHANGE = '__EXCHANGE__'
const ENV_PREFIX = '__ENV_PREFIX__'

export const name = `dsh-trading-${MARKET}-connector-${EXCHANGE_SLUG}`

export interface Config {
  enabled: boolean
  env: 'demo' | 'live'
  dryRun: boolean
  liveTrading: boolean
  apiKeyRef: string
  secretRef: string
  passphraseRef: string
  demoApiKeyRef: string
  demoSecretRef: string
  demoPassphraseRef: string
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(false),
  env: Schema.union(['demo', 'live']).default('demo'),
  dryRun: Schema.boolean().default(true),
  liveTrading: Schema.boolean().default(false),
  apiKeyRef: Schema.string().default(`${ENV_PREFIX}_API_KEY`),
  secretRef: Schema.string().default(`${ENV_PREFIX}_SECRET_KEY`),
  passphraseRef: Schema.string().default(`${ENV_PREFIX}_PASSPHRASE`),
  demoApiKeyRef: Schema.string().default(`${ENV_PREFIX}_DEMO_API_KEY`),
  demoSecretRef: Schema.string().default(`${ENV_PREFIX}_DEMO_SECRET_KEY`),
  demoPassphraseRef: Schema.string().default(`${ENV_PREFIX}_DEMO_PASSPHRASE`),
})

export const inject = ['tools']
export const TRADING_MARKET_DATA_KEY = `trading${MARKET_CAP}MarketData`
export const TRADING_TRADE_KEY = `trading${MARKET_CAP}Trade`

export interface CredentialsContext {
  get(name: string): unknown
}

export interface ResolvedCredentialRefs {
  readonly apiKeyRef: string
  readonly secretRef: string
  readonly passphraseRef: string
}

export function credentialRefsFor(config: Config, env: 'demo' | 'live' = config.env): ResolvedCredentialRefs {
  return env === 'live'
    ? { apiKeyRef: config.apiKeyRef, secretRef: config.secretRef, passphraseRef: config.passphraseRef }
    : { apiKeyRef: config.demoApiKeyRef, secretRef: config.demoSecretRef, passphraseRef: config.demoPassphraseRef }
}

export async function resolveCredentials(ctx: CredentialsContext, config: Config): Promise<ExchangeCredentials> {
  const refs = credentialRefsFor(config)
  const resolved = await resolveCredentialEntries(
    ctx as unknown as Context,
    { apiKeyRef: refs.apiKeyRef, secretRef: refs.secretRef, passphraseRef: refs.passphraseRef },
    { providerName: `connector-${EXCHANGE_SLUG}`, envLabel: config.env },
  )
  if (resolved === undefined) {
    throw new TradingServiceError(
      'TRADING_CREDENTIALS_MISSING',
      `connector-${EXCHANGE_SLUG}: missing ${EXCHANGE} ${config.env} credentials — provide `
        + `apiKeyRef=${refs.apiKeyRef}, secretRef=${refs.secretRef}, passphraseRef=${refs.passphraseRef} `
        + `through the credentials service or the launching environment (env=${config.env})`,
    )
  }
  return { key: resolved.apiKeyRef, secret: resolved.secretRef, passphrase: resolved.passphraseRef }
}

export interface SubscribeTickerOptions {
  readonly intervalMs?: number
}

export class __EXCHANGE__MarketDataService extends Service implements MarketDataService {
  private readonly client: ExchangeRestClient

  constructor(ctx: Context, options: ExchangeRestOptions = {}, client?: ExchangeRestClient, serviceName: string = TRADING_MARKET_DATA_KEY) {
    super(ctx, serviceName)
    this.client = client ?? new ExchangeRestClient(options)
  }

  getTicker(symbol: string): Promise<Ticker> { return this.client.getTicker(symbol) }
  getKlines(symbol: string, interval: Interval, limit?: number): Promise<Kline[]> { return this.client.getKlines(symbol, interval, limit) }

  subscribeTicker(symbol: string, cb: (ticker: Ticker) => void, options?: SubscribeTickerOptions): Disposable {
    return createPollingTickerSubscription(() => this.client.getTicker(symbol), cb, {
      intervalMs: options?.intervalMs,
      minIntervalMs: 250,
    })
  }
}

export interface __EXCHANGE__TradeServiceOptions {
  readonly client: ExchangeRestClient
  readonly config: Config
  readonly getCredentials: () => Promise<ExchangeCredentials>
}

export class __EXCHANGE__TradeService extends Service implements TradeService {
  private readonly client: ExchangeRestClient
  private readonly config: Config
  private readonly getCredentials: () => Promise<ExchangeCredentials>
  private readonly intents: OrderIntentLedger

  constructor(ctx: Context, options: __EXCHANGE__TradeServiceOptions, serviceName: string = TRADING_TRADE_KEY) {
    super(ctx, serviceName)
    this.client = options.client
    this.config = options.config
    this.getCredentials = options.getCredentials
    this.intents = new OrderIntentLedger({
      provider: '__EXCHANGE_SLUG__',
      environment: options.config.env,
      account: 'default',
    })
  }

  async placeOrder(req: OrderRequest): Promise<Order> {
    const gate = evaluateServiceOrderGate({
      orderDryRun: req.dryRun,
      configDryRun: this.config.dryRun,
      isLiveAllowed: liveTradingEnabled(this.config.liveTrading),
      providerName: EXCHANGE,
    })
    if (gate.mode === 'dry-run') return buildDryRunOrder(req)

    const payload: OrderIntentPayload = {
      symbol: req.symbol,
      side: req.side,
      type: req.type,
      quantity: req.quantity,
      ...(req.price !== undefined ? { price: req.price } : {}),
    }
    const decision = await this.intents.begin({ intentId: req.intentId, payload })
    if (decision.action === 'replay') {
      return { ...orderFromReceipt(decision.receipt), status: decision.receipt.status as Order['status'] }
    }
    const rows = await this.client.placeOrder({}, await this.getCredentials())
    const first = rows[0] as Record<string, unknown>
    const ordId = typeof first?.ordId === 'string' && first.ordId !== '' ? first.ordId : undefined
    if (ordId === undefined) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `${EXCHANGE} place order for ${req.symbol}: missing ordId in response`)
    }
    const order: Order = {
      id: ordId,
      symbol: req.symbol,
      side: req.side,
      type: req.type,
      status: 'new',
      ...(req.price !== undefined ? { price: req.price } : {}),
      quantity: req.quantity,
      dryRun: false,
      timestamp: Date.now(),
    }
    await this.intents.confirm({ intentId: decision.intentId, payload, receipt: receiptFromOrder(order) })
    return order
  }

  async cancelOrder(id: string, symbol?: string): Promise<void> {
    assertLiveCancelAllowed({
      configDryRun: this.config.dryRun,
      isLiveAllowed: liveTradingEnabled(this.config.liveTrading),
      providerName: EXCHANGE,
    })
    if (symbol === undefined || symbol === '') {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `${EXCHANGE} cancelOrder requires the symbol together with the order id`)
    }
    await this.client.cancelOrder(symbol, id, await this.getCredentials())
  }

  async getOrder(symbol: string, id: string): Promise<Order> {
    const rows = await this.client.getOrder(symbol, id, await this.getCredentials())
    const d = rows[0] as Record<string, unknown>
    const ordId = typeof d.ordId === 'string' ? d.ordId : id
    const quantity = typeof d.sz === 'string' || typeof d.sz === 'number' ? Number(d.sz) : Number.NaN
    if (!Number.isFinite(quantity)) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `${EXCHANGE} order ${ordId}: missing/invalid sz`)
    }
    const price = typeof d.px === 'string' && d.px !== '' ? Number(d.px) : typeof d.avgPx === 'string' && d.avgPx !== '' ? Number(d.avgPx) : undefined
    const timestamp = typeof d.uTime === 'string' ? Number(d.uTime) : typeof d.cTime === 'string' ? Number(d.cTime) : Date.now()
    return {
      id: ordId,
      symbol,
      side: d.side === 'sell' ? 'sell' : 'buy',
      type: d.ordType === 'market' ? 'market' : 'limit',
      status: mapOrderState(typeof d.state === 'string' ? d.state : ''),
      ...(price !== undefined && Number.isFinite(price) ? { price } : {}),
      quantity,
      dryRun: false,
      timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
    }
  }

  async getPositions(): Promise<Position[]> {
    const rows = await this.client.getPositions(await this.getCredentials())
    const positions: Position[] = []
    for (const row of rows) {
      const d = row as Record<string, unknown>
      const symbol = typeof d.instId === 'string' ? d.instId : undefined
      const pos = typeof d.pos === 'string' || typeof d.pos === 'number' ? Number(d.pos) : Number.NaN
      if (symbol === undefined || !Number.isFinite(pos)) continue
      const posSide = d.posSide === 'long' || d.posSide === 'short' ? d.posSide : 'net'
      positions.push({
        symbol,
        side: posSide === 'net' ? (pos >= 0 ? 'long' : 'short') : posSide,
        size: Math.abs(pos),
        ...(typeof d.avgPx === 'string' ? { entryPrice: Number(d.avgPx) } : {}),
        ...(typeof d.markPx === 'string' ? { markPrice: Number(d.markPx) } : {}),
        ...(typeof d.upl === 'string' ? { unrealizedPnl: Number(d.upl) } : {}),
        ...(typeof d.lever === 'string' ? { leverage: Number(d.lever) } : {}),
        timestamp: typeof d.uTime === 'string' ? Number(d.uTime) : Date.now(),
      })
    }
    return positions
  }

  async getBalances(): Promise<AccountBalance[]> {
    const rows = await this.client.getBalance(await this.getCredentials())
    const balances: AccountBalance[] = []
    for (const row of rows) {
      const details = Array.isArray((row as Record<string, unknown>).details)
        ? ((row as Record<string, unknown>).details as unknown[])
        : []
      for (const detail of details) {
        const d = detail as Record<string, unknown>
        if (typeof d.ccy !== 'string') continue
        balances.push({
          asset: d.ccy,
          free: typeof d.availEq === 'string' ? Number(d.availEq) : 0,
          locked: typeof d.frozenBal === 'string' ? Number(d.frozenBal) : 0,
        })
      }
    }
    return balances
  }
}

export function mapOrderState(state: string): OrderStatus {
  switch (state) {
    case 'live': return 'new'
    case 'partially_filled': return 'partially_filled'
    case 'filled': return 'filled'
    case 'canceled': return 'canceled'
    default: return 'rejected'
  }
}

export interface PlaceOrderArgs {
  readonly symbol: string
  readonly side: 'buy' | 'sell'
  readonly type: 'market' | 'limit'
  readonly quantity: number
  readonly price?: number
  readonly dryRun?: boolean
  readonly intentId?: string
}

export type OrderGateVerdict =
  | { action: 'reject'; code: 'TRADING_LIVE_TRADING_DISABLED'; message: string }
  | { action: 'simulate' }
  | { action: 'live'; environment: 'demo' | 'live' }

export function evaluateOrderGate(config: Config, args: PlaceOrderArgs): OrderGateVerdict {
  const requestedDryRun = args.dryRun ?? true
  if (!requestedDryRun && !liveTradingEnabled(config.liveTrading)) {
    return {
      action: 'reject',
      code: 'TRADING_LIVE_TRADING_DISABLED',
      message:
        `${MARKET}_place_order rejected: the call requests real execution (dryRun=${String(args.dryRun)}) `
        + 'but live trading is disabled (no signed live-trading grant from the authority plane). Ask the operator to sign a live-trading grant (packages/authority/bin/sign-live-trading.mjs) '
        + 'after confirmation, or keep dryRun=true for a simulated fill.',
    }
  }
  if (requestedDryRun || config.dryRun) return { action: 'simulate' }
  return { action: 'live', environment: config.env }
}

function validatePlaceOrderArgs(args: PlaceOrderArgs): void {
  if (typeof args.symbol !== 'string' || args.symbol.trim() === '') {
    throw new Error(`${MARKET}_place_order: invalid symbol ${JSON.stringify(args.symbol)} — expected a non-empty exchange symbol`)
  }
  if (args.side !== 'buy' && args.side !== 'sell') {
    throw new Error(`${MARKET}_place_order: invalid side ${JSON.stringify(args.side)} — expected buy or sell`)
  }
  if (args.type !== 'market' && args.type !== 'limit') {
    throw new Error(`${MARKET}_place_order: invalid type ${JSON.stringify(args.type)} — expected market or limit`)
  }
  if (typeof args.quantity !== 'number' || !Number.isFinite(args.quantity) || args.quantity <= 0) {
    throw new Error(`${MARKET}_place_order: invalid quantity ${JSON.stringify(args.quantity)} — expected a positive base-asset quantity`)
  }
  if (args.type === 'limit' && (typeof args.price !== 'number' || !Number.isFinite(args.price) || args.price <= 0)) {
    throw new Error(`${MARKET}_place_order: LIMIT orders require a positive price`)
  }
}

export interface DryRunReference {
  source: string
  price?: number
  bid?: number
  ask?: number
  timestamp?: number
  unavailable?: string
}

export async function buildDryRunReceipt(
  args: PlaceOrderArgs,
  marketData: Pick<__EXCHANGE__MarketDataService, 'getTicker'>,
): Promise<string> {
  let reference: DryRunReference
  try {
    const ticker = await marketData.getTicker(args.symbol)
    reference = {
      source: `${EXCHANGE_SLUG}-public-ticker`,
      price: ticker.price,
      bid: ticker.bid,
      ask: ticker.ask,
      timestamp: ticker.timestamp,
    }
  } catch (error) {
    reference = {
      source: `${EXCHANGE_SLUG}-public-ticker`,
      unavailable: error instanceof Error ? error.message : String(error),
    }
  }
  return JSON.stringify({
    ...buildDryRunOrder({
      symbol: args.symbol,
      side: args.side,
      type: args.type,
      quantity: args.quantity,
      ...(args.type === 'limit' ? { price: args.price } : {}),
    }),
    note: `DRY-RUN — simulated fill; no order was sent to ${EXCHANGE}. The reference price is market data only, not a fill price.`,
    reference,
  })
}

export interface PlaceOrderToolDeps {
  readonly marketData: Pick<__EXCHANGE__MarketDataService, 'getTicker'>
  readonly trade: TradeService
  readonly config: Config
}

export function createPlaceOrderTool(deps: PlaceOrderToolDeps) {
  return defineTool({
    name: `${MARKET}_place_order`,
    description:
      `Place a ${EXCHANGE} order, or simulate one. symbol uses ${EXCHANGE} vocabulary. `
      + 'quantity is in BASE-ASSET coins. dryRun defaults to true and returns a DRY-RUN simulated fill receipt '
      + 'with the current market price as reference. Real execution (dryRun=false) requires a signed live-trading grant (see @dshtrading/authority) '
      + 'signed live-trading grant plus user approval; env=demo (default) routes to the simulated environment, env=live is real money.',
    parameters: {
      symbol: { type: 'string', required: true, description: `${EXCHANGE} instrument/symbol id` },
      side: { type: 'string', enum: ['buy', 'sell'], required: true, description: 'Order side' },
      type: { type: 'string', enum: ['market', 'limit'], required: true, description: 'Order type' },
      quantity: { type: 'number', required: true, description: 'Base asset quantity in coins' },
      price: { type: 'number', description: 'Limit price; required when type=limit' },
      dryRun: {
        type: 'boolean',
        description: 'true (default) = simulate only and return a DRY-RUN receipt; false = request real execution (gated by the signed live-trading authority, env and user approval)',
        default: true,
      },
      intentId: {
        type: 'string',
        description:
          'Stable idempotency id, required when dryRun=false. Same id + same request returns the recorded receipt and never places a second order; a different payload/provider/environment/account under the same id is rejected (TRADING_INTENT_CONFLICT); an unresolved id stays blocked as unknown until reconciled.',
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(raw) {
      const rawArgs = (raw ?? {}) as PlaceOrderArgs
      const args: PlaceOrderArgs = { ...rawArgs, symbol: typeof rawArgs.symbol === 'string' ? rawArgs.symbol.trim() : (undefined as unknown as string) }
      validatePlaceOrderArgs(args)
      const verdict = evaluateOrderGate(deps.config, args)
      if (verdict.action === 'reject') return JSON.stringify({ status: 'rejected', code: verdict.code, message: verdict.message })
      if (verdict.action === 'simulate') return buildDryRunReceipt(args, deps.marketData)
      const order = await deps.trade.placeOrder({
        symbol: args.symbol,
        side: args.side,
        type: args.type,
        quantity: args.quantity,
        ...(args.type === 'limit' ? { price: args.price } : {}),
        ...(args.intentId !== undefined ? { intentId: args.intentId } : {}),
        dryRun: false,
      })
      return JSON.stringify(order)
    },
  })
}

interface LogLike { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void }

function registerTool(ctx: Context, tool: ReturnType<typeof defineTool>, log: LogLike): void {
  const tools = ctx.tools as unknown as { register(d: { name: string }): unknown; get(n: string): { name: string } | undefined }
  registerToolIfAbsent(tools, tool, () => {
    log.warn(`[dsh-trading-${MARKET}-connector-${EXCHANGE_SLUG}] tool %s already registered by another provider — skipped`, tool.name)
  })
}

export function apply(ctx: Context, config: Config): void {
  const loggerFn = (ctx as unknown as { logger?: (n: string) => LogLike }).logger
  const log: LogLike = typeof loggerFn === 'function' ? loggerFn(name) : console
  if (!config.enabled) {
    log.info(
      `[dsh-trading-${MARKET}-connector-${EXCHANGE_SLUG}] not activated (enabled=false) — ${TRADING_MARKET_DATA_KEY}/${TRADING_TRADE_KEY} and ${MARKET}_* tools stay unregistered`,
    )
    return
  }

  const client = new ExchangeRestClient()
  const marketData = new __EXCHANGE__MarketDataService(ctx, {}, client)
  const trade = new __EXCHANGE__TradeService(ctx, {
    client,
    config,
    getCredentials: () => resolveCredentials(ctx, config),
  })

  ctx.inject([TRADING_MARKET_DATA_KEY], () => {
    registerTool(ctx, defineTool({
      name: `${MARKET}_get_ticker`,
      description: `Get the latest public ticker (last price, bid/ask, 24h volume) for a ${EXCHANGE} instrument via the public REST API. No credentials required.`,
      parameters: { symbol: { type: 'string', required: true, description: `${EXCHANGE} instrument/symbol id` } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) { return JSON.stringify(await marketData.getTicker(args.symbol)) },
    }), log)

    registerTool(ctx, defineTool({
      name: `${MARKET}_get_klines`,
      description: `Get recent public klines (candles: open/high/low/close/volume) for a ${EXCHANGE} instrument via the public REST API. Intervals use the dsh-trading vocabulary (1m..1M). No credentials required.`,
      parameters: {
        symbol: { type: 'string', required: true, description: `${EXCHANGE} instrument/symbol id` },
        interval: { type: 'string', enum: ['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M'], description: 'Kline interval (dsh-trading vocabulary)', default: '1h' },
        limit: { type: 'integer', description: 'Number of candles to return', default: 100 },
      },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) { return JSON.stringify(await marketData.getKlines(args.symbol, (args.interval ?? '1h') as Interval, args.limit ?? 100)) },
    }), log)
  })

  ctx.inject([TRADING_TRADE_KEY], () => {
    registerTool(ctx, createPlaceOrderTool({ marketData, trade, config }), log)

    registerTool(ctx, defineTool({
      name: `${MARKET}_cancel_order`,
      description: `Cancel a ${EXCHANGE} order by (symbol, id). Cancelling an already-terminal order is reported as already-terminal, not an error.`,
      parameters: {
        symbol: { type: 'string', required: true, description: `${EXCHANGE} symbol the order belongs to` },
        ordId: { type: 'string', required: true, description: 'Exchange order id' },
      },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) {
        await trade.cancelOrder(args.ordId, args.symbol)
        return JSON.stringify({ status: 'canceled', symbol: args.symbol, ordId: args.ordId, timestamp: Date.now() })
      },
    }), log)

    registerTool(ctx, defineTool({
      name: `${MARKET}_get_order`,
      description: `Query one ${EXCHANGE} order by (symbol, id): state, filled quantity, average price. Read-only.`,
      parameters: {
        symbol: { type: 'string', required: true, description: `${EXCHANGE} symbol the order belongs to` },
        ordId: { type: 'string', required: true, description: 'Exchange order id' },
      },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) { return JSON.stringify(await trade.getOrder(args.symbol, args.ordId)) },
    }), log)

    registerTool(ctx, defineTool({
      name: `${MARKET}_get_balance`,
      description: `Read the ${EXCHANGE} account balances (available/frozen per currency) via the signed REST API. Requires the configured credential refs to resolve.`,
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute() { return JSON.stringify({ env: config.env, simulated: config.env === 'demo', balances: await trade.getBalances() }) },
    }), log)

    registerTool(ctx, defineTool({
      name: `${MARKET}_get_positions`,
      description: `Read the ${EXCHANGE} account positions (size, entry/mark price, unrealized PnL, leverage). Read-only.`,
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute() { return JSON.stringify({ env: config.env, simulated: config.env === 'demo', positions: await trade.getPositions() }) },
    }), log)
  })
}
