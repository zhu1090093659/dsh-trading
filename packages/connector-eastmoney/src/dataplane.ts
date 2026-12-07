import type { Context } from '@deepseek-ai/cordis'
import { resolveMarketDataRegistry, withConfigDefaults } from '@dshtrading/api/connector-kit'
import { ROUTER_PROVIDER, EastmoneyMarketDataService, marketDataKey, Config } from './index.js'

export const inject: string[] = []
export { Config }

export function apply(ctx: Context, config: Config = withConfigDefaults<Config>(Config, undefined)): void {
  if (!config.enabled) return
  const market = config.market ?? 'cn'
  const key = marketDataKey(market)
  const registry = resolveMarketDataRegistry(ctx)
  if (registry === undefined) {
    new EastmoneyMarketDataService(ctx, { market }, key)
    return
  }
  const service = new EastmoneyMarketDataService(ctx.isolate(key), { market }, key)
  ctx.effect(() => registry.register(market, ROUTER_PROVIDER, service))
}
