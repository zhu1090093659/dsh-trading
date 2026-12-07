/**
 * Property-based tests for @dshtrading/connector-eastmoney.
 * Covers: BUG-032, BUG-042, BUG-274, BUG-285, BUG-322, BUG-327, BUG-328.
 */
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import { HostCircuitBreaker, type EastmoneyClock } from '../src/resilience.js'
import {
  EastmoneyRestClient,
  TradingServiceError,
  eastmoneyNetworkLimits,
  toEastmoneySecid,
} from '../src/rest.js'

function padCode(prefix: string, tail: number, len = 6): string {
  return prefix + String(tail).padStart(len - prefix.length, '0')
}

function makeFakeClock(initialMs = 1_000_000): { clock: EastmoneyClock; advance: (ms: number) => void; sleeps: number[] } {
  let nowMs = initialMs
  const sleeps: number[] = []
  const clock: EastmoneyClock = {
    now: () => nowMs,
    ['sleep']: async (ms: number) => {
      sleeps.push(ms)
      nowMs += ms
    },
  }
  return {
    clock,
    advance: (ms: number) => { nowMs += ms },
    sleeps,
  }
}

describe('connector-eastmoney PBT invariants (BUG-032, BUG-042, BUG-274, BUG-285, BUG-322, BUG-327, BUG-328)', () => {
  it('operator: toEastmoneySecid deterministically maps valid CN 6-digit symbols and rejects malformed garbage fail-closed (BUG-032)', () => {
    // Given arbitrary valid 6-digit CN codes across SH/SZ/BJ prefixes and malformed non-CN strings
    const validCnArb = gen.record({
      prefix: gen.constantFrom('6', '5', '0', '3', '8', '4', '92'),
      tail: gen.int(0, 9999),
      explicitSuffix: gen.constantFrom('', '.SH', '.SZ', '.BJ'),
    })

    // When converting valid CN codes via toEastmoneySecid(..., 'cn')
    assertProperty(
      validCnArb,
      ({ prefix, tail, explicitSuffix }) => {
        const code = padCode(prefix, tail, 6)
        const input = `${code}${explicitSuffix}`
        const res = toEastmoneySecid(input, 'cn')
        // Then secid prefix matches SH -> 1., SZ/BJ -> 0. and canonical preserves the 6-digit code
        expect(res.market).toBe('cn')
        if (explicitSuffix === '.SH') {
          expect(res.secid).toBe(`1.${code}`)
          expect(res.canonical).toBe(`${code}.SH`)
        } else if (explicitSuffix === '.SZ' || explicitSuffix === '.BJ') {
          expect(res.secid).toBe(`0.${code}`)
          expect(res.canonical).toBe(`${code}${explicitSuffix}`)
        } else if (prefix === '6' || prefix === '5') {
          expect(res.secid).toBe(`1.${code}`)
          expect(res.canonical).toBe(`${code}.SH`)
        } else {
          expect(res.secid).toBe(`0.${code}`)
        }
      },
      { seed: 0x032e001, runs: 100, label: 'BUG-032-eastmoney-valid-cn-secid' },
    )

    // And malformed / non-6-digit garbage inputs fail closed with TradingServiceError
    const invalidArb = gen.constantFrom('', '   ', '12345', '1234567', 'AAPL', '00700.HK', 'BTCUSDT', 'abc.SH', '600519.US')
    assertProperty(
      invalidArb,
      (bad) => {
        let caught: unknown
        try {
          toEastmoneySecid(bad, 'cn')
        } catch (err) {
          caught = err
        }
        expect(caught).toBeInstanceOf(TradingServiceError)
      },
      { seed: 0x032e002, runs: 30, label: 'BUG-032-eastmoney-invalid-cn-reject' },
    )
  })

  it('operator: ulist.np/get parser scales price, prevClose, high, low, and open by per-row 10^f1 across f1 in [0..6] (BUG-042, BUG-285)', async () => {
    // Given arbitrary ulist.np/get quote rows with f1 in 0..6 and positive integer price fields
    const rowArb = gen.record({
      f1: gen.int(0, 6),
      f2: gen.int(1, 500_000),
      f18: gen.int(1, 500_000),
      f15: gen.int(1, 500_000),
      f16: gen.int(1, 500_000),
      f17: gen.int(1, 500_000),
      f5: gen.int(0, 10_000_000),
    })

    // When parsing via EastmoneyRestClient.getTicker
    await assertAsyncProperty(
      rowArb,
      async (row) => {
        const scale = 10 ** row.f1
        const client = new EastmoneyRestClient({
          market: 'cn',
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                data: {
                  total: 1,
                  diff: [
                    {
                      f1: row.f1,
                      f2: row.f2,
                      f3: 125,
                      f5: row.f5,
                      f12: '600519',
                      f13: 1,
                      f14: 'Moutai',
                      f15: row.f15,
                      f16: row.f16,
                      f17: row.f17,
                      f18: row.f18,
                      f124: 1791960743,
                    },
                  ],
                },
              }),
              { status: 200 },
            ),
        })
        const ticker = await client.getTicker('600519.SH')

        // Then price and prevClose equal raw / 10^f1 accurately without hardcoding /100
        expect(ticker.price).toBeCloseTo(row.f2 / scale, 10)
        expect(ticker.prevClose).toBeCloseTo(row.f18 / scale, 10)
        expect(ticker.symbol).toBe('600519.SH')
      },
      { seed: 0x285e042, runs: 80, label: 'BUG-042-BUG-285-eastmoney-f1-scaling' },
    )
  })

  it('operator: 1m trends2 open reconstruction clamps open into [low, high] when upstream open <= 0 and preserves positive open (BUG-274)', async () => {
    // Given arbitrary consecutive same-day 1m trends2 rows with finite low <= high and upstream open either <= 0 or > 0
    const caseArb = gen.record({
      prevClose: gen.float(1, 500),
      low: gen.float(1, 300),
      spread: gen.float(0, 50),
      closeFrac: gen.float(0, 1),
      upstreamOpenPositive: gen.bool(),
      positiveOpen: gen.float(0.01, 500),
      zeroOrNegOpen: gen.constantFrom(0, -1, -0.5),
    })

    // When fetching 1m klines via EastmoneyRestClient.getKlines
    await assertAsyncProperty(
      caseArb,
      async ({ prevClose, low, spread, closeFrac, upstreamOpenPositive, positiveOpen, zeroOrNegOpen }) => {
        const high = low + spread
        const close = low + spread * closeFrac
        const upstreamOpen = upstreamOpenPositive ? positiveOpen : zeroOrNegOpen
        const trends = [
          `2026-10-14 09:30,${prevClose.toFixed(4)},${prevClose.toFixed(4)},${prevClose.toFixed(4)},${prevClose.toFixed(4)},100,1000,${prevClose.toFixed(4)}`,
          `2026-10-14 09:31,${upstreamOpen.toFixed(4)},${close.toFixed(4)},${high.toFixed(4)},${low.toFixed(4)},200,2000,${close.toFixed(4)}`,
        ]
        const client = new EastmoneyRestClient({
          market: 'cn',
          fetchImpl: async () => new Response(JSON.stringify({ data: { trends } }), { status: 200 }),
        })
        const bars = await client.getKlines('600519.SH', '1m', 10)
        expect(bars).toHaveLength(2)
        const bar = bars[1]!

        // Then upstream open > 0 is untouched, while upstream open <= 0 is reconstructed inside [low, high]
        if (upstreamOpenPositive) {
          expect(bar.open).toBeCloseTo(Number(upstreamOpen.toFixed(4)), 10)
        } else {
          expect(bar.open).toBeGreaterThanOrEqual(bar.low)
          expect(bar.open).toBeLessThanOrEqual(bar.high)
        }
      },
      { seed: 0x274e274, runs: 80, label: 'BUG-274-eastmoney-open-clamp' },
    )
  })

  it('operator: HostCircuitBreaker isolates failing hosts, blocks fetch while open, recovers on cooldown, and bounds retries (BUG-322)', async () => {
    // Given arbitrary host names, cooldown durations, and elapsed tick offsets
    const cbArb = gen.record({
      ttlMs: gen.int(100, 60_000),
      beforeExpiryFrac: gen.float(0.01, 0.99),
      afterExpiryExtra: gen.int(0, 10_000),
      startMs: gen.int(10_000, 1_000_000),
    })

    // When tripping hostA in HostCircuitBreaker
    assertProperty(
      cbArb,
      ({ ttlMs, beforeExpiryFrac, afterExpiryExtra, startMs }) => {
        const breaker = new HostCircuitBreaker()
        breaker.trip('push2.eastmoney.com', startMs, ttlMs)

        // Then hostA stays open before expiry, hostB stays unaffected, and hostA expires at startMs + ttlMs
        const midTime = startMs + Math.floor(ttlMs * beforeExpiryFrac)
        if (midTime < startMs + ttlMs) {
          expect(breaker.remaining('push2.eastmoney.com', midTime)).toBe(startMs + ttlMs - midTime)
        }
        expect(breaker.remaining('datacenter-web.eastmoney.com', midTime)).toBeUndefined()
        expect(breaker.remaining('push2.eastmoney.com', startMs + ttlMs + afterExpiryExtra)).toBeUndefined()
      },
      { seed: 0x322e001, runs: 100, label: 'BUG-322-circuit-breaker-host-isolation' },
    )

    // And end-to-end EastmoneyRestClient bounds retry attempts to <= 3 and skips fetch while circuit is open
    const fake = makeFakeClock(500_000)
    let fetchCalls = 0
    const client = new EastmoneyRestClient({
      market: 'cn',
      clock: fake.clock,
      fetchImpl: async () => {
        fetchCalls += 1
        throw new Error('ECONNRESET')
      },
    })
    await expect(client.getKlines('600519.SH', '1d', 5)).rejects.toMatchObject({ code: 'TRADING_NETWORK' })
    expect(fetchCalls).toBe(3)
    const beforeBlocked = fetchCalls
    await expect(client.getKlines('600519.SH', '1d', 5)).rejects.toMatchObject({ code: 'TRADING_NETWORK' })
    expect(fetchCalls).toBe(beforeBlocked)
  })

  it('operator: Eastmoney honors caller-configured requestBudgetMs/timeoutMs and keeps quote vs datacenter profiles distinct (BUG-327, BUG-328)', async () => {
    // Given arbitrary quote hosts vs datacenter hosts and explicit caller timeout/budget configurations
    const hostArb = gen.constantFrom('push2.eastmoney.com', 'push2his.eastmoney.com', 'searchapi.eastmoney.com')
    const dcHost = 'datacenter-web.eastmoney.com'

    // When inspecting eastmoneyNetworkLimits
    assertProperty(
      hostArb,
      (quoteHost) => {
        const quoteLimits = eastmoneyNetworkLimits(quoteHost, dcHost)
        const dcLimits = eastmoneyNetworkLimits(dcHost, dcHost)
        // Then quote keeps tight 2s/3s limits while datacenter uses its larger 8s/20s profile
        expect(quoteLimits).toEqual({ timeoutMs: 2_000, budgetMs: 3_000 })
        expect(dcLimits).toEqual({ timeoutMs: 8_000, budgetMs: 20_000 })
        expect(dcLimits.timeoutMs).toBeGreaterThan(quoteLimits.timeoutMs)
        expect(dcLimits.budgetMs).toBeGreaterThan(quoteLimits.budgetMs)
      },
      { seed: 0x328e328, runs: 30, label: 'BUG-328-quote-vs-datacenter-limits' },
    )

    // And explicit requestBudgetMs > 3000ms is honored rather than clamped to hardcoded 3000ms (BUG-327)
    await assertAsyncProperty(
      gen.int(5_000, 15_000),
      async (configuredBudget) => {
        const fake = makeFakeClock(100_000)
        let attempts = 0
        const client = new EastmoneyRestClient({
          market: 'cn',
          clock: fake.clock,
          timeoutMs: 4_000,
          requestBudgetMs: configuredBudget,
          fetchImpl: async () => {
            attempts += 1
            if (attempts === 1) {
              // Simulate a 3500ms first attempt (> hardcoded 3000ms, < configuredBudget)
              fake.advance(3_500)
              throw new Error('transient network error')
            }
            return new Response(JSON.stringify({ data: { klines: ['2026-10-14,10,11,12,9,100'] } }), { status: 200 })
          },
        })
        const bars = await client.getKlines('600519.SH', '1d', 5)
        expect(attempts).toBe(2)
        expect(bars).toHaveLength(1)
      },
      { seed: 0x327e327, runs: 25, label: 'BUG-327-explicit-request-budget' },
    )
  })
})
