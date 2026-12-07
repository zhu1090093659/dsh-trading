/**
 * @dshtrading/connector-ccxt
 * CCXT 跨所加密通用连接器插件（提供 tradingCryptoMarketData 与多所聚合工具）。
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
  CcxtRestClient,
  type CcxtRestOptions,
  INTERVAL_VOCABULARY,
  KLINE_EXCHANGES,
  SUPPORTED_EXCHANGES,
  TradingServiceError,
} from './rest.js'

export * from './rest.js'

export const name = 'dsh-trading-crypto-connector-ccxt'

export interface Config {
  enabled: boolean
  dryRun: boolean
  liveTrading: boolean
  defaultExchange: string
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true).description('是否激活 CCXT 连接器'),
  dryRun: Schema.boolean().default(true).description('默认模拟下单'),
  liveTrading: Schema.boolean().default(false).description('是否允许实盘交易'),
  defaultExchange: Schema.string().default('binance').description(
    '默认首选交易所：9 所的 ticker 与 K 线都有直连分支（binance/okx/bybit/gateio/kucoin/kraken/coinbase/bitfinex/htx）；'
      + '登记面之外的 slug 在请求前结构化拒绝（TRADING_NOT_IMPLEMENTED，零请求），'
      + '登记面内的某个周期该所不支持时同样零请求拒绝（TRADING_UNSUPPORTED_INTERVAL）',
  ),
})

export const TRADING_CRYPTO_MARKET_DATA_KEY = 'tradingCryptoMarketData'
export const TRADING_CRYPTO_TRADE_KEY = 'tradingCryptoTrade'

export class CcxtMarketDataService extends Service implements MarketDataService {
  /**
   * REST 客户端（**公开只读引用**，不是新的服务契约）。
   *
   * `crypto_get_klines` 工具要按所取 K 线，而 `@dshtrading/api` 的
   * `MarketDataService.getKlines(symbol, interval, limit?)` 没有 `exchange` 形参——
   * 服务缝保持与契约同形，形参只加在本客户端方法与自有工具上（见 README「周期与契约」）。
   */
  readonly client: CcxtRestClient

  constructor(
    ctx: Context,
    options: CcxtRestOptions = {},
    serviceName: string = TRADING_CRYPTO_MARKET_DATA_KEY,
  ) {
    super(ctx, serviceName)
    this.client = new CcxtRestClient(options)
  }

  async getTicker(symbol: string, exchange?: string): Promise<Ticker> {
    return this.client.getTicker(symbol, exchange)
  }

  async getKlines(symbol: string, interval: Interval = '1d', limit: number = 100): Promise<Kline[]> {
    // 契约方法不吃 exchange（与 @dshtrading/api 的
    // MarketDataService.getKlines(symbol, interval, limit?) 同形）：裁决对象是客户端默认所名。
    // 按所取 K 线走客户端方法（marketData.client.getKlines(..., exchange)），见 README「周期与契约」。
    return this.client.getKlines(symbol, interval, limit)
  }

  subscribeTicker(symbol: string, cb: (ticker: Ticker) => void, options?: { intervalMs?: number }): Disposable {
    return createPollingTickerSubscription(() => this.getTicker(symbol), cb, options)
  }
}

export class CcxtTradeService extends Service implements TradeService {
  private readonly client: CcxtRestClient
  /** 插件配置（服务缝闸门 P0：dryRun 强制模拟 / liveTrading 非权威镜像——实盘授权由 @dshtrading/authority 的人工签署平面裁定）。 */
  private readonly config: Config

  constructor(
    ctx: Context,
    options: CcxtRestOptions & { config: Config },
    serviceName: string = TRADING_CRYPTO_TRADE_KEY,
  ) {
    super(ctx, serviceName)
    this.client = new CcxtRestClient(options)
    this.config = options.config
  }

  async placeOrder(order: OrderRequest): Promise<Order> {
    const gate = evaluateOrderGate({
      orderDryRun: order.dryRun,
      configDryRun: this.config.dryRun,
      isLiveAllowed: liveTradingEnabled(this.config.liveTrading),
      providerName: 'CCXT',
    })
    if (gate.mode === 'dry-run') return buildDryRunOrder(order)
    return this.client.placeOrder(undefined, order)
  }

  async cancelOrder(orderId: string, _symbol?: string): Promise<void> {
    assertLiveCancelAllowed({
      configDryRun: this.config.dryRun,
      isLiveAllowed: liveTradingEnabled(this.config.liveTrading),
      providerName: 'CCXT',
    })
    return this.client.cancelOrder(undefined, orderId) as unknown as void
  }

  /**
   * 私有账户读面未实现（本包没有任何签名私有账户读路径）：必须显式拒绝。base 的账户工具
   * 与 GUI 桥把同一注册面当「交易所账户真值」消费——返回编造订单或空数组会被读成
   * 「订单存在」「没有持仓」，而契约语义是 TRADING_NOT_IMPLEMENTED（不可用）。可选方法
   * getBalances/listOpenOrders/listTradeFills 直接缺席，由消费方按「可选方法缺席」处理。
   */
  async getOrder(_symbol: string, _id: string): Promise<Order> {
    throw new TradingServiceError(
      'TRADING_NOT_IMPLEMENTED',
      'CCXT TradeService.getOrder is not implemented: this connector has no signed private-account read path. '
        + 'That means "not available", NOT "order not found".',
    )
  }

  async getPositions(): Promise<Position[]> {
    throw new TradingServiceError(
      'TRADING_NOT_IMPLEMENTED',
      'CCXT TradeService.getPositions is not implemented: this connector has no signed private-account read path. '
        + 'That means "not available", NOT "no positions".',
    )
  }
}

export const ROUTER_PROVIDER = 'ccxt'

export function routeAllows(ctx: Context, config: Config, market: string): boolean {
  return kitRouteAllows(ctx, config, market, ROUTER_PROVIDER)
}

export function apply(ctx: Context, config: Config): void {
  if (!routeAllows(ctx, config, 'crypto')) return

  const marketData = new CcxtMarketDataService(ctx, { exchange: config.defaultExchange })
  new CcxtTradeService(ctx, { exchange: config.defaultExchange, config })

  ctx.inject(['tools'], (ctx) => {
    const tools = ctx.tools as unknown as { register(d: unknown): void; get(n: string): unknown }
    const register = (t: ReturnType<typeof defineTool>) => {
      registerToolIfAbsent(tools, t)
    }

    register(defineTool({
      name: 'crypto_get_ticker',
      description: 'Get the latest spot ticker from one of the nine implemented direct branches (binance, okx, bybit, gateio, kucoin, kraken, coinbase, bitfinex, htx). Any other CCXT exchange slug is rejected with TRADING_NOT_IMPLEMENTED before any network request.',
      parameters: {
        symbol: { type: 'string', required: true, description: 'Crypto pair symbol, e.g. BTCUSDT or BTC/USDT' },
        exchange: { type: 'string', enum: SUPPORTED_EXCHANGES, default: 'binance', description: 'Exchange slug; nine slugs have implemented ticker branches (binance, okx, bybit, gateio, kucoin, kraken, coinbase, bitfinex, htx)' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        return JSON.stringify(await marketData.getTicker(args.symbol, args.exchange))
      },
    }))

    register(defineTool({
      name: 'crypto_get_klines',
      description: 'Get recent spot klines from one of the nine implemented direct branches (binance, okx, bybit, gateio, kucoin, kraken, coinbase, bitfinex, htx). Intervals are mapped per venue; an interval that the venue does not support is rejected with TRADING_UNSUPPORTED_INTERVAL before any network request. Any other CCXT exchange slug is rejected with TRADING_NOT_IMPLEMENTED before any network request.',
      parameters: {
        symbol: { type: 'string', required: true, description: 'Crypto pair symbol, e.g. BTCUSDT' },
        interval: { type: 'string', enum: INTERVAL_VOCABULARY, default: '1d', description: 'Interval (mapped per venue; unsupported intervals are rejected locally with TRADING_UNSUPPORTED_INTERVAL)' },
        limit: { type: 'integer', default: 100, description: 'Limit (capped to the venue single-request maximum; klines are returned oldest-first)' },
        exchange: { type: 'string', enum: KLINE_EXCHANGES, default: 'binance', description: 'Exchange slug; nine slugs have implemented kline branches (binance, okx, bybit, gateio, kucoin, kraken, coinbase, bitfinex, htx)' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        // 走客户端方法而非契约方法：契约的 getKlines 没有 exchange 形参（见 README「周期与契约」）。
        const klines = await marketData.client.getKlines(
          args.symbol,
          (args.interval ?? '1d') as Interval,
          args.limit,
          args.exchange,
        )
        return JSON.stringify(klines)
      },
    }))
  })
}
