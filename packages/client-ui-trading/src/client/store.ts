/**
 * Framework-free observable & localStorage-backed client stores for selection,
 * per-market watchlists, custom watchlist groups/pins, and watchlist sort prefs.
 */
import type { Instrument, MarketId, WatchlistGroupMeta } from './types.ts'
import { WATCHLIST_SEEDS } from '@dshtrading/watchlist'
import { nextSortMode } from './watchlist-order.ts'

export interface Observable<T> { getSnapshot(): T; subscribe(listener: () => void): () => void }
export interface WritableObservable<T> extends Observable<T> { set(next: T): void; update(mutator: (current: T) => T): void }

export function createObservable<T>(initial: T): WritableObservable<T> {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    set(next) { snapshot = next; for (const l of [...listeners]) l() },
    update(mutator) { this.set(mutator(snapshot)) },
  }
}

export function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw === null ? fallback : JSON.parse(raw) as T
  } catch { return fallback }
}

export function writeJson(key: string, value: unknown): void {
  try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* storage unavailable */ }
}

const VALID_MARKETS = new Set<string>(['crypto', 'us', 'cn', 'hk', 'futures', 'global'])
const isMarketId = (v: unknown): v is MarketId => typeof v === 'string' && VALID_MARKETS.has(v)

export function inferMarket(symbol?: string): MarketId {
  if (!symbol) return 'crypto'
  const s = symbol.toUpperCase()
  if (s.endsWith('.SH') || s.endsWith('.SZ') || /^\d{6}$/.test(s)) return 'cn'
  if (s.endsWith('.HK') || /^\d{5}$/.test(s)) return 'hk'
  if (/^[A-Z]{1,3}\d{2,4}(\.(SHF|DCE|CZC|INE|GFE|CFE))?$/.test(s)) return 'futures'
  if (s.includes('USDT') || s.includes('BTC') || s.includes('ETH')) return 'crypto'
  return 'us'
}

function uniqueStrings(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  for (const item of raw) if (typeof item === 'string' && item) seen.add(item)
  return [...seen]
}

export function cleanInstrument(row: Instrument, marketOverride?: MarketId, groupsOverride?: readonly string[]): Instrument {
  const market = marketOverride ?? (isMarketId(row.market) ? row.market : inferMarket(row.symbol))
  const groups = groupsOverride !== undefined ? [...groupsOverride] : uniqueStrings(row.groups)
  return {
    market,
    symbol: row.symbol,
    ...(row.name ? { name: row.name } : {}),
    ...(row.form !== undefined ? { form: row.form } : {}),
    ...(row.assetClass !== undefined ? { assetClass: row.assetClass } : {}),
    ...(groups.length > 0 ? { groups } : {}),
  }
}

/* ── Selection store ───────────────────────────────────────────────── */

const SELECTION_KEY = 'dshtrading.selection.v1'
export interface SelectionState { instrument: Instrument | null }
export type SelectionStore = WritableObservable<SelectionState> & {
  select(instrument: Instrument): void
  applyHost(instrument: Instrument): void
}

export function createSelectionStore(): SelectionStore {
  const raw = readJson<Instrument | null>(SELECTION_KEY, null)
  const initial = raw !== null && typeof raw.symbol === 'string' && raw.symbol ? cleanInstrument(raw, undefined, []) : null
  const store = createObservable<SelectionState>({ instrument: initial })
  const applyLocal = (inst: Instrument): void => {
    const clean = cleanInstrument(inst, undefined, [])
    store.set({ instrument: clean })
    writeJson(SELECTION_KEY, clean)
  }
  return { ...store, select: applyLocal, applyHost: applyLocal }
}

/* ── Watchlists store ──────────────────────────────────────────────── */

const WATCHLIST_KEY = 'dshtrading.watchlist.v1'
export type Watchlists = Partial<Record<MarketId, Instrument[]>>
export interface WatchlistStore extends WritableObservable<Watchlists> {
  listFor(market: MarketId): Instrument[]
  isCustomized(market: MarketId): boolean
  add(market: MarketId, instrument: Instrument): void
  remove(market: MarketId, symbol: string): void
  applyHost(rows: Watchlists): void
}

export const sameInstrument = (a: Instrument, b: Instrument): boolean => a.market === b.market && a.symbol === b.symbol
export const DEFAULT_WATCHLISTS = WATCHLIST_SEEDS as unknown as Record<MarketId, Instrument[]>
export const rowsFor = (watchlists: Watchlists, market: MarketId): Instrument[] =>
  Array.isArray(watchlists[market]) ? watchlists[market]! : (DEFAULT_WATCHLISTS[market] ?? [])

function sanitizeWatchlists(raw: Watchlists): Watchlists {
  const clean: Watchlists = {}
  for (const [k, rows] of Object.entries(raw)) {
    if (!isMarketId(k) || !Array.isArray(rows)) continue
    clean[k] = rows
      .filter((r): r is Instrument => Boolean(r && typeof r.symbol === 'string' && r.symbol))
      .map(r => cleanInstrument(r, isMarketId(r.market) ? r.market : k))
  }
  return clean
}

export function createWatchlistStore(): WatchlistStore {
  const store = createObservable<Watchlists>(sanitizeWatchlists(readJson<Watchlists>(WATCHLIST_KEY, {})))
  const persist = (): void => writeJson(WATCHLIST_KEY, store.getSnapshot())
  return {
    ...store,
    applyHost(rows) { store.set(rows); persist() },
    listFor: market => rowsFor(store.getSnapshot(), market),
    isCustomized: market => Array.isArray(store.getSnapshot()[market]),
    add(market, instrument) {
      const target = isMarketId(market) ? market : inferMarket(instrument.symbol)
      const sanitized = cleanInstrument(instrument, target)
      store.update(cur => {
        const rows = cur[target] ?? []
        return rows.some(r => r.symbol === sanitized.symbol) ? cur : { ...cur, [target]: [...rows, sanitized] }
      })
      persist()
    },
    remove(market, symbol) {
      const target = isMarketId(market) ? market : inferMarket(symbol)
      store.update(cur => ({ ...cur, [target]: rowsFor(cur, target).filter(r => r.symbol !== symbol) }))
      persist()
    },
  }
}

/* ── Watchlist groups & pins store ─────────────────────────────────── */

const GROUPS_KEY = 'dshtrading.watchlist-groups.v1'
const ACTIVE_GROUP_KEY = 'dshtrading.watchlist.active-group.v1'

export interface WatchlistGroupsState { groups: WatchlistGroupMeta[]; activeGroupId: string | null; pinned: string[] }
export type WatchlistGroupOpResult = { ok: true; group: WatchlistGroupMeta } | { ok: false; reason: 'duplicate' | 'not-found' | 'unavailable' }

export interface WatchlistGroupsStoreApi extends WritableObservable<WatchlistGroupsState> {
  upsertGroup(group: WatchlistGroupMeta): void
  applyHost(groups: WatchlistGroupMeta[], pinned: readonly string[]): void
  setPinned(key: string, pinned: boolean): Promise<boolean>
  removeGroupLocal(id: string): void
  setActiveGroup(id: string | null): void
  create(name: string): Promise<WatchlistGroupOpResult>
  rename(id: string, name: string): Promise<WatchlistGroupOpResult>
  delete(id: string): Promise<boolean>
  assignMember(id: string, market: string, symbol: string, member: boolean, name?: string): Promise<boolean>
}

function sanitizeGroupsRegistry(raw: unknown): WatchlistGroupMeta[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((g): g is WatchlistGroupMeta => g !== null && typeof g === 'object' && typeof g.id === 'string' && Boolean(g.id) && typeof g.name === 'string' && typeof g.createdAt === 'number')
    .map(g => ({ id: g.id, name: g.name, createdAt: g.createdAt }))
}

export function createWatchlistGroupsStore(): WatchlistGroupsStoreApi {
  const persisted = readJson<{ groups?: unknown; pinned?: unknown }>(GROUPS_KEY, {})
  const persistedActive = readJson<unknown>(ACTIVE_GROUP_KEY, null)
  const store = createObservable<WatchlistGroupsState>({
    groups: sanitizeGroupsRegistry(persisted.groups),
    activeGroupId: typeof persistedActive === 'string' && persistedActive ? persistedActive : null,
    pinned: uniqueStrings(persisted.pinned),
  })
  const persist = (): void => { const s = store.getSnapshot(); writeJson(GROUPS_KEY, { groups: s.groups, pinned: s.pinned }) }
  const upsert = (group: WatchlistGroupMeta): void => {
    store.update(cur => {
      const i = cur.groups.findIndex(e => e.id === group.id)
      const groups = i < 0 ? [...cur.groups, group] : cur.groups.map((e, idx) => (idx === i ? group : e))
      return { ...cur, groups }
    })
    persist()
  }

  return {
    ...store,
    upsertGroup: upsert,
    applyHost(next, pinned) { store.set({ ...store.getSnapshot(), groups: next, pinned: uniqueStrings(pinned) }); persist() },
    removeGroupLocal(id) {
      store.update(c => ({ ...c, groups: c.groups.filter(e => e.id !== id), activeGroupId: c.activeGroupId === id ? null : c.activeGroupId }))
      persist()
    },
    setActiveGroup(id) { store.set({ ...store.getSnapshot(), activeGroupId: id }); writeJson(ACTIVE_GROUP_KEY, id) },
    async create(name) {
      const trimmed = name.trim()
      if (!trimmed) return { ok: false, reason: 'unavailable' }
      if (store.getSnapshot().groups.some(e => e.name === trimmed)) return { ok: false, reason: 'duplicate' }
      const group: WatchlistGroupMeta = { id: `g_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`, name: trimmed, createdAt: Date.now() }
      upsert(group)
      return { ok: true, group }
    },
    async rename(id, name) {
      const trimmed = name.trim()
      if (!trimmed) return { ok: false, reason: 'unavailable' }
      const existing = store.getSnapshot().groups.find(e => e.id === id)
      if (existing === undefined) return { ok: false, reason: 'not-found' }
      if (store.getSnapshot().groups.some(e => e.id !== id && e.name === trimmed)) return { ok: false, reason: 'duplicate' }
      const group = { ...existing, name: trimmed }
      upsert(group)
      return { ok: true, group }
    },
    async delete() { return false },
    async assignMember() { return false },
    async setPinned(key, pinned) {
      const snap = store.getSnapshot()
      if (snap.pinned.includes(key) === pinned) return false
      store.set({ ...snap, pinned: pinned ? [...snap.pinned, key] : snap.pinned.filter(e => e !== key) })
      persist()
      return true
    },
  }
}

export function applyLocalMembership(watchlists: WatchlistStore, market: MarketId, groupId: string, symbol: string, member: boolean): void {
  const current = watchlists.getSnapshot()
  let changed = false
  const nextRows = rowsFor(current, market).map(row => {
    if (row.symbol !== symbol) return row
    const groups = row.groups ?? []
    if (member === groups.includes(groupId)) return row
    changed = true
    return cleanInstrument(row, row.market, member ? [...groups, groupId] : groups.filter(e => e !== groupId))
  })
  if (changed) watchlists.applyHost({ ...current, [market]: nextRows })
}

export const MARKET_INTERVALS: Record<MarketId, string[]> = {
  crypto: ['5m', '15m', '30m', '1h', '4h', '1d', '1w'],
  us: ['5m', '15m', '30m', '1h', '1d', '1w', '1M'],
  cn: ['5m', '30m', '1d', '1w', '1M'],
  hk: ['5m', '15m', '30m', '1h', '1d', '1w', '1M'],
  futures: ['1d', '1w', '1M'],
  global: ['1m', '5m', '15m'],
}

/* ── Sort prefs store ──────────────────────────────────────────────── */

const SORT_KEY = 'dshtrading.watchlist.sort.v1'
export type WatchlistSortMode = 'default' | 'pct-desc' | 'pct-asc'
export interface WatchlistSortPrefs { rows: WatchlistSortMode; pinned: WatchlistSortMode }
export type WatchlistSortZone = keyof WatchlistSortPrefs
export interface WatchlistSortStoreApi extends WritableObservable<WatchlistSortPrefs> {
  cycle(zone: WatchlistSortZone): WatchlistSortMode
  setZone(zone: WatchlistSortZone, mode: WatchlistSortMode): void
}

export const sanitizeSortMode = (raw: unknown): WatchlistSortMode => (raw === 'pct-desc' || raw === 'pct-asc' ? raw : 'default')

export function createWatchlistSortStore(): WatchlistSortStoreApi {
  const p = readJson<{ rows?: unknown; pinned?: unknown }>(SORT_KEY, {})
  const obs = createObservable<WatchlistSortPrefs>({ rows: sanitizeSortMode(p.rows), pinned: sanitizeSortMode(p.pinned) })
  const apply = (next: WatchlistSortPrefs): void => { obs.set(next); writeJson(SORT_KEY, next) }
  return {
    getSnapshot: obs.getSnapshot,
    subscribe: obs.subscribe,
    set: next => apply({ rows: sanitizeSortMode(next.rows), pinned: sanitizeSortMode(next.pinned) }),
    update: mutator => apply({ ...mutator(obs.getSnapshot()) }),
    setZone(zone, mode) {
      const cur = obs.getSnapshot()
      const next = sanitizeSortMode(mode)
      if (cur[zone] !== next) apply({ ...cur, [zone]: next })
    },
    cycle(zone) {
      const cur = obs.getSnapshot()
      const next = nextSortMode(cur[zone])
      apply({ ...cur, [zone]: next })
      return next
    },
  }
}
