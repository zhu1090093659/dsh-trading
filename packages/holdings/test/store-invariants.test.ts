import { describe, expect, it } from 'vitest'
import { createEmptyBook, createHoldingsStore } from '../src/store-core.ts'

describe('holdings conservation invariants (CE-09)', () => {
  it('user: confirm deduplicates repeated staged IDs and conserves total count and position size', async () => {
    // Given a holdings store with staged positions
    let book = createEmptyBook()
    const store = createHoldingsStore({
      load: async () => book,
      flush: async (next) => { book = next },
    })
    const staged = await store.stage([
      { symbol: 'BTC', market: 'crypto', size: 2, entryPrice: 60000, currency: 'USD', source: 'manual' },
      { symbol: 'ETH', market: 'crypto', size: 5, entryPrice: 3000, currency: 'USD', source: 'manual' },
    ])
    const [btcId, ethId] = staged.ids
    // When confirming with repeated IDs alongside unknown IDs
    const confirmed = await store.confirm([btcId!, btcId!, 'missing-id', ethId!, btcId!])
    const snap = await store.snapshot()
    const totalSize = snap.holdings.reduce((sum, h) => sum + h.size, 0)
    const uniqueIds = new Set(snap.holdings.map((h) => h.id))
    // Then each staged item moves once, total size is conserved, and all holding IDs stay unique
    expect(confirmed.confirmed).toEqual([btcId, ethId])
    expect(snap.staged).toHaveLength(0)
    expect(snap.holdings).toHaveLength(2)
    expect(uniqueIds.size).toBe(2)
    expect(totalSize).toBe(7)
    // When confirming the same IDs again
    const retry = await store.confirm([btcId!, btcId!])
    // Then it is a no-op with unchanged revision
    expect(retry.confirmed).toEqual([])
    expect(retry.revision).toBe(confirmed.revision)
  })
})
