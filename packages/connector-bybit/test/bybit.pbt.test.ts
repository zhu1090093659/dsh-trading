/**
 * Property-based tests for @dshtrading/connector-bybit.
 * Covers: BUG-074, BUG-241, BUG-254.
 */
import { Context as CordisContext } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import { BybitTradeService, Config } from '../src/index.js'
import {
  BybitRestClient,
  TradingServiceError,
  bybitAssetClassOf,
  normalizeCryptoSymbol,
  parseCryptoSymbol,
} from '../src/rest.js'

describe('connector-bybit PBT invariants (BUG-074, BUG-241, BUG-254)', () => {
  it('operator: normalizeCryptoSymbol strips -SWAP idempotently and blank contract numbers never become zero (BUG-074)', async () => {
    // Given arbitrary crypto base/quote symbols in spot or -SWAP form with varied casing and whitespace
    const baseArb = gen.constantFrom('BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'AVAX')
    const quoteArb = gen.constantFrom('USDT', 'USDC', 'USD')
    const symArb = gen.record({
      base: baseArb,
      quote: quoteArb,
      sep: gen.constantFrom('', '-', '/'),
      swap: gen.bool(),
      lower: gen.bool(),
      pad: gen.constantFrom('', ' ', '  '),
    })

    // When normalizing and parsing symbols
    assertProperty(
      symArb,
      ({ base, quote, sep, swap, lower, pad }) => {
        const core = `${base}${sep}${quote}${swap ? '-SWAP' : ''}`
        const input = `${pad}${lower ? core.toLowerCase() : core}${pad}`
        const normalized = normalizeCryptoSymbol(input)
        const parsed = parseCryptoSymbol(input)
        // Then -SWAP is stripped idempotently and perp/spot form is preserved
        expect(normalized).toBe(`${base}${quote}`)
        expect(normalizeCryptoSymbol(normalized)).toBe(normalized)
        expect(parsed.base).toBe(`${base}${quote}`)
        expect(parsed.form).toBe(swap ? 'perp' : 'spot')
        expect(parsed.canonical).toBe(swap ? `${base}${quote}-SWAP` : `${base}${quote}`)
      },
      { seed: 0x074b100, runs: 100, label: 'BUG-074-bybit-swap-idempotency' },
    )

    // And blank numeric fields in Bybit linear instruments-info stay undefined rather than coercing to 0
    await assertAsyncProperty(
      gen.constantFrom('', ' ', '   ', 'NaN', null, undefined),
      async (blank) => {
        const client = new BybitRestClient({
          fetchImpl: async (input) => {
            const url = String(input)
            if (url.includes('category=linear')) {
              return new Response(
                JSON.stringify({
                  retCode: 0,
                  retMsg: 'OK',
                  result: {
                    list: [
                      {
                        symbol: 'BTCUSDT',
                        status: 'Trading',
                        contractType: 'LinearPerpetual',
                        symbolType: 'innovation',
                        contractSize: blank,
                        priceFilter: { tickSize: blank },
                        lotSizeFilter: { qtyStep: blank },
                        leverageFilter: { maxLeverage: blank },
                        settleCoin: '',
                      },
                    ],
                  },
                }),
                { status: 200 },
              )
            }
            return new Response(JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }), { status: 200 })
          },
        })
        const items = await client.listInstruments()
        expect(items).toHaveLength(1)
        expect(items[0]?.contract).toBeUndefined()
      },
      { seed: 0x074b101, runs: 24, label: 'BUG-074-bybit-blank-contract-fields' },
    )
  })

  it('operator: Bybit linear roster retains LinearPerpetual rows and maps symbolType strictly from known literals (BUG-241)', async () => {
    // Given arbitrary Bybit linear rows across registered and unregistered symbolType values
    const knownMap: Record<string, string> = {
      innovation: 'crypto',
      adventure: 'crypto',
      stock: 'equity',
      ETF: 'equity',
      xstocks: 'equity',
      commodity: 'commodity',
    }
    const rowArb = gen.record({
      sym: gen.constantFrom('BTCUSDT', 'ETHUSDT', 'NVDAUSDT', 'XAUUSDT', 'EURUSD', 'BTCPERP'),
      contractType: gen.constantFrom('LinearPerpetual', 'LinearFutures'),
      symbolType: gen.constantFrom('innovation', 'adventure', 'stock', 'ETF', 'xstocks', 'commodity', 'forex', 'mstocks', ''),
      status: gen.constantFrom('Trading', 'Closed'),
    })

    // When fetching listInstruments
    await assertAsyncProperty(
      gen.array(rowArb, { minLength: 1, maxLength: 10 }),
      async (rows) => {
        const linearRows = rows.map((r, i) => ({
          symbol: `${r.sym}${i}`,
          status: r.status,
          contractType: r.contractType,
          symbolType: r.symbolType,
          settleCoin: 'USDT',
        }))
        const client = new BybitRestClient({
          fetchImpl: async (input) => {
            const url = String(input)
            if (url.includes('category=linear')) {
              return new Response(JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: linearRows } }), { status: 200 })
            }
            return new Response(JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] } }), { status: 200 })
          },
        })
        const items = await client.listInstruments()

        // Then only Trading LinearPerpetual rows are kept and assetClass matches bybitAssetClassOf
        const expected = linearRows.filter((r) => r.status === 'Trading' && r.contractType === 'LinearPerpetual')
        expect(items).toHaveLength(expected.length)
        for (let i = 0; i < expected.length; i++) {
          const src = expected[i]!
          const out = items[i]!
          expect(out.symbol).toBe(`${src.symbol}-SWAP`)
          expect(out.form).toBe('perp')
          expect(out.assetClass).toBe(knownMap[src.symbolType])
          expect(bybitAssetClassOf(src.symbolType)).toBe(knownMap[src.symbolType])
        }
      },
      { seed: 0x241b200, runs: 60, label: 'BUG-241-bybit-linear-perpetual-asset-class' },
    )
  })

  it('operator: Bybit unimplemented account-read methods always fail closed with TRADING_NOT_IMPLEMENTED (BUG-254)', async () => {
    // Given arbitrary symbols and order IDs against BybitTradeService and BybitRestClient with zero-call fetch
    let fetchCalls = 0
    const strictFetch: typeof fetch = async () => {
      fetchCalls += 1
      throw new Error('fetch must not be called for unimplemented account reads')
    }
    const cfg = (Config as unknown as (v: unknown) => Config)({ enabled: true })
    const trade = new BybitTradeService(new CordisContext() as never, { fetchImpl: strictFetch, config: cfg })

    // When invoking getOrder and getPositions across arbitrary inputs and checking optional account methods
    expect((trade as unknown as Record<string, unknown>).getBalances).toBeUndefined()
    expect((trade as unknown as Record<string, unknown>).listOpenOrders).toBeUndefined()
    await assertAsyncProperty(
      gen.tuple(gen.symbol(), gen.string({ minLength: 1, maxLength: 24 })),
      async ([symbol, orderId]) => {
        const checks = [
          () => trade.getOrder(symbol, orderId),
          () => trade.getPositions(),
        ]
        // Then every required account-read call rejects with TRADING_NOT_IMPLEMENTED and never fabricates data
        for (const call of checks) {
          let err: unknown
          try {
            await call()
          } catch (e) {
            err = e
          }
          expect(err).toBeInstanceOf(TradingServiceError)
          expect((err as TradingServiceError).code).toBe('TRADING_NOT_IMPLEMENTED')
        }
        expect(fetchCalls).toBe(0)
      },
      { seed: 0x254b254, runs: 40, label: 'BUG-254-bybit-account-reads-fail-closed' },
    )
  })
})
