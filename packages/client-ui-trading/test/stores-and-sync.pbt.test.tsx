/**
 * Deterministic property-based regression tests for A-BATCH-06-CLIENT-UI-TRADING (Part 3/3: Stores, Sync, Panels & Resilience).
 * Covers 15 historical bugs: BUG-044, BUG-083, BUG-129, BUG-130, BUG-152, BUG-169, BUG-172,
 * BUG-173, BUG-184, BUG-258, BUG-280, BUG-282, BUG-325, BUG-333, BUG-355.
 *
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { UTCTimestamp } from 'lightweight-charts'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { createIndicatorRegistry, type AuxSeriesKey, type IndicatorDefinition, type IndicatorInstance } from '@dshtrading/indicators'
import { assertAsyncProperty, assertProperty, assertStateMachine, gen, type StateMachineCommand } from '../../test-support/src/pbt.ts'
import { apply } from '../src/client/index.ts'
import { paperTradingStore } from '../src/client/paper-trading-store.ts'
import {
  applyLocalMembership,
  createSelectionStore,
  createWatchlistGroupsStore,
  createWatchlistStore,
  rowsFor,
} from '../src/client/store.ts'
import { createChartStateStore } from '../src/client/chart-state.ts'
import { displayTickerEqual, pruneRecord } from '../src/client/MarketSidebar.tsx'
import { MacroPanel } from '../src/client/MacroPanel.tsx'
import { currentSessionId } from '../src/client/current-session.ts'
import { isResidentPollMarket, residentPollMs, residentTargetKeys } from '../src/client/quote-budget.ts'
import { createAuxRequestGuard } from '../src/client/aux-series.ts'
import { mergeAuxSeriesState, type AuxSeriesState } from '../src/client/useAuxSeries.ts'
import { createCustomIndicatorLoader } from '../src/client/indicator-load.ts'
import { HomeHistory } from '../src/client/HomeHistory.tsx'
import {
  INTRADAY_VIEW_INTERVAL,
  computeIntradayColorTicks,
  computeSymmetricBounds,
  matchSyncedBarIndex,
  resolveCellIntervalForMarket,
  selectIntradayKlines,
} from '../src/client/multi-quote-intraday.ts'
import { wireHostWatchlistSync } from '../src/client/host-watchlist-sync.ts'
import type { Instrument, Kline, MarketId, Ticker, WatchlistGroupMeta } from '../src/client/types.ts'

const storageBacking = new Map<string, string>()
const memoryStorage: Storage = {
  get length() { return storageBacking.size },
  clear() { storageBacking.clear() },
  getItem(key: string) { return storageBacking.get(key) ?? null },
  key(index: number) { return [...storageBacking.keys()][index] ?? null },
  removeItem(key: string) { storageBacking.delete(key) },
  setItem(key: string, value: string) { storageBacking.set(key, String(value)) },
}

function installMemoryStorage(): void {
  storageBacking.clear()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: memoryStorage })
  Object.defineProperty(window, 'localStorage', { configurable: true, value: memoryStorage })
}

beforeEach(() => {
  installMemoryStorage()
})

afterEach(() => {
  cleanup()
  document.querySelectorAll('[data-composer-seat]').forEach(el => el.remove())
})

describe('A-BATCH-06 PBT: stores, sync, panels and resilience', () => {
  it('user clicking session actions resolves uiWorkspace lazily without crashing when absent and delegates when present (BUG-044)', () => {
    // Given host contexts that either expose uiWorkspace.{startSession,openSession} or omit uiWorkspace
    const caseArb = gen.record({
      hasWorkspace: gen.bool(),
      sessionId: gen.string({ minLength: 3, maxLength: 16, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789-' }),
    })

    // When applying client plugin and invoking startNewSession / openSession on the registered session-rail injector
    // Then ctx.get('uiWorkspace', false) is never called eagerly during apply, absent service never throws, and present service is invoked
    const prevFetch = globalThis.fetch
    globalThis.fetch = (async () => new Response(JSON.stringify({ indicators: [], groups: [], pinned: [], watchlists: {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch
    try {
      assertProperty(
        caseArb,
        ({ hasWorkspace, sessionId }) => {
          let getCalls = 0
          let startCalls = 0
          const opened: string[] = []
          const registered = new Map<string, () => Record<string, unknown>>()
          const effects: Array<() => void> = []

          const fakeCtx = {
            locale: {
              bind: () => (k: string) => k,
              register: () => () => {},
            },
            effect(fn: () => (() => void) | void) {
              const dispose = fn()
              if (typeof dispose === 'function') effects.push(dispose)
            },
            get(key: string, _required?: boolean) {
              if (key === 'uiWorkspace') {
                getCalls += 1
                if (!hasWorkspace) return undefined
                return {
                  startSession: () => { startCalls += 1 },
                  openSession: (id: string) => { opened.push(id) },
                  forkSession: async () => {},
                  archiveSession: async () => {},
                }
              }
              return undefined
            },
            sessions: {},
            reflect: { provide: () => {} },
            inject: () => {},
            slots: {
              onEntryError: () => {},
              inject(_slot: string, provider: () => unknown) {
                const res = provider()
                if (res && typeof (res as Iterator<unknown>).next === 'function') {
                  for (const _item of res as Iterable<unknown>) { /* consume generator */ }
                }
              },
              register(meta: { id?: string; inject?: () => Record<string, unknown> }) {
                if (meta.id && meta.inject) registered.set(meta.id, meta.inject)
                return () => {}
              },
            },
          }

          apply(fakeCtx as never)
          expect(getCalls).toBe(0)

          const railInject = registered.get('dshtrading-session-rail')
          expect(railInject).toBeDefined()
          const injected = railInject!() as { startNewSession: () => void; openSession: (id: string) => void }
          injected.startNewSession()
          injected.openSession(sessionId)

          expect(getCalls).toBe(2)
          if (hasWorkspace) {
            expect(startCalls).toBe(1)
            expect(opened).toEqual([sessionId])
          } else {
            expect(startCalls).toBe(0)
            expect(opened).toEqual([])
          }
          for (const dispose of effects) dispose()
        },
        { seed: 0x6044, runs: 25, label: 'BUG-044 lazy uiWorkspace resolution' },
      )
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  it('user trading in paper mode continues cleanly in-memory even when window.localStorage throws or lacks methods (BUG-083)', () => {
    // Given broken localStorage descriptors (throwing SecurityError / QuotaExceededError or missing setItem/getItem)
    const caseArb = gen.record({
      mode: gen.constantFrom<'throw' | 'missing'>('throw', 'missing'),
      price: gen.float(10, 500),
      qty: gen.int(1, 20),
      markBump: gen.float(-5, 25),
    })

    // When resetting account, placing buy/sell orders, and updating mark prices
    // Then every operation succeeds in-memory without throwing and maintains exact cash/position accounting
    try {
      assertProperty(
        caseArb,
        ({ mode, price, qty, markBump }) => {
          const brokenStorage = mode === 'throw'
            ? {
                getItem() { throw new Error('SecurityError: storage denied') },
                setItem() { throw new Error('QuotaExceededError: storage full') },
                removeItem() { throw new Error('SecurityError') },
                clear() {},
                key() { return null },
                length: 0,
              }
            : {}
          Object.defineProperty(window, 'localStorage', { configurable: true, value: brokenStorage })

          const initialCash = 1_000_000
          paperTradingStore.resetAccount(initialCash)
          const buy = paperTradingStore.placeOrder({
            symbol: 'AAPL', side: 'buy', type: 'market', quantity: qty, currentPrice: price, market: 'us',
          })
          expect(buy.status).toBe('filled')
          expect(paperTradingStore.getAccount().cash).toBeCloseTo(initialCash - qty * price, 4)

          const nextPrice = Math.max(0.5, price + markBump)
          paperTradingStore.updatePrices({ AAPL: nextPrice })
          expect(paperTradingStore.getPositions()[0]?.markPrice).toBe(nextPrice)

          const sell = paperTradingStore.placeOrder({
            symbol: 'AAPL', side: 'sell', type: 'market', quantity: qty, currentPrice: nextPrice, market: 'us',
          })
          expect(sell.status).toBe('filled')
          expect(paperTradingStore.getPositions()).toHaveLength(0)
        },
        { seed: 0x6083, runs: 50, label: 'BUG-083 paper-trading-store resilient to broken localStorage' },
      )
    } finally {
      installMemoryStorage()
      paperTradingStore.resetAccount()
    }
  })

  it('user re-adding an existing symbol while viewing a group keeps row count constant and attaches group membership idempotently (BUG-129)', () => {
    // Given an existing symbol in a market watchlist and an active group id
    const caseArb = gen.record({
      market: gen.constantFrom<MarketId>('cn', 'hk', 'us', 'crypto'),
      symbol: gen.constantFrom('600519.SH', '00700.HK', 'AAPL', 'BTCUSDT'),
      groupId: gen.string({ minLength: 2, maxLength: 10, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789_' }),
      repeats: gen.int(1, 4),
    })

    // When adding the same symbol repeatedly and applying group membership repeatedly
    // Then watchlist row count never duplicates and the group id appears exactly once in row.groups
    assertProperty(
      caseArb,
      ({ market, symbol, groupId, repeats }) => {
        localStorage.clear()
        const store = createWatchlistStore()
        const inst: Instrument = { market, symbol, name: `Name-${symbol}` }
        store.add(market, inst)
        const baseCount = rowsFor(store.getSnapshot(), market).length

        for (let i = 0; i < repeats; i++) {
          store.add(market, inst)
          applyLocalMembership(store, market, groupId, symbol, true)
        }
        const rows = rowsFor(store.getSnapshot(), market)
        expect(rows).toHaveLength(baseCount)
        const target = rows.find(r => r.symbol === symbol)
        expect(target).toBeDefined()
        const groupOccurrences = (target?.groups ?? []).filter(g => g === groupId).length
        expect(groupOccurrences).toBe(1)
      },
      { seed: 0x6129, runs: 60, label: 'BUG-129 idempotent watchlist add and group attachment' },
    )
  })

  it('user receiving updated host group snapshots always sees activeGroupId reset to null when removed and preserved when present (BUG-130)', async () => {
    // Given sequences of host group registries and an active group selection synced via wireHostWatchlistSync
    const groupIdArb = gen.constantFrom('g_1', 'g_2', 'g_3', 'g_4', 'g_5')
    const snapshotArb = gen.array(groupIdArb, { minLength: 0, maxLength: 5 })
    const prevFetch = globalThis.fetch

    // When wireHostWatchlistSync pulls updated host groups where activeGroupId disappears vs remains
    // Then activeGroupId resets to null iff removed from host groups, and is always null or in state.groups
    try {
      await assertAsyncProperty(
        gen.tuple(snapshotArb, groupIdArb, snapshotArb),
        async ([firstIds, selectedId, secondIds]) => {
          localStorage.clear()
          const makeGroups = (ids: readonly string[]): WatchlistGroupMeta[] =>
            [...new Set(ids)].map((id, idx) => ({ id, name: `G-${id}`, createdAt: 1000 + idx }))

          const g1 = makeGroups(firstIds)
          const g2 = makeGroups(secondIds)
          const watchlists = createWatchlistStore()
          const selection = createSelectionStore()
          const groups = createWatchlistGroupsStore()

          groups.applyHost(g1, [])
          if (g1.some(g => g.id === selectedId)) {
            groups.setActiveGroup(selectedId)
            expect(groups.getSnapshot().activeGroupId).toBe(selectedId)
          }

          let groupsFetched = false
          globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = String(input)
            if (url.includes('/watchlist-groups')) {
              groupsFetched = true
              return new Response(JSON.stringify({ groups: g2, pinned: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
            }
            if (url.includes('/watchlists')) {
              return new Response(JSON.stringify({ watchlists: { us: [{ market: 'us', symbol: 'AAPL', name: 'AAPL' }] } }), { status: 200, headers: { 'content-type': 'application/json' } })
            }
            return new Response(JSON.stringify({ instrument: null }), { status: 200, headers: { 'content-type': 'application/json' } })
          }) as typeof fetch

          const dispose = wireHostWatchlistSync({ watchlists, selection, groups })
          try {
            await waitFor(() => {
              expect(groupsFetched).toBe(true)
              expect(groups.getSnapshot().groups).toEqual(g2)
            }, { interval: 1 })
            const active = groups.getSnapshot().activeGroupId
            if (g1.some(g => g.id === selectedId) && g2.some(g => g.id === selectedId)) {
              expect(active).toBe(selectedId)
            } else {
              expect(active).toBeNull()
            }
            expect(active === null || g2.some(g => g.id === active)).toBe(true)
          } finally {
            dispose()
          }
        },
        { seed: 0x6130, runs: 25, label: 'BUG-130 dangling activeGroupId resets on host sync' },
      )
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  it('user adding and removing watchlist symbols sees sidebar maps pruned to live keys and timestamp-only quote churn ignored (BUG-152)', () => {
    // Given arbitrary record maps, live symbol subsets, and ticker snapshots differing only in timestamp
    const keyPool = ['us:AAPL', 'us:NVDA', 'cn:600519.SH', 'hk:00700.HK', 'crypto:BTCUSDT', 'futures:AU0'] as const
    const caseArb = gen.record({
      mapMask: gen.array(gen.bool(), { minLength: keyPool.length, maxLength: keyPool.length }),
      liveMask: gen.array(gen.bool(), { minLength: keyPool.length, maxLength: keyPool.length }),
      price: gen.float(1, 5000),
      prevClose: gen.float(1, 5000),
      ts1: gen.int(1_700_000_000, 1_750_000_000),
      ts2: gen.int(1_700_000_000, 1_750_000_000),
      delta: gen.float(0.01, 10),
    })

    // When pruning sidebar records and comparing tickers with displayTickerEqual
    // Then pruned keys are exact intersection (identity preserved if none dropped) and timestamp-only churn compares equal
    assertProperty(
      caseArb,
      ({ mapMask, liveMask, price, prevClose, ts1, ts2, delta }) => {
        const current: Record<string, number> = {}
        const live = new Set<string>()
        keyPool.forEach((k, i) => {
          if (mapMask[i]) current[k] = i + 1
          if (liveMask[i]) live.add(k)
        })
        const pruned = pruneRecord(current, live)
        const prunedKeys = Object.keys(pruned)
        expect(prunedKeys.length).toBeLessThanOrEqual(live.size)
        for (const k of prunedKeys) {
          expect(live.has(k)).toBe(true)
          expect(pruned[k]).toBe(current[k])
        }
        const allKept = Object.keys(current).every(k => live.has(k))
        if (allKept) expect(pruned).toBe(current)

        const baseTicker: Ticker = { symbol: 'AAPL', name: 'Apple', price, prevClose, changePercent: 1.5, timestamp: ts1 }
        const sameDisplay: Ticker = { ...baseTicker, timestamp: ts2 }
        const diffDisplay: Ticker = { ...baseTicker, price: price + delta, timestamp: ts2 }
        expect(displayTickerEqual(baseTicker, sameDisplay)).toBe(true)
        expect(displayTickerEqual(baseTicker, diffDisplay)).toBe(false)
        expect(displayTickerEqual(undefined, baseTicker)).toBe(false)
      },
      { seed: 0x6152, runs: 80, label: 'BUG-152 sidebar record pruning and ticker equality' },
    )
  })

  it('user opening MacroPanel requests limit=400 and renders weekly calendar payloads beyond 250 items without truncation (BUG-169)', async () => {
    // Given weekly macro calendar payloads of sizes 255..320 (all > 250)
    const countArb = gen.constantFrom(255, 280, 320)
    const prevFetch = globalThis.fetch
    try {
      await assertAsyncProperty(
        countArb,
        async (count) => {
          const requestedUrls: string[] = []
          const entries = Array.from({ length: count }, (_, i) => ({
            publishedAt: new Date(Date.UTC(2026, 3, 1, 0, i)).toISOString(),
            region: '美国',
            title: `Event-${i}`,
            star: 3,
          }))
          globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = String(input)
            requestedUrls.push(url)
            if (url.includes('/macro/calendar')) {
              return new Response(JSON.stringify({ items: entries }), { status: 200, headers: { 'content-type': 'application/json' } })
            }
            return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
          }) as typeof fetch

          const view = render(<MacroPanel t={k => k} onClose={() => {}} />)
          await waitFor(() => {
            expect(view.container.textContent).toContain(`Event-${count - 1}`)
          }, { interval: 1 })
          expect(requestedUrls.some(u => u.includes('/macro/calendar') && u.includes('limit=400'))).toBe(true)
          expect(view.container.textContent).toContain('Event-0')
          view.unmount()
        },
        { seed: 0x6169, runs: 3, label: 'BUG-169 macro calendar limit 400 preserves >250 rows' },
      )
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  it('user receiving host selection updates immediately mirrors the selection to localStorage for reload recovery (BUG-172)', () => {
    // Given arbitrary Instrument values across markets
    const instArb = gen.record({
      market: gen.constantFrom<MarketId>('cn', 'hk', 'us', 'crypto', 'futures', 'global'),
      symbol: gen.string({ minLength: 2, maxLength: 10, alphabet: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.' }),
      name: gen.string({ minLength: 1, maxLength: 12 }),
    })

    // When applying host selection via selectionStore.applyHost
    // Then current snapshot and a freshly initialized selectionStore both match the applied instrument
    assertProperty(
      instArb,
      (inst) => {
        localStorage.clear()
        const store = createSelectionStore()
        store.applyHost(inst)
        expect(store.getSnapshot().instrument).toEqual(inst)
        const rehydrated = createSelectionStore()
        expect(rehydrated.getSnapshot().instrument).toEqual(inst)
      },
      { seed: 0x6172, runs: 80, label: 'BUG-172 selection applyHost mirrors localStorage' },
    )
  })

  it('user reloading after host sync re-hydrates deep-equal watchlist, groups, and chart-state snapshots from storage (BUG-173)', () => {
    // Given host snapshots for watchlist, watchlistGroups, and chart-state stores
    const caseArb = gen.record({
      symbol: gen.constantFrom('600519.SH', '00700.HK', 'AAPL', 'BTCUSDT'),
      groupName: gen.string({ minLength: 2, maxLength: 10, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789' }),
      pinned: gen.bool(),
      period: gen.int(5, 120),
    })

    // When calling applyHost on all three stores and creating fresh instances against the same localStorage
    // Then every freshly constructed store restores deep-equal state
    assertProperty(
      caseArb,
      ({ symbol, groupName, pinned, period }) => {
        localStorage.clear()
        const wl = createWatchlistStore()
        const hostWl = { us: [{ market: 'us' as const, symbol, name: symbol }] }
        wl.applyHost(hostWl)
        expect(createWatchlistStore().getSnapshot().us).toEqual(hostWl.us)

        const groups = createWatchlistGroupsStore()
        const hostGroups: WatchlistGroupMeta[] = [{ id: 'g_sync', name: groupName, createdAt: 1700000000 }]
        const hostPinned = pinned ? [`us:${symbol}`] : []
        groups.applyHost(hostGroups, hostPinned)
        const groupsRehydrated = createWatchlistGroupsStore().getSnapshot()
        expect(groupsRehydrated.groups).toEqual(hostGroups)
        expect(groupsRehydrated.pinned).toEqual(hostPinned)

        const registry = createIndicatorRegistry()
        const chart = createChartStateStore(registry)
        const hostInstances: IndicatorInstance[] = [{ id: 'ma', params: { n1: period } }]
        chart.applyHost(hostInstances)
        expect(createChartStateStore(registry).getSnapshot().instances).toEqual(hostInstances)
      },
      { seed: 0x6173, runs: 60, label: 'BUG-173 watchlist/groups/chart applyHost storage mirror' },
    )
  })

  it('user navigating multi-session workspaces extracts active mainView session id safely from arbitrary SessionListState (BUG-184)', () => {
    // Given arbitrary session tables with varying mainView retain counts (undefined, 0, negative, positive)
    const entryArb = gen.record({
      id: gen.string({ minLength: 2, maxLength: 10, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789' }),
      mainView: gen.option(gen.int(-2, 4), 0.35),
    })

    // When calling currentSessionId(list)
    // Then it returns an id whose mainView > 0 iff at least one such session exists, otherwise undefined
    assertProperty(
      gen.array(entryArb, { minLength: 0, maxLength: 8 }),
      (entries) => {
        const byId: Record<string, { id: string; retainedBy: Record<string, number | undefined> }> = {}
        for (const e of entries) {
          byId[e.id] = {
            id: e.id,
            retainedBy: e.mainView === undefined ? {} : { mainView: e.mainView },
          }
        }
        const list = { phase: 'ready', byId } as unknown as SessionListState
        const resolved = currentSessionId(list)
        const retained = Object.values(byId).filter(s => (s.retainedBy.mainView ?? 0) > 0).map(s => s.id)
        if (retained.length === 0) {
          expect(resolved).toBeUndefined()
        } else {
          expect(resolved).toBeDefined()
          expect(retained).toContain(resolved!)
        }
      },
      { seed: 0x6184, runs: 80, label: 'BUG-184 currentSessionId from mainView retain count' },
    )
  })

  it('operator enforcing Jin10 quote budget disables ambient resident polling for global market while preserving intervals for all other markets (BUG-258)', () => {
    // Given all market ids plus undefined, positive polling intervals, and mixed market:symbol CSV lists
    const marketArb = gen.constantFrom<MarketId | undefined>('crypto', 'us', 'cn', 'hk', 'futures', 'global', undefined)
    const intervalArb = gen.int(1000, 60_000)
    const keyListArb = gen.array(
      gen.tuple(gen.constantFrom<MarketId>('crypto', 'us', 'cn', 'hk', 'futures', 'global'), gen.constantFrom('XAUUSD', 'AAPL', '600519.SH', 'BTCUSDT')),
      { minLength: 0, maxLength: 10 },
    )

    // When evaluating isResidentPollMarket, residentPollMs, and residentTargetKeys
    // Then 'global' and undefined always disable polling (null), other markets keep intervalMs, and global:* is stripped from CSV
    assertProperty(
      gen.tuple(marketArb, intervalArb, keyListArb),
      ([market, intervalMs, pairs]) => {
        const expectedResident = market !== undefined && market !== 'global'
        expect(isResidentPollMarket(market)).toBe(expectedResident)
        expect(residentPollMs(market, intervalMs)).toBe(expectedResident ? intervalMs : null)

        const csv = pairs.map(([m, s]) => `${m}:${s}`).join(',')
        const filtered = residentTargetKeys(csv)
        const expectedCsv = pairs.filter(([m]) => m !== 'global').map(([m, s]) => `${m}:${s}`).join(',')
        expect(filtered).toBe(expectedCsv)
        if (filtered !== '') {
          for (const entry of filtered.split(',')) {
            expect(entry.startsWith('global:')).toBe(false)
          }
        }
      },
      { seed: 0x6258, runs: 80, label: 'BUG-258 global market zero resident polling budget' },
    )
  })

  it('user refreshing aux series with empty payload preserves prior live provenance and rejects stale request generations (BUG-280)', () => {
    // Given an existing AuxSeriesState with live provenance followed by an empty/undefined refresh on the same request
    const keyArb = gen.constantFrom<AuxSeriesKey>('cn-active-buy', 'hk-connect-holding', 'cn-etf-rescue-depth')
    const caseArb = gen.record({
      key: keyArb,
      value: gen.float(-100, 100),
      emptyKind: gen.constantFrom<'undefined' | 'empty'>('undefined', 'empty'),
    })

    // When merging empty refresh via mergeAuxSeriesState and checking request guard generation turnover
    // Then same-request empty refresh preserves series and liveKeys; different-request clears them; stale guard handle turns false
    assertProperty(
      caseArb,
      ({ key, value, emptyKind }) => {
        const existingPoints = [{ date: 1700000000000, value }]
        const prev: AuxSeriesState = {
          request: 'cn:600519.SH',
          keys: [key],
          series: { [key]: existingPoints },
          liveKeys: [key],
        }
        const emptySnapshot = emptyKind === 'undefined'
          ? { points: undefined, live: false }
          : { points: [], live: false }

        const sameReq = mergeAuxSeriesState(prev, 'cn:600519.SH', [key], [[key, emptySnapshot]])
        expect(sameReq.series[key]).toEqual(existingPoints)
        expect(sameReq.liveKeys).toContain(key)

        const diffReq = mergeAuxSeriesState(prev, 'cn:000001.SZ', [key], [[key, emptySnapshot]])
        expect(diffReq.series[key]).toBeUndefined()
        expect(diffReq.liveKeys).toEqual([])

        const guard = createAuxRequestGuard()
        const h1 = guard.start('cn:600519.SH')
        expect(h1.isCurrent()).toBe(true)
        const h2 = guard.start('cn:000001.SZ')
        expect(h1.isCurrent()).toBe(false)
        expect(h2.isCurrent()).toBe(true)
        // Re-selecting the original symbol must never resurrect h1
        const h3 = guard.start('cn:600519.SH')
        expect(h1.isCurrent()).toBe(false)
        expect(h2.isCurrent()).toBe(false)
        expect(h3.isCurrent()).toBe(true)
      },
      { seed: 0x6280, runs: 80, label: 'BUG-280 aux empty refresh preserves live provenance' },
    )
  })

  it('operator exercising custom indicator loader sees visible errors on fetch failure and clean recovery on retry without losing prior registrations (BUG-282)', async () => {
    // Given a stateful command sequence of bridge failure, validation failure, success, manual reload, and bridgeReady
    type Mode = 'ok' | 'bridge-fail' | 'invalid'
    interface LoaderModel {
      mode: Mode
      registeredIds: Set<string>
      loadedOnce: boolean
      failedKind: 'none' | 'retryable' | 'validation'
    }
    interface LoaderSut {
      loader: ReturnType<typeof createCustomIndicatorLoader>
      setMode: (m: Mode) => void
      registeredIds: Set<string>
      scheduled: Array<() => void>
    }

    const fakeDef: IndicatorDefinition = {
      id: 'custom-kdas',
      title: 'Custom KDAS',
      pane: 'main',
      params: [],
      compute: () => [],
    }

    type Cmd = StateMachineCommand<LoaderModel, LoaderSut>
    const cmdArb: ReturnType<typeof gen.oneOf<Cmd>> = gen.oneOf(
      gen.constant<Cmd>({
        name: 'load-ok',
        async run(model, sut) {
          sut.setMode('ok')
          model.mode = 'ok'
          await sut.loader.load()
          model.loadedOnce = true
          model.failedKind = 'none'
          model.registeredIds.add(fakeDef.id)
          expect(sut.loader.failure()).toBeNull()
          expect(sut.registeredIds.has(fakeDef.id)).toBe(true)
        },
      }),
      gen.constant<Cmd>({
        name: 'load-bridge-fail',
        async run(model, sut) {
          sut.setMode('bridge-fail')
          model.mode = 'bridge-fail'
          await sut.loader.load()
          model.failedKind = 'retryable'
          const fail = sut.loader.failure()
          expect(fail).not.toBeNull()
          expect(fail?.retryable).toBe(true)
          for (const id of model.registeredIds) expect(sut.registeredIds.has(id)).toBe(true)
        },
      }),
      gen.constant<Cmd>({
        name: 'load-validation-fail',
        async run(model, sut) {
          sut.setMode('invalid')
          model.mode = 'invalid'
          await sut.loader.load()
          model.failedKind = 'validation'
          const fail = sut.loader.failure()
          expect(fail).not.toBeNull()
          expect(fail?.retryable).toBe(false)
          expect(fail?.attempts).toBe(1)
        },
      }),
      gen.constant<Cmd>({
        name: 'reload-recover',
        async run(model, sut) {
          sut.setMode('ok')
          model.mode = 'ok'
          sut.loader.reload()
          await sut.loader.load()
          model.loadedOnce = true
          model.failedKind = 'none'
          model.registeredIds.add(fakeDef.id)
          expect(sut.loader.failure()).toBeNull()
        },
      }),
    )

    // When running deterministic state-machine traces against createCustomIndicatorLoader
    // Then failures are always surfaced visibly, prior registrations are preserved, and reload recovers to null failure
    await assertStateMachine(
      gen.array(cmdArb, { minLength: 1, maxLength: 8 }),
      () => ({ mode: 'ok' as Mode, registeredIds: new Set<string>(), loadedOnce: false, failedKind: 'none' as const }),
      () => {
        let mode: Mode = 'ok'
        const registeredIds = new Set<string>()
        const scheduled: Array<() => void> = []
        const loader = createCustomIndicatorLoader({
          fetchCustom: async () => {
            if (mode === 'bridge-fail') throw new Error('bridge offline')
            return [{ id: fakeDef.id }]
          },
          validate: async () => {
            if (mode === 'invalid') return { ok: false, reason: 'bad syntax' }
            return { ok: true, definition: fakeDef }
          },
          register: def => { registeredIds.add(def.id) },
          schedule: (_ms, run) => {
            scheduled.push(run)
            return () => {}
          },
          retryDelaysMs: [100, 200],
        })
        return { loader, setMode: m => { mode = m }, registeredIds, scheduled }
      },
      { seed: 0x6282, runs: 30, label: 'BUG-282 indicator-load failure visibility and recovery' },
    )
  })

  it('user opening blank hero sessions mounts HomeHistory portal cleanly even when composer seat mounts asynchronously or swaps (BUG-325)', async () => {
    // Given sequences where [data-composer-seat] mounts after HomeHistory render and later gets replaced by a new container
    const swapCountArb = gen.int(1, 3)
    const prevFetch = globalThis.fetch
    globalThis.fetch = (async () => new Response('{}', { status: 500 })) as typeof fetch
    try {
      await assertAsyncProperty(
        swapCountArb,
        async (swaps) => {
          const sessions = {
            phase: 'ready',
            byId: {
              s1: { id: 's1', blank: true, origin: 'user', running: false, updatedAt: 0, displayTitle: '', retainedBy: { mainView: 1 } },
            },
          }
          const workspaces = {
            items: [{ workspaceId: 'ws-1', title: 'Desk', path: '/tmp/ws-1', sessionIds: [], createdAt: '', updatedAt: '' }],
            archivedSessionIds: [],
            state: 'idle',
            phase: 'ready',
            error: null,
          }
          const props = {
            t: (k: string) => k,
            useSessions: (sel: (s: typeof sessions) => unknown) => sel(sessions),
            useWorkspaces: (sel: (s: typeof workspaces) => unknown) => sel(workspaces),
            openSession: () => {},
            startNewSession: () => {},
            renameSession: async () => {},
            forkSession: () => {},
            archiveSession: () => {},
            deleteWorkspace: async () => {},
          }

          // Render BEFORE [data-composer-seat] exists in DOM
          const view = render(<HomeHistory {...(props as never)} />)
          expect(document.querySelectorAll('[data-composer-seat]').length).toBe(0)

          let seat: HTMLDivElement | null = null
          for (let i = 0; i < swaps; i++) {
            seat?.remove()
            seat = document.createElement('div')
            seat.setAttribute('data-composer-seat', '')
            const inner = document.createElement('div')
            seat.appendChild(inner)
            document.body.appendChild(seat)

            await waitFor(() => {
              expect(document.querySelectorAll('button[aria-label="browser.ws.aria"]').length).toBe(1)
            }, { interval: 1 })
          }

          view.unmount()
          expect(document.querySelectorAll('button[aria-label="browser.ws.aria"]').length).toBe(0)
          seat?.remove()
        },
        { seed: 0x6325, runs: 4, label: 'BUG-325 HomeHistory async hero seat attach and swap' },
      )
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  it('user browsing MacroPanel calendar sees G3 regions by default and descending publishedAt order under both G3 and All filters (BUG-333)', async () => {
    // Given arbitrary macro calendar arrays with mixed timestamps and G3 + non-G3 regions
    const regionArb = gen.constantFrom('美国', '日本', '中国', '欧元区', '英国', '澳洲')
    const itemArb = gen.record({
      day: gen.int(1, 20),
      hour: gen.int(0, 23),
      minute: gen.int(0, 59),
      region: regionArb,
    })
    const listArb = gen.array(itemArb, { minLength: 2, maxLength: 12 })
    const g3Set = new Set(['美国', '日本', '中国'])

    const prevFetch = globalThis.fetch
    try {
      await assertAsyncProperty(
        listArb,
        async (rawItems) => {
          const entries = rawItems.map((it, idx) => ({
            publishedAt: new Date(Date.UTC(2026, 3, it.day, it.hour, it.minute, idx)).toISOString(),
            region: it.region,
            title: `Cal|${new Date(Date.UTC(2026, 3, it.day, it.hour, it.minute, idx)).toISOString()}|${it.region}`,
            star: 3,
          }))
          globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = String(input)
            if (url.includes('/macro/calendar')) {
              return new Response(JSON.stringify({ items: entries }), { status: 200, headers: { 'content-type': 'application/json' } })
            }
            return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
          }) as typeof fetch

          const view = render(<MacroPanel t={k => k} onClose={() => {}} />)
          await waitFor(() => {
            expect(view.container.textContent).not.toContain('macro.loading')
          }, { interval: 1 })

          const extractParsed = () =>
            Array.from(view.container.querySelectorAll('span'))
              .map(s => s.textContent ?? '')
              .filter(txt => txt.startsWith('Cal|'))
              .map(txt => {
                const [, iso, region] = txt.split('|')
                return { iso: iso!, region: region! }
              })

          const g3Rendered = extractParsed()
          const expectedG3Count = entries.filter(e => g3Set.has(e.region)).length
          expect(g3Rendered).toHaveLength(expectedG3Count)
          for (let i = 0; i < g3Rendered.length; i++) {
            expect(g3Set.has(g3Rendered[i]!.region)).toBe(true)
            if (i > 0) expect(g3Rendered[i - 1]!.iso >= g3Rendered[i]!.iso).toBe(true)
          }

          fireEvent.click(view.getByRole('button', { name: 'macro.regionAll' }))
          const allRendered = extractParsed()
          expect(allRendered).toHaveLength(entries.length)
          for (let i = 1; i < allRendered.length; i++) {
            expect(allRendered[i - 1]!.iso >= allRendered[i]!.iso).toBe(true)
          }
          view.unmount()
        },
        { seed: 0x6333, runs: 8, label: 'BUG-333 macro calendar region filter and descending sort' },
      )
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  it('user opening MultiQuote intraday view gracefully falls back on unsupported intervals, empty klines, or invalid refs without crashing (BUG-355)', () => {
    // Given arbitrary requested intervals, markets, bar arrays, reference prices, and crosshair sync timestamps
    const caseArb = gen.record({
      market: gen.constantFrom<MarketId>('cn', 'hk', 'us', 'crypto', 'futures', 'global'),
      requested: gen.oneOf(gen.constantFrom('intraday', '1m', '5m', '1d', '1w', '5d', '99x', '', 'bad'), gen.string({ minLength: 0, maxLength: 8 })),
      bars: gen.ohlcvBars({ minBars: 0, maxBars: 20, stepMs: 60_000 }),
      ref: gen.oneOf(gen.constantFrom<number | null | undefined>(null, undefined, 0, -5, Number.NaN), gen.float(1, 5000)),
      targetOffsetSec: gen.int(-600, 1800),
      maxDiffSec: gen.int(-10, 600),
    })

    // When invoking multi-quote intraday helpers across edge and runtime-fallback inputs
    // Then unsupported intervals fall back to 'intraday', empty/invalid refs degrade to null/[], and synced match respects maxDiffSec
    assertProperty(
      caseArb,
      ({ market, requested, bars, ref, targetOffsetSec, maxDiffSec }) => {
        const resolved = resolveCellIntervalForMarket(requested, market, undefined)
        expect(resolved.length).toBeGreaterThan(0)
        if (requested === '99x' || requested === '' || requested === 'bad') {
          expect(resolved).toBe(INTRADAY_VIEW_INTERVAL)
        }

        const klines: Kline[] = bars.map(b => ({
          openTime: b.openTime, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, closeTime: b.closeTime,
        }))
        const dayKlines = selectIntradayKlines(market, klines)
        expect(dayKlines.length).toBeLessThanOrEqual(klines.length)

        const bounds = computeSymmetricBounds(dayKlines, [], ref)
        const ticks = computeIntradayColorTicks(bounds, ref)
        if (dayKlines.length === 0 || ref == null || !Number.isFinite(ref) || ref <= 0) {
          expect(bounds).toBeNull()
          expect(ticks).toEqual([])
        } else {
          expect(bounds).not.toBeNull()
          expect(bounds!.minValue).toBeLessThan(ref)
          expect(bounds!.maxValue).toBeGreaterThan(ref)
          expect(ticks).toHaveLength(5)
          expect(ticks[2]!.direction).toBe('flat')
          expect(ticks[2]!.price).toBeCloseTo(ref, 9)
        }

        const tvBars = dayKlines.map(k => ({ time: Math.floor(k.openTime / 1000) as UTCTimestamp }))
        const baseTime = tvBars[0] ? (tvBars[0].time as number) : 1_700_000_000
        const target = (baseTime + targetOffsetSec) as UTCTimestamp
        const matched = matchSyncedBarIndex(tvBars, target, maxDiffSec)
        if (tvBars.length === 0 || maxDiffSec < 0) {
          expect(matched).toBeNull()
        } else if (matched !== null) {
          expect(matched).toBeGreaterThanOrEqual(0)
          expect(matched).toBeLessThan(tvBars.length)
          expect(Math.abs((tvBars[matched]!.time as number) - (target as number))).toBeLessThanOrEqual(maxDiffSec)
        }
      },
      { seed: 0x6355, runs: 80, label: 'BUG-355 multi-quote intraday fallback and bounds' },
    )
  })
})
