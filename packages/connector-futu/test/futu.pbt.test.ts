/**
 * Property-based tests for @dshtrading/connector-futu.
 * Covers: BUG-088 (Futu live order normalization), BUG-126, BUG-128, BUG-131, BUG-242, BUG-245, BUG-297 (Futu account reads).
 */
import { Context as CordisContext } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import { apply as dataplaneApply } from '../src/dataplane.js'
import { Config, FutuTradeService } from '../src/index.js'
import {
  FutuRestClient,
  TradingServiceError,
  normalizeHkSymbol,
  normalizeSymbol,
  normalizeUsSymbol,
  toFutuSecurity,
} from '../src/rest.js'

describe('connector-futu PBT invariants (BUG-088, BUG-126, BUG-128, BUG-131, BUG-242, BUG-245, BUG-297)', () => {
  it('operator: FutuRestClient.placeOrder normalizes side/type to lowercase contract casing and preserves dryRun:false on live receipts (BUG-088)', async () => {
    // Given arbitrary valid HK symbols, sides, order types, quantities, and venue order IDs
    const orderArb = gen.record({
      code: gen.int(1, 99999),
      side: gen.constantFrom('BUY' as const, 'SELL' as const),
      type: gen.constantFrom('MARKET' as const, 'LIMIT' as const),
      quantity: gen.int(100, 10_000),
      price: gen.float(1, 500),
      orderId: gen.map(gen.int(100000, 999999), (n) => `ORD-${n}`),
    })

    // When placing orders through FutuRestClient.placeOrder
    await assertAsyncProperty(
      orderArb,
      async ({ code, side, type, quantity, price, orderId }) => {
        let sentBody: Record<string, unknown> | undefined
        const client = new FutuRestClient({
          gatewayUrl: 'http://127.0.0.1:11112',
          fetchImpl: async (_input, init) => {
            sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
            return new Response(JSON.stringify({ retType: 0, data: { orderId } }), { status: 200 })
          },
        })

        const receipt = await client.placeOrder(
          { trdEnv: 'SIMULATE', accId: 12345 },
          {
            symbol: String(code),
            side,
            type,
            quantity,
            ...(type === 'LIMIT' ? { price } : {}),
          },
        )

        // Then outbound payload maps side/type to OpenD codes and receipt preserves lowercase side/type with dryRun:false
        expect(sentBody?.trdSide).toBe(side === 'BUY' ? 1 : 2)
        expect(sentBody?.orderType).toBe(type === 'MARKET' ? 2 : 1)
        expect(receipt.id).toBe(orderId)
        expect(receipt.side).toBe(side.toLowerCase())
        expect(receipt.type).toBe(type.toLowerCase())
        expect(receipt.dryRun).toBe(false)
        expect(receipt.symbol).toBe(`${String(code).padStart(5, '0')}.HK`)
      },
      { seed: 0x088f088, runs: 60, label: 'BUG-088-futu-live-order-casing-and-dryRun-false' },
    )
  })

  it('operator: Futu dataplane forwards configured gatewayUrl to every registered market-data client (BUG-126)', async () => {
    // Given arbitrary configured gateway URLs on local or remote ports
    const urlArb = gen.record({
      host: gen.constantFrom('127.0.0.1', 'localhost', '10.0.0.5', 'opend.internal'),
      port: gen.int(10000, 65000),
    })

    // When applying connector-futu dataplane and invoking getTicker on both registered HK and US services
    await assertAsyncProperty(
      urlArb,
      async ({ host, port }) => {
        const gatewayUrl = `http://${host}:${port}`
        const registered = new Map<string, { client: { fetchImpl: typeof fetch }; getTicker(s: string): Promise<unknown> }>()
        const rootCtx = new CordisContext()
        const ctxProxy = {
          get: (key: string) => {
            if (key === 'tradingMarketDataRegistry') {
              return {
                register: (market: string, _provider: string, svc: unknown) => {
                  registered.set(market, svc as { client: { fetchImpl: typeof fetch }; getTicker(s: string): Promise<unknown> })
                  return () => {}
                },
              }
            }
            return undefined
          },
          isolate: (key: string) => rootCtx.isolate(key),
          effect: (fn: () => () => void) => { fn() },
        }

        const cfg = (Config as unknown as (v: unknown) => Config)({ enabled: true, gatewayUrl })
        dataplaneApply(ctxProxy as never, cfg)

        // Then both HK and US services target the exact configured gatewayUrl
        expect([...registered.keys()].sort()).toEqual(['hk', 'us'])
        for (const [market, svc] of registered) {
          let capturedUrl = ''
          svc.client.fetchImpl = async (input) => {
            capturedUrl = String(input)
            return new Response(JSON.stringify({ retType: 0, data: { curPrice: 123.45, time: 1700000000000 } }), { status: 200 })
          }
          await svc.getTicker(market === 'hk' ? '00700.HK' : 'AAPL')
          expect(capturedUrl.startsWith(`${gatewayUrl}/api/qot/get-ticker`)).toBe(true)
        }
      },
      { seed: 0x126f126, runs: 30, label: 'BUG-126-futu-dataplane-gatewayUrl-passthrough' },
    )
  })

  it('operator: Futu dual-market normalization dispatches HK/US cleanly, converts kline timestamps to finite ms, and blocks US placeOrder (BUG-128, BUG-131)', async () => {
    // Given arbitrary HK numeric codes and US stock tickers in canonical, native, and bare variants
    const hkArb = gen.record({
      digits: gen.int(1, 99999),
      form: gen.constantFrom('bare', 'suffix', 'native', 'native-lower'),
    })
    const usArb = gen.record({
      ticker: gen.constantFrom('AAPL', 'NVDA', 'TSLA', 'MSFT', 'BRK.B', 'SPY', 'QQQ'),
      form: gen.constantFrom('bare', 'native', 'suffix', 'lower'),
    })

    // When normalizing HK and US symbols through normalizeSymbol and toFutuSecurity
    assertProperty(
      gen.tuple(hkArb, usArb),
      ([hk, us]) => {
        const padded = String(hk.digits).padStart(5, '0')
        const hkInput =
          hk.form === 'bare'
            ? String(hk.digits)
            : hk.form === 'suffix'
              ? `${padded}.HK`
              : hk.form === 'native'
                ? `HK.${padded}`
                : `hk.${hk.digits}`
        const hkNorm = normalizeSymbol(hkInput)
        // Then HK symbols normalize idempotently to 5-digit .HK and HK.XXXXX security
        expect(hkNorm).toBe(`${padded}.HK`)
        expect(normalizeSymbol(hkNorm)).toBe(hkNorm)
        expect(normalizeHkSymbol(hkInput)).toBe(hkNorm)
        expect(toFutuSecurity(hkInput)).toBe(`HK.${padded}`)
        expect(toFutuSecurity(hkNorm)).toBe(`HK.${padded}`)

        const usInput =
          us.form === 'bare'
            ? us.ticker
            : us.form === 'native'
              ? `US.${us.ticker}`
              : us.form === 'suffix'
                ? `${us.ticker}.US`
                : `us.${us.ticker.toLowerCase()}`
        const usNorm = normalizeSymbol(usInput)
        // And US symbols normalize idempotently to bare uppercase ticker and US.<TICKER> security
        expect(usNorm).toBe(us.ticker)
        expect(normalizeSymbol(usNorm)).toBe(usNorm)
        expect(normalizeUsSymbol(usInput)).toBe(usNorm)
        expect(toFutuSecurity(usInput)).toBe(`US.${us.ticker}`)
        expect(toFutuSecurity(usNorm)).toBe(`US.${us.ticker}`)
      },
      { seed: 0x131f128, runs: 100, label: 'BUG-128-BUG-131-futu-dual-market-idempotency' },
    )

    // And FutuRestClient.placeOrder fails closed for US symbols before any fetch, while getKlines yields finite epoch ms
    await assertAsyncProperty(
      gen.constantFrom('AAPL', 'US.AAPL', 'NVDA', 'BRK.B', 'TSLA'),
      async (usSymbol) => {
        let placeCalls = 0
        const placeClient = new FutuRestClient({
          fetchImpl: async () => {
            placeCalls += 1
            throw new Error('fetch must not run for US placeOrder')
          },
        })
        let err: unknown
        try {
          await placeClient.placeOrder({ trdEnv: 'SIMULATE', accId: 1 }, { symbol: usSymbol, side: 'BUY', type: 'MARKET', quantity: 1 })
        } catch (e) {
          err = e
        }
        expect(err).toBeInstanceOf(TradingServiceError)
        expect((err as TradingServiceError).code).toBe('TRADING_UNSUPPORTED_SYMBOL')
        expect(placeCalls).toBe(0)

        const klineClient = new FutuRestClient({
          market: 'us',
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                retType: 0,
                data: {
                  klList: [
                    { time: '2026-10-14T13:30:00Z', open: 200, high: 205, low: 199, close: 204, volume: 1000 },
                    { time: 1791984660000, open: 204, high: 206, low: 203, close: 205, volume: 1200 },
                  ],
                },
              }),
              { status: 200 },
            ),
        })
        const bars = await klineClient.getKlines(usSymbol, '1m', 10)
        expect(bars).toHaveLength(2)
        for (const b of bars) {
          expect(Number.isFinite(b.openTime)).toBe(true)
          expect(Number.isFinite(b.closeTime)).toBe(true)
          expect(b.closeTime).toBeGreaterThan(b.openTime)
        }
      },
      { seed: 0x128f002, runs: 25, label: 'BUG-128-futu-us-placeorder-fail-closed-and-kline-ms' },
    )
  })

  it('operator: FutuRestClient.placeOrder fails closed when venue omits or blanks orderId and never fabricates futu-* IDs (BUG-242)', async () => {
    // Given arbitrary venue responses with missing, null, empty, or whitespace-only orderId/orderID
    const missingIdArb = gen.constantFrom(
      {},
      { orderId: '' },
      { orderId: '   ' },
      { orderId: '\t\n' },
      { orderId: null },
      { orderID: '' },
      { orderID: '  ' },
      { orderId: undefined, orderID: '' },
    )

    // When calling FutuRestClient.placeOrder
    await assertAsyncProperty(
      missingIdArb,
      async (responseData) => {
        const client = new FutuRestClient({
          fetchImpl: async () => new Response(JSON.stringify({ retType: 0, data: responseData }), { status: 200 }),
        })
        let caught: unknown
        try {
          await client.placeOrder({ trdEnv: 'SIMULATE', accId: 123 }, { symbol: '00700.HK', side: 'BUY', type: 'LIMIT', quantity: 100, price: 350 })
        } catch (err) {
          caught = err
        }
        // Then placeOrder rejects with TRADING_UPSTREAM_ERROR and never returns a fabricated futu-* id
        expect(caught).toBeInstanceOf(TradingServiceError)
        expect((caught as TradingServiceError).code).toBe('TRADING_UPSTREAM_ERROR')
      },
      { seed: 0x242f242, runs: 40, label: 'BUG-242-futu-no-synthetic-order-id' },
    )
  })

  it('operator: FutuRestClient.cancelOrder rejects locally with TRADING_ACCOUNT_REQUIRED when accId is missing or non-positive (BUG-245)', async () => {
    // Given arbitrary missing, zero, or negative accId values paired with arbitrary order IDs
    const badAccIdArb = gen.oneOf(
      gen.constantFrom(undefined, 0, -1, -100),
      gen.int(-100_000, 0),
    )

    // When calling cancelOrder with a strict zero-call fetch
    await assertAsyncProperty(
      gen.tuple(badAccIdArb, badAccIdArb, gen.string({ minLength: 1, maxLength: 20 })),
      async ([ctorAccId, callAccId, orderId]) => {
        let fetchCalls = 0
        const client = new FutuRestClient({
          ...(ctorAccId !== undefined ? { accId: ctorAccId } : {}),
          fetchImpl: async () => {
            fetchCalls += 1
            throw new Error('fetch must not run when accId is missing/non-positive')
          },
        })
        let caught: unknown
        try {
          await client.cancelOrder(callAccId !== undefined ? { accId: callAccId } : undefined, orderId)
        } catch (err) {
          caught = err
        }
        // Then cancelOrder fails locally with TRADING_ACCOUNT_REQUIRED and zero HTTP requests
        expect(caught).toBeInstanceOf(TradingServiceError)
        expect((caught as TradingServiceError).code).toBe('TRADING_ACCOUNT_REQUIRED')
        expect(fetchCalls).toBe(0)
      },
      { seed: 0x245f245, runs: 60, label: 'BUG-245-futu-cancel-require-accId-locally' },
    )
  })

  it('operator: FutuTradeService unimplemented getPositions and getOrder fail closed with TRADING_NOT_IMPLEMENTED (BUG-297)', async () => {
    // Given arbitrary symbols and order IDs against FutuTradeService with a strict zero-call fetch
    let fetchCalls = 0
    const strictFetch: typeof fetch = async () => {
      fetchCalls += 1
      throw new Error('fetch must not run for unimplemented account reads')
    }
    const cfg = (Config as unknown as (v: unknown) => Config)({ enabled: true })
    const trade = new FutuTradeService(new CordisContext() as never, {
      client: new FutuRestClient({ fetchImpl: strictFetch }),
      config: cfg,
    })

    // When calling getPositions and getOrder
    await assertAsyncProperty(
      gen.tuple(gen.constantFrom('00700.HK', '09988.HK', '03690.HK'), gen.string({ minLength: 1, maxLength: 20 })),
      async ([symbol, orderId]) => {
        let posErr: unknown
        try {
          await trade.getPositions()
        } catch (e) {
          posErr = e
        }
        let ordErr: unknown
        try {
          await trade.getOrder(symbol, orderId)
        } catch (e) {
          ordErr = e
        }
        // Then both fail closed with TRADING_NOT_IMPLEMENTED and make zero outbound calls
        expect(posErr).toBeInstanceOf(TradingServiceError)
        expect((posErr as TradingServiceError).code).toBe('TRADING_NOT_IMPLEMENTED')
        expect(ordErr).toBeInstanceOf(TradingServiceError)
        expect((ordErr as TradingServiceError).code).toBe('TRADING_NOT_IMPLEMENTED')
        expect(fetchCalls).toBe(0)
      },
      { seed: 0x297f297, runs: 40, label: 'BUG-297-futu-account-reads-fail-closed' },
    )
  })
})
