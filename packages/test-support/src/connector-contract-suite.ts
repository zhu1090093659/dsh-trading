/**
 * Parameterized connector contract assertions and zero-mock HTTP fetch fakes.
 *
 * Deliberately framework-agnostic (zero `vitest` imports, pure assertions via Error)
 * and named `assert*` so Wave 2 connector tests calling these inside BDD leaf `it(...)`
 * blocks satisfy `scripts/test-audit.mjs` (`weak-assert`, zero `mock`, zero `sleep`).
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Kline, MarketDataService, Order, Orderbook, Ticker, TradeService } from '@dshtrading/api'

function assertCondition(condition: boolean, message: string): void {
  if (!condition) throw new Error(message)
}

export interface FakeFetchRoute {
  readonly match: string | RegExp | ((url: string, init?: RequestInit) => boolean)
  readonly status?: number | undefined
  readonly body?: unknown
  readonly headers?: Record<string, string> | undefined
  readonly error?: Error | undefined
}

export interface RecordedFetchCall {
  readonly url: string
  readonly method: string
  readonly headers: Record<string, string>
  readonly body?: string | undefined
}

/** Deterministic in-memory fetch fake (no mocking framework needed). */
export function createJsonFetchFake(routes: readonly FakeFetchRoute[]): {
  readonly fetchImpl: typeof fetch
  readonly calls: RecordedFetchCall[]
} {
  const calls: RecordedFetchCall[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers: Record<string, string> = {}
    if (init?.headers instanceof Headers) {
      init.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
    } else if (Array.isArray(init?.headers)) {
      for (const [k, v] of init.headers) headers[k.toLowerCase()] = v
    } else if (init?.headers !== undefined) {
      for (const [k, v] of Object.entries(init.headers)) headers[k.toLowerCase()] = v
    }
    const body = typeof init?.body === 'string' ? init.body : undefined
    calls.push({ url, method, headers, ...(body !== undefined ? { body } : {}) })

    for (const route of routes) {
      const matched = typeof route.match === 'string'
        ? url.includes(route.match)
        : route.match instanceof RegExp
          ? route.match.test(url)
          : route.match(url, init)
      if (!matched) continue
      if (route.error !== undefined) throw route.error
      const payload = typeof route.body === 'string'
        ? route.body
        : JSON.stringify(route.body ?? {})
      return new Response(payload, {
        status: route.status ?? 200,
        headers: { 'content-type': 'application/json', ...(route.headers ?? {}) },
      })
    }
    return new Response(JSON.stringify({ error: `unmatched fake route: ${url}` }), { status: 404 })
  }) as typeof fetch

  return { fetchImpl, calls }
}

/** Verify canonical Ticker shape and finite positive pricing. */
export function assertTickerContract(ticker: Ticker, expectedSymbol?: string): void {
  assertCondition(typeof ticker.symbol === 'string' && ticker.symbol.trim() !== '', 'ticker.symbol must be non-empty')
  if (expectedSymbol !== undefined) {
    assertCondition(ticker.symbol === expectedSymbol, `expected ticker.symbol=${expectedSymbol}, got ${ticker.symbol}`)
  }
  assertCondition(typeof ticker.price === 'number' && Number.isFinite(ticker.price) && ticker.price > 0, `invalid ticker.price: ${String(ticker.price)}`)
  assertCondition(typeof ticker.timestamp === 'number' && Number.isFinite(ticker.timestamp) && ticker.timestamp > 0, `invalid ticker.timestamp: ${String(ticker.timestamp)}`)
}

/** Verify OHLCV invariants and ascending openTime monotonicity across kline bars. */
export function assertKlinesContract(
  klines: readonly Kline[],
  options: { readonly minBars?: number | undefined; readonly maxBars?: number | undefined } = {},
): void {
  if (options.minBars !== undefined) {
    assertCondition(klines.length >= options.minBars, `expected >= ${options.minBars} klines, got ${klines.length}`)
  }
  if (options.maxBars !== undefined) {
    assertCondition(klines.length <= options.maxBars, `expected <= ${options.maxBars} klines, got ${klines.length}`)
  }
  for (let i = 0; i < klines.length; i++) {
    const bar = klines[i]!
    assertCondition(Number.isFinite(bar.openTime) && bar.openTime > 0, `kline[${i}].openTime invalid`)
    assertCondition(Number.isFinite(bar.closeTime) && bar.closeTime >= bar.openTime, `kline[${i}].closeTime < openTime`)
    assertCondition(Number.isFinite(bar.open) && Number.isFinite(bar.high) && Number.isFinite(bar.low) && Number.isFinite(bar.close), `kline[${i}] OHLC non-finite`)
    assertCondition(bar.low <= Math.min(bar.open, bar.close) && Math.max(bar.open, bar.close) <= bar.high, `kline[${i}] violates low <= open/close <= high`)
    assertCondition(Number.isFinite(bar.volume) && bar.volume >= 0, `kline[${i}].volume invalid`)
    if (i > 0) {
      assertCondition(bar.openTime > klines[i - 1]!.openTime, `kline[${i}].openTime is not strictly ascending`)
    }
  }
}

/** Verify descending bids, ascending asks, and finite positive prices/amounts on an Orderbook. */
export function assertOrderbookContract(book: Orderbook, expectedSymbol?: string): void {
  if (expectedSymbol !== undefined) {
    assertCondition(book.symbol === expectedSymbol, `expected orderbook.symbol=${expectedSymbol}, got ${book.symbol}`)
  }
  assertCondition(Number.isFinite(book.timestamp) && book.timestamp > 0, 'orderbook.timestamp invalid')
  for (let i = 0; i < book.bids.length; i++) {
    const lvl = book.bids[i]!
    assertCondition(Number.isFinite(lvl.price) && lvl.price > 0 && Number.isFinite(lvl.amount) && lvl.amount >= 0, `bid[${i}] invalid`)
    if (i > 0) assertCondition(lvl.price <= book.bids[i - 1]!.price, `bids not sorted descending at index ${i}`)
  }
  for (let i = 0; i < book.asks.length; i++) {
    const lvl = book.asks[i]!
    assertCondition(Number.isFinite(lvl.price) && lvl.price > 0 && Number.isFinite(lvl.amount) && lvl.amount >= 0, `ask[${i}] invalid`)
    if (i > 0) assertCondition(lvl.price >= book.asks[i - 1]!.price, `asks not sorted ascending at index ${i}`)
  }
}

/** Verify dry-run order receipts always echo `dryRun: true` and positive quantity. */
export function assertDryRunOrderContract(
  order: Order,
  expected: { readonly symbol?: string; readonly side?: Order['side']; readonly type?: Order['type'] } = {},
): void {
  assertCondition(order.dryRun === true, 'dry-run order receipt must set dryRun=true')
  assertCondition(typeof order.id === 'string' && order.id.trim() !== '', 'order.id must be non-empty')
  assertCondition(Number.isFinite(order.quantity) && order.quantity > 0, 'order.quantity must be positive')
  if (expected.symbol !== undefined) assertCondition(order.symbol === expected.symbol, `expected symbol=${expected.symbol}, got ${order.symbol}`)
  if (expected.side !== undefined) assertCondition(order.side === expected.side, `expected side=${expected.side}, got ${order.side}`)
  if (expected.type !== undefined) assertCondition(order.type === expected.type, `expected type=${expected.type}, got ${order.type}`)
}

/** Verify an unauthorized live order call rejects with `TRADING_LIVE_TRADING_DISABLED`. */
export async function assertLiveOrderDisabledContract(attempt: () => Promise<unknown>): Promise<void> {
  let caught: unknown
  try {
    await attempt()
  } catch (error) {
    caught = error
  }
  assertCondition(caught !== undefined, 'expected unauthorized live order to throw TRADING_LIVE_TRADING_DISABLED')
  const code = (caught as { code?: unknown }).code
  assertCondition(code === 'TRADING_LIVE_TRADING_DISABLED', `expected TRADING_LIVE_TRADING_DISABLED, got ${String(code)}`)
}

/** Verify a connector dataplane `apply(ctx, config)` honors enabled flag, registry registration, and effect dispose. */
export function assertDataplaneRegistrationContract<TConfig extends { readonly enabled: boolean }>(
  applyFn: (ctx: Context, config: TConfig) => void,
  options: {
    readonly enabledConfig: TConfig
    readonly disabledConfig: TConfig
    readonly expectedMarket: string
    readonly expectedProvider: string
    readonly expectTrade?: boolean | undefined
  },
): void {
  const dataRegs: Array<{ market: string; provider: string; service: MarketDataService }> = []
  const tradeRegs: Array<{ market: string; provider: string; service: TradeService }> = []
  const disposers: Array<() => void> = []
  let unregisteredCount = 0

  const makeCtx = (): Context => {
    const services: Record<string, unknown> = {
      tradingMarketDataRegistry: {
        register(market: string, provider: string, service: MarketDataService) {
          dataRegs.push({ market, provider, service })
          return () => { unregisteredCount += 1 }
        },
      },
      tradingTradeRegistry: {
        register(market: string, provider: string, service: TradeService) {
          tradeRegs.push({ market, provider, service })
          return () => { unregisteredCount += 1 }
        },
      },
    }
    const stub = {
      get: (key: string) => services[key],
      isolate: () => stub,
      effect: (fn: () => (() => void) | void) => {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
    }
    return stub as unknown as Context
  }

  applyFn(makeCtx(), options.disabledConfig)
  assertCondition(dataRegs.length === 0 && tradeRegs.length === 0, 'disabled dataplane must not register services')

  applyFn(makeCtx(), options.enabledConfig)
  assertCondition(dataRegs.length === 1, `expected 1 market data registration, got ${dataRegs.length}`)
  assertCondition(dataRegs[0]!.market === options.expectedMarket, `expected market=${options.expectedMarket}, got ${dataRegs[0]!.market}`)
  assertCondition(dataRegs[0]!.provider === options.expectedProvider, `expected provider=${options.expectedProvider}, got ${dataRegs[0]!.provider}`)
  if (options.expectTrade === true) {
    assertCondition(tradeRegs.length === 1, `expected 1 trade registration, got ${tradeRegs.length}`)
  }

  for (const d of disposers) d()
  const expectedDisposes = 1 + (options.expectTrade === true ? 1 : 0)
  assertCondition(unregisteredCount === expectedDisposes, `expected ${expectedDisposes} disposals, got ${unregisteredCount}`)
}
