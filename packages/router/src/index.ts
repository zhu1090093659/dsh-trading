import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cosmokit'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import {
  registerToolIfAbsent,
  type MarketDataRegistration, type MarketDataRegistry as MarketDataRegistryContract, type MarketDataService,
  type MarketRouterService as MarketRouterServiceContract, type NewsAggregator,
  type TradeRegistration, type TradeRegistry as TradeRegistryContract, type TradeService,
} from '@dshtrading/api'
import { createInstrumentsSearchTool, createRoutingGetTool, type RouterToolServices } from './tools.ts'
import { NetworkProxyService } from './proxy.ts'
import { normalizeProxyMode, type ProxyConfig } from './system-proxy.ts'

export * from './proxy.ts'
export * from './system-proxy.ts'

export const name = 'dsh-trading-market-router'

export const PROVIDER_VOCABULARY = [
  'binance', 'okx', 'bybit', 'ccxt', 'yahoo', 'stooq', 'alpaca', 'fmp', 'finnhub', 'polygon', 'ibkr',
  'tencent', 'eastmoney', 'tushare', 'akshare', 'qmt', 'futu', 'longbridge', 'tiger', 'hithink', 'jin10', 'xysz',
] as const
export type Provider = (typeof PROVIDER_VOCABULARY)[number]

export interface MarketProviderEntry { provider: string; tradeProvider?: string }
export interface NewsConfig { cryptoPanicKey?: string; sources?: Record<string, string[]> }
export interface Config {
  markets: Record<string, MarketProviderEntry>
  credentials?: Record<string, Record<string, string>>
  news?: NewsConfig
  colorMode?: 'red-up' | 'green-up'
  proxy?: ProxyConfig
}

export const DEFAULT_MARKETS: Record<string, MarketProviderEntry> = {
  crypto: { provider: 'binance' }, us: { provider: 'yahoo' }, cn: { provider: 'tencent' },
  hk: { provider: 'tencent' }, futures: { provider: 'hithink' }, global: { provider: 'jin10' },
}

const UNDEF_STR = undefined as unknown as string
const MarketProviderEntrySchema = Schema.object({
  provider: Schema.string(),
  tradeProvider: Schema.string().default(UNDEF_STR),
})

export const Config: Schema<any> = Schema.object({
  markets: Schema.dict(MarketProviderEntrySchema).default({ ...DEFAULT_MARKETS }),
  credentials: Schema.dict(Schema.dict(Schema.string())).default({}),
  news: Schema.object({
    cryptoPanicKey: Schema.string().default(UNDEF_STR),
    sources: Schema.dict(Schema.array(Schema.string())).default({}),
  }).default({}),
  colorMode: Schema.string().default('red-up'),
  proxy: Schema.object({
    mode: Schema.string().default('system'),
    url: Schema.string().default(''),
    noProxy: Schema.string().default(''),
  }).default({}),
}).volatile()

export const SETTINGS_NAMESPACE = 'dshtrading' as SettingsNamespace
export const SETTINGS_ENTRY_ID = 'dsh-trading-market-router'
export const TRADING_MARKET_ROUTER_KEY = 'tradingMarketRouter'
export const TRADING_MARKET_DATA_REGISTRY_KEY = 'tradingMarketDataRegistry'
export const TRADING_TRADE_REGISTRY_KEY = 'tradingTradeRegistry'
export const TRADING_NEWS_REGISTRY_KEY = 'tradingNewsRegistry'

interface RouterConfigView {
  markets: Record<string, MarketProviderEntry>
  credentials?: Record<string, Record<string, string>>
  news?: { cryptoPanicKey?: string; sources?: Readonly<Record<string, readonly string[]>> }
  proxy?: ProxyConfig
}

export class MarketRouterService extends Service implements MarketRouterServiceContract {
  private readonly source: Volatile<RouterConfigView>
  private readonly watchers = new Set<(next: string | undefined, prev: string | undefined) => void>()
  private last: Record<string, { provider: string | undefined; tradeProvider: string | undefined }> = {}

  constructor(ctx: Context, source: Volatile<RouterConfigView>) {
    super(ctx, TRADING_MARKET_ROUTER_KEY)
    this.source = source
  }

  snapshot(): RouterConfigView { return this.source.get() as RouterConfigView }
  activeProvider(market: string): string | undefined { return this.snapshot().markets[market]?.provider }
  activeTradeProvider(market: string): string | undefined {
    const entry = this.snapshot().markets[market]
    return entry?.tradeProvider ?? entry?.provider
  }
  getCredential(provider: string): Record<string, string> | undefined { return this.snapshot().credentials?.[provider] }
  newsKey(): string | undefined { return this.snapshot().news?.cryptoPanicKey }
  newsSources(market: string): readonly string[] | undefined { return this.snapshot().news?.sources?.[market] }

  proxyConfig(): ProxyConfig {
    const raw = this.snapshot().proxy
    const url = typeof raw?.url === 'string' ? raw.url.trim() : ''
    const noProxy = typeof raw?.noProxy === 'string' ? raw.noProxy.trim() : ''
    return { mode: normalizeProxyMode(raw?.mode), ...(url ? { url } : {}), ...(noProxy ? { noProxy } : {}) }
  }

  watch(cb: (next: string | undefined, prev: string | undefined) => void): () => void {
    this.watchers.add(cb)
    return () => { this.watchers.delete(cb) }
  }

  notify(): boolean {
    const source = this.snapshot()
    const next: Record<string, { provider: string | undefined; tradeProvider: string | undefined }> = {}
    for (const [market, entry] of Object.entries(source.markets)) {
      next[market] = { provider: entry.provider, tradeProvider: entry.tradeProvider ?? entry.provider }
    }
    let changed = false
    const emit = (n: string | undefined, p: string | undefined) => {
      changed = true
      for (const cb of [...this.watchers]) void cb(n, p)
    }
    for (const market of new Set([...Object.keys(this.last), ...Object.keys(next)])) {
      const prev = this.last[market]
      const curr = next[market]
      if (prev?.provider !== curr?.provider) emit(curr?.provider, prev?.provider)
      if (prev?.tradeProvider !== curr?.tradeProvider && (curr?.tradeProvider !== curr?.provider || prev?.tradeProvider !== prev?.provider)) {
        emit(curr?.tradeProvider, prev?.tradeProvider)
      }
    }
    this.last = next
    return changed
  }
}

abstract class ProviderRegistryService<TService, TReg extends { market: string; provider: string; service: TService }> extends Service {
  private readonly entries = new Map<string, TReg>()
  constructor(ctx: Context, key: string, private readonly label: string) { super(ctx, key) }
  protected abstract routedProvider(market: string): string | undefined

  register(market: string, provider: string, service: TService): () => void {
    const key = `${market} ${provider}`
    const existing = this.entries.get(key)
    if (existing !== undefined) {
      if (existing.service !== service) {
        throw new Error(`[dsh-trading-market-router] duplicate ${this.label} registration: ${market}/${provider}`)
      }
      return () => { if (this.entries.get(key) === existing) this.entries.delete(key) }
    }
    const reg = { market, provider, service } as TReg
    this.entries.set(key, reg)
    return () => { if (this.entries.get(key) === reg) this.entries.delete(key) }
  }

  active(market: string): TReg | undefined {
    const routed = this.routedProvider(market)
    if (routed !== undefined) return this.entries.get(`${market} ${routed}`)
    const all = this.list(market)
    return all.length === 1 ? all[0] : undefined
  }

  list(market: string): readonly TReg[] {
    return [...this.entries.values()].filter((e) => e.market === market)
  }
}

export class MarketDataRegistryService extends ProviderRegistryService<MarketDataService, MarketDataRegistration> implements MarketDataRegistryContract {
  constructor(ctx: Context, private readonly router: MarketRouterService) { super(ctx, TRADING_MARKET_DATA_REGISTRY_KEY, 'market data') }
  protected routedProvider(market: string): string | undefined { return this.router.activeProvider(market) }
}

export interface MarketDataRegistryLike {
  register(market: string, provider: string, service: MarketDataService): () => void
  active(market: string): MarketDataRegistration | undefined
}

export class TradeRegistryService extends ProviderRegistryService<TradeService, TradeRegistration> implements TradeRegistryContract {
  constructor(ctx: Context, private readonly router: MarketRouterService) { super(ctx, TRADING_TRADE_REGISTRY_KEY, 'trade') }
  protected routedProvider(market: string): string | undefined { return this.router.activeTradeProvider(market) }
}

export class TradingNewsRegistryService extends Service {
  private readonly providers = new Map<string, Map<symbol, NewsAggregator>>()
  constructor(ctx: Context) { super(ctx, TRADING_NEWS_REGISTRY_KEY) }

  register(market: string, aggregator: NewsAggregator): () => void {
    const token = Symbol(market)
    const regs = this.providers.get(market) ?? new Map<symbol, NewsAggregator>()
    regs.set(token, aggregator)
    this.providers.set(market, regs)
    return () => {
      regs.delete(token)
      if (regs.size === 0 && this.providers.get(market) === regs) this.providers.delete(market)
    }
  }

  get(market: string): NewsAggregator | undefined {
    const regs = this.providers.get(market)
    return regs ? [...regs.values()].at(-1) : undefined
  }

  markets(): string[] { return [...this.providers.keys()] }
}

export interface TradingNewsRegistryLike {
  register(market: string, aggregator: NewsAggregator): () => void
  get(market: string): NewsAggregator | undefined
}

export function resolveMarketDataRegistry(ctx: Context): MarketDataRegistryLike | undefined {
  return (ctx as unknown as { get?: (key: string) => unknown }).get?.(TRADING_MARKET_DATA_REGISTRY_KEY) as MarketDataRegistryLike | undefined
}

export interface MarketRouterLike { activeProvider(market: string): string | undefined }
interface LogLike { warn: (...args: unknown[]) => void }

export function warnUnknownProviders(config: RouterConfigView, log: LogLike): string[] {
  const known = new Set<string>(PROVIDER_VOCABULARY)
  const unknown: string[] = []
  for (const [market, entry] of Object.entries(config.markets)) {
    for (const slug of [entry.provider, entry.tradeProvider]) {
      if (slug !== undefined && !known.has(slug) && !unknown.includes(slug)) unknown.push(slug)
    }
    if (entry.provider !== undefined && !known.has(entry.provider)) {
      log.warn(
        '[dsh-trading-market-router] unknown provider slug %s for market %s — no built-in connector will activate; this is only valid if a third-party connector registers the same slug (see docs/connector-playbook.md)',
        entry.provider, market,
      )
    }
  }
  return unknown
}

export function apply(ctx: Context, config: Config): void {
  const service = new MarketRouterService(ctx, toVolatile(config))
  const registry = new MarketDataRegistryService(ctx, service)
  new TradeRegistryService(ctx, service)
  new TradingNewsRegistryService(ctx)
  const logSvc = (ctx as unknown as { logger?: (n: string) => LogLike }).logger
  const log: LogLike = typeof logSvc === 'function' ? logSvc(name) : console
  warnUnknownProviders(service.snapshot(), log)

  const proxyService = new NetworkProxyService(ctx)
  const isTest = process.env.VITEST !== undefined || process.env.NODE_ENV === 'test'
  let lastProxy = JSON.stringify(service.proxyConfig())
  const syncProxy = (cfg: ProxyConfig, verb: string) => {
    if (!isTest) void proxyService.applyConfig(cfg).catch((e: unknown) => log.warn(`[dsh-trading-market-router] failed to ${verb} network proxy:`, e))
  }
  syncProxy(service.proxyConfig(), 'apply initial')
  const effect = (ctx as unknown as { effect?: (cb: () => () => void, label?: string) => void }).effect
  if (typeof effect === 'function') effect.call(ctx, () => () => { void proxyService.dispose() }, 'dsh-trading-market-router: network proxy')

  ctx.inject(['tools'] as never, (toolCtx) => {
    const tools = (toolCtx as unknown as { tools?: { register(t: unknown): void; get(name: string): unknown } }).tools
    if (!tools || typeof tools.register !== 'function') return
    const services: RouterToolServices = { activeProvider: (m) => service.activeProvider(m), registry: { active: (m) => registry.active(m) } }
    for (const tool of [createRoutingGetTool(services), createInstrumentsSearchTool(services)]) registerToolIfAbsent(tools, tool)
  })

  ctx.on('loader/volatile-update' as never, (() => {
    warnUnknownProviders(service.snapshot(), log)
    if (service.notify()) {
      const events = (ctx as unknown as { get?: (k: string, strict?: boolean) => { emit(s: 'routing'): void } | undefined }).get?.('tradingEvents', false)
      events?.emit('routing')
    }
    const nextProxy = service.proxyConfig()
    const fp = JSON.stringify(nextProxy)
    if (fp !== lastProxy) { lastProxy = fp; syncProxy(nextProxy, 'update') }
  }) as never)
}

function toVolatile(config: Config): Volatile<RouterConfigView> {
  const c = config as unknown as { get?: unknown }
  return typeof c?.get === 'function' ? (config as unknown as Volatile<RouterConfigView>) : { get: () => config as unknown as RouterConfigView }
}

export function activeProviderOf(config: Config, market: string): string | undefined {
  return config.markets[market]?.provider
}
