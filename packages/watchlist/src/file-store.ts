import { createRecordStoreAdapter, readStoreText, SKIP_WRITE } from '@dshtrading/dsh-home'
import {
  createSelectionStoreFromDriver, createWatchlistGroupsStoreFromDriver, createWatchlistStoreFromDriver, normalizePinnedKey,
  type RecordDriver, type SelectionRecord, type SelectionStore, type WatchlistGroup,
  type WatchlistGroupsRecord, type WatchlistGroupsStore, type WatchlistStore, type WatchlistsMap,
} from './index.ts'

const LOG_PREFIX = '[dsh-trading/watchlist] failed to atomic flush watchlists to'

function createFileDriver<T>(
  filePath: string,
  label: string,
  fallback: () => T,
  parse: (parsed: unknown) => T,
  encode: (value: T) => unknown = (v) => v,
): RecordDriver<T> {
  let pendingWrite = Promise.resolve()
  const readFailed = `[dsh-trading/watchlist] failed to read ${label} from ${filePath}:`
  const store = createRecordStoreAdapter<T>({
    filePath,
    logPrefix: LOG_PREFIX,
    readFromDisk: () => readStoreText(filePath, readFailed),
    decode: (text) => {
      if (text === undefined) return fallback()
      try { return parse(JSON.parse(text)) } catch (err) { console.error(readFailed, err); return fallback() }
    },
    encode,
  })
  return {
    load: () => store.load(),
    async commit(mutate) {
      const next = pendingWrite.then(() => store.commit((onDisk) => mutate(onDisk) ?? SKIP_WRITE), () => store.commit((onDisk) => mutate(onDisk) ?? SKIP_WRITE))
      pendingWrite = next.then(() => {}, () => {})
      await next
    },
  }
}

export function createFileWatchlistStore(filePath: string): WatchlistStore {
  return createWatchlistStoreFromDriver(
    createFileDriver<WatchlistsMap>(
      filePath,
      'watchlists',
      () => ({}),
      (parsed) => (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as WatchlistsMap) : {}),
    ),
    true,
  )
}

export function createFileWatchlistGroupsStore(filePath: string): WatchlistGroupsStore {
  return createWatchlistGroupsStoreFromDriver(
    createFileDriver<WatchlistGroupsRecord>(
      filePath,
      'watchlist groups',
      () => ({ groups: [], pinned: [] }),
      (raw) => {
        const parsed = (raw ?? {}) as { groups?: unknown; pinned?: unknown }
        const groups = Array.isArray(parsed.groups)
          ? parsed.groups.filter((g): g is WatchlistGroup =>
              typeof g === 'object' && g !== null
              && typeof (g as WatchlistGroup).id === 'string' && (g as WatchlistGroup).id !== ''
              && typeof (g as WatchlistGroup).name === 'string')
          : []
        const pinned = Array.isArray(parsed.pinned)
          ? [...new Set(parsed.pinned.map(normalizePinnedKey).filter((k): k is string => k !== null))]
          : []
        return { groups, pinned }
      },
      (record) => ({ groups: record.groups, ...(record.pinned.length > 0 ? { pinned: record.pinned } : {}) }),
    ),
  )
}

export function createFileSelectionStore(filePath: string): SelectionStore {
  return createSelectionStoreFromDriver(
    createFileDriver<SelectionRecord>(
      filePath,
      'selection',
      () => ({ instrument: null }),
      (parsed) => (parsed !== null && typeof parsed === 'object'
        ? { instrument: ((parsed as SelectionRecord).instrument ?? null) as SelectionRecord['instrument'] }
        : { instrument: null }),
    ),
    true,
  )
}
