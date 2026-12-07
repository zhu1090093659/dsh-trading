/**
 * Property-based tests for @dshtrading/connector-tushare.
 * Covers: BUG-297 (Tushare account-read fail-closed + lazy dataplane credential resolution).
 */
import { Context as CordisContext } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, gen } from '../../test-support/src/pbt.ts'
import { apply as dataplaneApply } from '../src/dataplane.js'
import { Config, TushareTradeService, createTokenProvider } from '../src/index.js'
import { TradingServiceError } from '../src/rest.js'

describe('connector-tushare PBT invariants (BUG-297)', () => {
  it('operator: Tushare unimplemented account-read methods always fail closed with TRADING_NOT_IMPLEMENTED (BUG-297)', async () => {
    // Given arbitrary symbols and order IDs against TushareTradeService
    let fetchCalls = 0
    const strictFetch: typeof fetch = async () => {
      fetchCalls += 1
      throw new Error('fetch must not be called for unimplemented account reads')
    }
    const cfg = (Config as unknown as (v: unknown) => Config)({ enabled: true })
    const trade = new TushareTradeService(new CordisContext() as never, { fetchImpl: strictFetch, config: cfg })

    // When invoking getOrder and getPositions and checking optional balance/orders methods remain absent
    expect((trade as unknown as Record<string, unknown>).getBalances).toBeUndefined()
    expect((trade as unknown as Record<string, unknown>).listOpenOrders).toBeUndefined()
    await assertAsyncProperty(
      gen.tuple(gen.constantFrom('600519.SH', '000001.SZ', '300750.SZ'), gen.string({ minLength: 1, maxLength: 20 })),
      async ([symbol, orderId]) => {
        const calls = [
          () => trade.getOrder(symbol, orderId),
          () => trade.getPositions(),
        ]
        // Then every call rejects with TRADING_NOT_IMPLEMENTED and performs zero HTTP requests
        for (const fn of calls) {
          let err: unknown
          try {
            await fn()
          } catch (e) {
            err = e
          }
          expect(err).toBeInstanceOf(TradingServiceError)
          expect((err as TradingServiceError).code).toBe('TRADING_NOT_IMPLEMENTED')
        }
        expect(fetchCalls).toBe(0)
      },
      { seed: 0x297a001, runs: 40, label: 'BUG-297-tushare-account-reads-fail-closed' },
    )
  })

  it('operator: Tushare dataplane lazily reflects updated settings-center token after apply without reload (BUG-297)', async () => {
    // Given arbitrary sequences of token rotations in tradingMarketRouter after dataplane apply()
    const tokensArb = gen.array(
      gen.map(gen.int(10000, 999999), (n) => `ts-token-${n}`),
      { minLength: 2, maxLength: 6 },
    )

    // When applying Tushare dataplane once and rotating router token between requests
    await assertAsyncProperty(
      tokensArb,
      async (tokens) => {
        let currentToken: string | undefined = tokens[0]
        const sentTokens: string[] = []
        const registeredServices: Array<{ client: { fetchImpl: typeof fetch }; getTicker(s: string): Promise<unknown> }> = []

        const rootCtx = new CordisContext()
        const ctxProxy = {
          get: (key: string) => {
            if (key === 'tradingMarketRouter') {
              return {
                activeProvider: () => 'tushare',
                getCredential: (provider: string) =>
                  provider === 'tushare' && currentToken !== undefined ? { token: currentToken } : undefined,
              }
            }
            if (key === 'tradingMarketDataRegistry') {
              return {
                register: (_m: string, _p: string, svc: unknown) => {
                  registeredServices.push(svc as { client: { fetchImpl: typeof fetch }; getTicker(s: string): Promise<unknown> })
                  return () => {}
                },
              }
            }
            return undefined
          },
          isolate: (key: string) => rootCtx.isolate(key),
          effect: (fn: () => () => void) => { fn() },
        }

        const cfg = (Config as unknown as (v: unknown) => Config)({ enabled: true, tokenRef: 'TUSHARE_PBT_UNUSED_ENV' })
        dataplaneApply(ctxProxy as never, cfg)
        expect(registeredServices).toHaveLength(1)

        const provider = createTokenProvider(ctxProxy as never, 'TUSHARE_PBT_UNUSED_ENV')
        const svc = registeredServices[0]!
        svc.client.fetchImpl = async (_input, init) => {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { token?: string }
          sentTokens.push(parsed.token ?? '')
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                fields: ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'vol'],
                items: [['600519.SH', '20261014', 1500, 1520, 1490, 1510, 1000]],
              },
            }),
            { status: 200 },
          )
        }

        for (const tok of tokens) {
          currentToken = tok
          expect(provider()).toBe(tok)
          await svc.getTicker('600519.SH')
        }

        // Then every request carries the latest lazily resolved settings token
        expect(sentTokens).toEqual(tokens)
      },
      { seed: 0x297a002, runs: 25, label: 'BUG-297-tushare-dataplane-lazy-token' },
    )
  })
})
