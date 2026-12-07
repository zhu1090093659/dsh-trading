/**
 * Property-based tests for @dshtrading/connector-ccxt.
 * Covers: BUG-291.
 */
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, gen } from '../../test-support/src/pbt.ts'
import {
  CcxtRestClient,
  KLINE_EXCHANGES,
  SUPPORTED_EXCHANGES,
  TradingServiceError,
} from '../src/rest.js'

const SUPPORTED_SET = new Set<string>(SUPPORTED_EXCHANGES)
const KLINE_SET = new Set<string>(KLINE_EXCHANGES)

describe('connector-ccxt PBT invariants (BUG-291)', () => {
  it('operator: exchanges outside SUPPORTED_EXCHANGES and KLINE_EXCHANGES fail closed before any HTTP call (BUG-291)', async () => {
    // Given arbitrary unsupported exchange names not in SUPPORTED_EXCHANGES or KLINE_EXCHANGES
    const unsupportedExchangeArb = gen.oneOf(
      gen.constantFrom('bitstamp', 'poloniex', 'gemini', 'mexc', 'deribit', 'upbit', 'bitget', 'phemex', '', 'unknown-venue'),
      gen.filter(
        gen.string({ minLength: 1, maxLength: 16 }),
        (name) => {
          const norm = name.trim().toLowerCase()
          return !SUPPORTED_SET.has(norm) && !KLINE_SET.has(norm)
        },
      ),
    )

    // When requesting ticker and klines through CcxtRestClient with a strict zero-call fetch
    await assertAsyncProperty(
      gen.tuple(unsupportedExchangeArb, gen.constantFrom('BTC/USDT', 'ETHUSDT', 'SOL-USDT')),
      async ([exchange, symbol]) => {
        let fetchCalls = 0
        const strictFetch: typeof fetch = async () => {
          fetchCalls += 1
          throw new Error('fetch must not be called for unsupported exchanges')
        }
        const client = new CcxtRestClient({ exchange, fetchImpl: strictFetch })

        let tickerErr: unknown
        try {
          await client.getTicker(symbol)
        } catch (err) {
          tickerErr = err
        }

        let klinesErr: unknown
        try {
          await client.getKlines(symbol, '1d', 10)
        } catch (err) {
          klinesErr = err
        }

        // Then both surfaces reject with TRADING_NOT_IMPLEMENTED and make zero outbound requests
        expect(tickerErr).toBeInstanceOf(TradingServiceError)
        expect((tickerErr as TradingServiceError).code).toBe('TRADING_NOT_IMPLEMENTED')
        expect(klinesErr).toBeInstanceOf(TradingServiceError)
        expect((klinesErr as TradingServiceError).code).toBe('TRADING_NOT_IMPLEMENTED')
        expect(fetchCalls).toBe(0)
      },
      { seed: 0x291c291, runs: 80, label: 'BUG-291-ccxt-unsupported-exchange-fail-closed' },
    )
  })
})
