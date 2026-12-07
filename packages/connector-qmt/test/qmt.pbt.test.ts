/**
 * Property-based tests for @dshtrading/connector-qmt.
 * Covers: BUG-287, BUG-289.
 */
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, gen } from '../../test-support/src/pbt.ts'
import { QmtRestClient, TradingServiceError } from '../src/rest.js'

describe('connector-qmt PBT invariants (BUG-287, BUG-289)', () => {
  it('operator: QMT Eastmoney fallback scales f2 by 10^f1 accurately across f1 in [0..6] when gateway fails (BUG-287)', async () => {
    // Given arbitrary Eastmoney ulist.np/get rows with f1 in 0..6 and positive f2 while QMT gateway is unavailable
    const rowArb = gen.record({
      f1: gen.int(0, 6),
      f2: gen.int(1, 500_000),
      f5: gen.int(0, 5_000_000),
      symbol: gen.constantFrom('600519.SH', '000001.SZ', '300750.SZ', '159869.SZ'),
    })

    // When calling QmtRestClient.getTicker with a failing local gateway and valid Eastmoney fallback
    await assertAsyncProperty(
      rowArb,
      async ({ f1, f2, f5, symbol }) => {
        const scale = 10 ** f1
        let fallbackUrl = ''
        const client = new QmtRestClient({
          gatewayUrl: 'http://127.0.0.1:5800',
          fetchImpl: async (input) => {
            const url = String(input)
            if (url.startsWith('http://127.0.0.1:5800')) {
              return new Response(JSON.stringify({ code: 500, message: 'gateway offline' }), { status: 200 })
            }
            fallbackUrl = url
            return new Response(
              JSON.stringify({ data: { diff: [{ f1, f2, f5, f124: 1791960743 }] } }),
              { status: 200 },
            )
          },
        })

        const ticker = await client.getTicker(symbol)

        // Then fallback uses ulist.np/get and scales f2 accurately by 10^f1
        expect(fallbackUrl).toContain('/api/qt/ulist.np/get')
        expect(ticker.price).toBeCloseTo(f2 / scale, 10)
        expect(ticker.price).toBeGreaterThan(0)
        expect(ticker.symbol).toBe(symbol)
      },
      { seed: 0x287c287, runs: 80, label: 'BUG-287-qmt-eastmoney-fallback-f1-scaling' },
    )
  })

  it('operator: QMT getTicker never emits price <= 0 or NaN on gateway business/non-positive errors paired with invalid fallback (BUG-289)', async () => {
    // Given arbitrary non-positive/NaN/error QMT gateway responses paired with invalid Eastmoney fallback rows
    const badGatewayArb = gen.constantFrom(
      { kind: 'biz', body: { code: -1, message: 'no quote' } },
      { kind: 'biz', body: { code: 0, data: { lastPrice: 0, volume: 100 } } },
      { kind: 'biz', body: { code: 0, data: { lastPrice: -5.2, volume: 100 } } },
      { kind: 'biz', body: { code: 0, data: { lastPrice: Number.NaN, volume: 100 } } },
      { kind: 'biz', body: { code: 0, data: undefined } },
      { kind: 'network', body: null },
    )
    const badFallbackArb = gen.constantFrom(
      { data: null },
      { data: { diff: [] } },
      { data: { diff: [{ f1: 2, f2: 0 }] } },
      { data: { diff: [{ f1: 2, f2: -100 }] } },
      { data: { diff: [{ f1: 2, f2: '-' }] } },
      'NOT_JSON_BODY',
    )

    // When calling QmtRestClient.getTicker across all bad gateway x bad fallback combinations
    await assertAsyncProperty(
      gen.tuple(badGatewayArb, badFallbackArb),
      async ([gw, fb]) => {
        const client = new QmtRestClient({
          gatewayUrl: 'http://127.0.0.1:5800',
          fetchImpl: async (input) => {
            const url = String(input)
            if (url.startsWith('http://127.0.0.1:5800')) {
              if (gw.kind === 'network') throw new Error('ECONNREFUSED')
              return new Response(JSON.stringify(gw.body), { status: 200 })
            }
            if (typeof fb === 'string') return new Response(fb, { status: 200 })
            return new Response(JSON.stringify(fb), { status: 200 })
          },
        })

        let caught: unknown
        try {
          const ticker = await client.getTicker('600519.SH')
          // Should never resolve with non-positive or NaN price
          expect(Number.isFinite(ticker.price) && ticker.price > 0).toBe(true)
        } catch (err) {
          caught = err
        }

        // Then every invalid pair fails closed with TradingServiceError
        expect(caught).toBeInstanceOf(TradingServiceError)
      },
      { seed: 0x289c289, runs: 60, label: 'BUG-289-qmt-never-emits-non-positive-price' },
    )
  })
})
