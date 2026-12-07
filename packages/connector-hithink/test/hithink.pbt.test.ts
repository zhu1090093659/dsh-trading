/**
 * Property-based tests for @dshtrading/connector-hithink.
 * Covers: BUG-081 (HiThink BSE .BJ mapping), BUG-155, BUG-162.
 */
import { Context as CordisContext } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import { apply as dataplaneApply } from '../src/dataplane.js'
import { HiThinkFuturesMarketDataService, isUnpricedCffexWeighted } from '../src/futures.js'
import { Config, TRADING_CN_MARKET_DATA_KEY } from '../src/index.js'
import { TradingServiceError, normalizeThsCode } from '../src/rest.js'

describe('connector-hithink PBT invariants (BUG-081, BUG-155, BUG-162)', () => {
  it('operator: normalizeThsCode deterministically maps BSE 920/4/8 6-digit codes to .BJ and is idempotent (BUG-081)', () => {
    // Given arbitrary 6-digit CN stock codes across BSE (920/430/83/87/88), SH (6/900), and SZ (0/3)
    const bseArb = gen.record({
      prefix: gen.constantFrom('920', '430', '83', '87', '88', '4', '8'),
      tail: gen.int(0, 99999),
    })

    // When normalizing bare 6-digit BSE codes
    assertProperty(
      bseArb,
      ({ prefix, tail }) => {
        const code = (prefix + String(tail).padStart(6, '0')).slice(0, 6)
        const normalized = normalizeThsCode(code)
        // Then every BSE code maps to <6-digits>.BJ and re-normalizing is idempotent
        expect(normalized).toBe(`${code}.BJ`)
        expect(normalizeThsCode(normalized)).toBe(normalized)
        expect(normalizeThsCode(`bj${code}`)).toBe(normalized)
      },
      { seed: 0x081b081, runs: 100, label: 'BUG-081-hithink-bse-bj-mapping' },
    )
  })

  it('operator: HiThink dataplane lazily resolves mutated settings-center apiKey after apply without reload (BUG-155)', async () => {
    // Given a sequence of post-apply router credential updates
    const keysArb = gen.array(
      gen.map(gen.int(1000, 999999), (n) => `hithink-key-${n}`),
      { minLength: 2, maxLength: 6 },
    )

    // When applying dataplane once and rotating router credentials between getTicker requests
    await assertAsyncProperty(
      keysArb,
      async (keys) => {
        let activeKey: string | undefined = keys[0]
        const capturedHeaders: Array<string | undefined> = []
        const registered: Array<{ service: { getTicker(s: string): Promise<unknown> } }> = []

        const rootCtx = new CordisContext()
        const routerStub = {
          activeProvider: () => 'hithink',
          getCredential: (provider: string) =>
            provider === 'hithink' && activeKey !== undefined ? { apiKey: activeKey } : undefined,
        }
        const registryStub = {
          register: (_market: string, _provider: string, service: { getTicker(s: string): Promise<unknown> }) => {
            registered.push({ service })
            return () => {}
          },
        }
        const ctxProxy = {
          get: (key: string) => {
            if (key === 'tradingMarketRouter') return routerStub
            if (key === 'tradingMarketDataRegistry') return registryStub
            return undefined
          },
          isolate: (key: string) => rootCtx.isolate(key),
          effect: (fn: () => () => void) => { fn() },
        }

        const cfg = (Config as unknown as (v: unknown) => Config)({ enabled: true, apiKeyRef: 'HITHINK_PBT_UNUSED_ENV' })
        dataplaneApply(ctxProxy as never, cfg)
        expect(registered).toHaveLength(1)

        // Inject deterministic fetch onto the created service's internal rest client via prototype-safe fetch override
        const service = registered[0]!.service as unknown as {
          client: { fetchImpl: typeof fetch }
          getTicker(s: string): Promise<unknown>
        }
        service.client.fetchImpl = async (_input, init) => {
          const hdrs = (init?.headers ?? {}) as Record<string, string>
          capturedHeaders.push(hdrs['X-api-key'])
          return new Response(
            JSON.stringify({ code: 0, message: 'success', data: { timestamp: 1700000000000, item: [{ last_price: 100 }] } }),
            { status: 200 },
          )
        }

        for (const nextKey of keys) {
          activeKey = nextKey
          await service.getTicker('600519.SH')
        }

        // Then each request sends the latest rotated key from settings center
        expect(capturedHeaders).toEqual(keys)
      },
      { seed: 0x155b155, runs: 25, label: 'BUG-155-hithink-lazy-credential-resolution' },
    )
    expect(TRADING_CN_MARKET_DATA_KEY).toBe('tradingCnMarketData')
  })

  it('operator: HiThink futures getTicker fails closed on empty daily+intraday payloads and filters unpriced CFFEX 8888 contracts (BUG-162)', async () => {
    // Given arbitrary futures symbols (including CFFEX 8888 weighted codes) with empty upstream responses
    const cffexPrefixArb = gen.constantFrom('IF', 'IH', 'IC', 'IM', 'T', 'TF', 'TS', 'TL')

    // When checking isUnpricedCffexWeighted and invoking HiThinkFuturesMarketDataService.getTicker on empty data
    await assertAsyncProperty(
      cffexPrefixArb,
      async (prefix) => {
        const weighted = `${prefix}8888.CFE`
        const mainContract = `${prefix}ZL.CFE`
        const shfWeighted = `${prefix}8888.SHF`
        expect(isUnpricedCffexWeighted(weighted)).toBe(true)
        expect(isUnpricedCffexWeighted(mainContract)).toBe(false)
        expect(isUnpricedCffexWeighted(shfWeighted)).toBe(false)

        const service = new HiThinkFuturesMarketDataService(new CordisContext() as never, {
          apiKey: 'test-key',
          fetchImpl: async (input) => {
            const url = String(input)
            if (url.includes('/api/futures/prices/daily')) {
              return new Response(JSON.stringify({ code: 0, message: 'success', data: { item: [] } }), { status: 200 })
            }
            return new Response(JSON.stringify({ code: 5003, message: 'no data', data: null }), { status: 200 })
          },
        })

        let caught: unknown
        try {
          await service.getTicker(weighted)
        } catch (err) {
          caught = err
        }
        // Then getTicker throws TRADING_UNSUPPORTED_SYMBOL rather than fabricating price=0
        expect(caught).toBeInstanceOf(TradingServiceError)
        expect((caught as TradingServiceError).code).toBe('TRADING_UNSUPPORTED_SYMBOL')
      },
      { seed: 0x162b162, runs: 32, label: 'BUG-162-hithink-futures-no-fake-zero-price' },
    )
  })
})
