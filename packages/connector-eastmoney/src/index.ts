/**
 * @dshtrading/connector-eastmoney
 * 东方财富 A 股连接器插件（提供 tradingCnMarketData 与 cn_* 行情工具）。
 */

import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { registerToolIfAbsent } from '@dshtrading/api'
import Schema from '@deepseek-ai/schemastery'
import type {
  Disposable,
  Interval,
  Kline,
  KlineCapability,
  MarketDataService,
  SouthboundHoldingHistory,
  Ticker,
} from '@dshtrading/api'
import {
  EastmoneyRestClient,
  type EastmoneyRestOptions,
  INTERVAL_VOCABULARY,
} from './rest.js'

export * from './rest.js'

export const name = 'dsh-trading-cn-connector-eastmoney'

export interface Config {
  enabled: boolean
  /** 市场分流（单包双市场，照抄 connector-tencent 模式）：cn=A 股（缺省），hk=港股（trends2 分钟线实证）。 */
  market?: 'cn' | 'hk'
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true).description('是否激活东财连接器'),
  market: Schema.union(['cn', 'hk']).default('cn').description('市场：cn=A 股，hk=港股'),
})

export const TRADING_CN_MARKET_DATA_KEY = 'tradingCnMarketData'
export const TRADING_HK_MARKET_DATA_KEY = 'tradingHkMarketData'

export function marketDataKey(market: 'cn' | 'hk'): string {
  return market === 'hk' ? TRADING_HK_MARKET_DATA_KEY : TRADING_CN_MARKET_DATA_KEY
}

export class EastmoneyMarketDataService extends Service implements MarketDataService {
  private readonly client: EastmoneyRestClient

  constructor(
    ctx: Context,
    options: EastmoneyRestOptions = {},
    serviceName: string = TRADING_CN_MARKET_DATA_KEY,
  ) {
    super(ctx, serviceName)
    this.client = new EastmoneyRestClient(options)
    // 港股通持股是 hk 实例独有的可选能力（2026-10-13）：东财该报表只覆盖港股通标的，
    // 且以 5 位港股代码为主键。cn 实例上该方法必须**缺席**——消费方（桥）按「方法是否
    // 存在」区分「无此数据能力」与「该标的无数据」，声明在类体上的普通方法会让 cn
    // 实例也长出这个能力，故只在 hk 分支动态挂载（dataplane 构造路径一并生效）。
    if (this.client.market === 'hk') {
      this.getSouthboundHoldings = (symbol: string) => this.client.getSouthboundHoldings(symbol)
    }
  }

  /** 港股通持股历史；仅 hk 实例存在（cn 实例为 undefined）。 */
  declare getSouthboundHoldings?: (symbol: string) => Promise<SouthboundHoldingHistory>

  async getTicker(symbol: string): Promise<Ticker> {
    return this.client.getTicker(symbol)
  }

  /**
   * 批量最新报价（自选栏每拍取价用）：一次上游请求取多只标的。东财 ulist.np/get 原生支持
   * 多 secid 逗号列表，cn/hk 实例都实现，故与 getSouthboundHoldings 不同、直接声明在类体上。
   */
  async getTickers(symbols: string[]): Promise<Record<string, Ticker>> {
    return this.client.getTickers(symbols)
  }

  async getKlines(symbol: string, interval: Interval = '1d', limit: number = 100): Promise<Kline[]> {
    return this.client.getKlines(symbol, interval, limit)
  }

  /**
   * K 线能力声明（api 可选契约，2026-10-15 跨源 K 线路由）：cn/hk 实例同集——1m 走 trends2
   * 五日窗口、5m 及以上走 kline/get，两条通道覆盖同一个周期面（口径见 rest.ts）。
   */
  klineCapabilities(): readonly KlineCapability[] {
    return this.client.klineCapabilities()
  }

  async listInstruments(query?: string): Promise<Array<{ symbol: string; name: string }>> {
    return this.client.listInstruments(query)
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

export const ROUTER_PROVIDER = 'eastmoney'

export function routeAllows(ctx: Context, config: Config, market: 'cn' | 'hk'): boolean {
  if (!config.enabled) return false
  const router = (ctx as unknown as { get?: (key: string, strict?: boolean) => unknown }).get?.('tradingMarketRouter', false) as { activeProvider(m: string): string | undefined } | undefined
  if (router === undefined) return true
  return router.activeProvider(market) === ROUTER_PROVIDER
}

export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) return
  const market = config.market ?? 'cn'
  if (!routeAllows(ctx, config, market)) return

  // 形态解析/价格倍率按实例市场分流（审查 H3）：hk 实例不接 CN 形态，反之亦然。
  const marketData = new EastmoneyMarketDataService(ctx, { market }, marketDataKey(market))

  ctx.inject(['tools'], (ctx) => {
    const tools = ctx.tools as unknown as { register(d: unknown): void; get(n: string): unknown }
    const register = (t: ReturnType<typeof defineTool>) => {
      registerToolIfAbsent(tools, t)
    }

    register(defineTool({
      name: `${market}_get_ticker`,
      description: market === 'hk' ? 'Get the latest trade price and quote for a HK stock via Eastmoney API.' : 'Get the latest trade price and quote for an A-share stock via Eastmoney API.',
      parameters: { symbol: { type: 'string', required: true, description: market === 'hk' ? 'HK stock symbol, e.g. 00700.HK' : 'A-share stock symbol, e.g. 600519.SH' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        return JSON.stringify(await marketData.getTicker(args.symbol))
      },
    }))

    register(defineTool({
      name: `${market}_get_klines`,
      description: market === 'hk' ? 'Get recent public klines for a HK stock via Eastmoney API. 1m = 当日分时（trends2）；5m/15m/30m/1h/1d/1w/1M 走 kline。' : 'Get recent public klines for an A-share stock via Eastmoney API. Supports 1m/5m/15m/30m/1h/1d/1w/1M.',
      parameters: {
        symbol: { type: 'string', required: true, description: market === 'hk' ? 'HK stock symbol, e.g. 00700.HK' : 'A-share stock symbol, e.g. 600519.SH' },
        interval: { type: 'string', enum: INTERVAL_VOCABULARY, default: '1d', description: 'Interval' },
        limit: { type: 'integer', default: 100, description: 'Limit' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        const klines = await marketData.getKlines(args.symbol, (args.interval ?? '1d') as Interval, args.limit)
        return JSON.stringify(klines)
      },
    }))
  })
}
