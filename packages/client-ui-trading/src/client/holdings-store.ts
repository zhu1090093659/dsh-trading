/**
 * Shared unified holdings store (book snapshot, live positions, m2m prices, FX, base currency, panel open flag).
 */
import { createObservable } from './store.ts'
import {
  fetchHoldings, fetchFx, confirmHoldings, discardHoldings, addHolding, updateHolding, removeHolding,
  fetchTickers, fetchTradePositions, subscribeTradingEvents,
} from './api.ts'
import { ensureMarketProviders } from './market-providers.ts'
import {
  DEFAULT_HOLDINGS_BASE_CURRENCY, HOLDINGS_BASE_CURRENCIES, HOLDINGS_BASE_CURRENCY_KEY, HOLDINGS_MARKETS,
  MARKET_DEFAULT_CURRENCY, holdingsPriceKey,
  type FxSnapshot, type Holding, type HoldingsBaseCurrency, type HoldingsBookSnapshot, type NewHolding, type NewHoldingInput, type TaggedPosition,
} from './holdings-types.ts'
import type { MarketId } from './types.ts'

export const TICKERS_CHUNK = 32
const TICKERS_MARKET_CONCURRENCY = 4

export interface HoldingsDataSnapshot {
  book: HoldingsBookSnapshot | null
  liveTagged: TaggedPosition[]
  prices: Record<string, number>
  fx: FxSnapshot | null
}

const dataStore = createObservable<HoldingsDataSnapshot>({ book: null, liveTagged: [], prices: {}, fx: null })
export const holdingsDataStore = { subscribe: dataStore.subscribe, getSnapshot: dataStore.getSnapshot }
const patchData = (part: Partial<HoldingsDataSnapshot>): void => dataStore.set({ ...dataStore.getSnapshot(), ...part })

const openStore = createObservable<boolean>(false)
export const holdingsPanelStore = { subscribe: openStore.subscribe, getSnapshot: openStore.getSnapshot }
export const setHoldingsPanelOpen = (open: boolean): void => openStore.set(open)

function readBaseCurrency(): HoldingsBaseCurrency {
  try {
    const raw = localStorage.getItem(HOLDINGS_BASE_CURRENCY_KEY)
    if (raw !== null && (HOLDINGS_BASE_CURRENCIES as readonly string[]).includes(raw)) return raw as HoldingsBaseCurrency
  } catch { /* ignore */ }
  return DEFAULT_HOLDINGS_BASE_CURRENCY
}

const baseStore = createObservable<HoldingsBaseCurrency>(readBaseCurrency())
export const holdingsBaseStore = { subscribe: baseStore.subscribe, getSnapshot: baseStore.getSnapshot }
export function setHoldingsBaseCurrency(base: HoldingsBaseCurrency): void {
  baseStore.set(base)
  try { localStorage.setItem(HOLDINGS_BASE_CURRENCY_KEY, base) } catch { /* ignore */ }
}

export async function reloadHoldingsBook(): Promise<void> {
  try { patchData({ book: await fetchHoldings() }) } catch { /* keep previous snapshot */ }
}

export async function refreshLiveTagged(): Promise<void> {
  const providersNow = await ensureMarketProviders()
  const perMarket = await Promise.all(HOLDINGS_MARKETS.map(async (m): Promise<TaggedPosition[]> => {
    const result = await fetchTradePositions(m)
    return (result.rows ?? []).map(p => ({ ...p, origin: 'live' as const, kind: 'real' as const, market: m, account: providersNow[m] ?? m, currency: MARKET_DEFAULT_CURRENCY[m] }))
  }))
  patchData({ liveTagged: perMarket.flat() })
}

export async function refreshM2mPrices(targetsKey: string): Promise<void> {
  const keys = targetsKey === '' ? [] : targetsKey.split(',')
  if (keys.length === 0) { patchData({ prices: {} }); return }
  const byMarket = new Map<MarketId, string[]>()
  for (const key of keys) {
    const sep = key.indexOf(':')
    const market = key.slice(0, sep) as MarketId
    const bucket = byMarket.get(market) ?? []
    bucket.push(key.slice(sep + 1))
    byMarket.set(market, bucket)
  }
  const next: Record<string, number> = {}
  await Promise.all([...byMarket.entries()].map(async ([m, symbols]) => {
    const chunks: string[][] = []
    for (let i = 0; i < symbols.length; i += TICKERS_CHUNK) chunks.push(symbols.slice(i, i + TICKERS_CHUNK))
    for (let s = 0; s < chunks.length; s += TICKERS_MARKET_CONCURRENCY) {
      await Promise.all(chunks.slice(s, s + TICKERS_MARKET_CONCURRENCY).map(async chunk => {
        try {
          const outcome = await fetchTickers(m, chunk)
          for (const sym of chunk) {
            const res = outcome[sym]
            if (res?.ok === true && res.ticker.price > 0) next[holdingsPriceKey(m, sym)] = res.ticker.price
          }
        } catch { /* retry next tick */ }
      }))
    }
  }))
  patchData({ prices: next })
}

export async function refreshFx(base: HoldingsBaseCurrency): Promise<void> {
  try {
    const fx = await fetchFx(base)
    if (holdingsBaseStore.getSnapshot() === base) patchData({ fx })
  } catch { patchData({ fx: null }) }
}

async function runAndReload(op: () => Promise<unknown | null>): Promise<boolean> {
  if ((await op()) === null) return false
  await reloadHoldingsBook()
  return true
}

export const holdingsActions = {
  confirm: (ids: string[], edits?: Record<string, Partial<NewHolding>>): Promise<boolean> => runAndReload(() => confirmHoldings(ids, edits)),
  discard: (ids: string[]): Promise<boolean> => runAndReload(() => discardHoldings(ids)),
  add: (item: NewHoldingInput): Promise<boolean> => runAndReload(() => addHolding(item)),
  update: (id: string, patch: Partial<NewHolding>): Promise<boolean> => runAndReload(() => updateHolding(id, patch)),
  remove: (id: string): Promise<boolean> => runAndReload(() => removeHolding(id)),
}

export const stagedHoldings = (): Holding[] => holdingsDataStore.getSnapshot().book?.staged ?? []
export const subscribeTradingEventsHoldings = (): (() => void) => subscribeTradingEvents({ holdings: () => { void reloadHoldingsBook() } })
