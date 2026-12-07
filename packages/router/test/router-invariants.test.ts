import { Context as CordisContext } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { MarketRouterService, type Config as RouterConfig } from '../src/index.ts'

describe('router notify invariants (CE-29)', () => {
  it('operator: notify returns true and notifies watchers on market deletion and tradeProvider-only switches', () => {
    // Given a router primed with crypto (okx/okx) and us (yahoo)
    let cfg: RouterConfig = {
      markets: {
        crypto: { provider: 'okx', tradeProvider: 'okx' },
        us: { provider: 'yahoo' },
      },
    }
    const router = new MarketRouterService(new CordisContext() as never, { get: () => cfg })
    expect(router.notify()).toBe(true)
    const calls: Array<{ next: string | undefined; prev: string | undefined }> = []
    router.watch((next, prev) => calls.push({ next, prev }))

    // When deleting the us market, then switching only crypto.tradeProvider, then reverting it, then notifying unchanged
    cfg = { markets: { crypto: { provider: 'okx', tradeProvider: 'okx' } } }
    const changedOnDelete = router.notify()
    cfg = { markets: { crypto: { provider: 'okx', tradeProvider: 'binance' } } }
    const changedOnTradeSwitch = router.notify()
    cfg = { markets: { crypto: { provider: 'okx' } } }
    const changedOnTradeRevert = router.notify()
    const changedWhenSame = router.notify()

    // Then deletion, trade switch, and revert each return true and invoke watchers; unchanged returns false
    expect(changedOnDelete).toBe(true)
    expect(changedOnTradeSwitch).toBe(true)
    expect(changedOnTradeRevert).toBe(true)
    expect(changedWhenSame).toBe(false)
    expect(calls).toEqual([
      { next: undefined, prev: 'yahoo' },
      { next: 'binance', prev: 'okx' },
      { next: 'okx', prev: 'binance' },
    ])
  })
})
