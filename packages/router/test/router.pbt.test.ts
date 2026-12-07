/**
 * Property-Based Tests for @dshtrading/router (A-BATCH-01-AUTHORITY-HOME-BASE).
 *
 * Covers historical bugs:
 * - BUG-016: MarketDataRegistry lookup always resolves active provider independent of registration order.
 * - BUG-017: Config resolution unwraps volatile thunk vs plain Config consistently and flags exact unknown providers.
 * - BUG-031: Router apply registers cleanly on Cordis contexts with or without optional services.
 * - BUG-089: TradeRegistry lookup resolves active TradeService per (market, provider) and never drops registered venues.
 */
import { Context } from '@deepseek-ai/cordis'
import type { MarketDataService, TradeService } from '@dshtrading/api'
import { describe, expect, it } from 'vitest'
import { assertProperty, assertStateMachine, gen, type StateMachineCommand } from '@dshtrading/test-support/pbt'
import {
  apply,
  MarketDataRegistryService,
  MarketRouterService,
  PROVIDER_VOCABULARY,
  TRADING_MARKET_DATA_REGISTRY_KEY,
  TRADING_MARKET_ROUTER_KEY,
  TRADING_TRADE_REGISTRY_KEY,
  TradeRegistryService,
  warnUnknownProviders,
  type Config,
  type MarketProviderEntry,
} from '../src/index.ts'

const MARKETS = ['crypto', 'us', 'cn', 'hk', 'futures', 'global'] as const
const PROVIDERS = ['binance', 'okx', 'bybit', 'yahoo', 'alpaca', 'tencent', 'eastmoney'] as const

function fakeMarketData(id: string): MarketDataService {
  return {
    getTicker: async (symbol) => ({ symbol, price: id.length, timestamp: 1 }),
    getKlines: async () => [],
    subscribeTicker: () => ({ dispose: () => {} }),
  }
}

function fakeTradeService(id: string): TradeService {
  return {
    getAccount: async () => ({ id, balances: [] }),
    getPositions: async () => [],
    placeOrder: async (req) => ({
      id,
      symbol: req.symbol,
      side: req.side,
      type: req.type,
      status: 'new',
      quantity: req.quantity,
      dryRun: req.dryRun !== false,
      timestamp: 1,
    }),
    cancelOrder: async () => {},
  }
}

describe('router property invariants (BUG-016, BUG-017, BUG-031, BUG-089)', () => {
  it('operator verifies MarketDataRegistry resolves active provider independent of registration order (BUG-016)', async () => {
    // Given a stateful model of (market, provider) registrations and active routing selections
    interface Model {
      markets: Record<string, MarketProviderEntry>
      regs: Map<string, { market: string; provider: string; service: MarketDataService; dispose: () => void }>
    }
    interface Sut {
      ctx: Context
      state: { markets: Record<string, MarketProviderEntry> }
      router: MarketRouterService
      registry: MarketDataRegistryService
    }

    const stepArb = gen.array(
      gen.record({
        op: gen.constantFrom('register' as const, 'unregister' as const, 'route' as const, 'clearRoute' as const),
        market: gen.constantFrom(...MARKETS),
        provider: gen.constantFrom(...PROVIDERS),
      }),
      { minLength: 1, maxLength: 30 },
    )

    const commandsArb = gen.map(stepArb, (steps): StateMachineCommand<Model, Sut>[] =>
      steps.map((step, idx) => ({
        name: `${step.op}:${step.market}:${step.provider}#${idx}`,
        run(model, sut) {
          const key = `${step.market} ${step.provider}`
          if (step.op === 'register') {
            const existing = model.regs.get(key)
            if (existing !== undefined) {
              // Idempotent re-register with same instance succeeds; different instance throws
              expect(() => sut.registry.register(step.market, step.provider, fakeMarketData('dup'))).toThrow()
              sut.registry.register(step.market, step.provider, existing.service)
            } else {
              const service = fakeMarketData(`${key}-${idx}`)
              const dispose = sut.registry.register(step.market, step.provider, service)
              model.regs.set(key, { market: step.market, provider: step.provider, service, dispose })
            }
          } else if (step.op === 'unregister') {
            const existing = model.regs.get(key)
            if (existing !== undefined) {
              existing.dispose()
              model.regs.delete(key)
            }
          } else if (step.op === 'route') {
            model.markets[step.market] = { provider: step.provider }
            sut.state.markets = { ...model.markets }
            sut.router.notify()
          } else {
            delete model.markets[step.market]
            sut.state.markets = { ...model.markets }
            sut.router.notify()
          }

          // Check oracle equivalence for every market
          for (const m of MARKETS) {
            const routed = model.markets[m]?.provider
            const marketEntries = [...model.regs.values()].filter((e) => e.market === m)
            const expected = routed !== undefined
              ? model.regs.get(`${m} ${routed}`)
              : marketEntries.length === 1
                ? marketEntries[0]
                : undefined
            const actual = sut.registry.active(m)
            expect(actual?.provider).toBe(expected?.provider)
            expect(actual?.service).toBe(expected?.service)
            expect(sut.registry.list(m).length).toBe(marketEntries.length)
          }
        },
      })),
    )

    // When running arbitrary sequences of register/unregister/route transitions
    // Then registry.active(market) always matches the oracle regardless of registration order
    await assertStateMachine(
      commandsArb,
      (): Model => ({ markets: {}, regs: new Map() }),
      async (): Promise<Sut> => {
        const ctx = new Context()
        const state: { markets: Record<string, MarketProviderEntry> } = { markets: {} }
        const router = new MarketRouterService(ctx, { get: () => state } as never)
        const registry = new MarketDataRegistryService(ctx, router)
        return { ctx, state, router, registry }
      },
      {
        seed: 0x016a0001,
        runs: 40,
        label: 'BUG-016-market-data-registry-sm',
      },
    )
  })

  it('operator verifies config resolution handles plain objects and volatile thunks and flags exact unknown providers (BUG-017)', () => {
    // Given generated market configs mixing known PROVIDER_VOCABULARY slugs and unknown slugs, wrapped as plain or volatile
    const unknownSlugArb = gen.map(
      gen.string({ minLength: 1, maxLength: 10, alphabet: 'abcdefghijklmnopqrstuvwxyz' }),
      (s) => `custom_unknown_${s}`,
    )
    const slugArb = gen.oneOf(gen.constantFrom(...PROVIDER_VOCABULARY), unknownSlugArb)
    const entryArb = gen.record({
      provider: slugArb,
      tradeProvider: gen.option(slugArb, 0.5),
    })
    const caseArb = gen.record({
      asVolatile: gen.bool(),
      markets: gen.dictionary(gen.constantFrom(...MARKETS), entryArb, { minKeys: 0, maxKeys: 6 }),
    })

    const knownSet = new Set<string>(PROVIDER_VOCABULARY)

    // When applying router config (plain or volatile) and invoking warnUnknownProviders
    // Then no TypeError is thrown and the flagged unknown set matches the exact set of unknown slugs
    assertProperty(caseArb, ({ asVolatile, markets }) => {
      const plainConfig: Config = { markets }
      const warnings: unknown[][] = []
      const log = { warn: (...args: unknown[]) => { warnings.push(args) } }

      const unknown = warnUnknownProviders(plainConfig, log)
      const expectedUnknown = new Set<string>()
      for (const entry of Object.values(markets)) {
        if (!knownSet.has(entry.provider)) expectedUnknown.add(entry.provider)
        if (entry.tradeProvider !== undefined && !knownSet.has(entry.tradeProvider)) {
          expectedUnknown.add(entry.tradeProvider)
        }
      }
      expect(new Set(unknown)).toEqual(expectedUnknown)
      expect(unknown.length).toBe(expectedUnknown.size)

      // Apply with either plain Config or volatile thunk `{ get: () => config }`
      const ctx = new Context()
      const input = asVolatile ? ({ get: () => plainConfig } as unknown as Config) : plainConfig
      apply(ctx, input)
      const router = (ctx as unknown as { get(k: string, strict?: boolean): MarketRouterService | undefined })
        .get(TRADING_MARKET_ROUTER_KEY, false)
      expect(router).toBeDefined()
      for (const [m, entry] of Object.entries(markets)) {
        expect(router!.activeProvider(m)).toBe(entry.provider)
        expect(router!.activeTradeProvider(m)).toBe(entry.tradeProvider ?? entry.provider)
      }
    }, { seed: 0x017a0001, runs: 80, label: 'BUG-017-volatile-and-unknown-providers' })
  })

  it('operator verifies router apply succeeds cleanly on Cordis contexts with arbitrary optional services present or absent (BUG-031)', () => {
    // Given Cordis host contexts with random subsets of optional services (tools, tradingEvents, settings)
    const hostArb = gen.record({
      hasTools: gen.bool(),
      hasEvents: gen.bool(),
      hasSettings: gen.bool(),
      initialProvider: gen.constantFrom(...PROVIDERS),
      nextProvider: gen.constantFrom(...PROVIDERS),
    })

    // When calling apply(ctx, volatileConfig) and firing loader/volatile-update
    // Then router mounts cleanly without throwing and emits routing events only when active provider changes
    assertProperty(hostArb, ({ hasTools, hasEvents, hasSettings, initialProvider, nextProvider }) => {
      const ctx = new Context()
      const registeredTools: string[] = []
      const routingEmits: string[] = []
      if (hasTools) {
        ;(ctx as unknown as Record<string, unknown>).tools = {
          get: (n: string) => (registeredTools.includes(n) ? { name: n } : undefined),
          register: (t: { name: string }) => { registeredTools.push(t.name) },
        }
      }
      if (hasEvents) {
        ctx.provide('tradingEvents' as never, { emit: (topic: string) => { routingEmits.push(topic) } } as never)
      }
      if (hasSettings) {
        ctx.provide('settings' as never, { installSection: () => {} } as never)
      }

      let current: Config = { markets: { crypto: { provider: initialProvider } } }
      const volatileCfg = { get: () => current } as unknown as Config
      apply(ctx, volatileCfg)

      const router = (ctx as unknown as { get(k: string, strict?: boolean): MarketRouterService | undefined })
        .get(TRADING_MARKET_ROUTER_KEY, false)
      expect(router?.activeProvider('crypto')).toBe(initialProvider)

      // Establish baseline snapshot in router.notify(), then switch to nextProvider
      router!.notify()
      routingEmits.length = 0
      current = { markets: { crypto: { provider: nextProvider } } }
      ctx.emit('loader/volatile-update' as never)

      expect(router?.activeProvider('crypto')).toBe(nextProvider)
      if (hasEvents) {
        expect(routingEmits.length).toBe(nextProvider !== initialProvider ? 1 : 0)
      }
    }, { seed: 0x031a0001, runs: 60, label: 'BUG-031-ctx-services-resilience' })
  })

  it('operator verifies TradeRegistry resolves active TradeService with tradeProvider override and never drops registered venues (BUG-089)', async () => {
    // Given arbitrary sequences of TradeService registrations and market provider/tradeProvider routing updates
    interface Model {
      markets: Record<string, MarketProviderEntry>
      regs: Map<string, { market: string; provider: string; service: TradeService; dispose: () => void }>
    }
    interface Sut {
      ctx: Context
      state: { markets: Record<string, MarketProviderEntry> }
      router: MarketRouterService
      tradeRegistry: TradeRegistryService
    }

    const stepArb = gen.array(
      gen.record({
        op: gen.constantFrom('register' as const, 'unregister' as const, 'setRoute' as const),
        market: gen.constantFrom(...MARKETS),
        provider: gen.constantFrom(...PROVIDERS),
        tradeProvider: gen.option(gen.constantFrom(...PROVIDERS), 0.5),
      }),
      { minLength: 1, maxLength: 30 },
    )

    const commandsArb = gen.map(stepArb, (steps): StateMachineCommand<Model, Sut>[] =>
      steps.map((step, idx) => ({
        name: `trade-${step.op}:${step.market}:${step.provider}#${idx}`,
        run(model, sut) {
          const key = `${step.market} ${step.provider}`
          if (step.op === 'register') {
            if (!model.regs.has(key)) {
              const service = fakeTradeService(`${key}-${idx}`)
              const dispose = sut.tradeRegistry.register(step.market, step.provider, service)
              model.regs.set(key, { market: step.market, provider: step.provider, service, dispose })
            }
          } else if (step.op === 'unregister') {
            const existing = model.regs.get(key)
            if (existing !== undefined) {
              existing.dispose()
              model.regs.delete(key)
            }
          } else {
            model.markets[step.market] = step.tradeProvider !== undefined
              ? { provider: step.provider, tradeProvider: step.tradeProvider }
              : { provider: step.provider }
            sut.state.markets = { ...model.markets }
            sut.router.notify()
          }

          for (const m of MARKETS) {
            const entry = model.markets[m]
            const routedTrade = entry?.tradeProvider ?? entry?.provider
            const marketEntries = [...model.regs.values()].filter((e) => e.market === m)
            const expected = routedTrade !== undefined
              ? model.regs.get(`${m} ${routedTrade}`)
              : marketEntries.length === 1
                ? marketEntries[0]
                : undefined
            const actual = sut.tradeRegistry.active(m)
            expect(actual?.provider).toBe(expected?.provider)
            expect(actual?.service).toBe(expected?.service)
            expect(sut.tradeRegistry.list(m).map((r) => r.provider).sort())
              .toEqual(marketEntries.map((r) => r.provider).sort())
          }
        },
      })),
    )

    // When applying router plugin and executing stateful TradeRegistry operations
    // Then tradingTradeRegistry is provided on ctx and tracks active/listed venues accurately
    await assertStateMachine(
      commandsArb,
      (): Model => ({ markets: {}, regs: new Map() }),
      async (): Promise<Sut> => {
        const ctx = new Context()
        const state: { markets: Record<string, MarketProviderEntry> } = { markets: {} }
        apply(ctx, { get: () => state } as unknown as Config)
        const router = (ctx as unknown as { get(k: string, strict?: boolean): MarketRouterService })
          .get(TRADING_MARKET_ROUTER_KEY, false)
        const tradeRegistry = (ctx as unknown as { get(k: string, strict?: boolean): TradeRegistryService })
          .get(TRADING_TRADE_REGISTRY_KEY, false)
        const mdRegistry = (ctx as unknown as { get(k: string, strict?: boolean): MarketDataRegistryService })
          .get(TRADING_MARKET_DATA_REGISTRY_KEY, false)
        expect(tradeRegistry).toBeInstanceOf(TradeRegistryService)
        expect(mdRegistry).toBeInstanceOf(MarketDataRegistryService)
        return { ctx, state, router, tradeRegistry }
      },
      {
        seed: 0x089a0001,
        runs: 40,
        label: 'BUG-089-trade-registry-sm',
      },
    )
  })
})
