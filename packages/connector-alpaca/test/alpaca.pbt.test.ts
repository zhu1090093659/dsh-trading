/**
 * Deterministic property-based regression tests for @dshtrading/connector-alpaca.
 *
 * Covers:
 * - BUG-088 (Alpaca side): live orders normalize lowercase side/type and keep dryRun:false
 * - BUG-273 (Alpaca side): dataplane exports runtime Config schema filling all defaults
 */
import { resolveConfig, type Context } from '@deepseek-ai/cordis'
import type { Order, OrderRequest, TradeService } from '@dshtrading/api'
import { installTestAuthority, type TestAuthority } from '@dshtrading/authority/testing'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import * as dataplane from '../src/dataplane.ts'
import {
  AlpacaRestClient,
  createPlaceOrderTool,
  type Config as ConfigType,
} from '../src/index.ts'

let testAuthority: TestAuthority | undefined
beforeAll(() => { testAuthority = installTestAuthority() })
afterAll(() => { testAuthority?.uninstall() })

describe('connector-alpaca property-based regressions', () => {
  it('operator normalizes live Alpaca order side/type to lowercase and preserves dryRun=false (BUG-088)', async () => {
    // Given: arbitrary valid US order arguments passing the live gate under signed test authority
    const orderGen = gen.record({
      symbol: gen.constantFrom('AAPL', 'NVDA', 'MSFT', 'BRK.B', 'SPY', 'QQQ'),
      side: gen.constantFrom('BUY' as const, 'SELL' as const),
      type: gen.constantFrom('MARKET' as const, 'LIMIT' as const),
      quantity: gen.int(1, 500),
      price: gen.float(1, 1000),
      orderId: gen.string({ minLength: 6, maxLength: 16, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789' }),
    })
    const liveConfig: ConfigType = {
      enabled: true,
      env: 'live',
      dryRun: false,
      liveTrading: true,
      apiKeyRef: 'ALPACA_API_KEY',
      secretRef: 'ALPACA_SECRET_KEY',
      demoApiKeyRef: 'ALPACA_PAPER_API_KEY',
      demoSecretRef: 'ALPACA_PAPER_SECRET_KEY',
    }

    // When / Then: us_place_order forwards lowercase side/type + dryRun:false to TradeService and REST client sends lowercase JSON
    let verified = 0
    await assertAsyncProperty(
      orderGen,
      async (o) => {
        const receivedRequests: OrderRequest[] = []
        const sentBodies: Array<Record<string, unknown>> = []
        const fakeFetch: typeof fetch = async (_input, init) => {
          sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
          return new Response(JSON.stringify({ id: `alp-${o.orderId}`, status: 'new' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        const rest = new AlpacaRestClient({ tradingBaseUrl: 'https://alpaca.test.invalid/v2', fetchImpl: fakeFetch })
        const trade = {
          placeOrder: async (req: OrderRequest): Promise<Order> => {
            receivedRequests.push(req)
            return rest.placeOrder(
              { key: 'k', secret: 's' },
              {
                symbol: req.symbol,
                side: req.side.toUpperCase() as 'BUY' | 'SELL',
                type: req.type.toUpperCase() as 'MARKET' | 'LIMIT',
                quantity: req.quantity,
                ...(req.price !== undefined ? { price: req.price } : {}),
              },
            )
          },
        } as unknown as TradeService

        const tool = createPlaceOrderTool({
          marketData: { getTicker: async () => { throw new Error('live path must not call getTicker') } },
          trade,
          config: liveConfig,
        })
        const rawOut = await tool.execute({
          symbol: o.symbol,
          side: o.side,
          type: o.type,
          quantity: o.quantity,
          ...(o.type === 'LIMIT' ? { price: o.price } : {}),
          dryRun: false,
        })
        const out = JSON.parse(String(rawOut)) as Order

        expect(receivedRequests).toHaveLength(1)
        expect(receivedRequests[0]?.side).toBe(o.side.toLowerCase())
        expect(receivedRequests[0]?.type).toBe(o.type.toLowerCase())
        expect(receivedRequests[0]?.dryRun).toBe(false)

        expect(sentBodies).toHaveLength(1)
        expect(sentBodies[0]?.side).toBe(o.side.toLowerCase())
        expect(sentBodies[0]?.type).toBe(o.type.toLowerCase())
        expect(out.id).toBe(`alp-${o.orderId}`)
        expect(out.dryRun).toBe(false)
        verified += 1
      },
      { seed: 0x0088a001, runs: 40 },
    )
    expect(verified).toBe(40)
  })

  it('operator resolves runtime Config defaults from Alpaca dataplane export for partial patch rows (BUG-273)', () => {
    // Given: arbitrary partial dataplane config overrides (with enabled: true)
    const partialGen = gen.record({
      env: gen.option(gen.constantFrom('demo' as const, 'live' as const)),
      dryRun: gen.option(gen.bool()),
    })

    // When / Then: Cordis resolveConfig fills all defaults from dataplane.Config and apply activates both registries
    let verified = 0
    assertProperty(
      partialGen,
      (p) => {
        const patchConfig: Record<string, unknown> = { enabled: true }
        if (p.env !== undefined) patchConfig.env = p.env
        if (p.dryRun !== undefined) patchConfig.dryRun = p.dryRun

        const resolved = resolveConfig(dataplane as never, patchConfig) as ConfigType
        expect(dataplane.Config).toBeDefined()
        expect(resolved.enabled).toBe(true)
        expect(resolved.env).toBe(p.env ?? 'demo')
        expect(resolved.dryRun).toBe(p.dryRun ?? true)
        expect(resolved.liveTrading).toBe(false)
        expect(resolved.apiKeyRef).toBe('ALPACA_API_KEY')
        expect(resolved.demoApiKeyRef).toBe('ALPACA_PAPER_API_KEY')

        const registeredMarkets: string[] = []
        const registeredTrades: string[] = []
        const ctx = {
          get: (key: string) => {
            if (key === 'tradingMarketDataRegistry') {
              return { register: (m: string, pr: string) => { registeredMarkets.push(`${m}:${pr}`); return () => {} } }
            }
            if (key === 'tradingTradeRegistry') {
              return { register: (m: string, pr: string) => { registeredTrades.push(`${m}:${pr}`); return () => {} } }
            }
            return undefined
          },
          isolate: () => ({ reflect: { provide: () => {} } }),
          effect: (fn: () => () => void) => { fn() },
          reflect: { provide: () => {} },
        } as unknown as Context
        dataplane.apply(ctx, resolved)
        expect(registeredMarkets).toEqual(['us:alpaca'])
        expect(registeredTrades).toEqual(['us:alpaca'])
        verified += 1
      },
      { seed: 0x0273a001, runs: 30 },
    )
    expect(verified).toBe(30)
  })
})
