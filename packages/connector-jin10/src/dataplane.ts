/**
 * global 市场数据面插件行（patch 行 id：dsh-trading-global-dataplane-jin10）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { resolveMarketDataRegistry } from '@dshtrading/api/connector-kit'
import { DEFAULT_ENDPOINT, DEFAULT_TIMEOUT_MS } from './mcp.js'
import { createJin10Service, type Config as ConnectorConfig } from './plugin.js'
import {
  GLOBAL_MARKET,
  JIN10_PROVIDER,
  TRADING_GLOBAL_MARKET_DATA_KEY,
  createJin10GlobalMarketDataService,
} from './market-data.js'

export const inject: string[] = []

// 本行在 patch 里不带 config：loader 只认本模块导出的 Config 补默认值。
export { Config } from './plugin.js'

export function apply(ctx: Context, config?: Partial<ConnectorConfig>): void {
  if (config?.enabled === false) return
  const service = createJin10GlobalMarketDataService(createJin10Service(ctx, {
    endpoint: config?.endpoint ?? DEFAULT_ENDPOINT,
    tokenRef: config?.tokenRef ?? 'JIN10_MCP_TOKEN',
    timeoutMs: config?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  }))
  ctx.reflect.provide(TRADING_GLOBAL_MARKET_DATA_KEY, service)
  const registry = resolveMarketDataRegistry(ctx)
  if (registry === undefined) return
  ctx.effect(() => registry.register(GLOBAL_MARKET, JIN10_PROVIDER, service))
}
