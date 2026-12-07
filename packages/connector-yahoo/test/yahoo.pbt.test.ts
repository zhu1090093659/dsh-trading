/**
 * Deterministic property-based regression tests for @dshtrading/connector-yahoo.
 *
 * Covers:
 * - BUG-041: Yahoo getTicker requests interval=1d&range=1d and anchors prevClose === meta.chartPreviousClose
 */
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, gen } from '../../test-support/src/pbt.ts'
import { YahooRestClient } from '../src/rest.ts'

describe('connector-yahoo property-based regressions', () => {
  it('operator requests interval=1d&range=1d and anchors ticker.prevClose to meta.chartPreviousClose (BUG-041)', async () => {
    // Given: arbitrary US ticker symbols and Yahoo chart payloads whose earlier bar closes differ from chartPreviousClose
    const caseGen = gen.record({
      symbol: gen.constantFrom('AAPL', 'MSFT', 'NVDA', 'TSLA', 'GOOG', 'AMZN', 'META', 'BRK-B'),
      regularMarketPrice: gen.float(1, 5000),
      chartPreviousClose: gen.float(1, 5000),
      staleBarClose: gen.float(1, 5000),
      volume: gen.int(100, 100_000_000),
      marketTimeSec: gen.int(1_700_000_000, 1_800_000_000),
    })

    // When / Then: getTicker requests interval=1d&range=1d and preserves meta.chartPreviousClose without substituting earlier bars
    let verified = 0
    await assertAsyncProperty(
      caseGen,
      async (c) => {
        const urls: string[] = []
        const staleClose = c.staleBarClose === c.chartPreviousClose ? c.staleBarClose + 17.25 : c.staleBarClose
        const fakeFetch: typeof fetch = async (input) => {
          urls.push(String(input))
          return new Response(
            JSON.stringify({
              chart: {
                result: [{
                  meta: {
                    symbol: c.symbol,
                    regularMarketPrice: c.regularMarketPrice,
                    chartPreviousClose: c.chartPreviousClose,
                    regularMarketVolume: c.volume,
                    regularMarketTime: c.marketTimeSec,
                  },
                  timestamp: [c.marketTimeSec - 86_400 * 4, c.marketTimeSec],
                  indicators: {
                    quote: [{
                      open: [staleClose, c.regularMarketPrice],
                      high: [staleClose + 1, c.regularMarketPrice + 1],
                      low: [staleClose - 1, c.regularMarketPrice - 1],
                      close: [staleClose, c.regularMarketPrice],
                      volume: [c.volume, c.volume],
                    }],
                  },
                }],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        const client = new YahooRestClient({ baseUrl: 'https://yahoo.test.invalid', fetchImpl: fakeFetch })
        const ticker = await client.getTicker(c.symbol)

        expect(urls).toHaveLength(1)
        const reqUrl = new URL(urls[0]!)
        expect(reqUrl.searchParams.get('interval')).toBe('1d')
        expect(reqUrl.searchParams.get('range')).toBe('1d')
        expect(ticker.price).toBe(c.regularMarketPrice)
        expect(ticker.prevClose).toBe(c.chartPreviousClose)
        expect(ticker.prevClose).not.toBe(staleClose)
        verified += 1
      },
      { seed: 0x0041a001, runs: 50 },
    )
    expect(verified).toBe(50)
  })
})
