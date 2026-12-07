import type { Context } from '@deepseek-ai/cordis'
import {
  resolveMarketDataRegistry,
  resolveTradeRegistry,
  withConfigDefaults,
} from '@dshtrading/api/connector-kit'
import {
  ROUTER_PROVIDER,
  FutuMarketDataService,
  FutuRestClient,
  FutuTradeService,
  TRADING_HK_MARKET_DATA_KEY,
  TRADING_HK_TRADE_KEY,
  Config,
} from './index.js'

export const inject: string[] = []
export { Config }

const TRADING_US_MARKET_DATA_KEY = 'tradingUsMarketData'

export function apply(ctx: Context, config: Config = withConfigDefaults<Config>(Config, undefined)): void {
  if (!config.enabled) return
  const registry = resolveMarketDataRegistry(ctx)
  const restOptions = { gatewayUrl: config.gatewayUrl }
  if (registry === undefined) {
    new FutuMarketDataService(ctx, restOptions)
    return
  }
  const hkService = new FutuMarketDataService(ctx.isolate(TRADING_HK_MARKET_DATA_KEY), { ...restOptions, market: 'hk' })
  ctx.effect(() => registry.register('hk', ROUTER_PROVIDER, hkService))
  const usService = new FutuMarketDataService(ctx.isolate(TRADING_US_MARKET_DATA_KEY), { ...restOptions, market: 'us' })
  ctx.effect(() => registry.register('us', ROUTER_PROVIDER, usService))

  const tradeRegistry = resolveTradeRegistry(ctx)
  if (tradeRegistry !== undefined) {
    const trade = new FutuTradeService(
      ctx.isolate(TRADING_HK_TRADE_KEY),
      { client: new FutuRestClient({ gatewayUrl: config.gatewayUrl }), config },
    )
    ctx.effect(() => tradeRegistry.register('hk', ROUTER_PROVIDER, trade))
  }
}
