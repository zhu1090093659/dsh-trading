/**
 * Property-based tests for @dshtrading/connector-binance and shared connector invariants.
 * Covers: BUG-005, BUG-074, BUG-241.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context as CordisContext } from '@deepseek-ai/cordis'
import { toFiniteNumber } from '@dshtrading/api/connector-kit'
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import { BinanceMarketDataService } from '../src/index.js'
import { BinanceRestClient, TradingServiceError, binanceAssetClassOf } from '../src/rest.js'

const PACKAGES_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

const OWNED_CONNECTORS = [
  'connector-binance',
  'connector-bybit',
  'connector-ccxt',
  'connector-okx',
  'connector-akshare',
  'connector-eastmoney',
  'connector-hithink',
  'connector-qmt',
  'connector-tencent',
  'connector-tushare',
  'connector-xysz',
  'connector-futu',
] as const

function collectTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectTsFiles(full))
    else if (entry.name.endsWith('.ts')) out.push(full)
  }
  return out
}

function extractExportedServiceClasses(src: string): Array<{ name: string; body: string }> {
  const classes: Array<{ name: string; body: string }> = []
  const re = /export\s+class\s+([A-Za-z0-9_]+)\s+extends\s+Service\b[^{]*\{/g
  let match: RegExpExecArray | null
  while ((match = re.exec(src)) !== null) {
    const name = match[1] ?? ''
    let depth = 0
    let idx = match.index + match[0].length - 1
    const start = idx
    while (idx < src.length) {
      const ch = src[idx]
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) break
      }
      idx += 1
    }
    classes.push({ name, body: src.slice(start, idx + 1) })
  }
  return classes
}

describe('connector-binance PBT invariants (BUG-005, BUG-074, BUG-241)', () => {
  it('operator: exported Cordis Service classes across all 12 owned connectors contain zero #private fields and survive Proxy wrapping (BUG-005)', async () => {
    // Given all exported Service classes in our 12 connector packages
    const discovered: Array<{ pkg: string; file: string; name: string; body: string }> = []
    for (const pkg of OWNED_CONNECTORS) {
      for (const file of collectTsFiles(join(PACKAGES_ROOT, pkg, 'src'))) {
        const src = readFileSync(file, 'utf8')
        for (const cls of extractExportedServiceClasses(src)) {
          discovered.push({ pkg, file, name: cls.name, body: cls.body })
        }
      }
    }
    expect(discovered.length).toBeGreaterThanOrEqual(12)

    // When checking every discovered Service class for ECMAScript #private declarations
    assertProperty(
      gen.int(0, discovered.length - 1),
      (index) => {
        const entry = discovered[index]!
        const stripped = entry.body
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/\/\/[^\n]*/g, '')
        // Then no #private field or method exists inside any Cordis Service class
        expect(stripped).not.toMatch(/(?:^|[\s.;])#[A-Za-z_][A-Za-z0-9_]*/m)
      },
      { seed: 0x005b005, runs: discovered.length * 3, label: 'BUG-005-no-hash-private-in-service' },
    )

    // And wrapping BinanceMarketDataService in a realm-like Proxy preserves method execution
    const ctx = new CordisContext()
    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ symbol: 'BTCUSDT', lastPrice: '50000', volume: '12', closeTime: 1700000000000 }), { status: 200 })
    const service = new BinanceMarketDataService(ctx as never, { fetchImpl: fakeFetch })
    const proxied = new Proxy(service, {})
    const ticker = await proxied.getTicker('BTCUSDT')
    expect(ticker.price).toBe(50000)
  })

  it('operator: blank, whitespace, and non-numeric strings never coerce to zero in connector numeric parsing (BUG-074)', async () => {
    // Given blank, whitespace, non-finite, and garbage inputs
    const blankArb = gen.oneOf(
      gen.constantFrom('', ' ', '   ', '\t\n', 'NaN', 'Infinity', '-Infinity', 'abc', null, undefined),
      gen.map(gen.array(gen.constantFrom(' ', '\t', '\r', '\n'), { minLength: 0, maxLength: 6 }), (arr) => arr.join('')),
    )

    // When parsing via shared toFiniteNumber and BinanceRestClient.getTicker
    await assertAsyncProperty(
      blankArb,
      async (raw) => {
        // Then numeric coercion returns undefined (never 0) and Binance ticker rejects fail-closed
        expect(toFiniteNumber(raw)).toBeUndefined()
        const client = new BinanceRestClient({
          fetchImpl: async () => new Response(JSON.stringify({ symbol: 'BTCUSDT', lastPrice: raw, volume: '1' }), { status: 200 }),
        })
        let caught: unknown
        try {
          await client.getTicker('BTCUSDT')
        } catch (err) {
          caught = err
        }
        expect(caught).toBeInstanceOf(TradingServiceError)
        expect((caught as TradingServiceError).code).toBe('TRADING_EXCHANGE_ERROR')
      },
      { seed: 0x074b074, runs: 50, label: 'BUG-074-blank-numeric-never-zero' },
    )
  })

  it('operator: Binance perpetual roster retains both PERPETUAL and TRADIFI_PERPETUAL rows and maps known asset classes accurately (BUG-241)', async () => {
    // Given arbitrary Binance USDT-M exchangeInfo rows covering crypto, TradFi, and unregistered types
    const knownMap: Record<string, string> = {
      COIN: 'crypto',
      CRYPTO: 'crypto',
      STOCK: 'equity',
      EQUITY: 'equity',
      HK_EQUITY: 'equity',
      KR_EQUITY: 'equity',
      CN_EQUITY: 'equity',
      PREMARKET: 'equity',
      INDEX: 'index',
      COMMODITY: 'commodity',
    }
    const rowArb = gen.record({
      base: gen.constantFrom('BTC', 'ETH', 'NVDA', 'AAPL', 'XAU', 'TENCENT', 'OPENAI', 'USDBRL'),
      contractType: gen.constantFrom('PERPETUAL', 'TRADIFI_PERPETUAL', 'CURRENT_QUARTER', 'NEXT_QUARTER'),
      underlyingType: gen.constantFrom(
        'COIN', 'CRYPTO', 'STOCK', 'EQUITY', 'HK_EQUITY', 'KR_EQUITY', 'CN_EQUITY', 'PREMARKET', 'INDEX', 'COMMODITY', 'FX', 'CUSTOM_OTHER',
      ),
      status: gen.constantFrom('TRADING', 'BREAK'),
    })

    // When listing instruments from BinanceRestClient
    await assertAsyncProperty(
      gen.array(rowArb, { minLength: 1, maxLength: 12 }),
      async (rows) => {
        const fapiSymbols = rows.map((r, i) => ({
          symbol: `${r.base}${i}USDT`,
          status: r.status,
          contractType: r.contractType,
          underlyingType: r.underlyingType,
          marginAsset: 'USDT',
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.01' },
            { filterType: 'LOT_SIZE', stepSize: '0.001' },
          ],
        }))
        const client = new BinanceRestClient({
          fetchImpl: async (input) => {
            const url = String(input)
            if (url.includes('fapi')) return new Response(JSON.stringify({ symbols: fapiSymbols }), { status: 200 })
            return new Response(JSON.stringify({ symbols: [] }), { status: 200 })
          },
        })
        const instruments = await client.listInstruments()

        // Then every TRADING PERPETUAL or TRADIFI_PERPETUAL row is retained with exact assetClass mapping
        const expected = fapiSymbols.filter(
          (s) => s.status === 'TRADING' && (s.contractType === 'PERPETUAL' || s.contractType === 'TRADIFI_PERPETUAL'),
        )
        expect(instruments).toHaveLength(expected.length)
        for (let i = 0; i < expected.length; i++) {
          const src = expected[i]!
          const out = instruments[i]!
          expect(out.symbol).toBe(`${src.symbol}-SWAP`)
          expect(out.form).toBe('perp')
          expect(out.assetClass).toBe(knownMap[src.underlyingType])
          expect(binanceAssetClassOf(src.underlyingType, undefined)).toBe(knownMap[src.underlyingType])
        }
      },
      { seed: 0x241b241, runs: 60, label: 'BUG-241-binance-tradifi-perpetual-roster' },
    )
  })
})
