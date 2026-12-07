import type { InstrumentAssetClass, InstrumentForm } from '@dshtrading/api'
import { WATCHLIST_SEEDS } from './seeds.ts'

export { WATCHLIST_SEEDS, effectiveWatchlistRows, watchlistRowSource } from './seeds.ts'

export interface WatchlistInstrument {
  market: string; symbol: string; name?: string; form?: InstrumentForm; assetClass?: InstrumentAssetClass; groups?: string[]
}
export type WatchlistsMap = Record<string, WatchlistInstrument[]>
export interface WatchlistGroup { id: string; name: string; createdAt: number }
export interface WatchlistGroupWriteResult { group?: WatchlistGroup; error?: 'duplicate' | 'not-found' }
export interface SelectionRecord { instrument: WatchlistInstrument | null }

export interface WatchlistGroupsStore {
  list(): Promise<WatchlistGroup[]>
  create(name: string): Promise<WatchlistGroupWriteResult>
  rename(id: string, name: string): Promise<WatchlistGroupWriteResult>
  remove(id: string): Promise<boolean>
  pinned(): Promise<string[]>
  setPinned(key: string, pinned: boolean): Promise<boolean>
  stripPinned(key: string): Promise<boolean>
}

export interface WatchlistStore {
  list(): Promise<WatchlistsMap>
  save(map: WatchlistsMap): Promise<void>
  add(market: string, instrument: WatchlistInstrument): Promise<boolean>
  remove(market: string, symbol: string): Promise<boolean>
  assignGroup(market: string, symbol: string, groupId: string, member: boolean): Promise<boolean>
  stripGroup(groupId: string): Promise<number>
}

export interface SelectionStore {
  get(): Promise<SelectionRecord>
  set(record: SelectionRecord): Promise<void>
}

export interface WatchlistGroupsRecord { groups: WatchlistGroup[]; pinned: string[] }

/** Persistence driver shared by memory and file stores: `mutate` returns `null` to skip writing. */
export interface RecordDriver<T> {
  load(): Promise<T>
  commit(mutate: (current: T) => T | null): Promise<void>
}

export const watchlistRowKey = (market: string, symbol: string): string => `${market}:${symbol}`

export function normalizePinnedKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const key = raw.trim()
  const split = key.indexOf(':')
  return split > 0 && split < key.length - 1 ? key : null
}

export function normalizeWatchlistRow(row: WatchlistInstrument): WatchlistInstrument {
  const groups = Array.isArray(row.groups) ? [...new Set(row.groups.filter((item) => typeof item === 'string' && item))] : []
  return {
    market: row.market,
    symbol: row.symbol,
    ...(row.name !== undefined ? { name: row.name } : {}),
    ...(row.form !== undefined ? { form: row.form } : {}),
    ...(row.assetClass !== undefined ? { assetClass: row.assetClass } : {}),
    ...(groups.length > 0 ? { groups } : {}),
  }
}

export const newWatchlistGroupId = (): string => `g_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`

function rebuildRowWithGroups(base: WatchlistInstrument, groups: string[]): WatchlistInstrument {
  return normalizeWatchlistRow({
    market: base.market, symbol: base.symbol,
    ...(base.name !== undefined ? { name: base.name } : {}),
    ...(base.form !== undefined ? { form: base.form } : {}),
    ...(base.assetClass !== undefined ? { assetClass: base.assetClass } : {}),
    ...(groups.length > 0 ? { groups } : {}),
  })
}

export function createWatchlistStoreFromDriver(driver: RecordDriver<WatchlistsMap>, cloneOnList = false): WatchlistStore {
  return {
    async list() { const map = await driver.load(); return cloneOnList ? { ...map } : map },
    async save(next) { await driver.commit(() => ({ ...next })) },
    async add(market, instrument) {
      let added = false
      await driver.commit((onDisk) => {
        const rows = onDisk[market] ?? []
        if (rows.some((row) => row.symbol === instrument.symbol)) return null
        added = true
        return { ...onDisk, [market]: [...rows, normalizeWatchlistRow(instrument)] }
      })
      return added
    },
    async remove(market, symbol) {
      let removed = false
      await driver.commit((onDisk) => {
        const existing = onDisk[market]
        const rows = Array.isArray(existing) ? existing : (WATCHLIST_SEEDS[market] ?? [])
        const nextRows = rows.filter((row) => row.symbol !== symbol)
        if (nextRows.length === rows.length) return null
        removed = true
        return { ...onDisk, [market]: nextRows }
      })
      return removed
    },
    async assignGroup(market, symbol, groupId, member) {
      let assigned = false
      await driver.commit((onDisk) => {
        const rows = onDisk[market]
        const index = Array.isArray(rows) ? rows.findIndex((row) => row.symbol === symbol) : -1
        const base = index >= 0 ? rows?.[index] : undefined
        if (!rows || base === undefined) return null
        const current = Array.isArray(base.groups) ? base.groups : []
        if (member === current.includes(groupId)) return null
        const nextRows = [...rows]
        nextRows[index] = rebuildRowWithGroups(base, member ? [...current, groupId] : current.filter((id) => id !== groupId))
        assigned = true
        return { ...onDisk, [market]: nextRows }
      })
      return assigned
    },
    async stripGroup(groupId) {
      let cleaned = 0
      await driver.commit((onDisk) => {
        const next: WatchlistsMap = {}
        for (const [market, rows] of Object.entries(onDisk)) {
          if (!Array.isArray(rows)) continue
          let changed = false
          const nextRows = rows.map((row) => {
            const groups = Array.isArray(row.groups) ? row.groups : []
            if (!groups.includes(groupId)) return row
            changed = true
            cleaned++
            return rebuildRowWithGroups(row, groups.filter((id) => id !== groupId))
          })
          next[market] = changed ? nextRows : rows
        }
        return cleaned > 0 ? next : null
      })
      return cleaned
    },
  }
}

export function createWatchlistGroupsStoreFromDriver(driver: RecordDriver<WatchlistGroupsRecord>): WatchlistGroupsStore {
  return {
    async list() { return [...(await driver.load()).groups] },
    async create(name) {
      let result: WatchlistGroupWriteResult = { error: 'duplicate' }
      await driver.commit((onDisk) => {
        if (onDisk.groups.some((g) => g.name === name)) { result = { error: 'duplicate' }; return null }
        const group: WatchlistGroup = { id: newWatchlistGroupId(), name, createdAt: Date.now() }
        result = { group }
        return { ...onDisk, groups: [...onDisk.groups, group] }
      })
      return result
    },
    async rename(id, name) {
      let result: WatchlistGroupWriteResult = { error: 'not-found' }
      await driver.commit((onDisk) => {
        const existing = onDisk.groups.find((g) => g.id === id)
        if (!existing) { result = { error: 'not-found' }; return null }
        if (onDisk.groups.some((g) => g.id !== id && g.name === name)) { result = { error: 'duplicate' }; return null }
        result = { group: { ...existing, name } }
        return { ...onDisk, groups: onDisk.groups.map((g) => (g.id === id ? { ...g, name } : g)) }
      })
      return result
    },
    async remove(id) {
      let removed = false
      await driver.commit((onDisk) => {
        const next = onDisk.groups.filter((g) => g.id !== id)
        if (next.length === onDisk.groups.length) return null
        removed = true
        return { ...onDisk, groups: next }
      })
      return removed
    },
    async pinned() { return [...(await driver.load()).pinned] },
    async setPinned(key, want) {
      const normalized = normalizePinnedKey(key)
      if (normalized === null) return false
      let changed = false
      await driver.commit((onDisk) => {
        if (onDisk.pinned.includes(normalized) === want) return null
        changed = true
        return { ...onDisk, pinned: want ? [...onDisk.pinned, normalized] : onDisk.pinned.filter((k) => k !== normalized) }
      })
      return changed
    },
    async stripPinned(key) {
      const normalized = normalizePinnedKey(key)
      if (normalized === null) return false
      let changed = false
      await driver.commit((onDisk) => {
        if (!onDisk.pinned.includes(normalized)) return null
        changed = true
        return { ...onDisk, pinned: onDisk.pinned.filter((k) => k !== normalized) }
      })
      return changed
    },
  }
}

export function createSelectionStoreFromDriver(driver: RecordDriver<SelectionRecord>, cloneOnGet = false): SelectionStore {
  return {
    async get() {
      const record = await driver.load()
      return cloneOnGet ? { instrument: record.instrument === null ? null : { ...record.instrument } } : record
    },
    async set(record) {
      await driver.commit(() => ({ instrument: record.instrument === null ? null : { ...record.instrument } }))
    },
  }
}

function memoryDriver<T>(initial: T): RecordDriver<T> {
  let state = initial
  return {
    async load() { return state },
    async commit(mutate) { const next = mutate(state); if (next !== null) state = next },
  }
}

export function createMemoryWatchlistStore(initial: WatchlistsMap = {}): WatchlistStore {
  return createWatchlistStoreFromDriver(memoryDriver({ ...initial }))
}

export function createMemoryWatchlistGroupsStore(initial: WatchlistGroup[] = [], initialPinned: string[] = []): WatchlistGroupsStore {
  const pinned = [...new Set(initialPinned.map(normalizePinnedKey).filter((k): k is string => k !== null))]
  return createWatchlistGroupsStoreFromDriver(memoryDriver({ groups: [...initial], pinned }))
}

export function createMemorySelectionStore(initial: SelectionRecord = { instrument: null }): SelectionStore {
  return createSelectionStoreFromDriver(memoryDriver({ ...initial }))
}
