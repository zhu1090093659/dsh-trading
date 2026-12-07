import type { Context } from '@deepseek-ai/cordis'
import { resolveMarketDataRegistry } from '@dshtrading/api/connector-kit'
import { Config, ROUTER_PROVIDER, TRADING_US_MARKET_DATA_KEY, YahooMarketDataService } from './index.ts'

export const inject: string[] = []
export { Config }

export function apply(ctx: Context): void {
  const registry = resolveMarketDataRegistry(ctx)
  if (registry === undefined) {
    new YahooMarketDataService(ctx)
    return
  }
  const inner = ctx.isolate(TRADING_US_MARKET_DATA_KEY)
  const service = new YahooMarketDataService(inner)
  ctx.effect(() => registry.register('us', ROUTER_PROVIDER, service))
}
