/**
 * Deterministic property-based regression tests for @dshtrading/connector-finnhub.
 *
 * Covers:
 * - BUG-296 (Finnhub side): createApiKeyProvider prefers settings over env dynamically and fails closed when absent
 * - BUG-330 (Finnhub side): TradeService cancelOrder(id, symbol?) and fail-closed getOrder contract
 */
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import {
  Config,
  FinnhubTradeService,
  createApiKeyProvider,
} from '../src/index.ts'

const TOKEN_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'
const TEST_ENV_KEY = 'DSH_PBT_FINNHUB_API_KEY'

function makeMinimalContext(): Context {
  return {
    reflect: { provide: () => {} },
    get: () => undefined,
  } as unknown as Context
}

afterEach(() => {
  delete process.env[TEST_ENV_KEY]
})

describe('connector-finnhub property-based regressions', () => {
  it('operator resolves Finnhub API key lazily with settings priority over env fallback (BUG-296)', () => {
    // Given: mutable settings-center credentials and env var combinations
    const credGen = gen.record({
      routerKey: gen.option(gen.string({ minLength: 4, maxLength: 20, alphabet: TOKEN_CHARS })),
      envKey: gen.option(gen.string({ minLength: 4, maxLength: 20, alphabet: TOKEN_CHARS })),
    })
    const cfg = (Config as unknown as (v: unknown) => Config)({ enabled: true, apiKeyRef: TEST_ENV_KEY })

    // When / Then: createApiKeyProvider prefers router setting over env dynamically and returns undefined when cleared
    let verified = 0
    assertProperty(
      credGen,
      ({ routerKey, envKey }) => {
        let liveSetting: string | undefined = routerKey
        const ctx = {
          get: (key: string) => (key === 'tradingMarketRouter'
            ? { getCredential: (p: string) => (p === 'finnhub' && liveSetting !== undefined ? { apiKey: liveSetting } : undefined) }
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
      { seed: 0x0296e001, runs: 40 },
    )
    expect(verified).toBe(40)
  })

  it('operator enforces TradeService cancelOrder(id, symbol?) and fail-closed getOrder on Finnhub (BUG-330)', async () => {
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
        const service = new FinnhubTradeService(makeMinimalContext(), { config: cfg, apiKey: 'k' })
        await expect(service.cancelOrder(orderId, symbol)).rejects.toMatchObject({ code: 'TRADING_LIVE_TRADING_DISABLED' })
        await expect(service.getOrder(symbol ?? 'AAPL', orderId)).rejects.toMatchObject({ code: 'TRADING_NOT_IMPLEMENTED' })
        verified += 1
      },
      { seed: 0x0330e001, runs: 30 },
    )
    expect(verified).toBe(30)
  })
})
