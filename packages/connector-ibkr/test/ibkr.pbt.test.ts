/**
 * Deterministic property-based regression tests for @dshtrading/connector-ibkr.
 *
 * Covers:
 * - BUG-288 (IBKR side): market-data fails closed on gateway/network/malformed errors with zero cross-source fallback
 * - BUG-330 (IBKR side): TradeService cancelOrder(id, symbol?) and fail-closed getOrder contract
 */
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, gen } from '../../test-support/src/pbt.ts'
import {
  Config,
  IbkrRestClient,
  IbkrTradeService,
  TradingServiceError,
} from '../src/index.ts'

const TOKEN_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'

function makeMinimalContext(): Context {
  return {
    reflect: { provide: () => {} },
    get: () => undefined,
  } as unknown as Context
}

describe('connector-ibkr property-based regressions', () => {
  it('operator fails closed in IBKR market data with zero Yahoo/Tencent cross-source fallback (BUG-288)', async () => {
    // Given: arbitrary US symbols and gateway failure modes
    const failureGen = gen.record({
      symbol: gen.constantFrom('AAPL', 'MSFT', 'NVDA', 'TSLA', 'SPY', 'QQQ'),
      mode: gen.constantFrom('network', 'http-error', 'invalid-json', 'empty-snapshot', 'bad-price'),
      httpStatus: gen.constantFrom(400, 401, 403, 404, 429, 500, 502, 503),
    })

    // When / Then: getTicker and getKlines throw TradingServiceError after a single gateway request with zero fallback
    let verified = 0
    await assertAsyncProperty(
      failureGen,
      async (f) => {
        const urls: string[] = []
        const fakeFetch: typeof fetch = async (input) => {
          urls.push(String(input))
          if (f.mode === 'network') throw new Error('ECONNREFUSED')
          if (f.mode === 'http-error') return new Response('gateway err', { status: f.httpStatus })
          if (f.mode === 'invalid-json') return new Response('<html>502</html>', { status: 200 })
          if (f.mode === 'empty-snapshot') return new Response(JSON.stringify([]), { status: 200 })
          return new Response(JSON.stringify([{ '31': '-1' }]), { status: 200 })
        }
        const client = new IbkrRestClient({ gatewayUrl: 'https://ibkr.test.invalid/v1/api', fetchImpl: fakeFetch })

        await expect(client.getTicker(f.symbol)).rejects.toBeInstanceOf(TradingServiceError)
        expect(urls).toHaveLength(1)
        expect(urls[0]?.startsWith('https://ibkr.test.invalid/v1/api/')).toBe(true)
        expect(urls.every((u) => !u.includes('yahoo') && !u.includes('gtimg'))).toBe(true)

        urls.length = 0
        await expect(client.getKlines(f.symbol, '1d', 10)).rejects.toBeInstanceOf(TradingServiceError)
        expect(urls).toHaveLength(1)
        expect(urls[0]?.startsWith('https://ibkr.test.invalid/v1/api/')).toBe(true)
        verified += 1
      },
      { seed: 0x0288b001, runs: 40 },
    )
    expect(verified).toBe(40)
  })

  it('operator enforces TradeService cancelOrder(id, symbol?) and fail-closed getOrder on IBKR (BUG-330)', async () => {
    // Given: arbitrary order IDs and optional US symbols
    const pairGen = gen.record({
      orderId: gen.string({ minLength: 3, maxLength: 20, alphabet: TOKEN_CHARS }),
      symbol: gen.option(gen.constantFrom('AAPL', 'MSFT', 'NVDA')),
    })
    const cfg = (Config as unknown as (v: unknown) => Config)({ enabled: true, dryRun: true, liveTrading: false })

    // When / Then: cancelOrder accepts (id, symbol?) under live gate and getOrder rejects with TRADING_NOT_IMPLEMENTED
    let verified = 0
    await assertAsyncProperty(
      pairGen,
      async ({ orderId, symbol }) => {
        let fetchCalls = 0
        const fakeFetch: typeof fetch = async () => {
          fetchCalls += 1
          return new Response('{}', { status: 200 })
        }
        const service = new IbkrTradeService(makeMinimalContext(), {
          gatewayUrl: 'https://ibkr.test.invalid/v1/api',
          accountId: 'U123456',
          fetchImpl: fakeFetch,
          config: cfg,
        })
        await expect(service.cancelOrder(orderId, symbol)).rejects.toMatchObject({ code: 'TRADING_LIVE_TRADING_DISABLED' })
        await expect(service.getOrder(symbol ?? 'AAPL', orderId)).rejects.toMatchObject({ code: 'TRADING_NOT_IMPLEMENTED' })
        expect(fetchCalls).toBe(0)
        verified += 1
      },
      { seed: 0x0330b001, runs: 30 },
    )
    expect(verified).toBe(30)
  })
})
