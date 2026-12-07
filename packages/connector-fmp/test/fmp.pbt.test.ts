/**
 * Deterministic property-based regression tests for @dshtrading/connector-fmp.
 *
 * Covers:
 * - BUG-294 (FMP side): unsupported kline interval rejects with TRADING_UNSUPPORTED_INTERVAL and zero HTTP calls
 * - BUG-296 (FMP side): createApiKeyProvider prefers settings over env dynamically and fails closed when absent
 * - BUG-330 (FMP side): TradeService cancelOrder(id, symbol?) and fail-closed getOrder contract
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Interval } from '@dshtrading/api'
import { afterEach, describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import {
  Config,
  FmpRestClient,
  FmpTradeService,
  INTERVAL_VOCABULARY,
  createApiKeyProvider,
} from '../src/index.ts'

const TOKEN_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'
const TEST_ENV_KEY = 'DSH_PBT_FMP_API_KEY'
const UNSUPPORTED_API_INTERVALS = ['3m', '2h', '6h', '8h', '12h', '3d', '1w', '1M'] as const

function makeMinimalContext(): Context {
  return {
    reflect: { provide: () => {} },
    get: () => undefined,
  } as unknown as Context
}

afterEach(() => {
  delete process.env[TEST_ENV_KEY]
})

describe('connector-fmp property-based regressions', () => {
  it('operator rejects unsupported FMP kline intervals immediately with TRADING_UNSUPPORTED_INTERVAL (BUG-294)', async () => {
    // Given: arbitrary intervals outside FMP INTERVAL_VOCABULARY
    const badIntervalGen = gen.oneOf(
      gen.constantFrom(...UNSUPPORTED_API_INTERVALS),
      gen.filter(
        gen.string({ minLength: 1, maxLength: 8, alphabet: '0123456789mhdwMX' }),
        (s) => !(INTERVAL_VOCABULARY as readonly string[]).includes(s),
      ),
    )

    // When / Then: FmpRestClient.getKlines rejects with TRADING_UNSUPPORTED_INTERVAL and zero fetch calls
    let verified = 0
    await assertAsyncProperty(
      badIntervalGen,
      async (badInterval) => {
        let fetchCalls = 0
        const fakeFetch: typeof fetch = async () => {
          fetchCalls += 1
          return new Response('[]', { status: 200 })
        }
        const client = new FmpRestClient({ baseUrl: 'https://fmp.test.invalid', apiKey: 'k', fetchImpl: fakeFetch })
        await expect(client.getKlines('AAPL', badInterval as Interval, 10)).rejects.toMatchObject({
          code: 'TRADING_UNSUPPORTED_INTERVAL',
        })
        expect(fetchCalls).toBe(0)
        verified += 1
      },
      { seed: 0x0294f001, runs: 40 },
    )
    expect(verified).toBe(40)
  })

  it('operator resolves FMP API key lazily with settings priority over env fallback (BUG-296)', () => {
    // Given: mutable settings-center credentials and env var combinations
    const credGen = gen.record({
      routerKey: gen.option(gen.string({ minLength: 4, maxLength: 20, alphabet: TOKEN_CHARS })),
      envKey: gen.option(gen.string({ minLength: 4, maxLength: 20, alphabet: TOKEN_CHARS })),
    })
    const cfg = (Config as unknown as (v: unknown) => Config)({ enabled: true, apiKeyRef: TEST_ENV_KEY })

    // When / Then: createApiKeyProvider observes mutations dynamically (settings > env > undefined)
    let verified = 0
    assertProperty(
      credGen,
      ({ routerKey, envKey }) => {
        let liveSetting: string | undefined = routerKey
        const ctx = {
          get: (key: string) => (key === 'tradingMarketRouter'
            ? { getCredential: (p: string) => (p === 'fmp' && liveSetting !== undefined ? { apiKey: liveSetting } : undefined) }
            : undefined),
        } as unknown as Context
        if (envKey !== undefined) process.env[TEST_ENV_KEY] = envKey
        else delete process.env[TEST_ENV_KEY]

        const provider = createApiKeyProvider(ctx, cfg)
        expect(provider()).toBe(routerKey ?? envKey)

        liveSetting = undefined
        expect(provider()).toBe(envKey)

        delete process.env[TEST_ENV_KEY]
        expect(provider()).toBeUndefined()
        verified += 1
      },
      { seed: 0x0296f001, runs: 40 },
    )
    expect(verified).toBe(40)
  })

  it('operator enforces TradeService cancelOrder(id, symbol?) and fail-closed getOrder on FMP (BUG-330)', async () => {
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
        const service = new FmpTradeService(makeMinimalContext(), { config: cfg, apiKey: 'k' })
        await expect(service.cancelOrder(orderId, symbol)).rejects.toMatchObject({ code: 'TRADING_LIVE_TRADING_DISABLED' })
        await expect(service.getOrder(symbol ?? 'AAPL', orderId)).rejects.toMatchObject({ code: 'TRADING_NOT_IMPLEMENTED' })
        verified += 1
      },
      { seed: 0x0330f001, runs: 30 },
    )
    expect(verified).toBe(30)
  })
})
