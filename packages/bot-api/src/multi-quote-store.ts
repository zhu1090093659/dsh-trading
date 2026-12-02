/**
 * 多股同列宿主持久化 Store（$DSH_HOME/multi-quote.json）：
 * 保存布局档位、9 槽位标的排列、单格周期/指标偏好与联动十字线开关，
 * 使 Mac 桌面端随机端口重启后仍保留用户界面布局。
 *
 * 读写骨架经 `@dshtrading/dsh-home` 的 {@link createRecordStoreAdapter}——
 * 跨进程排他锁 + 原子写 + 进程内 `enqueue` 写串行化。
 */
import type { InstrumentAssetClass, InstrumentForm } from '@dshtrading/api'
import { createRecordStoreAdapter, readStoreText } from '@dshtrading/dsh-home'

export const MAX_MULTI_QUOTE_SLOTS = 9
export const MAX_MULTI_QUOTE_MAIN_INDICATORS = 16

export type MultiQuoteLayoutId = '1x2' | '2x2' | '3x2' | '3x3'

export const MULTI_QUOTE_LAYOUT_COUNTS: Record<MultiQuoteLayoutId, number> = {
  '1x2': 2,
  '2x2': 4,
  '3x2': 6,
  '3x3': 9,
}

export interface MultiQuoteInstrumentRecord {
  market: string
  symbol: string
  name?: string
  form?: InstrumentForm
  assetClass?: InstrumentAssetClass
}

export interface MultiQuoteCellRecord {
  id: string
  instrument: MultiQuoteInstrumentRecord | null
  interval: string
  mainIndicators: string[]
  subIndicator: string | null
}

export interface MultiQuoteRecord {
  layout: MultiQuoteLayoutId
  focusedIndex: number
  syncCrosshair: boolean
  cells: MultiQuoteCellRecord[]
}

export interface MultiQuoteStore {
  get(): Promise<MultiQuoteRecord | null>
  set(record: MultiQuoteRecord): Promise<void>
}

const LOG_PREFIX = '[dsh-trading/bot-api] failed to atomic flush multi-quote state to'

/**
 * 形态/资产类别词汇的穷举表：词汇家在 `@dshtrading/api`，增删字面量时编译失败以防漂移。
 */
const INSTRUMENT_FORM_MEMBERS: Record<InstrumentForm, true> = { spot: true, perp: true }
const INSTRUMENT_ASSET_CLASS_MEMBERS: Record<InstrumentAssetClass, true> = {
  crypto: true,
  equity: true,
  commodity: true,
  index: true,
}

/** 形态字段放行（未知字面量丢弃：展示元数据，不猜、不报错）。 */
export function parseFormField(raw: unknown): InstrumentForm | undefined {
  return typeof raw === 'string' && Object.prototype.hasOwnProperty.call(INSTRUMENT_FORM_MEMBERS, raw)
    ? raw as InstrumentForm
    : undefined
}

/** 资产类别字段放行（未知字面量丢弃：展示元数据，不猜、不报错）。 */
export function parseAssetClassField(raw: unknown): InstrumentAssetClass | undefined {
  return typeof raw === 'string' && Object.prototype.hasOwnProperty.call(INSTRUMENT_ASSET_CLASS_MEMBERS, raw)
    ? raw as InstrumentAssetClass
    : undefined
}

export function isValidMultiQuoteLayout(raw: unknown): raw is MultiQuoteLayoutId {
  return raw === '1x2' || raw === '2x2' || raw === '3x2' || raw === '3x3'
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

function createDefaultCellRecord(index: number): MultiQuoteCellRecord {
  return {
    id: `slot-${index}`,
    instrument: null,
    interval: 'intraday',
    mainIndicators: [],
    subIndicator: 'vol',
  }
}

function sanitizeInstrumentRecord(raw: unknown): MultiQuoteInstrumentRecord | null {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return null
  const item = raw as { market?: unknown; symbol?: unknown; name?: unknown; form?: unknown; assetClass?: unknown }
  const market = typeof item.market === 'string' ? item.market.trim() : ''
  const symbol = typeof item.symbol === 'string' ? item.symbol.trim() : ''
  if (market === '' || symbol === '') return null
  const form = parseFormField(item.form)
  const assetClass = parseAssetClassField(item.assetClass)
  return {
    market,
    symbol,
    ...(typeof item.name === 'string' && item.name !== '' ? { name: item.name } : {}),
    ...(form !== undefined ? { form } : {}),
    ...(assetClass !== undefined ? { assetClass } : {}),
  }
}

/**
 * 清洗读盘/未知输入为规范 MultiQuoteRecord；顶层非对象或缺失 cells 数组则返回 null。
 */
export function sanitizeMultiQuoteRecord(raw: unknown): MultiQuoteRecord | null {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as { layout?: unknown; focusedIndex?: unknown; syncCrosshair?: unknown; cells?: unknown }
  if (!Array.isArray(obj.cells)) return null

  const layout: MultiQuoteLayoutId = isValidMultiQuoteLayout(obj.layout) ? obj.layout : '3x2'
  const cells = Array.from({ length: MAX_MULTI_QUOTE_SLOTS }, (_, index) => {
    const candidate = obj.cells && Array.isArray(obj.cells) ? obj.cells[index] as Partial<MultiQuoteCellRecord> | undefined : undefined
    if (candidate === undefined || candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
      return createDefaultCellRecord(index)
    }
    const sub = candidate.subIndicator === null
      ? null
      : typeof candidate.subIndicator === 'string' && candidate.subIndicator !== ''
        ? candidate.subIndicator
        : 'vol'
    return {
      id: `slot-${index}`,
      instrument: sanitizeInstrumentRecord(candidate.instrument),
      interval: typeof candidate.interval === 'string' && candidate.interval !== '' ? candidate.interval : 'intraday',
      mainIndicators: sanitizeMultiQuoteMainIndicators(candidate.mainIndicators),
      subIndicator: sub,
    }
  })

  const visibleCount = MULTI_QUOTE_LAYOUT_COUNTS[layout]
  const rawFocus = typeof obj.focusedIndex === 'number' && Number.isInteger(obj.focusedIndex) ? obj.focusedIndex : 0
  const focusedIndex = Math.max(0, Math.min(visibleCount - 1, rawFocus))

  return {
    layout,
    focusedIndex,
    syncCrosshair: obj.syncCrosshair !== false,
    cells,
  }
}

/** 深拷贝 MultiQuoteRecord，防止调用方原地修改内部缓存。 */
export function cloneMultiQuoteRecord(record: MultiQuoteRecord): MultiQuoteRecord {
  return {
    layout: record.layout,
    focusedIndex: record.focusedIndex,
    syncCrosshair: record.syncCrosshair,
    cells: record.cells.map(cell => ({
      id: cell.id,
      instrument: cell.instrument === null ? null : { ...cell.instrument },
      interval: cell.interval,
      mainIndicators: [...cell.mainIndicators],
      subIndicator: cell.subIndicator,
    })),
  }
}

/** 纯内存实现（单测与无宿主盘场景兜底）。 */
export function createMemoryMultiQuoteStore(initial: MultiQuoteRecord | null = null): MultiQuoteStore {
  let state: MultiQuoteRecord | null = initial === null ? null : cloneMultiQuoteRecord(initial)
  return {
    async get() {
      return state === null ? null : cloneMultiQuoteRecord(state)
    },
    async set(record) {
      state = cloneMultiQuoteRecord(record)
    },
  }
}

/** 基于 dsh-home 原子写与跨进程文件锁的宿主持久化实现。 */
export function createFileMultiQuoteStore(filePath: string): MultiQuoteStore {
  let pendingWrite = Promise.resolve()

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = pendingWrite.then(fn, fn)
    pendingWrite = next.then(() => {}, () => {})
    return next
  }

  const READ_FAILED = `[dsh-trading/bot-api] failed to read multi-quote state from ${filePath}:`

  function decode(text: string | undefined): MultiQuoteRecord | null {
    if (text === undefined) return null
    try {
      const parsed = JSON.parse(text) as unknown
      return sanitizeMultiQuoteRecord(parsed)
    } catch (err) {
      console.error(READ_FAILED, err)
      return null
    }
  }

  const store = createRecordStoreAdapter<MultiQuoteRecord | null>({
    filePath,
    logPrefix: LOG_PREFIX,
    readFromDisk: () => readStoreText(filePath, READ_FAILED),
    decode,
    encode: value => value,
  })

  return {
    async get() {
      const record = await store.load()
      return record === null ? null : cloneMultiQuoteRecord(record)
    },
    async set(record) {
      const copy = cloneMultiQuoteRecord(record)
      await enqueue(async () => {
        await store.commit(() => cloneMultiQuoteRecord(copy))
      })
    },
  }
}
