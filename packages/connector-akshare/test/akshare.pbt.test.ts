/**
 * Property-based tests for @dshtrading/connector-akshare.
 * Covers: BUG-032, BUG-042, BUG-287, BUG-292.
 */
import type { Interval } from '@dshtrading/api'
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import {
  AkshareRestClient,
  SUPPORTED_KLINES_INTERVALS,
  TradingServiceError,
  toEastmoneySecid,
} from '../src/rest.js'

const SUPPORTED_INTERVAL_SET = new Set<string>(SUPPORTED_KLINES_INTERVALS)

describe('connector-akshare PBT invariants (BUG-032, BUG-042, BUG-287, BUG-292)', () => {
  it('operator: toEastmoneySecid deterministically maps 6-digit SH and SZ symbols (BUG-032)', () => {
    // Given arbitrary 6-digit CN stock codes across SH (6*) and SZ (0*/3*)
    const codeArb = gen.record({
      prefix: gen.constantFrom('6', '0', '3'),
      tail: gen.int(0, 99999),
      withSuffix: gen.bool(),
    })

    // When normalizing via toEastmoneySecid
    assertProperty(
      codeArb,
      ({ prefix, tail, withSuffix }) => {
        const code = prefix + String(tail).padStart(5, '0')
        const market = prefix === '6' ? 'SH' : 'SZ'
        const input = withSuffix ? `${code}.${market}` : code
        const out = toEastmoneySecid(input)
        // Then secid uses 1. for SH and 0. for SZ and canonical is <code.market>
        expect(out.secid).toBe(`${market === 'SH' ? '1' : '0'}.${code}`)
        expect(out.canonical).toBe(`${code}.${market}`)
      },
      { seed: 0x032a032, runs: 100, label: 'BUG-032-akshare-secid-mapping' },
    )
  })

  it('operator: Akshare getTicker scales f2 price and f18 prevClose by 10^f1 across f1 in [0..6] and rejects missing rows (BUG-042, BUG-287)', async () => {
    // Given arbitrary ulist.np/get rows across precision f1 in [0..6]
    const rowArb = gen.record({
      f1: gen.int(0, 6),
      f2: gen.int(1, 500_000),
      f18: gen.int(1, 500_000),
      f5: gen.int(0, 5_000_000),
    })

    // When fetching ticker via AkshareRestClient.getTicker
    await assertAsyncProperty(
      rowArb,
      async ({ f1, f2, f18, f5 }) => {
        const scale = 10 ** f1
        const client = new AkshareRestClient({
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                data: {
                  total: 1,
                  diff: [{ f1, f2, f3: 50, f5, f12: '600519', f13: 1, f14: 'Moutai', f18, f124: 1791960743 }],
                },
              }),
              { status: 200 },
            ),
        })
        const ticker = await client.getTicker('600519.SH')

        // Then price and prevClose equal raw / 10^f1
        expect(ticker.price).toBeCloseTo(f2 / scale, 10)
        expect(ticker.prevClose).toBeCloseTo(f18 / scale, 10)
      },
      { seed: 0x287a042, runs: 80, label: 'BUG-042-BUG-287-akshare-f1-scaling' },
    )

    // And missing/empty diff payloads fail closed with TRADING_SYMBOL_NOT_FOUND
    await assertAsyncProperty(
      gen.constantFrom({ data: null }, { data: { diff: [] } }, {}),
      async (emptyBody) => {
        const client = new AkshareRestClient({
          fetchImpl: async () => new Response(JSON.stringify(emptyBody), { status: 200 }),
        })
        await expect(client.getTicker('600519.SH')).rejects.toMatchObject({ code: 'TRADING_SYMBOL_NOT_FOUND' })
      },
      { seed: 0x287a043, runs: 15, label: 'BUG-287-akshare-missing-row-not-found' },
    )
  })

  it('operator: Akshare getKlines fails closed with TRADING_UNSUPPORTED_INTERVAL for every unsupported interval with zero HTTP calls (BUG-292)', async () => {
    // Given arbitrary unsupported interval strings (including 1m, 3m, 2h, 4h, 6h, 8h, 12h, 3d, and random strings)
    const unsupportedArb = gen.oneOf(
      gen.constantFrom('1m', '3m', '2h', '4h', '6h', '8h', '12h', '3d', '', 'invalid'),
      gen.filter(gen.string({ minLength: 1, maxLength: 10 }), (s) => !SUPPORTED_INTERVAL_SET.has(s)),
    )

    // When calling getKlines with a strict zero-call fetch
    await assertAsyncProperty(
      unsupportedArb,
      async (interval) => {
        let fetchCalls = 0
        const client = new AkshareRestClient({
          fetchImpl: async () => {
            fetchCalls += 1
            throw new Error('fetch must not be called for unsupported intervals')
          },
        })
        let caught: unknown
        try {
          await client.getKlines('600519.SH', interval as Interval, 10)
        } catch (err) {
          caught = err
        }
        // Then client rejects locally with TRADING_UNSUPPORTED_INTERVAL and makes zero network requests
        expect(caught).toBeInstanceOf(TradingServiceError)
        expect((caught as TradingServiceError).code).toBe('TRADING_UNSUPPORTED_INTERVAL')
        expect(fetchCalls).toBe(0)
      },
      { seed: 0x292a292, runs: 80, label: 'BUG-292-akshare-unsupported-interval-fail-closed' },
    )
  })
})
