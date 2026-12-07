/**
 * Deterministic property-based regression tests for @dshtrading/connector-template.
 *
 * Covers:
 * - BUG-267 (template side): dry-run / fail-closed order placement matches TradeService receipt schema
 */
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, gen } from '../../test-support/src/pbt.ts'
import {
  Config,
  ExchangeRestClient,
  __EXCHANGE__TradeService,
  evaluateOrderGate,
} from '../src/index.ts'

function makeMinimalContext(): Context {
  return {
    reflect: { provide: () => {} },
    get: () => undefined,
  } as unknown as Context
}

describe('connector-template property-based regressions', () => {
  it('operator keeps template order placement dry-run or fail-closed matching TradeService receipt schema (BUG-267)', async () => {
    // Given: arbitrary order requests against template TradeService with liveTrading disabled
    const orderGen = gen.record({
      symbol: gen.constantFrom('BTC-USDT', 'ETH-USDT', 'AAPL', '00700.HK'),
      side: gen.constantFrom('buy' as const, 'sell' as const),
      type: gen.constantFrom('market' as const, 'limit' as const),
      quantity: gen.float(0.01, 500),
      price: gen.float(1, 100_000),
      dryRunArg: gen.constantFrom(true, undefined),
    })
    const cfg = (Config as unknown as (v: unknown) => Config)({ enabled: true, dryRun: true, liveTrading: false })

    // When / Then: dry-run produces valid Order receipts without network traffic; live requests fail closed
    let verified = 0
    await assertAsyncProperty(
      orderGen,
      async (o) => {
        let fetchCalls = 0
        const fakeFetch: typeof fetch = async () => {
          fetchCalls += 1
          return new Response('{}', { status: 200 })
        }
        const client = new ExchangeRestClient({ baseUrl: 'https://template.test.invalid', fetchImpl: fakeFetch })
        const service = new __EXCHANGE__TradeService(makeMinimalContext(), {
          client,
          config: cfg,
          getCredentials: async () => ({ key: 'k', secret: 's', passphrase: 'p' }),
        })

        expect(evaluateOrderGate(cfg, { symbol: o.symbol, side: o.side, type: o.type, quantity: o.quantity, dryRun: true })).toEqual({
          action: 'simulate',
        })
        expect(evaluateOrderGate(cfg, { symbol: o.symbol, side: o.side, type: o.type, quantity: o.quantity, dryRun: false }).action).toBe('reject')

        const receipt = await service.placeOrder({
          symbol: o.symbol,
          side: o.side,
          type: o.type,
          quantity: o.quantity,
          ...(o.type === 'limit' ? { price: o.price } : {}),
          ...(o.dryRunArg !== undefined ? { dryRun: o.dryRunArg } : {}),
        })
        expect(receipt.dryRun).toBe(true)
        expect(receipt.status).toBe('filled')
        expect(receipt.symbol).toBe(o.symbol)
        expect(receipt.side).toBe(o.side)
        expect(receipt.type).toBe(o.type)
        expect(receipt.quantity).toBe(o.quantity)

        await expect(service.placeOrder({
          symbol: o.symbol,
          side: o.side,
          type: o.type,
          quantity: o.quantity,
          dryRun: false,
        })).rejects.toMatchObject({ code: 'TRADING_LIVE_TRADING_DISABLED' })

        expect(fetchCalls).toBe(0)
        verified += 1
      },
      { seed: 0x0267b001, runs: 35 },
    )
    expect(verified).toBe(35)
  })
})
