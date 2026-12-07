/**
 * Deterministic property-based regression tests for @dshtrading/connector-longbridge.
 *
 * Covers:
 * - BUG-033: Longbridge OpenAPI HMAC-SHA256 signer canonicalization and request headers
 * - BUG-294: Unsupported kline interval fail-closed gate (TRADING_UNSUPPORTED_INTERVAL)
 * - BUG-330: TradeService cancelOrder(id, symbol?) and fail-closed getOrder contract
 */
import * as crypto from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Interval } from '@dshtrading/api'
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import {
  Config,
  INTERVAL_VOCABULARY,
  LongbridgeRestClient,
  LongbridgeTradeService,
  TradingServiceError,
  assertSupportedInterval,
  generateLongbridgeSignature,
  parseIntervalMs,
  toLongbridgePeriod,
} from '../src/index.ts'

const TOKEN_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'
const PATH_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789/-_'
const ALL_UNSUPPORTED_API_INTERVALS = ['3m', '2h', '4h', '6h', '8h', '12h', '3d'] as const

function makeMinimalContext(): Context {
  return {
    reflect: { provide: () => {} },
    get: () => undefined,
  } as unknown as Context
}

describe('connector-longbridge property-based regressions', () => {
  it('operator signs Longbridge OpenAPI requests deterministically with HMAC-SHA256 and required headers (BUG-033)', async () => {
    // Given: arbitrary HTTP methods, paths, queries, bodies, timestamps, and credentials
    const tupleGen = gen.record({
      method: gen.constantFrom('GET', 'POST', 'DELETE', 'get', 'post'),
      path: gen.map(gen.string({ minLength: 1, maxLength: 20, alphabet: PATH_CHARS }), (s) => `/v1/${s.replace(/^\/+/, '')}`),
      queryKey: gen.string({ minLength: 1, maxLength: 8, alphabet: 'abcdefghijklmnopqrstuvwxyz' }),
      queryVal: gen.string({ minLength: 1, maxLength: 10, alphabet: '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ' }),
      body: gen.oneOf(
        gen.constant(''),
        gen.map(gen.string({ minLength: 1, maxLength: 24, alphabet: TOKEN_CHARS }), (v) => JSON.stringify({ v })),
      ),
      timestamp: gen.int(1_700_000_000_000, 1_900_000_000_000),
      appKey: gen.string({ minLength: 6, maxLength: 20, alphabet: TOKEN_CHARS }),
      appSecret: gen.string({ minLength: 8, maxLength: 32, alphabet: TOKEN_CHARS }),
      accessToken: gen.string({ minLength: 8, maxLength: 24, alphabet: TOKEN_CHARS }),
    })

    // When / Then: signer output matches official canonical HMAC-SHA256 and client sends all signed headers
    const sigPattern = /^HMAC-SHA256 SignedHeaders=authorization;x-api-key;x-timestamp, Signature=[0-9a-f]{64}$/
    let checked = 0
    assertProperty(
      tupleGen,
      (t) => {
        const pathWithQuery = `${t.path}?${t.queryKey}=${t.queryVal}`
        const authHeader = `Bearer ${t.accessToken}`
        const hdrs = { authorization: authHeader, 'x-api-key': t.appKey, 'x-timestamp': String(t.timestamp) }
        const sig1 = generateLongbridgeSignature(t.appSecret, t.method, pathWithQuery, hdrs, t.body)
        const sig2 = generateLongbridgeSignature(t.appSecret, t.method, pathWithQuery, hdrs, t.body)
        expect(sig1).toBe(sig2)
        expect(sigPattern.test(sig1)).toBe(true)

        const expectedBodyHash = crypto.createHash('sha256').update(t.body, 'utf8').digest('hex')
        const canonical = `${t.method.toUpperCase()}\n${pathWithQuery}\nauthorization:${authHeader}\nx-api-key:${t.appKey}\nx-timestamp:${String(t.timestamp)}\n\nauthorization;x-api-key;x-timestamp\n${expectedBodyHash}`
        const expectedHex = crypto.createHmac('sha256', t.appSecret).update(canonical, 'utf8').digest('hex')
        expect(sig1).toBe(`HMAC-SHA256 SignedHeaders=authorization;x-api-key;x-timestamp, Signature=${expectedHex}`)

        const altered = generateLongbridgeSignature(`${t.appSecret}x`, t.method, pathWithQuery, hdrs, t.body)
        expect(altered).not.toBe(sig1)
        checked += 1
      },
      { seed: 0x0033a001, runs: 40 },
    )

    await assertAsyncProperty(
      tupleGen,
      async (t) => {
        let capturedHeaders: Record<string, string> | undefined
        const fakeFetch: typeof fetch = async (_input, init) => {
          capturedHeaders = (init?.headers ?? {}) as Record<string, string>
          return new Response(
            JSON.stringify({ code: 0, data: [{ symbol: '00700.HK', last_done: '380.5', volume: '1000', timestamp: 1_700_000_000 }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        const client = new LongbridgeRestClient({
          baseUrl: 'https://longbridge.test.invalid',
          appKey: t.appKey,
          appSecret: t.appSecret,
          accessToken: t.accessToken,
          fetchImpl: fakeFetch,
        })
        await client.getTicker('00700.HK')
        expect(capturedHeaders?.['x-api-key']).toBe(t.appKey)
        expect(capturedHeaders?.['x-timestamp']).toMatch(/^\d+$/)
        expect(capturedHeaders?.authorization).toBe(`Bearer ${t.accessToken}`)
        expect(capturedHeaders?.['x-api-signature']).toMatch(sigPattern)
      },
      { seed: 0x0033a002, runs: 25 },
    )
    expect(checked).toBe(40)
  })

  it('operator rejects every unsupported kline interval with TRADING_UNSUPPORTED_INTERVAL and zero HTTP calls (BUG-294)', async () => {
    // Given: intervals outside Longbridge's declared INTERVAL_VOCABULARY
    const unsupportedGen = gen.oneOf(
      gen.constantFrom(...ALL_UNSUPPORTED_API_INTERVALS),
      gen.filter(
        gen.string({ minLength: 1, maxLength: 8, alphabet: '0123456789mhdwMXY' }),
        (s) => !(INTERVAL_VOCABULARY as readonly string[]).includes(s),
      ),
    )

    // When / Then: synchronous helpers and async getKlines fail closed without calling fetch
    let verified = 0
    await assertAsyncProperty(
      unsupportedGen,
      async (badInterval) => {
        let fetchCalls = 0
        const fakeFetch: typeof fetch = async () => {
          fetchCalls += 1
          return new Response('{}', { status: 200 })
        }
        const client = new LongbridgeRestClient({ baseUrl: 'https://longbridge.test.invalid', fetchImpl: fakeFetch })

        expect(() => assertSupportedInterval(badInterval as Interval)).toThrowError(TradingServiceError)
        expect(() => toLongbridgePeriod(badInterval as Interval)).toThrowError(expect.objectContaining({ code: 'TRADING_UNSUPPORTED_INTERVAL' }))
        expect(() => parseIntervalMs(badInterval as Interval)).toThrowError(expect.objectContaining({ code: 'TRADING_UNSUPPORTED_INTERVAL' }))
        await expect(client.getKlines('00700.HK', badInterval as Interval, 10)).rejects.toMatchObject({
          code: 'TRADING_UNSUPPORTED_INTERVAL',
        })
        expect(fetchCalls).toBe(0)
        verified += 1
      },
      { seed: 0x0294b001, runs: 40 },
    )
    expect(verified).toBe(40)
  })

  it('operator enforces TradeService cancelOrder(id, symbol?) and fail-closed getOrder on Longbridge (BUG-330)', async () => {
    // Given: arbitrary order IDs and optional HK symbols on a disabled-live LongbridgeTradeService
    const pairGen = gen.record({
      orderId: gen.string({ minLength: 3, maxLength: 20, alphabet: TOKEN_CHARS }),
      symbol: gen.option(gen.constantFrom('00700.HK', '09988.HK', '00005.HK')),
    })
    const cfg = (Config as unknown as (v: unknown) => Config)({ enabled: true, dryRun: true, liveTrading: false })

    // When / Then: cancelOrder accepts (id, symbol?) and fails closed on live gate; getOrder always throws TRADING_NOT_IMPLEMENTED
    let verified = 0
    await assertAsyncProperty(
      pairGen,
      async ({ orderId, symbol }) => {
        let fetchCalls = 0
        const fakeFetch: typeof fetch = async () => {
          fetchCalls += 1
          return new Response('{}', { status: 200 })
        }
        const service = new LongbridgeTradeService(makeMinimalContext(), {
          baseUrl: 'https://longbridge.test.invalid',
          appKey: 'key',
          appSecret: 'secret',
          accessToken: 'token',
          fetchImpl: fakeFetch,
          config: cfg,
        })
        await expect(service.cancelOrder(orderId, symbol)).rejects.toMatchObject({ code: 'TRADING_LIVE_TRADING_DISABLED' })
        await expect(service.getOrder(symbol ?? '00700.HK', orderId)).rejects.toMatchObject({ code: 'TRADING_NOT_IMPLEMENTED' })
        expect(fetchCalls).toBe(0)
        verified += 1
      },
      { seed: 0x0330c001, runs: 30 },
    )
    expect(verified).toBe(30)
  })
})
