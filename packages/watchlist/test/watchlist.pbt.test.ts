/**
 * Property-Based Tests for @dshtrading/watchlist (A-BATCH-03-STORES-DOMAINS).
 *
 * Covers historical bugs:
 * - BUG-106: Removing default seed stocks materializes customized remainder and clearing all rows stays [] (never resurrects WATCHLIST_SEEDS).
 * - BUG-134: Agent watchlist tools and GUI/bridge consumers sharing one WatchlistStoreService observe identical rows, groups, and selection.
 */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, gen } from '../../test-support/src/pbt.ts'
import {
  createMemorySelectionStore,
  createMemoryWatchlistGroupsStore,
  createMemoryWatchlistStore,
  effectiveWatchlistRows,
  WATCHLIST_SEEDS,
  watchlistRowSource,
} from '../src/index.ts'
import {
  createWatchlistAddTool,
  createWatchlistGroupAssignTool,
  createWatchlistGroupCreateTool,
  createWatchlistListTool,
  createWatchlistRemoveTool,
  createWatchlistSelectTool,
  TRADING_WATCHLIST_KEY,
  WatchlistStoreService,
} from '../src/plugin.ts'

const SEED_MARKETS = Object.keys(WATCHLIST_SEEDS).filter((m) => (WATCHLIST_SEEDS[m]?.length ?? 0) > 0)

describe('watchlist property invariants (BUG-106, BUG-134)', () => {
  it('operator verifies removing default seeds materializes remainder and clearing to empty never resurrects seeds (BUG-106)', async () => {
    // Given arbitrary seed markets and random removal subsets including full removal to []
    const caseArb = gen.record({
      market: gen.constantFrom(...SEED_MARKETS),
      removeAll: gen.bool(),
      dropMask: gen.array(gen.bool(), { minLength: 10, maxLength: 10 }),
    })

    // When removing selected default seeds sequentially from an uncustomized store
    // Then each removal returns true, source switches to 'custom', and emptying all rows leaves [] forever (no seed resurrection)
    await assertAsyncProperty(caseArb, async ({ market, removeAll, dropMask }) => {
      const seeds = WATCHLIST_SEEDS[market] ?? []
      expect(seeds.length).toBeGreaterThan(0)
      const store = createMemoryWatchlistStore()

      // Before customization, source is 'seed' and effective rows equal WATCHLIST_SEEDS[market]
      expect(watchlistRowSource(await store.list(), market)).toBe('seed')
      expect(effectiveWatchlistRows(await store.list(), market).map((r) => r.symbol)).toEqual(seeds.map((s) => s.symbol))

      const toRemove = removeAll
        ? seeds.map((s) => s.symbol)
        : seeds.filter((_, idx) => dropMask[idx % dropMask.length]).map((s) => s.symbol)
      if (toRemove.length === 0) toRemove.push(seeds[0]!.symbol)

      for (const sym of toRemove) {
        expect(await store.remove(market, sym)).toBe(true)
        // Second removal of same symbol is a no-op
        expect(await store.remove(market, sym)).toBe(false)
      }

      const mapAfter = await store.list()
      expect(watchlistRowSource(mapAfter, market)).toBe('custom')
      const expectedRemainder = seeds.map((s) => s.symbol).filter((sym) => !toRemove.includes(sym))
      expect(effectiveWatchlistRows(mapAfter, market).map((r) => r.symbol)).toEqual(expectedRemainder)

      if (removeAll) {
        expect(mapAfter[market]).toEqual([])
        expect(effectiveWatchlistRows(mapAfter, market)).toEqual([])
      }
    }, { seed: 0x106a0001, runs: 60, label: 'BUG-106-seed-removal-no-resurrection' })
  })

  it('operator verifies agent tools and bridge sharing one WatchlistStoreService observe identical rows, groups, and selection (BUG-134)', async () => {
    // Given arbitrary sequences of add, remove, group-create/assign, and select operations
    const opArb = gen.array(
      gen.record({
        kind: gen.constantFrom('add' as const, 'remove' as const, 'select' as const, 'groupAssign' as const),
        market: gen.constantFrom('crypto', 'us', 'cn', 'hk'),
        symbol: gen.constantFrom('BTCUSDT', 'ETHUSDT', 'AAPL', 'MSFT', '600519.SH', '00700.HK'),
      }),
      { minLength: 1, maxLength: 15 },
    )

    // When mutating via agent tools while reading from the shared Cordis tradingWatchlist singleton
    // Then watchlist_list tool output and tradingWatchlist service state stay strictly identical after every operation
    await assertAsyncProperty(opArb, async (ops) => {
      const ctx = new Context()
      const deps = {
        watchlists: createMemoryWatchlistStore(),
        selection: createMemorySelectionStore(),
        groups: createMemoryWatchlistGroupsStore(),
      }
      new WatchlistStoreService(ctx, deps)
      const svc = (ctx as unknown as { get(k: string, strict?: boolean): WatchlistStoreService })
        .get(TRADING_WATCHLIST_KEY, false)
      expect(svc).toBeInstanceOf(WatchlistStoreService)

      const listTool = createWatchlistListTool(deps)
      const addTool = createWatchlistAddTool(deps)
      const removeTool = createWatchlistRemoveTool(deps)
      const selectTool = createWatchlistSelectTool(deps)
      const groupCreateTool = createWatchlistGroupCreateTool(deps)
      const groupAssignTool = createWatchlistGroupAssignTool(deps)

      const created = JSON.parse(await groupCreateTool.execute({ name: 'Core' } as never, {} as never) as string) as { id: string }
      const groupId = created.id

      for (const op of ops) {
        if (op.kind === 'add') {
          await addTool.execute({ market: op.market, symbol: op.symbol } as never, {} as never)
        } else if (op.kind === 'remove') {
          await removeTool.execute({ market: op.market, symbol: op.symbol } as never, {} as never)
        } else if (op.kind === 'select') {
          await selectTool.execute({ market: op.market, symbol: op.symbol } as never, {} as never)
        } else {
          await groupAssignTool.execute({ id: groupId, market: op.market, symbol: op.symbol, member: true } as never, {} as never)
        }

        // Cross-check tool view vs bridge-consumed singleton store view
        const toolView = JSON.parse(await listTool.execute({} as never, {} as never) as string) as {
          watchlists: Record<string, Array<{ symbol: string; groups?: string[] }>>
          selection: { market: string; symbol: string } | null
          groups: Array<{ id: string; name: string }>
        }
        const rawMap = await svc.store.list()
        const rawSel = await svc.selection.get()
        const rawGroups = await svc.groups.list()

        expect(toolView.selection).toEqual(rawSel.instrument)
        expect(toolView.groups.map((g) => ({ id: g.id, name: g.name })))
          .toEqual(rawGroups.map((g) => ({ id: g.id, name: g.name })))
        for (const m of ['crypto', 'us', 'cn', 'hk']) {
          expect(toolView.watchlists[m]).toEqual(effectiveWatchlistRows(rawMap, m))
        }
      }
    }, { seed: 0x134a0001, runs: 30, label: 'BUG-134-shared-watchlist-singleton' })
  })
})
