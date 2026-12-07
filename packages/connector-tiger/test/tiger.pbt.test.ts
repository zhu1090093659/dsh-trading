/**
 * Deterministic property-based regression tests for @dshtrading/connector-tiger.
 *
 * Covers:
 * - BUG-267 (Tiger side): dry-run / fail-closed order placement matches TradeService receipt schema
 * - BUG-288 (Tiger side): market-data fails closed on upstream/network/malformed errors with zero cross-source fallback
 */
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, gen } from '../../test-support/src/pbt.ts'
import {
  Config,
  TigerRestClient,
  TigerTradeService,
  TradingServiceError,
} from '../src/index.ts'

function makeMinimalContext(): Context {
  return {
    reflect: { provide: () => {} },
    get: () => undefined,
  } as unknown as Context
}

describe('connector-tiger property-based regressions', () => {
  it('operator keeps Tiger order placement dry-run or fail-closed matching TradeService receipt schema (BUG-267)', async () => {
    // Given: arbitrary order requests when liveTrading is disabled
    const orderGen = gen.record({
      symbol: gen.constantFrom('00700.HK', '09988.HK', 'AAPL', 'TSLA'),
      side: gen.constantFrom('buy' as const, 'sell' as const),
      type: gen.constantFrom('market' as const, 'limit' as const),
      quantity: gen.int(1, 1000),
      price: gen.float(1, 2000),
      dryRunArg: gen.constantFrom(true, undefined),
    })
    const cfg = (Config as unknown as (v: unknown) => Config)({ enabled: true, dryRun: true, liveTrading: false })

    // When / Then: dry-run returns a valid Order receipt without network calls; dryRun=false fails closed
    let verified = 0
    await assertAsyncProperty(
      orderGen,
      async (o) => {
        let fetchCalls = 0
        const fakeFetch: typeof fetch = async () => {
          fetchCalls += 1
          return new Response('{}', { status: 200 })
        }
        const service = new TigerTradeService(makeMinimalContext(), {
          baseUrl: 'https://tiger.test.invalid/gateway',
          fetchImpl: fakeFetch,
          config: cfg,
        })
        const receipt = await service.placeOrder({
          symbol: o.symbol,
          side: o.side,
          type: o.type,
          quantity: o.quantity,
          ...(o.type === 'limit' ? { price: o.price } : {}),
          ...(o.dryRunArg !== undefined ? { dryRun: o.dryRunArg } : {}),
        })
        expect(receipt.dryRun).toBe(true)
        expect(receipt.status).toBe('filled')
        expect(receipt.symbol).toBe(o.symbol)
        expect(receipt.side).toBe(o.side)
        expect(receipt.type).toBe(o.type)
        expect(receipt.quantity).toBe(o.quantity)
        expect(typeof receipt.id).toBe('string')
        expect(Number.isFinite(receipt.timestamp)).toBe(true)

        await expect(service.placeOrder({
          symbol: o.symbol,
          side: o.side,
          type: o.type,
          quantity: o.quantity,
          dryRun: false,
        })).rejects.toMatchObject({ code: 'TRADING_LIVE_TRADING_DISABLED' })

        await expect(service.getOrder(o.symbol, 'ord-1')).rejects.toMatchObject({ code: 'TRADING_NOT_IMPLEMENTED' })
        expect(fetchCalls).toBe(0)
        verified += 1
      },
      { seed: 0x0267a001, runs: 35 },
    )
    expect(verified).toBe(35)
  })

  it('operator fails closed in Tiger market data with zero Yahoo/Tencent cross-source fallback (BUG-288)', async () => {
    // Given: arbitrary symbols and upstream failure modes (network error, HTTP 4xx/5xx, non-JSON, empty/bad payload)
    const failureGen = gen.record({
      symbol: gen.constantFrom('00700.HK', '09988.HK', 'AAPL', 'NVDA'),
      mode: gen.constantFrom('network', 'http-error', 'invalid-json', 'empty-data', 'bad-price'),
      httpStatus: gen.constantFrom(400, 401, 403, 404, 429, 500, 502, 503),
    })

    // When / Then: getTicker and getKlines reject with TradingServiceError and hit ONLY the Tiger gateway once
    let verified = 0
    await assertAsyncProperty(
      failureGen,
      async (f) => {
        const urls: string[] = []
        const fakeFetch: typeof fetch = async (input) => {
          urls.push(String(input))
          if (f.mode === 'network') throw new Error('ECONNREFUSED')
          if (f.mode === 'http-error') return new Response('upstream err', { status: f.httpStatus })
          if (f.mode === 'invalid-json') return new Response('<html>bad gateway</html>', { status: 200 })
          if (f.mode === 'empty-data') return new Response(JSON.stringify({ code: 0, data: null }), { status: 200 })
          return new Response(JSON.stringify({ code: 0, data: [{ symbol: f.symbol, latestPrice: 0, volume: 0, timestamp: 1 }] }), { status: 200 })
        }
        const client = new TigerRestClient({ baseUrl: 'https://tiger.test.invalid/gateway', fetchImpl: fakeFetch })

        await expect(client.getTicker(f.symbol)).rejects.toBeInstanceOf(TradingServiceError)
        expect(urls).toHaveLength(1)
        expect(urls[0]).toBe('https://tiger.test.invalid/gateway')
        expect(urls.every((u) => !u.includes('yahoo') && !u.includes('gtimg') && !u.includes('qq.com'))).toBe(true)

        urls.length = 0
        await expect(client.getKlines(f.symbol, '1d', 10)).rejects.toBeInstanceOf(TradingServiceError)
        expect(urls).toHaveLength(1)
        expect(urls[0]).toBe('https://tiger.test.invalid/gateway')
        verified += 1
      },
      { seed: 0x0288a001, runs: 40 },
    )
    expect(verified).toBe(40)
  })
})
