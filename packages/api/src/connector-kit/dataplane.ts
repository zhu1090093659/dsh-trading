/**
 * Shared connector dataplane & router-consult helpers.
 *
 * Consumers MUST retain a line-anchored `export { Config }` (or `export { Config } from './index.js'`)
 * in each `*dataplane.ts` entry to satisfy `scripts/connector-dataplane-config-gate.mjs` (R1/R2).
 */
import type { Context } from '@deepseek-ai/cordis'
import type { MarketDataService, MarketRouterService, TradeRegistry, TradeService } from '../index.ts'

export interface MarketDataRegistryLike {
  register(market: string, provider: string, service: MarketDataService): () => void
}

export interface MarketRouterLike {
  activeProvider(market: string): string | undefined
  getCredential?(provider: string): Record<string, string> | undefined
}

/** Non-strict Cordis context lookup (safe during sequential loader apply phase). */
export function resolveContextService<T>(ctx: Context, key: string): T | undefined {
  const candidate = (ctx as unknown as { get?: (k: string, strict?: boolean) => unknown }).get?.(key, false)
  return candidate !== undefined ? (candidate as T) : undefined
}

export function resolveMarketDataRegistry(ctx: Context): MarketDataRegistryLike | undefined {
  return resolveContextService<MarketDataRegistryLike>(ctx, 'tradingMarketDataRegistry')
}

export function resolveTradeRegistry(ctx: Context): TradeRegistry | undefined {
  return resolveContextService<TradeRegistry>(ctx, 'tradingTradeRegistry')
}

export function resolveMarketRouter(ctx: Context): (MarketRouterService & MarketRouterLike) | undefined {
  return resolveContextService<MarketRouterService & MarketRouterLike>(ctx, 'tradingMarketRouter')
}

/** Invoke a Schemastery Config schema as a callable default-filler. */
export function withConfigDefaults<TConfig>(schema: unknown, value: unknown): TConfig {
  return (schema as (input: unknown) => TConfig)(value)
}

/** Standard preset-plane route gate: enabled AND (no router mounted OR active provider matches). */
export function routeAllows(
  ctx: Context,
  config: { readonly enabled: boolean },
  market: string,
  provider: string,
): boolean {
  if (!config.enabled) return false
  const router = resolveMarketRouter(ctx)
  if (router === undefined) return true
  return router.activeProvider(market) === provider
}

export interface DataplaneSpec<TConfig extends { readonly enabled: boolean }> {
  readonly market: string
  readonly provider: string
  readonly marketDataKey: string
  readonly configSchema: unknown
  /** If true, legacy no-registry fallback consults tradingMarketRouter before providing directly. */
  readonly checkRouterOnLegacyFallback?: boolean | undefined
  readonly createMarketData: (scope: Context, config: TConfig, rootCtx: Context) => MarketDataService
  readonly tradeKey?: string | undefined
  readonly createTrade?: ((scope: Context, config: TConfig, rootCtx: Context) => TradeService | undefined) | undefined
}

/**
 * Create a standard host-plane dataplane `apply(ctx, config)` function.
 *
 * Registry-first with `ctx.isolate(key)` + `ctx.effect(() => registry.register(...))`,
 * plus legacy fallback when `tradingMarketDataRegistry` is absent.
 */
export function createDataplaneApply<TConfig extends { readonly enabled: boolean }>(
  spec: DataplaneSpec<TConfig>,
): (ctx: Context, config?: TConfig) => void {
  return (ctx: Context, rawConfig?: TConfig): void => {
    const config = rawConfig !== undefined ? rawConfig : withConfigDefaults<TConfig>(spec.configSchema, undefined)
    if (!config.enabled) return

    const registry = resolveMarketDataRegistry(ctx)
    if (registry === undefined) {
      if (spec.checkRouterOnLegacyFallback === true) {
        const router = resolveMarketRouter(ctx)
        if (router !== undefined && router.activeProvider(spec.market) !== spec.provider) return
      }
      spec.createMarketData(ctx, config, ctx)
      return
    }

    const inner = ctx.isolate(spec.marketDataKey)
    const service = spec.createMarketData(inner, config, ctx)
    ctx.effect(() => registry.register(spec.market, spec.provider, service))

    if (spec.createTrade !== undefined && spec.tradeKey !== undefined) {
      const tradeRegistry = resolveTradeRegistry(ctx)
      if (tradeRegistry !== undefined) {
        const tradeInner = ctx.isolate(spec.tradeKey)
        const trade = spec.createTrade(tradeInner, config, ctx)
        if (trade !== undefined) {
          ctx.effect(() => tradeRegistry.register(spec.market, spec.provider, trade))
        }
      }
    }
  }
}
