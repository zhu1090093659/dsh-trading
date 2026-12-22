/**
 * Multi-quote grid state store: layout presets (cols x rows in 1..6 x 1..6), 36 slots, focus/maximize/crosshair sync,
 * localStorage persistence, and host state hydration.
 */
import type { HostMultiQuoteState } from './api.ts'
import { INTRADAY_VIEW_INTERVAL } from './multi-quote-intraday.ts'
import { cleanInstrument, createObservable, readJson, rowsFor, writeJson, type SelectionState, type Watchlists, type WritableObservable } from './store.ts'
import type { Instrument, MarketId } from './types.ts'

export const MULTI_QUOTE_STORAGE_KEY = 'dshtrading.multiquote.v1'
export const MAX_MULTI_QUOTE_DIMENSION = 6
export const MAX_MULTI_QUOTE_SLOTS = MAX_MULTI_QUOTE_DIMENSION * MAX_MULTI_QUOTE_DIMENSION

export type MultiQuoteDimension = 1 | 2 | 3 | 4 | 5 | 6
export type MultiQuoteLayout = `${MultiQuoteDimension}x${MultiQuoteDimension}`
export interface MultiQuoteLayoutSpec { readonly id: MultiQuoteLayout; readonly cols: MultiQuoteDimension; readonly rows: MultiQuoteDimension; readonly count: number }

const LAYOUT_DIMENSIONS: readonly MultiQuoteDimension[] = [1, 2, 3, 4, 5, 6]

function specOf(cols: MultiQuoteDimension, rows: MultiQuoteDimension): MultiQuoteLayoutSpec {
  return { id: `${cols}x${rows}`, cols, rows, count: cols * rows }
}

export function multiQuoteLayoutOf(cols: number, rows: number): MultiQuoteLayoutSpec | null {
  if (!Number.isInteger(cols) || !Number.isInteger(rows)) return null
  if (cols < 1 || cols > MAX_MULTI_QUOTE_DIMENSION || rows < 1 || rows > MAX_MULTI_QUOTE_DIMENSION) return null
  return specOf(cols as MultiQuoteDimension, rows as MultiQuoteDimension)
}

export function parseMultiQuoteLayout(raw: unknown): MultiQuoteLayoutSpec | null {
  if (typeof raw !== 'string') return null
  const match = /^([1-6])x([1-6])$/.exec(raw)
  return match === null ? null : multiQuoteLayoutOf(Number(match[1]), Number(match[2]))
}

export const MULTI_QUOTE_LAYOUTS: Record<MultiQuoteLayout, MultiQuoteLayoutSpec> = Object.fromEntries(
  LAYOUT_DIMENSIONS.flatMap(rows => LAYOUT_DIMENSIONS.map(cols => {
    const spec = specOf(cols, rows)
    return [spec.id, spec]
  })),
) as Record<MultiQuoteLayout, MultiQuoteLayoutSpec>

export interface MultiQuoteCellConfig { id: string; instrument: Instrument | null; interval: string; mainIndicators: string[]; subIndicator: string | null }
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

export function toHostMultiQuoteState(state: MultiQuoteState): HostMultiQuoteState {
  return {
    layout: state.layout,
    focusedIndex: state.focusedIndex,
    syncCrosshair: state.syncCrosshair,
    cells: state.cells.map(c => ({ id: c.id, instrument: c.instrument === null ? null : { ...c.instrument }, interval: c.interval, mainIndicators: [...c.mainIndicators], subIndicator: c.subIndicator })),
  }
}

const DEFAULT_SEED_MARKETS: readonly MarketId[] = ['cn', 'hk', 'us', 'crypto', 'futures', 'global']
const createDefaultCell = (index: number, instrument: Instrument | null = null): MultiQuoteCellConfig =>
  ({ id: `slot-${index}`, instrument, interval: INTRADAY_VIEW_INTERVAL, mainIndicators: [], subIndicator: 'vol' })

function sanitizeInstrument(raw: unknown): Instrument | null {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null
  const item = raw as Partial<Instrument>
  return typeof item.symbol === 'string' && item.symbol.trim() !== '' ? cleanInstrument(item as Instrument, undefined, []) : null
}

const sanitizeLayout = (raw: unknown): MultiQuoteLayout => parseMultiQuoteLayout(raw)?.id ?? '3x2'
const sanitizeStrings = (raw: unknown): string[] =>
  Array.isArray(raw) ? [...new Set(raw.filter((x): x is string => typeof x === 'string' && x !== ''))] : []

function sanitizeState(raw: unknown): MultiQuoteState {
  const emptyCells = Array.from({ length: MAX_MULTI_QUOTE_SLOTS }, (_, i) => createDefaultCell(i))
  if (raw === null || raw === undefined || typeof raw !== 'object') {
    return { initialized: false, layout: '3x2', focusedIndex: 0, maximizedCellId: null, syncCrosshair: true, cells: emptyCells }
  }
  const obj = raw as Partial<MultiQuoteState>
  const layout = sanitizeLayout(obj.layout)
  const rawCells = Array.isArray(obj.cells) ? obj.cells : []
  const cells = emptyCells.map((fb, i) => {
    const c = rawCells[i] as Partial<MultiQuoteCellConfig> | undefined
    if (!c || typeof c !== 'object') return fb
    return {
      id: `slot-${i}`,
      instrument: sanitizeInstrument(c.instrument),
      interval: typeof c.interval === 'string' && c.interval !== '' ? c.interval : INTRADAY_VIEW_INTERVAL,
      mainIndicators: sanitizeStrings(c.mainIndicators),
      subIndicator: c.subIndicator === null ? null : typeof c.subIndicator === 'string' && c.subIndicator !== '' ? c.subIndicator : 'vol',
    }
  })
  const visibleCount = MULTI_QUOTE_LAYOUTS[layout].count
  const rawFocus = typeof obj.focusedIndex === 'number' && Number.isInteger(obj.focusedIndex) ? obj.focusedIndex : 0
  return {
    initialized: obj.initialized === true,
    layout,
    focusedIndex: Math.max(0, Math.min(visibleCount - 1, rawFocus)),
    maximizedCellId: typeof obj.maximizedCellId === 'string' && cells.slice(0, visibleCount).some(c => c.id === obj.maximizedCellId) ? obj.maximizedCellId : null,
    syncCrosshair: obj.syncCrosshair !== false,
    cells,
  }
}

export function seedMultiQuoteCells(watchlists: Watchlists, selection?: SelectionState | null, existingCount = 6, markets: readonly MarketId[] = DEFAULT_SEED_MARKETS): MultiQuoteCellConfig[] {
  const limit = Math.max(0, Math.min(MAX_MULTI_QUOTE_SLOTS, existingCount))
  const picked: Instrument[] = []
  const seen = new Set<string>()
  const push = (inst: Instrument | null | undefined): void => {
    if (!inst || picked.length >= limit) return
    const key = `${inst.market}:${inst.symbol}`
    if (seen.has(key)) return
    seen.add(key)
    picked.push(cleanInstrument(inst, inst.market, []))
  }
  push(selection?.instrument)
  for (const m of markets) {
    if (picked.length >= limit) break
    for (const r of rowsFor(watchlists, m)) { push(r); if (picked.length >= limit) break }
  }
  return Array.from({ length: MAX_MULTI_QUOTE_SLOTS }, (_, i) => createDefaultCell(i, picked[i] ?? null))
}

export function createMultiQuoteStore(initialSeed?: MultiQuoteCellConfig[]): MultiQuoteStore {
  const persisted = readJson<unknown>(MULTI_QUOTE_STORAGE_KEY, null)
  const initial = persisted !== null ? sanitizeState(persisted)
    : initialSeed !== undefined ? sanitizeState({ initialized: true, layout: '3x2', focusedIndex: 0, maximizedCellId: null, cells: initialSeed })
      : sanitizeState(null)

  const store = createObservable<MultiQuoteState>(initial)
  const persistListeners = new Set<(state: MultiQuoteState) => void>()
  const commit = (next: MultiQuoteState, notifyPersist = true): void => {
    store.set(next)
    writeJson(MULTI_QUOTE_STORAGE_KEY, next)
    if (notifyPersist) for (const l of [...persistListeners]) l(next)
  }
  const updateCell = (index: number, fn: (cell: MultiQuoteCellConfig) => MultiQuoteCellConfig): void => {
    if (index < 0 || index >= MAX_MULTI_QUOTE_SLOTS) return
    const cur = store.getSnapshot()
    commit({ ...cur, initialized: true, cells: cur.cells.map((c, i) => (i === index ? fn(c) : c)) })
  }

  return {
    ...store,
    setLayout(layout) {
      const spec = parseMultiQuoteLayout(layout)
      if (spec === null) return
      const cur = store.getSnapshot()
      const count = spec.count
      const maxVisible = cur.maximizedCellId !== null && cur.cells.slice(0, count).some(c => c.id === cur.maximizedCellId)
      commit({ ...cur, initialized: true, layout, focusedIndex: Math.min(cur.focusedIndex, count - 1), maximizedCellId: maxVisible ? cur.maximizedCellId : null })
    },
    setCellInstrument: (index, inst) => updateCell(index, c => ({ ...c, instrument: sanitizeInstrument(inst) })),
    setCellInterval: (index, interval) => { if (interval.trim() !== '') updateCell(index, c => ({ ...c, interval })) },
    setAllIntervals(interval) {
      if (interval.trim() === '') return
      const cur = store.getSnapshot()
      commit({ ...cur, initialized: true, cells: cur.cells.map(c => (c.instrument !== null ? { ...c, interval } : c)) })
    },
    toggleCellMainIndicator: (index, id) => updateCell(index, c => ({
      ...c, mainIndicators: c.mainIndicators.includes(id) ? c.mainIndicators.filter(x => x !== id) : [...c.mainIndicators, id],
    })),
    setCellSubIndicator: (index, id) => updateCell(index, c => ({ ...c, subIndicator: id })),
    setFocusedIndex(index) {
      const cur = store.getSnapshot()
      const clamped = Math.max(0, Math.min(MULTI_QUOTE_LAYOUTS[cur.layout].count - 1, index))
      if (clamped !== cur.focusedIndex) commit({ ...cur, focusedIndex: clamped })
    },
    toggleMaximized(cellId) {
      const cur = store.getSnapshot()
      if (!cur.cells.slice(0, MULTI_QUOTE_LAYOUTS[cur.layout].count).some(c => c.id === cellId)) return
      commit({ ...cur, maximizedCellId: cur.maximizedCellId === cellId ? null : cellId }, false)
    },
    exitMaximized() { const cur = store.getSnapshot(); if (cur.maximizedCellId !== null) commit({ ...cur, maximizedCellId: null }, false) },
    toggleSyncCrosshair() { const cur = store.getSnapshot(); commit({ ...cur, syncCrosshair: !cur.syncCrosshair }) },
    swapCells(indexA, indexB) {
      if (indexA < 0 || indexA >= MAX_MULTI_QUOTE_SLOTS || indexB < 0 || indexB >= MAX_MULTI_QUOTE_SLOTS || indexA === indexB) return
      const cur = store.getSnapshot()
      const a = cur.cells[indexA]
      const b = cur.cells[indexB]
      if (!a || !b) return
      const copyBody = (src: MultiQuoteCellConfig, id: string): MultiQuoteCellConfig =>
        ({ id, instrument: src.instrument, interval: src.interval, mainIndicators: [...src.mainIndicators], subIndicator: src.subIndicator })
      const cells = cur.cells.map((c, i) => (i === indexA ? copyBody(b, c.id) : i === indexB ? copyBody(a, c.id) : c))
      commit({ ...cur, initialized: true, focusedIndex: Math.max(0, Math.min(MULTI_QUOTE_LAYOUTS[cur.layout].count - 1, indexB)), cells })
    },
    loadInstruments(instruments) {
      const cur = store.getSnapshot()
      const count = MULTI_QUOTE_LAYOUTS[cur.layout].count
      const seen = new Set<string>()
      const unique: Instrument[] = []
      for (const inst of instruments) {
        const clean = sanitizeInstrument(inst)
        if (!clean) continue
        const key = `${clean.market}:${clean.symbol}`
        if (seen.has(key)) continue
        seen.add(key)
        unique.push(clean)
        if (unique.length >= MAX_MULTI_QUOTE_SLOTS) break
      }
      const cells = cur.cells.map((c, i) => (i < unique.length ? { ...c, instrument: unique[i] ?? null } : i < count ? { ...c, instrument: null } : c))
      commit({ ...cur, initialized: true, focusedIndex: 0, maximizedCellId: null, cells })
    },
    seedIfUninitialized(watchlists, selection, markets) {
      const cur = store.getSnapshot()
      if (!cur.initialized) commit({ ...cur, initialized: true, cells: seedMultiQuoteCells(watchlists, selection, MULTI_QUOTE_LAYOUTS[cur.layout].count, markets) }, false)
    },
    applyHost(raw) {
      const candidate = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
      commit(sanitizeState({ ...candidate, initialized: true, maximizedCellId: null }), false)
    },
    onPersist(listener) { persistListeners.add(listener); return () => { persistListeners.delete(listener) } },
  }
}
