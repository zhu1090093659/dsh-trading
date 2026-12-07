/**
 * Property-based tests for @dshtrading/connector-tencent.
 * Covers: BUG-027, BUG-113, BUG-276, BUG-321.
 */
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import { routeAllows } from '../src/index.js'
import { TencentRestClient, TradingServiceError, normalizeCnSymbol } from '../src/rest.js'

function pad6(prefix: string, n: number): string {
  return prefix + String(n).padStart(6 - prefix.length, '0')
}

describe('connector-tencent PBT invariants (BUG-027, BUG-113, BUG-276, BUG-321)', () => {
  it('operator: Tencent kline parser extracts identical valid OHLCV bars under qfq and non-qfq payload keys (BUG-027)', async () => {
    // Given arbitrary valid OHLCV bars served under either qfqday/day, qfqweek/week, or qfqmonth/month
    const pairArb = gen.record({
      interval: gen.constantFrom('1d' as const, '1w' as const, '1M' as const),
      low: gen.float(1, 500),
      openOffset: gen.float(0, 20),
      closeOffset: gen.float(0, 20),
      highExtra: gen.float(0, 20),
      volume: gen.float(1, 1_000_000),
    })

    // When parsing identical bar tuples from qfq* vs plain* keys on HK market
    await assertAsyncProperty(
      pairArb,
      async ({ interval, low, openOffset, closeOffset, highExtra, volume }) => {
        const open = low + openOffset
        const close = low + closeOffset
        const high = Math.max(open, close) + highExtra
        const row = [
          '2026-10-14',
          open.toFixed(3),
          close.toFixed(3),
          high.toFixed(3),
          low.toFixed(3),
          volume.toFixed(0),
        ]
        const keyBase = interval === '1d' ? 'day' : interval === '1w' ? 'week' : 'month'
        const makeClient = (key: string) =>
          new TencentRestClient('hk', {
            fetchImpl: async () =>
              new Response(
                JSON.stringify({ code: 0, data: { hk03690: { [key]: [row] } } }),
                { status: 200 },
              ),
          })

        const qfqBars = await makeClient(`qfq${keyBase}`).getKlines('03690.HK', interval, 5)
        const plainBars = await makeClient(keyBase).getKlines('03690.HK', interval, 5)

        // Then both payloads produce identical valid OHLCV bars with low <= min(o,c) <= max(o,c) <= high
        expect(qfqBars).toEqual(plainBars)
        expect(plainBars).toHaveLength(1)
        const bar = plainBars[0]!
        expect(Number.isFinite(bar.open) && Number.isFinite(bar.close)).toBe(true)
        expect(bar.low).toBeLessThanOrEqual(Math.min(bar.open, bar.close))
        expect(Math.max(bar.open, bar.close)).toBeLessThanOrEqual(bar.high)
      },
      { seed: 0x027a027, runs: 60, label: 'BUG-027-tencent-qfq-plain-kline-parity' },
    )
  })

  it('operator: normalizeCnSymbol normalizes valid SH/SZ 6-digit codes deterministically and rejects invalid inputs fail-closed (BUG-113)', () => {
    // Given arbitrary valid SH/SZ 6-digit codes in bare, prefixed, and canonical suffixed forms
    const validArb = gen.record({
      prefix: gen.constantFrom('6', '5', '9', '0', '3'),
      tail: gen.int(1000, 99999),
      form: gen.constantFrom('bare', 'prefix-lower', 'prefix-upper', 'suffix-upper'),
    })

    // When normalizing valid CN symbols
    assertProperty(
      validArb,
      ({ prefix, tail, form }) => {
        const code = pad6(prefix, tail)
        const expectedMarket = prefix === '6' || prefix === '5' || prefix === '9' ? 'sh' : 'sz'
        const input =
          form === 'bare'
            ? code
            : form === 'prefix-lower'
              ? `${expectedMarket}${code}`
              : form === 'prefix-upper'
                ? `${expectedMarket.toUpperCase()}${code}`
                : `${code}.${expectedMarket.toUpperCase()}`
        const result = normalizeCnSymbol(input)
        // Then output is canonical lowercase <sh|sz><6-digits> and idempotent
        expect(result).toBe(`${expectedMarket}${code}`)
        expect(normalizeCnSymbol(result)).toBe(result)
      },
      { seed: 0x113a001, runs: 100, label: 'BUG-113-tencent-valid-cn-symbols' },
    )

    // And invalid / empty / malformed / non-SH-SZ strings fail closed with TRADING_UNSUPPORTED_SYMBOL
    const invalidArb = gen.oneOf(
      gen.constantFrom('', ' ', '12345', '1234567', 'AAPL', '00700.HK', 'bj832566', '832566.BJ', 'sz12345'),
      gen.filter(gen.string({ minLength: 0, maxLength: 12 }), (s) => !/^(?:sh|sz)?\d{6}(?:\.(?:sh|sz))?$/i.test(s.trim())),
    )
    assertProperty(
      invalidArb,
      (bad) => {
        let caught: unknown
        try {
          normalizeCnSymbol(bad)
        } catch (err) {
          caught = err
        }
        expect(caught).toBeInstanceOf(TradingServiceError)
        expect((caught as TradingServiceError).code).toBe('TRADING_UNSUPPORTED_SYMBOL')
      },
      { seed: 0x113a002, runs: 80, label: 'BUG-113-tencent-invalid-cn-reject' },
    )
  })

  it('operator: connector-tencent route gate yields whenever router selects another provider and allows when active is tencent (BUG-276)', () => {
    // Given arbitrary router provider selections across CN and HK markets
    const providerArb = gen.constantFrom('tencent', 'eastmoney', 'akshare', 'hithink', 'futu', 'tushare', 'qmt', undefined)
    const marketArb = gen.constantFrom('cn' as const, 'hk' as const)

    // When evaluating routeAllows against a mounted tradingMarketRouter
    assertProperty(
      gen.tuple(marketArb, providerArb),
      ([market, activeProvider]) => {
        const fakeCtx = {
          get(key: string) {
            if (key === 'tradingMarketRouter') {
              return { activeProvider: (m: string) => (m === market ? activeProvider : undefined) }
            }
            return undefined
          },
        } as unknown as Context
        // Then routeAllows returns true iff activeProvider === 'tencent'
        expect(routeAllows(fakeCtx, market)).toBe(activeProvider === 'tencent')
      },
      { seed: 0x276a276, runs: 60, label: 'BUG-276-tencent-route-mutex-gate' },
    )
  })

  it('operator: Tencent kline host fallback tries web.ifzq only on retryable network/5xx faults and never mixes hosts on explicit klineBaseUrl (BUG-321)', async () => {
    // Given retryable faults (network error / HTTP 5xx) vs non-retryable 4xx faults
    const faultArb = gen.constantFrom('network', '500', '502', '503', '400', '404', '429')
    const okBody = JSON.stringify({
      code: 0,
      data: { sh600519: { qfqday: [['2026-10-14', '1500', '1510', '1520', '1490', '1000']] } },
    })

    // When requesting daily klines with default host chain vs explicit klineBaseUrl
    await assertAsyncProperty(
      faultArb,
      async (fault) => {
        const defaultUrls: string[] = []
        const defaultClient = new TencentRestClient('cn', {
          fetchImpl: async (input) => {
            const url = String(input)
            defaultUrls.push(url)
            if (defaultUrls.length === 1) {
              if (fault === 'network') throw new Error('ECONNRESET')
              return new Response('err', { status: Number(fault), statusText: 'Err' })
            }
            return new Response(okBody, { status: 200 })
          },
        })

        const retryable = fault === 'network' || Number(fault) >= 500
        if (retryable) {
          const bars = await defaultClient.getKlines('600519.SH', '1d', 5)
          // Then default chain falls back from ifzq to web.ifzq (2 hosts) and succeeds
          expect(bars).toHaveLength(1)
          expect(defaultUrls).toHaveLength(2)
          expect(defaultUrls[0]).toContain('https://ifzq.gtimg.cn/')
          expect(defaultUrls[1]).toContain('https://web.ifzq.gtimg.cn/')
        } else {
          await expect(defaultClient.getKlines('600519.SH', '1d', 5)).rejects.toBeInstanceOf(TradingServiceError)
          expect(defaultUrls).toHaveLength(1)
        }

        // And explicit klineBaseUrl uses chain length 1 without falling back to default hosts
        const customUrls: string[] = []
        const customClient = new TencentRestClient('cn', {
          klineBaseUrl: 'https://custom.kline.local',
          fetchImpl: async (input) => {
            customUrls.push(String(input))
            if (fault === 'network') throw new Error('ECONNRESET')
            return new Response('err', { status: Number(fault), statusText: 'Err' })
          },
        })
        await expect(customClient.getKlines('600519.SH', '1d', 5)).rejects.toBeInstanceOf(TradingServiceError)
        expect(customUrls).toHaveLength(1)
        expect(customUrls[0]).toContain('https://custom.kline.local')
      },
      { seed: 0x321a321, runs: 35, label: 'BUG-321-tencent-kline-host-fallback' },
    )
  })
})
