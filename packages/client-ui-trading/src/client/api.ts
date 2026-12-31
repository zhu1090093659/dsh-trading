/**
 * Bridge client: same-origin wrappers over /dshtrading/api backed by shared createBridgeClient.
 */
import type { AccountBalance, DerivativesData, DerivativesHistory, Kline, MarketId, MarketInfo, Order, Orderbook, Position, TickerOutcome, TradeFill, TradeTick } from './types.ts'
import type { EtfRescueHistory, FundamentalsPackage, FloatChipConcentrationHistory, InstrumentAssetClass, InstrumentForm, SouthboundHoldingHistory } from '@dshtrading/api'
import type { CustomIndicatorRecord, IndicatorApplyScope, IndicatorInstance } from '@dshtrading/indicators'
import type { KnowledgeCard } from '@dshtrading/knowledge'
import type { ChartSignalConfig, CustomStrategyRecord, CustomScreenerRecord } from '@dshtrading/strategies'
import { sanitizeChartSignalConfig } from '@dshtrading/strategies'
import type { FxSnapshot, HoldingsBaseCurrency, HoldingsBookSnapshot, NewHolding, NewHoldingInput } from './holdings-types.ts'
import type { GuiOrderApprovalContext } from './gui-approval.ts'
import {
  BridgeError,
  buildQueryString,
  createBridgeClient,
  fetchTradeRows,
  tradeRowsReasonOf,
  type QueryParamValue,
  type TradeRowsReason,
  type TradeRowsResult,
} from '../../../dsh-i18n/src/ui/bridge-client.ts'

export { BridgeError, tradeRowsReasonOf, type TradeRowsReason, type TradeRowsResult }

const API_BASE = '/dshtrading/api'
const bridge = createBridgeClient({
  basePath: API_BASE,
  fetchImpl: (input, init) => {
    if (init?.method === 'GET') {
      const { method: _m, ...rest } = init
      return globalThis.fetch(input, rest)
    }
    return globalThis.fetch(input, init)
  },
})

type HttpMethod = 'POST' | 'PUT' | 'DELETE'
type QueryMap = Readonly<Record<string, QueryParamValue>>

async function sendRaw<T extends Record<string, unknown>>(
  method: HttpMethod,
  path: string,
  opts: { query?: QueryMap; body?: unknown } = {},
): Promise<{ ok: boolean; status: number; wire: T | undefined }> {
  const url = `${API_BASE}${path}${opts.query ? buildQueryString(opts.query) : ''}`
  const hasBody = opts.body !== undefined
  const response = await globalThis.fetch(url, {
    method,
    headers: hasBody ? { 'content-type': 'application/json' } : { accept: 'application/json' },
    ...(hasBody ? { body: JSON.stringify(opts.body) } : {}),
  })
  const wire = await response.json().catch(() => undefined) as T | undefined
  return { ok: response.ok, status: response.status, wire }
}

async function sendOk(
  method: HttpMethod,
  path: string,
  opts: { query?: QueryMap; body?: unknown } = {},
  extraTrueKey?: string,
): Promise<boolean> {
  try {
    const { ok, wire } = await sendRaw<Record<string, unknown>>(method, path, opts)
    return ok && wire?.ok === true && (extraTrueKey === undefined || wire[extraTrueKey] === true)
  } catch {
    return false
  }
}

async function getFieldOrNull<T>(path: string, field: string, query?: QueryMap, signal?: AbortSignal): Promise<T | null> {
  const wire = await bridge.getOptional<Record<string, unknown>>(path, query, signal)
  return wire !== null && wire[field] !== undefined ? (wire[field] as T) : null
}

async function getArrayOrNull<T>(path: string, field: string, query?: QueryMap, signal?: AbortSignal): Promise<T[] | null> {
  const wire = await bridge.getOptional<Record<string, unknown>>(path, query, signal)
  if (wire === null) return null
  return Array.isArray(wire[field]) ? (wire[field] as T[]) : []
}

async function getArrayOrEmpty<T>(path: string, field: string, label: string): Promise<T[]> {
  try {
    const wire = await bridge.get<Record<string, unknown>>(path)
    return Array.isArray(wire[field]) ? (wire[field] as T[]) : []
  } catch (err) {
    console.warn(`[dsh-trading] ${label} failed, fallback to empty:`, err)
    return []
  }
}

async function getMarketAux<T>(
  path: string,
  market: MarketId,
  symbol: string,
  label: string,
  extract: (wire: Record<string, unknown>) => T | undefined,
  signal?: AbortSignal,
): Promise<T | undefined> {
  try {
    const wire = await bridge.get<Record<string, unknown>>(path, { market, symbol }, signal)
    return extract(wire)
  } catch (err) {
    console.warn(`[dsh-trading] ${label} ${market}/${symbol} failed:`, err)
    return undefined
  }
}

/* ── Market data & quotes ─────────────────────────────────────────── */

export async function fetchMarkets(): Promise<MarketInfo[]> {
  return (await bridge.get<{ markets?: MarketInfo[] }>('/markets')).markets ?? []
}

export async function fetchTickers(market: MarketId, symbols: string[], provider?: string): Promise<Record<string, TickerOutcome>> {
  const wire = await bridge.get<{ tickers?: Record<string, TickerOutcome> }>('/tickers', {
    market,
    symbols: symbols.join(','),
    ...(provider ? { provider } : {}),
  })
  return wire.tickers ?? {}
}

export async function fetchKlines(market: MarketId, symbol: string, interval: string, limit: number): Promise<Kline[]> {
  const wire = await bridge.get<{ klines?: Kline[] }>('/klines', { market, symbol, interval, limit })
  return Array.isArray(wire.klines) ? wire.klines : []
}

export async function fetchKlinesFrom(market: MarketId, symbol: string, interval: string, limit: number): Promise<{ klines: Kline[]; provider?: string }> {
  const wire = await bridge.get<{ klines?: Kline[]; provider?: string }>('/klines', { market, symbol, interval, limit })
  const klines = Array.isArray(wire.klines) ? wire.klines : []
  return typeof wire.provider === 'string' && wire.provider !== '' ? { klines, provider: wire.provider } : { klines }
}

export const fetchDerivatives = (market: MarketId, symbol: string): Promise<DerivativesData | null> =>
  getFieldOrNull<DerivativesData>('/derivatives', 'derivatives', { market, symbol })

export const fetchDerivativesHistory = (market: MarketId, symbol: string): Promise<DerivativesHistory | null> =>
  getFieldOrNull<DerivativesHistory>('/derivatives/history', 'history', { market, symbol })

export const fetchOrderbook = (market: MarketId, symbol: string): Promise<Orderbook | null> =>
  getFieldOrNull<Orderbook>('/orderbook', 'orderbook', { market, symbol })

export const fetchRecentTrades = (market: MarketId, symbol: string, limit = 50): Promise<TradeTick[] | null> =>
  getArrayOrNull<TradeTick>('/trades', 'trades', { market, symbol, limit })

/* ── Trade read-only & GUI live order approval ────────────────────── */

export const fetchTradePositions = (market: MarketId): Promise<TradeRowsResult<Position>> =>
  fetchTradeRows<Position, { positions: Position[] }>(bridge, '/trade/positions', 'positions', { market })

export const fetchTradeBalances = (market: MarketId): Promise<TradeRowsResult<AccountBalance>> =>
  fetchTradeRows<AccountBalance, { balances: AccountBalance[] }>(bridge, '/trade/balances', 'balances', { market })

export const fetchTradeOpenOrders = (market: MarketId): Promise<TradeRowsResult<Order>> =>
  fetchTradeRows<Order, { orders: Order[] }>(bridge, '/trade/orders', 'orders', { market })

export const fetchTradeFills = (market: MarketId): Promise<TradeRowsResult<TradeFill>> =>
  fetchTradeRows<TradeFill, { fills: TradeFill[] }>(bridge, '/trade/fills', 'fills', { market })

export interface GuiOrderInput {
  symbol: string
  side: 'buy' | 'sell'
  type: 'market' | 'limit'
  quantity: number
  price?: number | undefined
}

export interface GuiOrderResult {
  order?: Order
  error?: string
  code?: string
}

export async function placeGuiOrder(market: MarketId, input: GuiOrderInput, context: GuiOrderApprovalContext): Promise<GuiOrderResult> {
  try {
    const { ok, wire } = await sendRaw<{ ok?: boolean; order?: Order; code?: string; message?: string }>('POST', '/trade/order', {
      query: { market },
      body: { ...input, dryRun: false, sessionId: context.sessionId ?? '', intentId: context.intentId },
    })
    if (!ok || wire?.ok !== true || wire.order === undefined) {
      const msg = wire?.message || wire?.code || 'Order rejected or service not mounted'
      console.warn('[dsh-trading] gui order rejected:', wire?.code, wire?.message)
      return { error: msg, ...(wire?.code === undefined ? {} : { code: wire.code }) }
    }
    return { order: wire.order }
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Network request failed' }
  }
}

export async function placeGuiDryRunOrder(market: MarketId, input: GuiOrderInput, context: GuiOrderApprovalContext): Promise<Order | null> {
  return (await placeGuiOrder(market, input, context)).order ?? null
}

export async function cancelGuiOrder(
  market: MarketId,
  orderId: string,
  symbol: string | undefined,
  context: GuiOrderApprovalContext,
): Promise<boolean> {
  try {
    const { ok, wire } = await sendRaw<{ ok?: boolean; canceled?: boolean; code?: string; message?: string }>('DELETE', '/trade/order', {
      query: { market, id: orderId, ...(symbol ? { symbol } : {}), sessionId: context.sessionId ?? '', intentId: context.intentId },
    })
    if (!ok || wire?.ok !== true || wire.canceled !== true) {
      console.warn('[dsh-trading] gui cancel rejected:', wire?.code, wire?.message)
      return false
    }
    return true
  } catch {
    return false
  }
}

/* ── Symbols, indicators, knowledge ───────────────────────────────── */

export type SymbolInfo = { symbol: string; name?: string; form?: InstrumentForm; assetClass?: InstrumentAssetClass }

export async function fetchSymbols(market: MarketId, q?: string): Promise<SymbolInfo[]> {
  const wire = await bridge.get<{ symbols?: SymbolInfo[] }>('/symbols', { market, ...(q ? { query: q } : {}) })
  return Array.isArray(wire.symbols) ? wire.symbols : []
}

export async function fetchCustomIndicators(): Promise<CustomIndicatorRecord[]> {
  const wire = await bridge.get<{ indicators?: CustomIndicatorRecord[] }>('/indicators/custom')
  return Array.isArray(wire.indicators) ? wire.indicators : []
}

export const deleteCustomIndicator = (id: string): Promise<boolean> =>
  sendOk('DELETE', '/indicators/custom', { query: { id } }, 'removed')

export const fetchKnowledgeCards = (): Promise<KnowledgeCard[]> =>
  getArrayOrEmpty<KnowledgeCard>('/knowledge/cards', 'cards', 'fetchKnowledgeCards')

export interface KnowledgeImportResult {
  ok: boolean
  created: number
  updated: number
  skipped: number
  dropped: number
  invalid: number
  remapped: number
  skippedItems: Array<{ id: string; title: string; url: string; reason: string }>
  invalidItems: Array<{ index: number; title?: string; error: string }>
  error?: string
}

const importFailure = (error: string): KnowledgeImportResult => ({
  ok: false, created: 0, updated: 0, skipped: 0, dropped: 0, invalid: 0, remapped: 0,
  skippedItems: [], invalidItems: [], error,
})
const num0 = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const str = (v: unknown, fb = ''): string => (typeof v === 'string' ? v : fb)

export async function importKnowledgeBundle(input: { mode: 'skip' | 'overwrite'; bundle: string }): Promise<KnowledgeImportResult> {
  try {
    const { ok, status, wire } = await sendRaw<Record<string, unknown>>('POST', '/knowledge/import', { body: input })
    if (!ok || wire === undefined || wire.ok !== true) {
      const detail = (['error', 'reason', 'message'] as const).map(f => str(wire?.[f])).find(s => s !== '') ?? `HTTP ${status}`
      return importFailure(detail)
    }
    const objRows = (raw: unknown): Record<string, unknown>[] =>
      Array.isArray(raw) ? raw.filter((e): e is Record<string, unknown> => e !== null && typeof e === 'object') : []
    return {
      ok: true,
      created: num0(wire.created), updated: num0(wire.updated), skipped: num0(wire.skipped),
      dropped: num0(wire.dropped), invalid: num0(wire.invalid), remapped: num0(wire.remapped),
      skippedItems: objRows(wire.skippedItems).map(r => ({ id: str(r.id), title: str(r.title), url: str(r.url), reason: str(r.reason) })),
      invalidItems: objRows(wire.invalidItems).map(r => {
        const title = str(r.title)
        return { index: num0(r.index), error: str(r.error), ...(title === '' ? {} : { title }) }
      }),
    }
  } catch (error) {
    return importFailure(error instanceof Error ? error.message : String(error))
  }
}

/* ── News, flash, macro, prediction ───────────────────────────────── */

export interface ClientNewsItem { source: string; title: string; url: string; publishedAt: string }
export interface ClientNewsResult { items: ClientNewsItem[]; unavailable: string[] }
export interface ClientFlashPage { items: ClientNewsItem[]; nextCursor?: string; hasMore: boolean }

export async function fetchNews(market: MarketId, symbol?: string, limit = 20, signal?: AbortSignal): Promise<ClientNewsResult | null> {
  const wire = await bridge.getOptional<{ items?: ClientNewsItem[]; unavailable?: string[] }>('/news', { market, ...(symbol ? { symbol } : {}), limit }, signal)
  return wire === null ? null : { items: wire.items ?? [], unavailable: wire.unavailable ?? [] }
}

export async function fetchFlash(options: { cursor?: string; keyword?: string; limit?: number; hot?: readonly string[] } = {}, signal?: AbortSignal): Promise<ClientFlashPage | null> {
  const wire = await bridge.getOptional<{ items?: ClientNewsItem[]; nextCursor?: string; hasMore?: boolean }>('/flash', {
    limit: options.limit ?? 30,
    cursor: options.cursor,
    keyword: options.keyword,
    hot: options.hot,
  }, signal)
  if (wire === null) return null
  return { items: wire.items ?? [], hasMore: wire.hasMore === true, ...(wire.nextCursor !== undefined ? { nextCursor: wire.nextCursor } : {}) }
}

export interface ClientMacroCalendarEntry {
  publishedAt: string; star: number; region: string; title: string
  previous?: string; consensus?: string; actual?: string; revised?: string; affect?: string
}

export interface ClientMacroRateEntry {
  region: string; bankName: string; rate: string; publishedAt: string; indicatorName?: string
}

export const fetchMacroCalendar = (limit: number, signal?: AbortSignal): Promise<ClientMacroCalendarEntry[] | null> =>
  getArrayOrNull<ClientMacroCalendarEntry>('/macro/calendar', 'items', { limit }, signal)

export const fetchMacroRates = (signal?: AbortSignal): Promise<ClientMacroRateEntry[] | null> =>
  getArrayOrNull<ClientMacroRateEntry>('/macro/rates', 'items', undefined, signal)

export interface ClientPredictionBucket {
  key: string; label: string; changeBps?: number; probability: number
  bestBid?: number; bestAsk?: number; spread?: number; liquidity?: number; volume?: number; volume24h?: number
  acceptingOrders: boolean; closed: boolean; changeSincePrevious?: number
}

export interface ClientPredictionMeeting {
  id: string; slug: string; title: string; endDate: string; meetingWindow?: string
  closed: boolean; buckets: ClientPredictionBucket[]; probabilitySum: number; degraded: string[]
}

export type ClientPredictionResult =
  | { status: 'ok'; fetchedAt: string; meetings: ClientPredictionMeeting[] }
  | { status: 'error'; code: string; message: string }

export interface ClientPredictionHistoryPoint { t: number; p: number }
export interface ClientPredictionHistorySeries { bucketKey: string; points: ClientPredictionHistoryPoint[] }
export interface ClientPredictionHistory {
  fetchedAt?: string; meetingId: string; fromMs: number; toMs: number; fidelityMinutes: number; series: ClientPredictionHistorySeries[]
}
export interface ClientPredictionHistoryRequest { meetingId: string; fromMs: number; toMs: number; fidelityMinutes: number }
export type ClientPredictionHistoryResult =
  | { status: 'ok'; history: ClientPredictionHistory }
  | { status: 'error'; code: string; message: string }

function predictionError(error: unknown): { status: 'error'; code: string; message: string } {
  if (error instanceof BridgeError) return { status: 'error', code: error.code ?? 'TRADING_PROTOCOL', message: error.message }
  return { status: 'error', code: 'TRADING_NETWORK', message: error instanceof Error ? error.message : String(error) }
}

export async function fetchPredictionFomc(signal?: AbortSignal): Promise<ClientPredictionResult> {
  try {
    const wire = await bridge.get<{ fetchedAt: string; meetings?: ClientPredictionMeeting[] }>('/prediction/fomc', undefined, signal)
    if (!Array.isArray(wire.meetings)) return { status: 'error', code: 'TRADING_PROTOCOL', message: 'bridge returned no meetings array' }
    return { status: 'ok', fetchedAt: wire.fetchedAt, meetings: wire.meetings }
  } catch (error) {
    return predictionError(error)
  }
}

export async function fetchPredictionHistory(request: ClientPredictionHistoryRequest, signal?: AbortSignal): Promise<ClientPredictionHistoryResult> {
  try {
    const wire = await bridge.get<ClientPredictionHistory>('/prediction/history', {
      meetingId: request.meetingId, fromMs: request.fromMs, toMs: request.toMs, fidelityMinutes: request.fidelityMinutes,
    }, signal)
    if (!Array.isArray(wire.series)) return { status: 'error', code: 'TRADING_PROTOCOL', message: 'bridge returned no series array' }
    return {
      status: 'ok',
      history: {
        meetingId: wire.meetingId, fromMs: wire.fromMs, toMs: wire.toMs, fidelityMinutes: wire.fidelityMinutes, series: wire.series,
        ...(wire.fetchedAt === undefined ? {} : { fetchedAt: wire.fetchedAt }),
      },
    }
  } catch (error) {
    return predictionError(error)
  }
}

/* ── Strategies & screeners CRUD ──────────────────────────────────── */

async function saveDeclarative<K extends string>(
  path: string,
  input: unknown,
  overrideKey: K,
  label: string,
): Promise<({ ok: true } & Record<K, boolean>) | { ok: false; reason: string } | null> {
  try {
    const { ok, wire } = await sendRaw<Record<string, unknown>>('PUT', path, { body: input })
    if (!ok || wire === undefined) return null
    if (wire.ok === true) return { ok: true, [overrideKey]: wire[overrideKey] === true } as { ok: true } & Record<K, boolean>
    return { ok: false, reason: typeof wire.message === 'string' ? wire.message : 'validation failed' }
  } catch (err) {
    console.warn(`[dsh-trading] ${label} failed:`, err)
    return null
  }
}

async function resetDeclarative(path: string, id: string, label: string): Promise<{ ok: boolean; changed: boolean } | null> {
  try {
    const { ok, wire } = await sendRaw<{ ok?: boolean; changed?: boolean }>('POST', path, { body: { id } })
    return ok && wire !== undefined ? { ok: wire.ok === true, changed: wire.changed === true } : null
  } catch (err) {
    console.warn(`[dsh-trading] ${label} failed:`, err)
    return null
  }
}

export const fetchCustomStrategies = (): Promise<CustomStrategyRecord[]> =>
  getArrayOrEmpty<CustomStrategyRecord>('/strategies/custom', 'strategies', 'fetchCustomStrategies')

export async function loadCustomStrategies(): Promise<CustomStrategyRecord[]> {
  const wire = await bridge.get<{ strategies?: CustomStrategyRecord[] }>('/strategies/custom')
  return Array.isArray(wire.strategies) ? wire.strategies : []
}

export const deleteCustomStrategy = (id: string): Promise<boolean> =>
  sendOk('DELETE', '/strategies/custom', { query: { id } }, 'removed')

export const saveCustomStrategy = (input: {
  id: string; title: string; horizon: string; summary: string; paramsJson: string; computeSource: string; overridesBuiltin?: boolean
}) => saveDeclarative('/strategies/custom', input, 'overridesBuiltin', 'saveCustomStrategy')

export const resetStrategy = (id: string) => resetDeclarative('/strategies/reset', id, 'resetStrategy')

export const fetchStrategyTombstones = (): Promise<string[]> =>
  getArrayOrEmpty<string>('/strategies/tombstones', 'deleted', 'fetchStrategyTombstones')

export async function loadStrategyTombstones(): Promise<string[]> {
  const wire = await bridge.get<{ deleted?: string[] }>('/strategies/tombstones')
  return Array.isArray(wire.deleted) ? wire.deleted : []
}

export const fetchCustomScreeners = (): Promise<CustomScreenerRecord[]> =>
  getArrayOrEmpty<CustomScreenerRecord>('/strategies/screeners', 'screeners', 'fetchCustomScreeners')

export const saveCustomScreener = (input: {
  id: string; title: string; summary: string; paramsJson: string; columnsJson: string; evaluateSource: string; overridesScreener?: boolean
}) => saveDeclarative('/strategies/screeners', input, 'overridesScreener', 'saveCustomScreener')

export const deleteCustomScreener = (id: string): Promise<boolean> =>
  sendOk('DELETE', '/strategies/screeners', { query: { id } }, 'removed')

export const resetScreener = (id: string) => resetDeclarative('/strategies/screeners/reset', id, 'resetScreener')

/* ── Watchlists, selection, groups, multi-quote, chart activations ── */

export type HostWatchlistRow = {
  market: string; symbol: string; name?: string; form?: InstrumentForm; assetClass?: InstrumentAssetClass; groups?: string[]
}
export type HostWatchlists = Record<string, HostWatchlistRow[]>
export interface HostWatchlistGroup { id: string; name: string; createdAt: number }

export async function fetchHostWatchlists(): Promise<HostWatchlists> {
  try {
    return (await bridge.get<{ watchlists?: HostWatchlists }>('/watchlists')).watchlists ?? {}
  } catch (err) {
    console.warn('[dsh-trading] fetchHostWatchlists failed, fallback to local mirror:', err)
    throw err instanceof BridgeError ? err : new BridgeError(0, 'watchlists unavailable')
  }
}

export const addHostWatchlistRow = (instrument: HostWatchlistRow): Promise<boolean> =>
  sendOk('POST', '/watchlists', { body: instrument })

export const removeHostWatchlistRow = (market: string, symbol: string): Promise<boolean> =>
  sendOk('DELETE', '/watchlists', { query: { market, symbol } })

export const importHostWatchlists = (rows: HostWatchlists): Promise<boolean> =>
  sendOk('POST', '/watchlists/import', { body: { watchlists: rows } })

export const fetchHostSelection = (): Promise<HostWatchlistRow | null> =>
  getFieldOrNull<HostWatchlistRow>('/selection', 'instrument')

export const putHostSelection = (instrument: Omit<HostWatchlistRow, 'groups'> | null): Promise<boolean> =>
  sendOk('PUT', '/selection', { body: { instrument } })

export interface HostMultiQuoteCell {
  id: string; instrument: Omit<HostWatchlistRow, 'groups'> | null; interval: string; mainIndicators: string[]; subIndicator: string | null
}
export interface HostMultiQuoteState {
  layout: string; focusedIndex: number; syncCrosshair: boolean; cells: HostMultiQuoteCell[]
}

export async function fetchHostMultiQuote(): Promise<HostMultiQuoteState | null> {
  const wire = await bridge.getOptional<{ state?: HostMultiQuoteState | null }>('/multi-quote')
  const state = wire?.state
  return state !== null && state !== undefined && typeof state === 'object' && Array.isArray(state.cells) ? state : null
}

export const putHostMultiQuote = (state: HostMultiQuoteState): Promise<boolean> =>
  sendOk('PUT', '/multi-quote', { body: state })

export async function fetchHostWatchlistGroups(): Promise<{ groups: HostWatchlistGroup[]; pinned: string[] } | null> {
  const wire = await bridge.getOptional<{ groups?: HostWatchlistGroup[]; pinned?: unknown[] }>('/watchlist-groups')
  if (wire === null) return null
  return {
    groups: Array.isArray(wire.groups) ? wire.groups : [],
    pinned: Array.isArray(wire.pinned) ? wire.pinned.filter((k): k is string => typeof k === 'string' && k !== '') : [],
  }
}

export async function putHostWatchlistPin(key: string, pinned: boolean): Promise<string[] | null> {
  try {
    const { ok, wire } = await sendRaw<{ ok?: boolean; pinned?: unknown }>('PUT', '/watchlist-pins', { body: { key, pinned } })
    if (!ok || wire?.ok !== true || !Array.isArray(wire.pinned)) return null
    return wire.pinned.filter((entry): entry is string => typeof entry === 'string')
  } catch {
    return null
  }
}

async function mutateGroup(method: 'POST' | 'PUT', body: Record<string, string>) {
  try {
    const { ok, wire } = await sendRaw<{ ok?: boolean; group?: HostWatchlistGroup; code?: string; reason?: string }>(method, '/watchlist-groups', { body })
    if (!ok || wire === undefined) return { ok: false as const, reason: 'unavailable' as const }
    if (wire.ok === true && wire.group !== undefined) return { ok: true as const, group: wire.group }
    if (wire.code === 'not-found' || (wire.reason ?? '').includes('no such group id')) return { ok: false as const, reason: 'not-found' as const }
    if (wire.code === 'duplicate' || (wire.reason ?? '').includes('already exists')) return { ok: false as const, reason: 'duplicate' as const }
    return { ok: false as const, reason: 'unavailable' as const }
  } catch {
    return { ok: false as const, reason: 'unavailable' as const }
  }
}

export async function createHostWatchlistGroup(name: string): Promise<{ ok: true; group: HostWatchlistGroup } | { ok: false; reason: 'duplicate' | 'unavailable' }> {
  const res = await mutateGroup('POST', { name })
  return res.ok ? res : { ok: false, reason: res.reason === 'duplicate' ? 'duplicate' : 'unavailable' }
}

export const renameHostWatchlistGroup = (
  id: string, name: string,
): Promise<{ ok: true; group: HostWatchlistGroup } | { ok: false; reason: 'duplicate' | 'not-found' | 'unavailable' }> =>
  mutateGroup('PUT', { id, name })

export const deleteHostWatchlistGroup = (id: string): Promise<boolean> =>
  sendOk('DELETE', '/watchlist-groups', { query: { id } })

export const addHostWatchlistGroupMember = (id: string, market: string, symbol: string, name?: string): Promise<boolean> =>
  sendOk('POST', '/watchlist-group-members', { body: { id, market, symbol, ...(name !== undefined ? { name } : {}) } })

export const removeHostWatchlistGroupMember = (id: string, market: string, symbol: string): Promise<boolean> =>
  sendOk('DELETE', '/watchlist-group-members', { query: { id, market, symbol } })

export async function fetchChartActivations(): Promise<IndicatorInstance[]> {
  return (await getArrayOrNull<IndicatorInstance>('/chart/indicators', 'instances')) ?? []
}

export function putChartActivation(
  id: string,
  params?: Record<string, number>,
  scope?: { market: string; symbol?: string; visible?: boolean; clearSymbol?: boolean },
  applyScope?: IndicatorApplyScope,
): Promise<boolean> {
  return sendOk('PUT', '/chart/indicators', {
    body: {
      id,
      ...(params !== undefined ? { params } : {}),
      ...(applyScope !== undefined ? { applyScope } : {}),
      ...(scope !== undefined ? {
        market: scope.market,
        ...(scope.symbol !== undefined ? { symbol: scope.symbol } : {}),
        ...(scope.visible !== undefined ? { visible: scope.visible } : {}),
        ...(scope.clearSymbol === true ? { clearSymbol: true } : {}),
      } : {}),
    },
  })
}

export const removeChartActivation = (id: string): Promise<boolean> =>
  sendOk('DELETE', '/chart/indicators', { query: { id } })

export const importChartActivations = (instances: IndicatorInstance[]): Promise<boolean> =>
  sendOk('POST', '/chart/indicators/import', { body: { instances } }, 'imported')

export interface PutChartSignalInput {
  enabled?: boolean | undefined
  strategyId?: string | null | undefined
  params?: Record<string, number> | undefined
  market?: string | undefined
  symbol?: string | undefined
  clearSymbol?: boolean | undefined
}

export async function fetchChartSignals(): Promise<ChartSignalConfig> {
  const wire = await bridge.get<{ config?: unknown }>('/chart/signals')
  return sanitizeChartSignalConfig(wire.config)
}

export async function putChartSignal(
  input: PutChartSignalInput,
): Promise<{ ok: true; config: ChartSignalConfig } | { ok: false; code?: string; message?: string } | null> {
  try {
    const { ok, wire } = await sendRaw<{ ok?: boolean; config?: unknown; code?: string; message?: string }>('PUT', '/chart/signals', { body: input })
    if (!ok || wire === undefined) return null
    if (wire.ok === true) return { ok: true, config: sanitizeChartSignalConfig(wire.config) }
    return {
      ok: false,
      ...(typeof wire.code === 'string' ? { code: wire.code } : {}),
      ...(typeof wire.message === 'string' ? { message: wire.message } : {}),
    }
  } catch (err) {
    console.warn('[dsh-trading] putChartSignal failed:', err)
    return null
  }
}

export async function deleteChartSignal(
  scope?: { market: string; symbol: string },
): Promise<{ ok: true; config: ChartSignalConfig } | null> {
  try {
    const { ok, wire } = await sendRaw<{ ok?: boolean; config?: unknown }>(
      'DELETE',
      '/chart/signals',
      scope !== undefined ? { query: { market: scope.market, symbol: scope.symbol } } : {},
    )
    if (!ok || wire?.ok !== true) return null
    return { ok: true, config: sanitizeChartSignalConfig(wire.config) }
  } catch (err) {
    console.warn('[dsh-trading] deleteChartSignal failed:', err)
    return null
  }
}

/* ── SSE event bus & updater badge ────────────────────────────────── */

export type TradingEventStoreName =
  | 'indicators' | 'strategies' | 'knowledge' | 'watchlists' | 'selection' | 'routing' | 'chart' | 'tasks' | 'holdings'

type TradingEventHandlers = Partial<Record<TradingEventStoreName, () => void>>

let tradingEventSource: EventSource | null = null
const tradingEventListeners = new Set<(store: TradingEventStoreName) => void>()
const tradingBridgeReadyListeners = new Set<() => void>()

function ensureTradingEventSource(): void {
  if (tradingEventSource !== null || typeof window === 'undefined' || typeof EventSource === 'undefined') return
  const source = new EventSource(`${API_BASE}/events`)
  source.addEventListener('open', () => { for (const listener of [...tradingBridgeReadyListeners]) listener() })
  source.addEventListener('store.changed', (event) => {
    try {
      const data = JSON.parse((event as MessageEvent).data as string) as { store?: string }
      if (typeof data.store === 'string') {
        for (const listener of [...tradingEventListeners]) listener(data.store as TradingEventStoreName)
      }
    } catch { /* ignore malformed frame */ }
  })
  source.onerror = () => {}
  tradingEventSource = source
}

export function subscribeTradingEvents(handlers: TradingEventHandlers): () => void {
  ensureTradingEventSource()
  const listener = (store: TradingEventStoreName): void => { handlers[store]?.() }
  tradingEventListeners.add(listener)
  return () => {
    tradingEventListeners.delete(listener)
    if (tradingEventListeners.size === 0 && tradingEventSource !== null) {
      tradingEventSource.close()
      tradingEventSource = null
    }
  }
}

export function subscribeTradingBridgeReady(handler: () => void): () => void {
  ensureTradingEventSource()
  tradingBridgeReadyListeners.add(handler)
  return () => { tradingBridgeReadyListeners.delete(handler) }
}

export type UpdateBadgeStatus = 'idle' | 'available' | 'updating' | 'ready'
export interface UpdateBadgeState { status: UpdateBadgeStatus; available: boolean; version?: string }

export async function fetchUpdateBadge(): Promise<UpdateBadgeState | null> {
  const wire = await bridge.getOptional<{
    environment?: { supported?: boolean }
    check?: { available?: boolean; latest?: { version?: string } }
    apply?: { phase?: string; targetVersion?: string }
    restartRequired?: boolean
    pendingVersion?: string
  }>('/updater/state')
  if (wire === null) return null
  if (wire.environment?.supported !== true) return { status: 'idle', available: false }
  const withVersion = (status: UpdateBadgeStatus, available: boolean, version?: string): UpdateBadgeState => ({
    status, available, ...(version === undefined ? {} : { version }),
  })
  if (wire.restartRequired === true || wire.apply?.phase === 'done') {
    return withVersion('ready', true, wire.pendingVersion ?? wire.apply?.targetVersion ?? wire.check?.latest?.version)
  }
  if (wire.apply?.phase === 'running') {
    return withVersion('updating', false, wire.apply.targetVersion ?? wire.check?.latest?.version)
  }
  const available = wire.check?.available === true
  return withVersion(available ? 'available' : 'idle', available, wire.check?.latest?.version)
}

/* ── Fundamentals & auxiliary series ──────────────────────────────── */

export const fetchFundamentals = (market: MarketId, symbol: string, signal?: AbortSignal): Promise<FundamentalsPackage | undefined> =>
  getMarketAux('/fundamentals', market, symbol, 'fetchFundamentals', w => w.fundamentals as FundamentalsPackage | undefined, signal)

export const fetchSouthboundHoldings = (market: MarketId, symbol: string, signal?: AbortSignal): Promise<SouthboundHoldingHistory | undefined> =>
  getMarketAux('/southbound-holdings', market, symbol, 'fetchSouthboundHoldings', w => w.southboundHoldings as SouthboundHoldingHistory | undefined, signal)

export interface ActiveBuyHistory {
  symbol: string
  points: readonly { date: string; buySharePct: number; netSharePct: number; phase: 'close' | 'manual' | 'live'; time: string; source: 'file' | 'live' }[]
  live?: { at: string }
}

export const fetchActiveBuy = (market: MarketId, symbol: string, signal?: AbortSignal): Promise<ActiveBuyHistory | undefined> =>
  getMarketAux('/active-buy', market, symbol, 'fetchActiveBuy', w => (w.ok ? (w as unknown as ActiveBuyHistory) : undefined), signal)

export const fetchEtfRescue = (market: MarketId, symbol: string, signal?: AbortSignal): Promise<EtfRescueHistory | undefined> =>
  getMarketAux('/etf-rescue', market, symbol, 'fetchEtfRescue', w => (w.ok ? (w.etfRescue as EtfRescueHistory | undefined) : undefined), signal)

export const fetchFloatChipConcentration = (market: MarketId, symbol: string, signal?: AbortSignal): Promise<FloatChipConcentrationHistory | undefined> =>
  getMarketAux('/float-chip-concentration', market, symbol, 'fetchFloatChipConcentration', w => (w.ok ? (w.floatChipConcentration as FloatChipConcentrationHistory | undefined) : undefined), signal)

/* ── Unified holdings ledger & FX ─────────────────────────────────── */

export async function fetchHoldings(): Promise<HoldingsBookSnapshot | null> {
  const wire = await bridge.getOptional<{ revision?: number; staged?: unknown[]; holdings?: unknown[] }>('/holdings')
  if (wire === null) return null
  return {
    revision: typeof wire.revision === 'number' ? wire.revision : 0,
    staged: Array.isArray(wire.staged) ? wire.staged as HoldingsBookSnapshot['staged'] : [],
    holdings: Array.isArray(wire.holdings) ? wire.holdings as HoldingsBookSnapshot['holdings'] : [],
  }
}

async function postHoldingsJson(path: string, method: 'POST' | 'PUT', body: unknown): Promise<{ revision: number; id?: string } | null> {
  try {
    const { ok, wire } = await sendRaw<{ ok?: boolean; revision?: number; id?: string; code?: string; message?: string }>(method, path, { body })
    if (!ok || wire?.ok !== true || typeof wire.revision !== 'number') {
      console.warn('[dsh-trading] holdings write rejected:', wire?.code, wire?.message)
      return null
    }
    return typeof wire.id === 'string' ? { revision: wire.revision, id: wire.id } : { revision: wire.revision }
  } catch {
    return null
  }
}

export const stageHoldings = async (items: NewHoldingInput[]): Promise<number | null> =>
  (await postHoldingsJson('/holdings/stage', 'POST', { items }))?.revision ?? null

export const confirmHoldings = async (ids: string[], edits?: Record<string, Partial<NewHolding>>): Promise<number | null> =>
  (await postHoldingsJson('/holdings/confirm', 'POST', edits === undefined ? { ids } : { ids, edits }))?.revision ?? null

export const discardHoldings = async (ids: string[]): Promise<number | null> =>
  (await postHoldingsJson('/holdings/discard', 'POST', { ids }))?.revision ?? null

export async function addHolding(item: NewHoldingInput): Promise<{ revision: number; id: string } | null> {
  const res = await postHoldingsJson('/holdings', 'POST', item)
  return res !== null && typeof res.id === 'string' ? { revision: res.revision, id: res.id } : null
}

export const updateHolding = async (id: string, patch: Partial<NewHolding>): Promise<number | null> =>
  (await postHoldingsJson('/holdings', 'PUT', { id, patch }))?.revision ?? null

export async function removeHolding(id: string): Promise<number | null> {
  try {
    const { ok, wire } = await sendRaw<{ ok?: boolean; revision?: number }>('DELETE', '/holdings', { query: { id } })
    return ok && wire?.ok === true && typeof wire.revision === 'number' ? wire.revision : null
  } catch {
    return null
  }
}

export async function fetchFx(base: HoldingsBaseCurrency): Promise<FxSnapshot | null> {
  const wire = await bridge.getOptional<{ base?: string; rates?: Record<string, number>; asOf?: number; stale?: boolean }>('/fx', { base })
  if (wire === null) return null
  return {
    base: (wire.base === 'CNY' || wire.base === 'HKD' ? wire.base : 'USD') as HoldingsBaseCurrency,
    rates: wire.rates ?? {},
    asOf: typeof wire.asOf === 'number' ? wire.asOf : 0,
    stale: wire.stale === true,
  }
}

/* ── tradingBridge cordis service ─────────────────────────────────── */

export interface TradingBridgeService {
  fetchKlines: typeof fetchKlines
  fetchCustomStrategies: typeof fetchCustomStrategies
  saveCustomStrategy: typeof saveCustomStrategy
  deleteCustomStrategy: typeof deleteCustomStrategy
  resetStrategy: typeof resetStrategy
  fetchStrategyTombstones: typeof fetchStrategyTombstones
  fetchCustomScreeners: typeof fetchCustomScreeners
  saveCustomScreener: typeof saveCustomScreener
  deleteCustomScreener: typeof deleteCustomScreener
  resetScreener: typeof resetScreener
  fetchKnowledgeCards: typeof fetchKnowledgeCards
  importKnowledgeBundle: typeof importKnowledgeBundle
  fetchFundamentals: typeof fetchFundamentals
  fetchNews: typeof fetchNews
  fetchFlash: typeof fetchFlash
  fetchSymbols: typeof fetchSymbols
  subscribeTradingEvents: typeof subscribeTradingEvents
  fetchChartSignals: typeof fetchChartSignals
  putChartSignal: typeof putChartSignal
  deleteChartSignal: typeof deleteChartSignal
}

export function createTradingBridgeService(): TradingBridgeService {
  return {
    fetchKlines, fetchCustomStrategies, saveCustomStrategy, deleteCustomStrategy, resetStrategy,
    fetchStrategyTombstones, fetchCustomScreeners, saveCustomScreener, deleteCustomScreener, resetScreener,
    fetchKnowledgeCards, importKnowledgeBundle, fetchFundamentals, fetchNews, fetchFlash, fetchSymbols, subscribeTradingEvents,
    fetchChartSignals, putChartSignal, deleteChartSignal,
  }
}
