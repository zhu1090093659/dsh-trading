/**
 * 多股同列状态 Store：网格布局预设（1×2 / 2×2 / 3×2 / 3×3）、9 槽位标的与独立周期/指标配置、
 * 当前聚焦格与单格放大态。纯客户端 localStorage 持久化，不修改后端桥。
 */
import type { HostMultiQuoteState } from './api.ts'
import { INTRADAY_VIEW_INTERVAL } from './multi-quote-intraday.ts'
import { createObservable, inferMarket, readJson, rowsFor, writeJson } from './store.ts'
import type { SelectionState, Watchlists, WritableObservable } from './store.ts'
import type { Instrument, MarketId } from './types.ts'

export const MULTI_QUOTE_STORAGE_KEY = 'dshtrading.multiquote.v1'
export const MAX_MULTI_QUOTE_SLOTS = 9

export type MultiQuoteLayout = '1x2' | '2x2' | '3x2' | '3x3'

export interface MultiQuoteLayoutSpec {
  readonly id: MultiQuoteLayout
  readonly cols: 1 | 2 | 3
  readonly rows: 2 | 3
  readonly count: number
}

export const MULTI_QUOTE_LAYOUTS: Record<MultiQuoteLayout, MultiQuoteLayoutSpec> = {
  '1x2': { id: '1x2', cols: 1, rows: 2, count: 2 },
  '2x2': { id: '2x2', cols: 2, rows: 2, count: 4 },
  '3x2': { id: '3x2', cols: 3, rows: 2, count: 6 },
  '3x3': { id: '3x3', cols: 3, rows: 3, count: 9 },
}

export interface MultiQuoteCellConfig {
  id: string
  instrument: Instrument | null
  interval: string
  mainIndicators: string[]
  subIndicator: string | null
}

export interface MultiQuoteState {
  initialized: boolean
  layout: MultiQuoteLayout
  focusedIndex: number
  maximizedCellId: string | null
  syncCrosshair: boolean
  cells: MultiQuoteCellConfig[]
}

export interface MultiQuoteStore extends WritableObservable<MultiQuoteState> {
  setLayout(layout: MultiQuoteLayout): void
  setCellInstrument(index: number, instrument: Instrument | null): void
  setCellInterval(index: number, interval: string): void
  setAllIntervals(interval: string): void
  toggleCellMainIndicator(index: number, indicatorId: string): void
  setCellSubIndicator(index: number, indicatorId: string | null): void
  setFocusedIndex(index: number): void
  toggleMaximized(cellId: string): void
  exitMaximized(): void
  toggleSyncCrosshair(): void
  swapCells(indexA: number, indexB: number): void
  loadInstruments(instruments: readonly Instrument[]): void
  seedIfUninitialized(watchlists: Watchlists, selection?: SelectionState | null, markets?: readonly MarketId[]): void
  applyHost(raw: unknown): void
  onPersist(listener: (state: MultiQuoteState) => void): () => void
}

/** 转为宿主持久化载荷（不含临时客户端标记 initialized 与 maximizedCellId）。 */
export function toHostMultiQuoteState(state: MultiQuoteState): HostMultiQuoteState {
  return {
    layout: state.layout,
    focusedIndex: state.focusedIndex,
    syncCrosshair: state.syncCrosshair,
    cells: state.cells.map(cell => ({
      id: cell.id,
      instrument: cell.instrument === null ? null : { ...cell.instrument },
      interval: cell.interval,
      mainIndicators: [...cell.mainIndicators],
      subIndicator: cell.subIndicator,
    })),
  }
}

const VALID_MARKETS = new Set<MarketId>(['crypto', 'us', 'cn', 'hk', 'futures', 'global'])
const DEFAULT_SEED_MARKETS: readonly MarketId[] = ['cn', 'hk', 'us', 'crypto', 'futures', 'global']

function createDefaultCell(index: number, instrument: Instrument | null = null): MultiQuoteCellConfig {
  return {
    id: `slot-${index}`,
    instrument,
    interval: INTRADAY_VIEW_INTERVAL,
    mainIndicators: [],
    subIndicator: 'vol',
  }
}

function sanitizeInstrument(raw: unknown): Instrument | null {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null
  const item = raw as Partial<Instrument>
  if (typeof item.symbol !== 'string' || item.symbol.trim() === '') return null
  const market = item.market && VALID_MARKETS.has(item.market) ? item.market : inferMarket(item.symbol)
  return {
    market,
    symbol: item.symbol,
    ...(typeof item.name === 'string' && item.name !== '' ? { name: item.name } : {}),
    ...(item.form !== undefined ? { form: item.form } : {}),
    ...(item.assetClass !== undefined ? { assetClass: item.assetClass } : {}),
  }
}

function sanitizeLayout(raw: unknown): MultiQuoteLayout {
  return raw === '1x2' || raw === '2x2' || raw === '3x2' || raw === '3x3' ? raw : '3x2'
}

function sanitizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item === 'string' && item !== '') seen.add(item)
  }
  return [...seen]
}

function sanitizeState(raw: unknown): MultiQuoteState {
  const emptyCells = Array.from({ length: MAX_MULTI_QUOTE_SLOTS }, (_, index) => createDefaultCell(index))
  if (raw === null || raw === undefined || typeof raw !== 'object') {
    return {
      initialized: false,
      layout: '3x2',
      focusedIndex: 0,
      maximizedCellId: null,
      syncCrosshair: true,
      cells: emptyCells,
    }
  }
  const obj = raw as Partial<MultiQuoteState>
  const layout = sanitizeLayout(obj.layout)
  const rawCells = Array.isArray(obj.cells) ? obj.cells : []
  const cells = emptyCells.map((fallback, index) => {
    const candidate = rawCells[index] as Partial<MultiQuoteCellConfig> | undefined
    if (candidate === undefined || candidate === null || typeof candidate !== 'object') return fallback
    const sub = candidate.subIndicator === null
      ? null
      : typeof candidate.subIndicator === 'string' && candidate.subIndicator !== ''
        ? candidate.subIndicator
        : 'vol'
    return {
      id: `slot-${index}`,
      instrument: sanitizeInstrument(candidate.instrument),
      interval: typeof candidate.interval === 'string' && candidate.interval !== '' ? candidate.interval : INTRADAY_VIEW_INTERVAL,
      mainIndicators: sanitizeStringArray(candidate.mainIndicators),
      subIndicator: sub,
    }
  })
  const visibleCount = MULTI_QUOTE_LAYOUTS[layout].count
  const rawFocus = typeof obj.focusedIndex === 'number' && Number.isInteger(obj.focusedIndex) ? obj.focusedIndex : 0
  const focusedIndex = Math.max(0, Math.min(visibleCount - 1, rawFocus))
  const maxId = typeof obj.maximizedCellId === 'string'
    && cells.slice(0, visibleCount).some(cell => cell.id === obj.maximizedCellId)
    ? obj.maximizedCellId
    : null
  return {
    initialized: obj.initialized === true,
    layout,
    focusedIndex,
    maximizedCellId: maxId,
    syncCrosshair: obj.syncCrosshair !== false,
    cells,
  }
}

/**
 * 首次进入多股同列时从当前选中标的 + 各市场自选列表中提取去重初始槽位。
 */
export function seedMultiQuoteCells(
  watchlists: Watchlists,
  selection?: SelectionState | null,
  existingCount = 6,
  markets: readonly MarketId[] = DEFAULT_SEED_MARKETS,
): MultiQuoteCellConfig[] {
  const limit = Math.max(0, Math.min(MAX_MULTI_QUOTE_SLOTS, existingCount))
  const picked: Instrument[] = []
  const seen = new Set<string>()
  const pushUnique = (inst: Instrument | null | undefined): void => {
    if (inst === null || inst === undefined || picked.length >= limit) return
    const key = `${inst.market}:${inst.symbol}`
    if (seen.has(key)) return
    seen.add(key)
    picked.push({
      market: inst.market,
      symbol: inst.symbol,
      ...(inst.name !== undefined ? { name: inst.name } : {}),
      ...(inst.form !== undefined ? { form: inst.form } : {}),
      ...(inst.assetClass !== undefined ? { assetClass: inst.assetClass } : {}),
    })
  }

  pushUnique(selection?.instrument)
  for (const market of markets) {
    if (picked.length >= limit) break
    for (const row of rowsFor(watchlists, market)) {
      pushUnique(row)
      if (picked.length >= limit) break
    }
  }

  return Array.from({ length: MAX_MULTI_QUOTE_SLOTS }, (_, index) =>
    createDefaultCell(index, picked[index] ?? null),
  )
}

export function createMultiQuoteStore(initialSeed?: MultiQuoteCellConfig[]): MultiQuoteStore {
  const persisted = readJson<unknown>(MULTI_QUOTE_STORAGE_KEY, null)
  const initial = persisted !== null
    ? sanitizeState(persisted)
    : initialSeed !== undefined
      ? sanitizeState({ initialized: true, layout: '3x2', focusedIndex: 0, maximizedCellId: null, cells: initialSeed })
      : sanitizeState(null)

  const store = createObservable<MultiQuoteState>(initial)
  const persistListeners = new Set<(state: MultiQuoteState) => void>()
  const commit = (next: MultiQuoteState, notifyPersist = true): void => {
    store.set(next)
    writeJson(MULTI_QUOTE_STORAGE_KEY, next)
    if (notifyPersist) {
      for (const listener of [...persistListeners]) {
        listener(next)
      }
    }
  }

  return {
    ...store,
    setLayout(layout) {
      const current = store.getSnapshot()
      const spec = MULTI_QUOTE_LAYOUTS[layout]
      const focusedIndex = Math.min(current.focusedIndex, spec.count - 1)
      const maxVisible = current.maximizedCellId !== null
        && current.cells.slice(0, spec.count).some(c => c.id === current.maximizedCellId)
      commit({
        ...current,
        initialized: true,
        layout,
        focusedIndex,
        maximizedCellId: maxVisible ? current.maximizedCellId : null,
      })
    },
    setCellInstrument(index, instrument) {
      if (index < 0 || index >= MAX_MULTI_QUOTE_SLOTS) return
      const current = store.getSnapshot()
      const sanitized = sanitizeInstrument(instrument)
      const cells = current.cells.map((cell, i) => (
        i === index ? { ...cell, instrument: sanitized } : cell
      ))
      commit({
        ...current,
        initialized: true,
        cells,
      })
    },
    setCellInterval(index, interval) {
      if (index < 0 || index >= MAX_MULTI_QUOTE_SLOTS || interval.trim() === '') return
      const current = store.getSnapshot()
      const cells = current.cells.map((cell, i) => (
        i === index ? { ...cell, interval } : cell
      ))
      commit({ ...current, initialized: true, cells })
    },
    setAllIntervals(interval) {
      if (interval.trim() === '') return
      const current = store.getSnapshot()
      const cells = current.cells.map(cell => (
        cell.instrument !== null ? { ...cell, interval } : cell
      ))
      commit({ ...current, initialized: true, cells })
    },
    toggleCellMainIndicator(index, indicatorId) {
      if (index < 0 || index >= MAX_MULTI_QUOTE_SLOTS) return
      const current = store.getSnapshot()
      const cells = current.cells.map((cell, i) => {
        if (i !== index) return cell
        const has = cell.mainIndicators.includes(indicatorId)
        return {
          ...cell,
          mainIndicators: has
            ? cell.mainIndicators.filter(id => id !== indicatorId)
            : [...cell.mainIndicators, indicatorId],
        }
      })
      commit({ ...current, initialized: true, cells })
    },
    setCellSubIndicator(index, indicatorId) {
      if (index < 0 || index >= MAX_MULTI_QUOTE_SLOTS) return
      const current = store.getSnapshot()
      const cells = current.cells.map((cell, i) => (
        i === index ? { ...cell, subIndicator: indicatorId } : cell
      ))
      commit({ ...current, initialized: true, cells })
    },
    setFocusedIndex(index) {
      const current = store.getSnapshot()
      const visibleCount = MULTI_QUOTE_LAYOUTS[current.layout].count
      const clamped = Math.max(0, Math.min(visibleCount - 1, index))
      if (clamped === current.focusedIndex) return
      commit({ ...current, focusedIndex: clamped })
    },
    toggleMaximized(cellId) {
      const current = store.getSnapshot()
      const visibleCount = MULTI_QUOTE_LAYOUTS[current.layout].count
      if (!current.cells.slice(0, visibleCount).some(c => c.id === cellId)) return
      commit({
        ...current,
        maximizedCellId: current.maximizedCellId === cellId ? null : cellId,
      }, false)
    },
    exitMaximized() {
      const current = store.getSnapshot()
      if (current.maximizedCellId === null) return
      commit({ ...current, maximizedCellId: null }, false)
    },
    toggleSyncCrosshair() {
      const current = store.getSnapshot()
      commit({ ...current, syncCrosshair: !current.syncCrosshair })
    },
    swapCells(indexA, indexB) {
      if (
        indexA < 0
        || indexA >= MAX_MULTI_QUOTE_SLOTS
        || indexB < 0
        || indexB >= MAX_MULTI_QUOTE_SLOTS
        || indexA === indexB
      ) return
      const current = store.getSnapshot()
      const a = current.cells[indexA]
      const b = current.cells[indexB]
      if (a === undefined || b === undefined) return
      const cells = current.cells.map((cell, i) => {
        if (i === indexA) {
          return {
            id: cell.id,
            instrument: b.instrument,
            interval: b.interval,
            mainIndicators: [...b.mainIndicators],
            subIndicator: b.subIndicator,
          }
        }
        if (i === indexB) {
          return {
            id: cell.id,
            instrument: a.instrument,
            interval: a.interval,
            mainIndicators: [...a.mainIndicators],
            subIndicator: a.subIndicator,
          }
        }
        return cell
      })
      const visibleCount = MULTI_QUOTE_LAYOUTS[current.layout].count
      commit({
        ...current,
        initialized: true,
        focusedIndex: Math.max(0, Math.min(visibleCount - 1, indexB)),
        cells,
      })
    },
    loadInstruments(instruments) {
      const current = store.getSnapshot()
      const spec = MULTI_QUOTE_LAYOUTS[current.layout]
      const seen = new Set<string>()
      const unique: Instrument[] = []
      for (const inst of instruments) {
        const clean = sanitizeInstrument(inst)
        if (clean === null) continue
        const key = `${clean.market}:${clean.symbol}`
        if (seen.has(key)) continue
        seen.add(key)
        unique.push(clean)
        if (unique.length >= MAX_MULTI_QUOTE_SLOTS) break
      }
      // 保留各槽位原有的周期与指标偏好，仅更新展示槽位内的标的；若载入数少于当前布局格数则清空余下可视格。
      const cells = current.cells.map((cell, index) => {
        if (index < unique.length) {
          return { ...cell, instrument: unique[index] ?? null }
        }
        if (index < spec.count) {
          return { ...cell, instrument: null }
        }
        return cell
      })
      commit({
        ...current,
        initialized: true,
        focusedIndex: 0,
        maximizedCellId: null,
        cells,
      })
    },
    seedIfUninitialized(watchlists, selection, markets) {
      const current = store.getSnapshot()
      if (current.initialized) return
      const visibleCount = MULTI_QUOTE_LAYOUTS[current.layout].count
      const seeded = seedMultiQuoteCells(watchlists, selection, visibleCount, markets)
      commit({
        ...current,
        initialized: true,
        cells: seeded,
      }, false)
    },
    applyHost(raw) {
      const candidate = raw !== null && raw !== undefined && typeof raw === 'object' ? raw as Record<string, unknown> : {}
      const next = sanitizeState({
        ...candidate,
        initialized: true,
        maximizedCellId: null,
      })
      commit(next, false)
    },
    onPersist(listener) {
      persistListeners.add(listener)
      return () => {
        persistListeners.delete(listener)
      }
    },
  }
}
