/**
 * Deterministic property-based regression tests for @dshtrading/kit-crypto.
 *
 * Covers (swapped from A-BATCH-04 per board #48/#49/#69):
 * - BUG-029: CryptoPanic currencies normalization strips both contract suffixes (-SWAP/-PERP/-FUTURES) and quote suffixes
 */
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import { aggregateNews, deriveSymbolTokens } from '../src/news.ts'

describe('kit-crypto property-based regressions', () => {
  it('operator normalizes arbitrary crypto contract/spot symbols to uppercase base currency for CryptoPanic (BUG-029)', async () => {
    // Given: arbitrary <BASE><SEP><QUOTE><CONTRACT_SUFFIX> combinations across mixed casing
    const symGen = gen.record({
      base: gen.constantFrom('BTC', 'ETH', 'SOL', 'DOGE', 'AVAX', 'LINK', 'ARB', 'OP'),
      sep: gen.constantFrom('', '-', '/', '_'),
      quote: gen.constantFrom('USDT', 'USDC', 'BUSD', 'FDUSD', 'USD'),
      contractSuffix: gen.constantFrom('', '-SWAP', '-PERP', '-FUTURES', '_SWAP', '_PERP', '-swap', '-perp'),
      lowerCase: gen.bool(),
    })

    // When / Then: deriveSymbolTokens includes uppercase BASE and CryptoPanic currencies param equals strictly uppercase BASE
    let checkedTokens = 0
    assertProperty(
      symGen,
      ({ base, sep, quote, contractSuffix, lowerCase }) => {
        const raw = `${base}${sep}${quote}${contractSuffix}`
        const input = lowerCase ? raw.toLowerCase() : raw
        const tokens = deriveSymbolTokens(input)
        expect(tokens).toContain(base)
        checkedTokens += 1
      },
      { seed: 0x0029a001, runs: 50 },
    )

    let checkedRequests = 0
    await assertAsyncProperty(
      symGen,
      async ({ base, sep, quote, contractSuffix, lowerCase }) => {
        const raw = `${base}${sep}${quote}${contractSuffix}`
        const input = lowerCase ? raw.toLowerCase() : raw
        const urls: URL[] = []
        const fakeFetch: typeof fetch = async (u) => {
          urls.push(new URL(String(u)))
          return new Response(JSON.stringify({ results: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        await aggregateNews({
          symbol: input,
          sources: ['cryptopanic'],
          cryptoPanicKey: 'cp-test-key',
          fetch: fakeFetch,
        })
        expect(urls).toHaveLength(1)
        const currencies = urls[0]?.searchParams.get('currencies') ?? ''
        expect(currencies).toBe(base)
        expect(currencies).not.toMatch(/(?:SWAP|PERP|FUTURES|USDT|USDC|BUSD|FDUSD|USD)/i)
        checkedRequests += 1
      },
      { seed: 0x0029a002, runs: 40 },
    )
    expect(checkedTokens).toBe(50)
    expect(checkedRequests).toBe(40)
  })
})
