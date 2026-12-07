import type { Context } from '@deepseek-ai/cordis'
import { resolveMarketDataRegistry, withConfigDefaults } from '@dshtrading/api/connector-kit'
import { ROUTER_PROVIDER, TencentMarketDataService, marketDataKey, Config } from './index.ts'

export const inject: string[] = []
export { Config }

export function apply(ctx: Context, config: Config = withConfigDefaults<Config>(Config, undefined)): void {
  const market = config.market
  const key = marketDataKey(market)
  const registry = resolveMarketDataRegistry(ctx)
  if (registry === undefined) {
    new TencentMarketDataService(ctx, market, {}, key)
    return
  }
  const service = new TencentMarketDataService(ctx.isolate(key), market, {}, key)
  ctx.effect(() => registry.register(market, ROUTER_PROVIDER, service))
}
