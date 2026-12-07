import type { Context } from '@deepseek-ai/cordis'
import type { MarketDataService, TradeService } from '@dshtrading/api'
import { describe, expect, it } from 'vitest'
import {
  assertDataplaneRegistrationContract,
  assertDryRunOrderContract,
  assertKlinesContract,
  assertLiveOrderDisabledContract,
  assertOrderbookContract,
  assertTickerContract,
  createJsonFetchFake,
} from '../src/connector-contract-suite.ts'

describe('test-support connector contract suite', () => {
  it('operator records requests and matches string, regex, predicate, error, and fallback routes in createJsonFetchFake', async () => {
    // Given a JSON fetch fake with string, regex, function, and error routes
    const { fetchImpl, calls } = createJsonFetchFake([
      { match: '/ticker', body: { price: 123 }, headers: { 'x-src': 'fake' } },
      { match: /\/klines/, body: '[]', status: 201 },
      { match: (url) => url.includes('/err'), error: new Error('network down') },
    ])

    // When issuing GET, POST with Headers/array/object headers, error route, and unmatched route
    const r1 = await fetchImpl('https://ex.test/ticker', { headers: new Headers({ 'X-Test': '1' }) })
    const r2 = await fetchImpl(new URL('https://ex.test/klines'), { method: 'POST', headers: [['X-A', '2']], body: '{"x":1}' })
    const r3 = await fetchImpl(new Request('https://ex.test/unknown'), { headers: { 'X-B': '3' } })
    await expect(fetchImpl('https://ex.test/err')).rejects.toThrow('network down')

    // Then responses and recorded call log match every route deterministically
    expect(r1.status).toBe(200)
    expect(await r1.json()).toEqual({ price: 123 })
    expect(r2.status).toBe(201)
    expect(r3.status).toBe(404)
    expect(calls.length).toBe(4)
    expect(calls[0]?.headers['x-test']).toBe('1')
    expect(calls[1]?.body).toBe('{"x":1}')
  })

  it('operator verifies ticker, klines, orderbook, dry-run order, live-disabled, and dataplane contracts', async () => {
    // Given valid and invalid market-data, order, and dataplane fixtures
    const validTicker = { symbol: 'AAPL', price: 185, timestamp: 1000 }
    const validKlines = [
      { openTime: 1000, open: 10, high: 12, low: 9, close: 11, volume: 100, closeTime: 1999 },
      { openTime: 2000, open: 11, high: 13, low: 10, close: 12, volume: 200, closeTime: 2999 },
    ]
    const validBook = {
      symbol: 'AAPL',
      bids: [{ price: 100, amount: 5 }, { price: 99, amount: 10 }],
      asks: [{ price: 101, amount: 4 }, { price: 102, amount: 8 }],
      timestamp: 1000,
    }
    const validDryOrder = {
      id: 'sim-1',
      symbol: 'AAPL',
      side: 'buy' as const,
      type: 'market' as const,
      status: 'filled' as const,
      quantity: 2,
      dryRun: true,
      timestamp: 1000,
    }

    const fakeData: MarketDataService = {
      getTicker: async () => validTicker,
      getKlines: async () => validKlines,
      subscribeTicker: () => ({ dispose() {} }),
    }
    const fakeTrade: TradeService = {
      placeOrder: async () => validDryOrder,
      cancelOrder: async () => {},
      getOrder: async () => validDryOrder,
      getPositions: async () => [],
    }

    const applyDataplane = (ctx: Context, cfg: { enabled: boolean }): void => {
      if (!cfg.enabled) return
      const duck = ctx as unknown as {
        get(k: string): { register(m: string, p: string, s: unknown): () => void }
        isolate(k: string): Context
        effect(fn: () => () => void): void
      }
      duck.isolate('tradingUsMarketData')
      duck.effect(() => duck.get('tradingMarketDataRegistry').register('us', 'demo', fakeData))
      duck.effect(() => duck.get('tradingTradeRegistry').register('us', 'demo', fakeTrade))
    }

    // When asserting valid contracts
    assertTickerContract(validTicker, 'AAPL')
    assertKlinesContract(validKlines, { minBars: 1, maxBars: 5 })
    assertOrderbookContract(validBook, 'AAPL')
    assertDryRunOrderContract(validDryOrder, { symbol: 'AAPL', side: 'buy', type: 'market' })
    await assertLiveOrderDisabledContract(async () => {
      const err = new Error('disabled') as Error & { code: string }
      err.code = 'TRADING_LIVE_TRADING_DISABLED'
      throw err
    })
    assertDataplaneRegistrationContract(applyDataplane, {
      enabledConfig: { enabled: true },
      disabledConfig: { enabled: false },
      expectedMarket: 'us',
      expectedProvider: 'demo',
      expectTrade: true,
    })

    // Then contract violations fail loudly
    expect(() => assertTickerContract({ ...validTicker, price: 0 })).toThrow(/ticker\.price/)
    expect(() => assertKlinesContract([validKlines[1]!, validKlines[0]!])).toThrow(/ascending/)
    expect(() => assertOrderbookContract({ ...validBook, bids: [validBook.bids[1]!, validBook.bids[0]!] })).toThrow(/descending/)
    expect(() => assertOrderbookContract({ ...validBook, asks: [validBook.asks[1]!, validBook.asks[0]!] })).toThrow(/ascending/)
    expect(() => assertDryRunOrderContract({ ...validDryOrder, dryRun: false })).toThrow(/dryRun=true/)
    await expect(assertLiveOrderDisabledContract(async () => 'allowed')).rejects.toThrow(/TRADING_LIVE_TRADING_DISABLED/)
  })
})
