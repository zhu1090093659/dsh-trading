/**
 * 多股同列宿主持久化 Store（$DSH_HOME/multi-quote.json）。
 */
import type { InstrumentAssetClass, InstrumentForm } from '@dshtrading/api'
import { createRecordStoreAdapter, readStoreText } from '@dshtrading/dsh-home'

export const MAX_MULTI_QUOTE_DIMENSION = 6
export const MAX_MULTI_QUOTE_SLOTS = MAX_MULTI_QUOTE_DIMENSION * MAX_MULTI_QUOTE_DIMENSION
export const MAX_MULTI_QUOTE_MAIN_INDICATORS = 16
export type MultiQuoteDimension = 1 | 2 | 3 | 4 | 5 | 6
export type MultiQuoteLayoutId = `${MultiQuoteDimension}x${MultiQuoteDimension}`

export interface MultiQuoteInstrumentRecord { market: string; symbol: string; name?: string; form?: InstrumentForm; assetClass?: InstrumentAssetClass }
export interface MultiQuoteCellRecord { id: string; instrument: MultiQuoteInstrumentRecord | null; interval: string; mainIndicators: string[]; subIndicator: string | null }
export interface MultiQuoteRecord { layout: MultiQuoteLayoutId; focusedIndex: number; syncCrosshair: boolean; cells: MultiQuoteCellRecord[] }
export interface MultiQuoteStore { get(): Promise<MultiQuoteRecord | null>; set(record: MultiQuoteRecord): Promise<void> }

const LOG_PREFIX = '[dsh-trading/bot-api] failed to atomic flush multi-quote state to'
const FORM_MEMBERS: Record<InstrumentForm, true> = { spot: true, perp: true }
const ASSET_CLASS_MEMBERS: Record<InstrumentAssetClass, true> = { crypto: true, equity: true, commodity: true, index: true }
const isPlainObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export const parseFormField = (raw: unknown): InstrumentForm | undefined =>
  typeof raw === 'string' && Object.hasOwn(FORM_MEMBERS, raw) ? raw as InstrumentForm : undefined
export const parseAssetClassField = (raw: unknown): InstrumentAssetClass | undefined =>
  typeof raw === 'string' && Object.hasOwn(ASSET_CLASS_MEMBERS, raw) ? raw as InstrumentAssetClass : undefined
export const isValidMultiQuoteLayout = (raw: unknown): raw is MultiQuoteLayoutId =>
  typeof raw === 'string' && /^([1-6])x([1-6])$/.test(raw)

export function multiQuoteLayoutCount(layout: MultiQuoteLayoutId): number {
  const match = /^([1-6])x([1-6])$/.exec(layout)
  return match === null ? 6 : Number(match[1]) * Number(match[2])
}

export function sanitizeMultiQuoteMainIndicators(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item === 'string' && item !== '') {
      seen.add(item)
      if (seen.size >= MAX_MULTI_QUOTE_MAIN_INDICATORS) break
    }
  }
  return [...seen]
}

function sanitizeInstrumentRecord(raw: unknown): MultiQuoteInstrumentRecord | null {
  if (!isPlainObj(raw)) return null
  const market = typeof raw.market === 'string' ? raw.market.trim() : ''
  const symbol = typeof raw.symbol === 'string' ? raw.symbol.trim() : ''
  if (!market || !symbol) return null
  const form = parseFormField(raw.form), assetClass = parseAssetClassField(raw.assetClass)
  return { market, symbol, ...(typeof raw.name === 'string' && raw.name !== '' ? { name: raw.name } : {}), ...(form ? { form } : {}), ...(assetClass ? { assetClass } : {}) }
}

export function sanitizeMultiQuoteRecord(raw: unknown): MultiQuoteRecord | null {
  if (!isPlainObj(raw) || !Array.isArray(raw.cells)) return null
  const layout: MultiQuoteLayoutId = isValidMultiQuoteLayout(raw.layout) ? raw.layout : '3x2'
  const cells = Array.from({ length: MAX_MULTI_QUOTE_SLOTS }, (_, index) => {
    const c = (raw.cells as unknown[])[index]
    if (!isPlainObj(c)) return { id: `slot-${index}`, instrument: null, interval: 'intraday', mainIndicators: [], subIndicator: 'vol' }
    const sub = c.subIndicator === null ? null : (typeof c.subIndicator === 'string' && c.subIndicator !== '' ? c.subIndicator : 'vol')
    return {
      id: `slot-${index}`, instrument: sanitizeInstrumentRecord(c.instrument),
      interval: typeof c.interval === 'string' && c.interval !== '' ? c.interval : 'intraday',
      mainIndicators: sanitizeMultiQuoteMainIndicators(c.mainIndicators), subIndicator: sub,
    }
  })
  const rawFocus = typeof raw.focusedIndex === 'number' && Number.isInteger(raw.focusedIndex) ? raw.focusedIndex : 0
  return { layout, focusedIndex: Math.max(0, Math.min(multiQuoteLayoutCount(layout) - 1, rawFocus)), syncCrosshair: raw.syncCrosshair !== false, cells }
}

export function cloneMultiQuoteRecord(record: MultiQuoteRecord): MultiQuoteRecord {
  return {
    layout: record.layout, focusedIndex: record.focusedIndex, syncCrosshair: record.syncCrosshair,
    cells: record.cells.map(c => ({ id: c.id, instrument: c.instrument ? { ...c.instrument } : null, interval: c.interval, mainIndicators: [...c.mainIndicators], subIndicator: c.subIndicator })),
  }
}

export function createMemoryMultiQuoteStore(initial: MultiQuoteRecord | null = null): MultiQuoteStore {
  let state: MultiQuoteRecord | null = initial ? cloneMultiQuoteRecord(initial) : null
  return {
    async get() { return state ? cloneMultiQuoteRecord(state) : null },
    async set(record) { state = cloneMultiQuoteRecord(record) },
  }
}

export function createFileMultiQuoteStore(filePath: string): MultiQuoteStore {
  let pendingWrite = Promise.resolve()
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = pendingWrite.then(fn, fn)
    pendingWrite = next.then(() => {}, () => {})
    return next
  }
  const READ_FAILED = `[dsh-trading/bot-api] failed to read multi-quote state from ${filePath}:`
  const store = createRecordStoreAdapter<MultiQuoteRecord | null>({
    filePath, logPrefix: LOG_PREFIX,
    readFromDisk: () => readStoreText(filePath, READ_FAILED),
    decode(text) {
      if (text === undefined) return null
      try { return sanitizeMultiQuoteRecord(JSON.parse(text)) }
      catch (err) { console.error(READ_FAILED, err); return null }
    },
    encode: value => value,
  })
  return {
    async get() { const r = await store.load(); return r ? cloneMultiQuoteRecord(r) : null },
    async set(record) { const copy = cloneMultiQuoteRecord(record); await enqueue(async () => { await store.commit(() => cloneMultiQuoteRecord(copy)) }) },
  }
}
