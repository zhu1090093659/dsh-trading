/**
 * Host SSOT synchronization for watchlists, selection, custom groups, and pins (boot + host-first writes + SSE).
 */
import type { Instrument, MarketId, WatchlistGroupMeta } from './types.ts'
import { applyLocalMembership, cleanInstrument, type SelectionStore, type WatchlistGroupOpResult, type WatchlistGroupsStoreApi, type WatchlistStore } from './store.ts'
import {
  addHostWatchlistGroupMember, addHostWatchlistRow, createHostWatchlistGroup, deleteHostWatchlistGroup,
  fetchHostSelection, fetchHostWatchlistGroups, fetchHostWatchlists, importHostWatchlists,
  putHostSelection, putHostWatchlistPin, removeHostWatchlistGroupMember, removeHostWatchlistRow,
  renameHostWatchlistGroup, subscribeTradingEvents, type HostWatchlists,
} from './api.ts'

function toLocalWatchlists(host: HostWatchlists): Partial<Record<MarketId, Instrument[]>> {
  const out: Partial<Record<MarketId, Instrument[]>> = {}
  for (const [market, rows] of Object.entries(host)) {
    if (!Array.isArray(rows)) continue
    out[market as MarketId] = rows.map(row => cleanInstrument(row as Instrument, row.market as MarketId, Array.isArray(row.groups) ? row.groups : []))
  }
  return out
}

export interface HostWatchlistSyncOptions {
  watchlists: WatchlistStore
  selection: SelectionStore
  groups: WatchlistGroupsStoreApi
}

export function wireHostWatchlistSync({ watchlists, selection, groups }: HostWatchlistSyncOptions): () => void {
  const syncFromHost = async (): Promise<void> => {
    try { watchlists.applyHost(toLocalWatchlists(await fetchHostWatchlists())) } catch { /* keep local mirror */ }
  }

  const syncGroupsFromHost = async (): Promise<void> => {
    const hostPanel = await fetchHostWatchlistGroups()
    if (hostPanel === null) return
    const next = hostPanel.groups as WatchlistGroupMeta[]
    const { activeGroupId } = groups.getSnapshot()
    if (activeGroupId !== null && !next.some(g => g.id === activeGroupId)) groups.setActiveGroup(null)
    groups.applyHost(next, hostPanel.pinned)
  }

  const syncSelectionFromHost = async (): Promise<void> => {
    const inst = await fetchHostSelection()
    if (inst !== null) selection.applyHost(inst as Instrument)
  }

  void (async () => {
    try {
      const host = await fetchHostWatchlists()
      if (Object.keys(host).length > 0) {
        watchlists.applyHost(toLocalWatchlists(host))
      } else {
        const customized: HostWatchlists = {}
        for (const [m, rows] of Object.entries(watchlists.getSnapshot())) if (Array.isArray(rows)) customized[m] = rows
        if (Object.keys(customized).length > 0 && await importHostWatchlists(customized)) {
          watchlists.applyHost(toLocalWatchlists(await fetchHostWatchlists()))
        }
      }
      await syncGroupsFromHost()
      await syncSelectionFromHost()
    } catch { /* non-blocking boot */ }
  })()

  const hostFirst = (op: () => Promise<boolean>, onOk: () => void, label: string): void => {
    void op().then(ok => {
      if (ok) onOk()
      else console.warn(`[dsh-trading] ${label} failed on host — local state unchanged`)
    })
  }

  const originalAdd = watchlists.add.bind(watchlists)
  watchlists.add = (market, instrument) => hostFirst(() => addHostWatchlistRow(instrument), () => originalAdd(market, instrument), 'watchlist add')
  const originalRemove = watchlists.remove.bind(watchlists)
  watchlists.remove = (market, symbol) => hostFirst(() => removeHostWatchlistRow(market, symbol), () => originalRemove(market, symbol), 'watchlist remove')
  const originalSelect = selection.select.bind(selection)
  selection.select = instrument => hostFirst(() => putHostSelection(instrument), () => originalSelect(instrument), 'selection update')

  groups.create = async (name: string): Promise<WatchlistGroupOpResult> => {
    const res = await createHostWatchlistGroup(name)
    if (res.ok) groups.upsertGroup(res.group)
    return res
  }
  groups.rename = async (id: string, name: string): Promise<WatchlistGroupOpResult> => {
    const res = await renameHostWatchlistGroup(id, name)
    if (res.ok) groups.upsertGroup(res.group)
    return res
  }
  groups.delete = async (id: string): Promise<boolean> => {
    if (!(await deleteHostWatchlistGroup(id))) return false
    groups.removeGroupLocal(id)
    stripLocalGroup(watchlists, id)
    return true
  }
  groups.setPinned = async (key: string, pinned: boolean): Promise<boolean> => {
    const next = await putHostWatchlistPin(key, pinned)
    if (next === null) { console.warn('[dsh-trading] watchlist pin update failed on host — local state unchanged'); return false }
    groups.applyHost(groups.getSnapshot().groups, next)
    return true
  }
  groups.assignMember = async (id: string, market: string, symbol: string, member: boolean, name?: string): Promise<boolean> => {
    const ok = member ? await addHostWatchlistGroupMember(id, market, symbol, name) : await removeHostWatchlistGroupMember(id, market, symbol)
    if (!ok) { console.warn('[dsh-trading] watchlist group membership update failed on host — local state unchanged'); return false }
    applyLocalMembership(watchlists, market as MarketId, id, symbol, member)
    return true
  }

  return subscribeTradingEvents({
    watchlists: () => { void syncFromHost(); void syncGroupsFromHost() },
    selection: () => { void syncSelectionFromHost() },
  })
}

function stripLocalGroup(watchlists: WatchlistStore, groupId: string): void {
  const current = watchlists.getSnapshot()
  const next: Partial<Record<MarketId, Instrument[]>> = {}
  let changed = false
  for (const [market, rows] of Object.entries(current)) {
    if (!Array.isArray(rows)) continue
    next[market as MarketId] = rows.map(row => {
      if (!row.groups?.includes(groupId)) return row
      changed = true
      return cleanInstrument(row, row.market, row.groups.filter(e => e !== groupId))
    })
  }
  if (changed) watchlists.applyHost(next)
}
