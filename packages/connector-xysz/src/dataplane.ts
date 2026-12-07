import type { Context } from '@deepseek-ai/cordis'
import { resolveMarketDataRegistry } from '@dshtrading/api/connector-kit'
import { ROUTER_PROVIDER, TRADING_CN_MARKET_DATA_KEY, XyszMarketDataService, type Config } from './index.js'

export const inject: string[] = []
export { Config } from './index.js'

export function apply(ctx: Context, config?: Partial<Config>): void {
  if (config?.enabled === false) return
  const options = {
    apiUrl: config?.apiUrl ?? 'http://127.0.0.1:8191',
    timeoutMs: config?.timeoutMs ?? 60_000,
  }
  const registry = resolveMarketDataRegistry(ctx)
  if (registry === undefined) {
    new XyszMarketDataService(ctx, options)
    return
  }
  const inner = ctx.isolate(TRADING_CN_MARKET_DATA_KEY)
  const service = new XyszMarketDataService(inner, options)
  ctx.effect(() => registry.register('cn', ROUTER_PROVIDER, service))
}
