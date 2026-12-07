import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MarketDataService, Order, Ticker, TradeService } from '../src/index.ts'
import {
  ALL_INTERVALS,
  TradingServiceError,
  assertLiveCancelAllowed,
  assertSupportedInterval,
  buildDryRunOrder,
  createApiKeyProvider,
  createDataplaneApply,
  createHttpStatusError,
  createPollingTickerSubscription,
  evaluateOrderGate,
  executePlaceOrderTool,
  fetchJsonWithTimeout,
  fetchTextWithTimeout,
  httpStatusToTradingErrorCode,
  isRecord,
  isTradingServiceError,
  normalizePlaceOrderArgs,
  normalizeUsSymbol,
  parseIntervalMs,
  parseIntervalSeconds,
  resolveContextService,
  resolveCredentialEntries,
  resolveMarketDataRegistry,
  resolveMarketRouter,
  resolveTradeRegistry,
  routeAllows,
  toFiniteNumber,
  withConfigDefaults,
} from '../src/connector-kit.ts'

function fakeContext(services: Record<string, unknown> = {}): {
  ctx: Context
  effects: Array<() => void>
  isolatedKeys: string[]
} {
  const effects: Array<() => void> = []
  const isolatedKeys: string[] = []
  const base = {
    get(key: string) {
      return services[key]
    },
    isolate(key: string) {
      isolatedKeys.push(key)
      return base
    },
    effect(fn: () => (() => void) | void) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
    },
  }
  return { ctx: base as unknown as Context, effects, isolatedKeys }
}

function fakeMarketData(price = 100): MarketDataService {
  return {
    async getTicker(symbol) {
      return { symbol, price, timestamp: 1 }
    },
    async getKlines() {
      return []
    },
    subscribeTicker() {
      return { dispose() {} }
    },
  }
}

function fakeTradeService(): TradeService {
  return {
    async placeOrder(req) {
      return {
        id: 'live-1',
        symbol: req.symbol,
        side: req.side,
        type: req.type,
        status: 'new',
        quantity: req.quantity,
        ...(req.price !== undefined ? { price: req.price } : {}),
        dryRun: false,
        timestamp: 2,
      }
    },
    async cancelOrder() {},
    async getOrder(symbol, id) {
      return { id, symbol, side: 'buy', type: 'market', status: 'filled', quantity: 1, dryRun: true, timestamp: 2 }
    },
    async getPositions() {
      return []
    },
  }
}

describe('connector-kit error & HTTP helpers', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('operator maps HTTP statuses to stable TradingServiceError codes', () => {
    // Given common upstream status codes and error instances
    const cause = new Error('upstream boom')

    // When creating status errors and checking type guards
    const authErr = createHttpStatusError('Finnhub', 401, 'bad token', cause)
    const forbErr = createHttpStatusError('Finnhub', 403)
    const missingErr = createHttpStatusError('Finnhub', 404, '   ')
    const rateErr = createHttpStatusError('Finnhub', 429, 'slow down')
    const serverErr = createHttpStatusError('Finnhub', 503, 'maintenance')

    // Then error codes, names, causes, and guards match contract
    expect(httpStatusToTradingErrorCode(401)).toBe('TRADING_AUTH_FAILED')
    expect(httpStatusToTradingErrorCode(403)).toBe('TRADING_AUTH_FAILED')
    expect(httpStatusToTradingErrorCode(404)).toBe('TRADING_SYMBOL_NOT_FOUND')
    expect(httpStatusToTradingErrorCode(429)).toBe('TRADING_RATE_LIMITED')
    expect(httpStatusToTradingErrorCode(500)).toBe('TRADING_UPSTREAM_ERROR')
    expect(isTradingServiceError(authErr)).toBe(true)
    expect(isTradingServiceError(authErr, 'TRADING_AUTH_FAILED')).toBe(true)
    expect(isTradingServiceError(authErr, 'TRADING_NETWORK')).toBe(false)
    expect(isTradingServiceError(new Error('other'))).toBe(false)
    expect(authErr.cause).toBe(cause)
    expect(authErr.message).toContain('bad token')
    expect(forbErr.code).toBe('TRADING_AUTH_FAILED')
    expect(missingErr.code).toBe('TRADING_SYMBOL_NOT_FOUND')
    expect(missingErr.message).toBe('Finnhub request failed: HTTP 404')
    expect(rateErr.code).toBe('TRADING_RATE_LIMITED')
    expect(serverErr.code).toBe('TRADING_UPSTREAM_ERROR')
  })

  it('operator validates records, finite numbers, intervals, and US symbols strictly', () => {
    // Given valid and invalid primitive inputs
    expect(ALL_INTERVALS.length).toBe(15)

    // When invoking primitive parsers and validators
    expect(isRecord({ a: 1 })).toBe(true)
    expect(isRecord(null)).toBe(false)
    expect(isRecord([1])).toBe(false)
    expect(isRecord('x')).toBe(false)

    expect(toFiniteNumber(42)).toBe(42)
    expect(toFiniteNumber(' 12.5 ')).toBe(12.5)
    expect(toFiniteNumber('')).toBeUndefined()
    expect(toFiniteNumber('   ')).toBeUndefined()
    expect(toFiniteNumber(Number.NaN)).toBeUndefined()
    expect(toFiniteNumber(Number.POSITIVE_INFINITY)).toBeUndefined()
    expect(toFiniteNumber('not-a-num')).toBeUndefined()
    expect(toFiniteNumber(null)).toBeUndefined()

    expect(parseIntervalSeconds('1m')).toBe(60)
    expect(parseIntervalMs('1h')).toBe(3_600_000)
    expect(assertSupportedInterval('1d', ['1d', '1w'] as const, 'Yahoo')).toBe('1d')
    expect(normalizeUsSymbol(' aapl ')).toBe('AAPL')

    // Then invalid intervals or blank symbols throw typed TradingServiceError
    expect(() => parseIntervalSeconds('7m', 'Test')).toThrow(TradingServiceError)
    expect(() => assertSupportedInterval('8h', ['1h', '1d'] as const, 'OKX')).toThrow(/TRADING_UNSUPPORTED_INTERVAL|unsupported interval/)
    expect(() => normalizeUsSymbol('   ', 'US')).toThrow(TradingServiceError)
  })

  it('operator retries transient 5xx and network failures then parses JSON cleanly', async () => {
    // Given a fetch stub failing with 503 then network error then succeeding with JSON
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      if (calls === 1) return new Response('overload', { status: 503 })
      if (calls === 2) throw new Error('ECONNRESET')
      return new Response(JSON.stringify({ ok: true, price: 99 }), { status: 200 })
    }) as unknown as typeof fetch

    // When fetching JSON with retries enabled
    const data = await fetchJsonWithTimeout<{ ok: boolean; price: number }>('https://example.test/quote', {
      provider: 'Demo',
      fetchImpl,
      retries: 2,
      timeoutMs: 500,
    })

    // Then it retries twice and returns the parsed object
    expect(calls).toBe(3)
    expect(data).toEqual({ ok: true, price: 99 })
  })

  it('operator maps non-retryable HTTP errors, custom status mappers, invalid JSON, and timeouts', async () => {
    // Given fetch stubs for 400, custom mapper, malformed JSON, and abort timeout
    const badJsonFetch = (async () => new Response('{broken', { status: 200 })) as unknown as typeof fetch
    const notFoundFetch = (async () => new Response('missing', { status: 404 })) as unknown as typeof fetch
    const customRetryFetch = (async () => new Response('teapot', { status: 418 })) as unknown as typeof fetch
    const abortFetch = (async () => {
      const err = new Error('aborted')
      err.name = 'AbortError'
      throw err
    }) as unknown as typeof fetch

    // When calling fetchJsonWithTimeout and fetchTextWithTimeout across failure modes
    await expect(fetchJsonWithTimeout('https://example.test/bad', {
      provider: 'Demo',
      fetchImpl: badJsonFetch,
    })).rejects.toMatchObject({ code: 'TRADING_UPSTREAM_ERROR' })

    await expect(fetchTextWithTimeout('https://example.test/404', {
      provider: 'Demo',
      fetchImpl: notFoundFetch,
      retries: 2,
    })).rejects.toMatchObject({ code: 'TRADING_SYMBOL_NOT_FOUND' })

    let customCalls = 0
    await expect(fetchTextWithTimeout('https://example.test/custom', {
      provider: 'Demo',
      fetchImpl: (async (...args: Parameters<typeof fetch>) => {
        customCalls += 1
        return customRetryFetch(...args)
      }) as typeof fetch,
      retries: 1,
      retryStatuses: [418],
      mapStatusError: (status, body) => new TradingServiceError('TRADING_EXCHANGE_ERROR', `custom ${status} ${body}`),
    })).rejects.toMatchObject({ code: 'TRADING_EXCHANGE_ERROR' })

    await expect(fetchTextWithTimeout('https://example.test/abort', {
      provider: 'Demo',
      fetchImpl: abortFetch,
      timeoutMs: 50,
    })).rejects.toMatchObject({ code: 'TRADING_NETWORK' })

    const postText = await fetchTextWithTimeout('https://example.test/post', {
      provider: 'Demo',
      method: 'POST',
      headers: { 'x-demo': '1' },
      body: '{"ok":true}',
      timeoutMs: 0,
      fetchImpl: (async () => new Response('posted', { status: 200 })) as unknown as typeof fetch,
    })
    await expect(fetchTextWithTimeout('https://example.test/str-throw', {
      provider: 'Demo',
      timeoutMs: 0,
      fetchImpl: (async () => { throw 'raw-string-error' }) as unknown as typeof fetch,
    })).rejects.toMatchObject({ code: 'TRADING_NETWORK' })

    // Then custom retry statuses honored retry count and POST/non-Error paths behave cleanly
    expect(customCalls).toBe(2)
    expect(postText).toBe('posted')
  })

  it('operator polls tickers immediately and stops callbacks cleanly after dispose', async () => {
    // Given fake timers and a ticker fetcher that succeeds once, errors once, then succeeds again
    vi.useFakeTimers()
    const seen: Ticker[] = []
    const errors: unknown[] = []
    let count = 0
    const sub = createPollingTickerSubscription(
      async () => {
        count += 1
        if (count === 2) throw new Error('transient')
        return { symbol: 'AAPL', price: 100 + count, timestamp: count }
      },
      (ticker) => { seen.push(ticker) },
      { intervalMs: 2_000, onError: (err) => { errors.push(err) } },
    )

    // When flushing initial tick, advancing two intervals, and disposing twice
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(2_000)
    await vi.advanceTimersByTimeAsync(2_000)
    sub.dispose()
    sub.dispose()
    await vi.advanceTimersByTimeAsync(4_000)

    // Then initial and third ticks delivered, second tick error forwarded, and post-dispose ticks suppressed
    expect(seen.map((t) => t.price)).toEqual([101, 103])
    expect(errors.length).toBe(1)
  })
})

describe('connector-kit dataplane, order-gate, and credentials', () => {
  it('operator routes dataplane registration with registry, trade registry, and legacy fallback', () => {
    // Given a schema default filler and dataplane spec
    type DemoConfig = { enabled: boolean; tag: string }
    const schema = (v: unknown): DemoConfig => ({ enabled: true, tag: 'default', ...(v as Partial<DemoConfig> | undefined) })
    const registeredData: Array<{ market: string; provider: string }> = []
    const registeredTrade: Array<{ market: string; provider: string }> = []
    const directCalls: string[] = []
    let disposedCount = 0

    const apply = createDataplaneApply<DemoConfig>({
      market: 'us',
      provider: 'demo',
      marketDataKey: 'tradingUsMarketData',
      tradeKey: 'tradingUsTrade',
      configSchema: schema,
      checkRouterOnLegacyFallback: true,
      createMarketData: (_scope, cfg) => {
        directCalls.push(cfg.tag)
        return fakeMarketData()
      },
      createTrade: () => fakeTradeService(),
    })

    // When running with disabled config, registry-mounted context, and legacy fallback contexts
    const disabled = fakeContext()
    apply(disabled.ctx, { enabled: false, tag: 'off' })

    const withRegistries = fakeContext({
      tradingMarketDataRegistry: {
        register(market: string, provider: string) {
          registeredData.push({ market, provider })
          return () => { disposedCount += 1 }
        },
      },
      tradingTradeRegistry: {
        register(market: string, provider: string) {
          registeredTrade.push({ market, provider })
          return () => { disposedCount += 1 }
        },
      },
    })
    apply(withRegistries.ctx)
    for (const dispose of withRegistries.effects) dispose()

    const legacyBlocked = fakeContext({
      tradingMarketRouter: { activeProvider: () => 'other' },
    })
    apply(legacyBlocked.ctx, { enabled: true, tag: 'blocked' })

    const legacyAllowed = fakeContext({
      tradingMarketRouter: { activeProvider: () => 'demo' },
    })
    apply(legacyAllowed.ctx, { enabled: true, tag: 'fallback' })

    // Then helpers resolve services, enforce routeAllows, and execute both paths cleanly
    expect(withConfigDefaults<DemoConfig>(schema, undefined)).toEqual({ enabled: true, tag: 'default' })
    expect(resolveContextService(withRegistries.ctx, 'missing')).toBeUndefined()
    expect(resolveMarketDataRegistry(withRegistries.ctx)).toBeDefined()
    expect(resolveTradeRegistry(withRegistries.ctx)).toBeDefined()
    expect(resolveMarketRouter(legacyAllowed.ctx)).toBeDefined()
    expect(routeAllows(disabled.ctx, { enabled: false }, 'us', 'demo')).toBe(false)
    expect(routeAllows(disabled.ctx, { enabled: true }, 'us', 'demo')).toBe(true)
    expect(routeAllows(legacyBlocked.ctx, { enabled: true }, 'us', 'demo')).toBe(false)
    expect(routeAllows(legacyAllowed.ctx, { enabled: true }, 'us', 'demo')).toBe(true)
    expect(registeredData).toEqual([{ market: 'us', provider: 'demo' }])
    expect(registeredTrade).toEqual([{ market: 'us', provider: 'demo' }])
    expect(withRegistries.isolatedKeys).toEqual(['tradingUsMarketData', 'tradingUsTrade'])
    expect(disposedCount).toBe(2)
    expect(directCalls).toEqual(['default', 'fallback'])
  })

  it('operator validates order arguments, enforces 3-state order/cancel gates, and executes order tools fail-closed', async () => {
    // Given valid and invalid order arguments
    const normalized = normalizePlaceOrderArgs({
      symbol: ' aapl ',
      side: 'BUY',
      type: 'LIMIT',
      quantity: 5,
      price: 180.5,
      intentId: ' intent-1 ',
    })

    // When checking normalization, invalid branches, and gate decisions
    expect(normalized).toEqual({
      symbol: 'AAPL',
      side: 'buy',
      type: 'limit',
      quantity: 5,
      price: 180.5,
      dryRun: true,
      intentId: 'intent-1',
    })
    expect(() => normalizePlaceOrderArgs({ symbol: 'AAPL', side: 'hold', type: 'market', quantity: 1 })).toThrow(TradingServiceError)
    expect(() => normalizePlaceOrderArgs({ symbol: 'AAPL', side: 'buy', type: 'stop', quantity: 1 })).toThrow(TradingServiceError)
    expect(() => normalizePlaceOrderArgs({ symbol: 'AAPL', side: 'buy', type: 'market', quantity: 0 })).toThrow(TradingServiceError)
    expect(() => normalizePlaceOrderArgs({ symbol: 'AAPL', side: 'buy', type: 'limit', quantity: 1 })).toThrow(TradingServiceError)
    expect(() => normalizePlaceOrderArgs({ symbol: 'AAPL', side: 'buy', type: 'limit', quantity: 1, price: -2 })).toThrow(TradingServiceError)

    expect(evaluateOrderGate({ orderDryRun: undefined, configDryRun: false, isLiveAllowed: false, providerName: 'IBKR' })).toEqual({ mode: 'dry-run' })
    expect(evaluateOrderGate({ orderDryRun: false, configDryRun: true, isLiveAllowed: true, providerName: 'IBKR' })).toEqual({ mode: 'dry-run' })
    expect(evaluateOrderGate({ orderDryRun: false, configDryRun: false, isLiveAllowed: true, providerName: 'IBKR' })).toEqual({ mode: 'live' })
    expect(() => evaluateOrderGate({ orderDryRun: false, configDryRun: false, isLiveAllowed: false, providerName: 'IBKR' })).toThrow(TradingServiceError)

    expect(() => assertLiveCancelAllowed({ configDryRun: false, isLiveAllowed: false, providerName: 'IBKR' })).toThrow(TradingServiceError)
    expect(() => assertLiveCancelAllowed({ configDryRun: true, isLiveAllowed: true, providerName: 'IBKR' })).toThrow(TradingServiceError)
    expect(() => assertLiveCancelAllowed({ configDryRun: false, isLiveAllowed: true, providerName: 'IBKR' })).not.toThrow()

    const dry = buildDryRunOrder(
      { symbol: 'AAPL', side: 'buy', type: 'market', quantity: 2 },
      { idPrefix: 'sim-demo', refPrice: 150, now: 1234, randomSuffix: 'abc' },
    )
    expect(dry).toEqual({
      id: 'sim-demo-1234-abc',
      symbol: 'AAPL',
      side: 'buy',
      type: 'market',
      status: 'filled',
      price: 150,
      quantity: 2,
      dryRun: true,
      timestamp: 1234,
    })

    const submitted: Order[] = []
    const dryJson = await executePlaceOrderTool({
      args: { symbol: 'aapl', side: 'buy', type: 'market', quantity: 3 },
      providerSlug: 'ibkr',
      providerName: 'IBKR',
      isLiveAllowed: false,
      getRefPrice: async () => 199,
      submitLive: async () => { throw new Error('must not submit live on dryRun') },
      now: () => 5000,
    })
    const dryPriceFailJson = await executePlaceOrderTool({
      args: { symbol: 'aapl', side: 'buy', type: 'market', quantity: 3 },
      providerSlug: 'ibkr',
      providerName: 'IBKR',
      isLiveAllowed: false,
      getRefPrice: async () => { throw new Error('quote offline') },
      submitLive: async () => { throw new Error('must not submit live') },
      now: () => 5001,
    })
    const rejectedJson = await executePlaceOrderTool({
      args: { symbol: 'aapl', side: 'buy', type: 'market', quantity: 3, dryRun: false },
      providerSlug: 'ibkr',
      providerName: 'IBKR',
      isLiveAllowed: false,
      submitLive: async () => { throw new Error('must not submit live when disallowed') },
    })
    const liveJson = await executePlaceOrderTool({
      args: { symbol: 'AAPL', side: 'sell', type: 'limit', quantity: 2, price: 210, dryRun: false, intentId: 'id-9' },
      providerSlug: 'ibkr',
      providerName: 'IBKR',
      isLiveAllowed: true,
      submitLive: async (req) => {
        const order: Order = {
          id: 'venue-9',
          symbol: req.symbol,
          side: req.side,
          type: req.type,
          status: 'new',
          price: req.price,
          quantity: req.quantity,
          dryRun: false,
          timestamp: 9000,
        }
        submitted.push(order)
        return order
      },
    })

    // Then dry-run receipts, live rejections, and live submissions behave identically to connector contracts
    expect(JSON.parse(dryJson)).toMatchObject({ symbol: 'AAPL', price: 199, dryRun: true })
    expect(JSON.parse(dryPriceFailJson)).toMatchObject({ symbol: 'AAPL', dryRun: true })
    expect(JSON.parse(rejectedJson)).toMatchObject({ status: 'rejected', code: 'TRADING_LIVE_TRADING_DISABLED' })
    expect(JSON.parse(liveJson)).toMatchObject({ id: 'venue-9', dryRun: false })
    expect(submitted.length).toBe(1)
  })

  it('operator resolves API keys lazily and keeps credentials seam fail-closed', async () => {
    // Given router credentials, static fallback, env fallback, and a mounted credentials seam
    let routerKey: string | undefined = 'router-key'
    const ctxWithRouter = fakeContext({
      tradingMarketRouter: {
        activeProvider: () => 'finnhub',
        getCredential: () => (routerKey !== undefined ? { apiKey: routerKey } : undefined),
      },
    }).ctx

    // When resolving API keys lazily and resolving multi-field credentials
    const getKey = createApiKeyProvider(ctxWithRouter, { apiKey: 'cfg-key', apiKeyRef: 'FINNHUB_KEY' }, 'finnhub', { FINNHUB_KEY: 'env-key' })
    expect(getKey()).toBe('router-key')
    routerKey = undefined
    expect(getKey()).toBe('cfg-key')
    const envOnlyKey = createApiKeyProvider(fakeContext().ctx, { apiKeyRef: 'FINNHUB_KEY' }, 'finnhub', { FINNHUB_KEY: 'env-key' })
    expect(envOnlyKey()).toBe('env-key')
    const missingKey = createApiKeyProvider(fakeContext().ctx, { apiKeyRef: 'MISSING_KEY' }, 'finnhub', {})
    expect(missingKey()).toBeUndefined()

    // Mounted credentials seam MUST fail closed and NOT fall back to env
    const seamMissing = fakeContext({
      credentials: { async resolve() { return undefined } },
    }).ctx
    const seamResult = await resolveCredentialEntries(
      seamMissing,
      { key: 'API_KEY', secret: 'API_SECRET' },
      { providerName: 'Alpaca', envLabel: 'demo', env: { API_KEY: 'env-k', API_SECRET: 'env-s' } },
    )
    const seamPresent = fakeContext({
      credentials: { async resolve(ref: string) { return { value: `val-${ref}` } } },
    }).ctx
    const seamOk = await resolveCredentialEntries(
      seamPresent,
      { key: 'API_KEY', secret: 'API_SECRET' },
      { providerName: 'Alpaca', envLabel: 'demo' },
    )
    const seamThrowing = fakeContext({
      credentials: { async resolve() { throw new Error('vault locked') } },
    }).ctx
    const seamErr = await resolveCredentialEntries(
      seamThrowing,
      { key: 'API_KEY' },
      { providerName: 'Alpaca', envLabel: 'demo', env: { API_KEY: 'env-k' } },
    )
    const envFallback = await resolveCredentialEntries(
      fakeContext().ctx,
      { key: 'API_KEY', secret: 'API_SECRET' },
      { providerName: 'Alpaca', envLabel: 'demo', env: { API_KEY: 'ek', API_SECRET: 'es' } },
    )

    // Then seam is strictly fail-closed, env fallback works without seam, and bad ref names throw
    expect(seamResult).toBeUndefined()
    expect(seamErr).toBeUndefined()
    expect(seamOk).toEqual({ key: 'val-API_KEY', secret: 'val-API_SECRET' })
    expect(envFallback).toEqual({ key: 'ek', secret: 'es' })
    await expect(resolveCredentialEntries(
      fakeContext().ctx,
      { key: 'bad-ref!' },
      { providerName: 'Alpaca', envLabel: 'live' },
    )).rejects.toMatchObject({ code: 'TRADING_CREDENTIALS_MISSING' })
  })
})
