/**
 * 行情 HTTP 桥的纯逻辑层：请求解析 → 市场服务分发 → 统一 JSON 形状。
 */
import { instrumentFormOf } from '@dshtrading/api'
import type { ActiveBuySnapshot, AccountBalance, DerivativesData, DerivativesHistory, EtfRescueHistory, FundamentalsPackage, FloatChipConcentrationHistory, InstrumentAssetClass, InstrumentForm, InstrumentRef, Interval, Kline, KlineCapability, MacroCalendarEntry, MacroRateEntry, MarketDataService, NewsAggregator, NewsItem, Order, Orderbook, OrderRequest, Position, PredictionFeed, PredictionMeeting, PredictionPriceHistory, PredictionPriceHistoryRequest, SouthboundHoldingHistory, StockFundamentals, Ticker, TradeFill, TradeService, TradeTick } from '@dshtrading/api'
import { aggregateNews as aggregateCnNews, fetchCnEtfRescue, fetchCnFundamentalsPackage, fetchFloatChipConcentration } from '@dshtrading/kit-cn'
import { aggregateNews as aggregateHkNews, fetchHkFundamentalsPackage } from '@dshtrading/kit-hk'
import { aggregateNews as aggregateUsNews, fetchUsFundamentalsPackage } from '@dshtrading/kit-us'
import { aggregateNews as aggregateCryptoNews, fetchCryptoFundamentalsPackage } from '@dshtrading/kit-crypto'
import type { ChartActivationStore, CustomIndicatorRecord, CustomIndicatorStore, IndicatorInstance } from '@dshtrading/indicators'
import { carryInstanceExtras, clampActivationParams, createMemoryChartActivationStore, createMemoryCustomIndicatorStore, defaultActivationInstance, resolveIndicatorSpec, sanitizeApplyScope, sanitizeInstance, symbolScopeKey, withHiddenScopes } from '@dshtrading/indicators'
import type { KnowledgeCard, KnowledgeCardStore, KnowledgeImportEntry, KnowledgeImportMode } from '@dshtrading/knowledge'
import { createMemoryKnowledgeCardStore, parseKnowledgeBundle, planKnowledgeImport } from '@dshtrading/knowledge'
import type { BuiltinTombstonesStore, ChartSignalConfig, ChartSignalStore, CustomScreenerRecord, CustomScreenerStore, CustomStrategyRecord, CustomStrategyStore, StrategyDefinition } from '@dshtrading/strategies'
import { EMPTY_CHART_SIGNAL_CONFIG, clampStrategyParams, createMemoryBuiltinTombstonesStore, createMemoryChartSignalStore, createMemoryCustomScreenerStore, createMemoryCustomStrategyStore, defaultStrategyParams, isBuiltinScreenerId, isBuiltinStrategyId, sanitizeChartSignalConfig, signalScopeKey, withGlobalChartSignal, withSymbolChartSignal } from '@dshtrading/strategies'
import { resolveStrategyDefinition, validateCustomScreenerNode, validateCustomStrategyNode } from '@dshtrading/strategies/plugin'
import type { SelectionStore, WatchlistGroup, WatchlistGroupsStore, WatchlistInstrument, WatchlistStore, WatchlistsMap } from '@dshtrading/watchlist'
import { createMemorySelectionStore, createMemoryWatchlistGroupsStore, createMemoryWatchlistStore, normalizePinnedKey, WATCHLIST_SEEDS, watchlistRowKey } from '@dshtrading/watchlist'
import type { Holding, HoldingCurrency, HoldingMarket, NewHolding, NewHoldingInput } from '@dshtrading/holdings'
import { createMemoryHoldingsStore, HOLDING_MARKETS } from '@dshtrading/holdings'
import type { FxFetchLike } from '@dshtrading/holdings/fx'
import { createFxService } from '@dshtrading/holdings/fx'
import { GuiApprovalDeniedError, type GuiApprovalSeat, type GuiLiveAction } from './gui-approval.ts'
import { TtlCache } from './ttl-cache.ts'
import { mergeActiveBuyPoints, readActiveBuySnapshots, shanghaiDate, type ActiveBuyWire } from './active-buy.ts'
import {
  MAX_MULTI_QUOTE_SLOTS, cloneMultiQuoteRecord, createFileMultiQuoteStore,
  createMemoryMultiQuoteStore, isValidMultiQuoteLayout, multiQuoteLayoutCount, parseAssetClassField, parseFormField,
  sanitizeMultiQuoteMainIndicators,
  type MultiQuoteCellRecord, type MultiQuoteLayoutId, type MultiQuoteRecord, type MultiQuoteStore,
} from './multi-quote-store.ts'

export { createFileMultiQuoteStore, createMemoryMultiQuoteStore, type MultiQuoteRecord, type MultiQuoteStore }

export type MarketId = 'crypto' | 'us' | 'cn' | 'hk' | 'futures' | 'global'
export const MARKET_IDS: readonly MarketId[] = ['crypto', 'us', 'cn', 'hk', 'futures', 'global']
export const MARKET_SERVICE_KEYS: Record<MarketId, string> = {
  crypto: 'tradingCryptoMarketData', us: 'tradingUsMarketData', cn: 'tradingCnMarketData',
  hk: 'tradingHkMarketData', futures: 'tradingFuturesMarketData', global: 'tradingGlobalMarketData',
}

export interface MarketDataRegistryLike {
  active(market: string): { provider: string; service: MarketDataService } | undefined
  list?(market: string): readonly { provider: string; service: MarketDataService }[]
}
export interface TradeRegistryLike { active(market: string): { provider: string; service: TradeService } | undefined }
export interface FlashFeedLike {
  listFlash(options?: { cursor?: string | undefined; limit?: number | undefined; hot?: readonly string[] | undefined }): Promise<{ items: readonly NewsItem[]; nextCursor?: string | undefined; hasMore: boolean }>
  searchFlash(keyword: string, limit?: number | undefined): Promise<readonly NewsItem[]>
}
export interface MacroFeedLike { listCalendar(limit?: number | undefined): Promise<readonly MacroCalendarEntry[]>; listRates(): Promise<readonly MacroRateEntry[]> }
export interface PredictionFeedLike { listFomcMeetings(): Promise<PredictionFeed>; listPriceHistory?(request: PredictionPriceHistoryRequest): Promise<PredictionPriceHistory> }
export interface TradingNewsRegistryLike { register(market: string, aggregator: NewsAggregator): () => void; get(market: string): NewsAggregator | undefined }

export const MAX_FLASH_LIMIT = 50
export const MAX_SYMBOLS = 32
export const MAX_KLINE_LIMIT = 2500
export const MAX_TRADES_LIMIT = 100
export const MAX_HOLDINGS_STAGE_ITEMS = 100
export const MAX_NEWS_LIMIT = 50
export const MAX_MACRO_CALENDAR_LIMIT = 400
export const PREDICTION_HISTORY_MAX_WINDOW_MS = 336 * 3600_000
export const FX_BASES: readonly string[] = ['USD', 'CNY', 'HKD']
export const SYMBOLS_CACHE_TTL_MS = 30 * 60 * 1000
export const SYMBOLS_CACHE_MAX = MARKET_IDS.length
export const FUNDAMENTALS_CACHE_TTL_MS = 5 * 60 * 1000
export const FUNDAMENTALS_CACHE_MAX = 64
export const SOUTHBOUND_CACHE_TTL_MS = 5 * 60 * 1000
export const SOUTHBOUND_CACHE_MAX = 64
export const ETF_RESCUE_CACHE_TTL_MS = 5 * 60 * 1000
export const ETF_RESCUE_CACHE_MAX = 64
export const FLOAT_CHIP_CACHE_TTL_MS = 60 * 1000
export const FLOAT_CHIP_CACHE_MAX = 64

const FLASH_HEAT_LEVELS = ['火', '热', '沸', '爆'] as const
const HOLDING_CURRENCIES: readonly string[] = ['USD', 'CNY', 'HKD', 'USDT']
const HOLDING_KINDS: readonly string[] = ['real', 'sim']
const KLINE_RUNTIME_FAILURE_CODES: ReadonlySet<string> = new Set(['TRADING_NETWORK', 'TRADING_UPSTREAM_ERROR'])
const KLINE_RUNTIME_FALLBACK_LIMIT = 1

export interface PredictionHistoryQuery {
  readonly meetingId: string | null; readonly fromMs: string | null; readonly toMs: string | null; readonly fidelityMinutes?: string | null
}
export interface BridgeHost {
  getMarketService(market: MarketId): MarketDataService | undefined
  activeProvider(market: MarketId): string | undefined
  marketRegistry?: MarketDataRegistryLike | undefined
  customIndicatorsStore?: CustomIndicatorStore; chartActivationsStore?: ChartActivationStore
  knowledgeStore?: KnowledgeCardStore; strategyStore?: CustomStrategyStore
  tombstonesStore?: BuiltinTombstonesStore; screenerStore?: CustomScreenerStore; chartSignalsStore?: ChartSignalStore
  watchlistStore?: WatchlistStore; groupsStore?: WatchlistGroupsStore; selectionStore?: SelectionStore
  multiQuoteStore?: MultiQuoteStore; holdingsStore?: HoldingsStoreLike
  fetchFxRates?: FxRatesFetcher | undefined; fetchEtfRescue?: EtfRescueFetcher | undefined
  fetchFloatChipConcentration?: FloatChipConcentrationFetcher | undefined
  getTradeService?(market: MarketId): TradeService | undefined
  newsRegistry?: TradingNewsRegistryLike | undefined; newsKey?: (() => string | undefined) | undefined
  newsSources?: ((market: string) => readonly string[] | undefined) | undefined
  flashFeed?: FlashFeedLike | undefined; macroFeed?: MacroFeedLike | undefined
  predictionFeed?: PredictionFeedLike | undefined; guiApproval?: GuiApprovalSeat | undefined
}
export interface KlineCapabilityWire { interval: string; maxBars: number }
export interface MarketInfoWire { id: MarketId; provider?: string; klineCapabilities?: readonly KlineCapabilityWire[] }
export type TickerOutcome = { ok: true; ticker: Ticker } | { ok: false; code: string; message: string }
export interface MarketsWire { markets: MarketInfoWire[] }
export interface TickersWire { tickers: Record<string, TickerOutcome> }
export interface KlinesWire { klines: Kline[]; provider?: string }
export interface SymbolInfoWire { symbol: string; name?: string; form?: InstrumentForm; assetClass?: InstrumentAssetClass }
export interface SymbolsWire { symbols: SymbolInfoWire[] }
export interface FundamentalsWire { ok: true; fundamentals: StockFundamentals }
export interface SouthboundHoldingsWire { ok: true; southboundHoldings: SouthboundHoldingHistory }
export interface EtfRescueWire { ok: true; etfRescue: EtfRescueHistory }
export interface EtfRescueRejectedWire { ok: false; code: string; message: string }
export interface FloatChipConcentrationWire { ok: true; floatChipConcentration: FloatChipConcentrationHistory }
export interface DerivativesWire { ok: true; derivatives: DerivativesData }
export interface DerivativesHistoryWire { ok: true; history: DerivativesHistory }
export interface OrderbookWire { ok: true; orderbook: Orderbook }
export interface TradesWire { ok: true; trades: TradeTick[] }
export interface PositionsWire { ok: true; positions: Position[] }
export interface BalancesWire { ok: true; balances: AccountBalance[] }
export interface OpenOrdersWire { ok: true; orders: Order[] }
export interface TradeFillsWire { ok: true; fills: TradeFill[] }
export interface PlaceOrderWire { ok: true; order: Order }
export interface GuiOrderBody {
  readonly market?: unknown; readonly symbol?: unknown; readonly side?: unknown; readonly type?: unknown
  readonly quantity?: unknown; readonly price?: unknown; readonly dryRun?: unknown
  readonly sessionId?: unknown; readonly intentId?: unknown
}
export interface CustomIndicatorsWire { ok: true; indicators: CustomIndicatorRecord[] }
export interface ChartActivationsWire { ok: true; instances: IndicatorInstance[] }
export interface ChartActivationRejectedWire { ok: false; code: 'TRADING_UNKNOWN_INDICATOR' | 'TRADING_INVALID_SCOPE'; message: string }
export interface ChartSignalsWire { ok: true; config: ChartSignalConfig }
export interface ChartSignalRejectedWire {
  ok: false
  code: 'TRADING_INVALID_SCOPE' | 'TRADING_UNKNOWN_STRATEGY' | 'TRADING_STRATEGY_DELETED' | 'TRADING_SIGNAL_STRATEGY_REQUIRED'
  message: string
}
export interface KnowledgeCardsWire { ok: true; cards: readonly KnowledgeCard[] }
export interface KnowledgeImportWire {
  ok: boolean; created: number; updated: number; skipped: number; dropped: number; invalid: number; remapped: number
  skippedItems: readonly (KnowledgeImportEntry & { readonly reason: string })[]
  invalidItems: readonly { readonly index: number; readonly title?: string; readonly error: string }[]
  reason?: string
}
export interface HoldingsWire { ok: true; revision: number; staged: Holding[]; holdings: Holding[] }
export interface HoldingsWriteWire { ok: true; revision: number; id?: string }
export interface HoldingsRejectedWire { ok: false; code: 'TRADING_HOLDINGS_INVALID'; message: string }
export interface HoldingsSnapshotShape { revision: number; staged: Holding[]; holdings: Holding[] }
export interface HoldingsStoreLike {
  snapshot(): HoldingsSnapshotShape | Promise<HoldingsSnapshotShape>
  stage(items: NewHoldingInput[]): unknown
  confirm(ids: string[], edits?: Record<string, Partial<NewHolding>>): unknown
  discard(ids: string[]): unknown
  add(item: NewHoldingInput): unknown
  update(id: string, patch: Partial<NewHolding>): unknown
  remove(id: string): unknown
}
export interface FxRatesSnapshot { base: string; rates: Record<string, number>; asOf: number; stale: boolean }
export type FxRatesFetcher = (base: string) => Promise<FxRatesSnapshot>
export type EtfRescueFetcher = (symbol: string) => Promise<EtfRescueHistory>
export type FloatChipConcentrationFetcher = (symbol: string) => Promise<FloatChipConcentrationHistory>
export interface FlashWire { ok: true; items: readonly NewsItem[]; nextCursor?: string; hasMore: boolean }
export interface NewsWire { ok: true; items: readonly NewsItem[]; unavailable: readonly string[] }
export interface MacroCalendarWire { ok: true; items: readonly MacroCalendarEntry[] }
export interface MacroRatesWire { ok: true; items: readonly MacroRateEntry[] }
export interface PredictionWire { ok: true; fetchedAt: string; meetings: readonly PredictionMeeting[] }
export interface PredictionHistoryWire extends PredictionPriceHistory { ok: true }

export class BridgeProtocolError extends Error {
  readonly status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const isPlainObj = (v: unknown): v is Record<string, unknown> => isObj(v) && !Array.isArray(v)
const isMarketId = (v: string): v is MarketId => (MARKET_IDS as readonly string[]).includes(v)
const isHoldingMarket = (v: string): v is HoldingMarket => (HOLDING_MARKETS as readonly string[]).includes(v)
const readTrimmedString = (v: unknown): string => typeof v === 'string' ? v.trim() : ''
const notImplemented: (msg: string) => never = (msg) => { throw Object.assign(new Error(msg), { code: 'TRADING_NOT_IMPLEMENTED' }) }
const holdingsRejected = (message: string): HoldingsRejectedWire => ({ ok: false, code: 'TRADING_HOLDINGS_INVALID', message })
const isBatchTicker = (v: unknown): v is Ticker => isObj(v)
const cmpProvider = (a: { provider: string }, b: { provider: string }): number => a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0

type SouthboundCapableService = MarketDataService & { getSouthboundHoldings(symbol: string): Promise<SouthboundHoldingHistory> }
type ActiveBuyCapableService = MarketDataService & { getActiveBuySnapshot(symbol: string): Promise<ActiveBuySnapshot> }
interface KlineSourceCandidate { provider?: string; service: MarketDataService }

const hasSouthboundHoldings = (s: MarketDataService | undefined): s is SouthboundCapableService =>
  typeof (s as { getSouthboundHoldings?: unknown } | undefined)?.getSouthboundHoldings === 'function'
const hasActiveBuySnapshot = (s: MarketDataService | undefined): s is ActiveBuyCapableService =>
  typeof (s as { getActiveBuySnapshot?: unknown } | undefined)?.getActiveBuySnapshot === 'function'

function klineCapabilitiesOf(service: MarketDataService | undefined): readonly KlineCapability[] {
  const declared = typeof service?.klineCapabilities === 'function' ? service.klineCapabilities() : undefined
  return Array.isArray(declared) ? declared.filter(c => typeof c?.interval === 'string' && Number.isInteger(c.maxBars) && c.maxBars > 0) : []
}

function toSymbolInfoWire(item: InstrumentRef): SymbolInfoWire {
  const form = item.form ?? (typeof item.symbol === 'string' && item.symbol !== '' ? instrumentFormOf(item.symbol) : undefined)
  return {
    symbol: item.symbol,
    ...(item.name ? { name: item.name } : {}),
    ...(form !== undefined ? { form } : {}),
    ...(item.assetClass !== undefined ? { assetClass: item.assetClass } : {}),
  }
}

function parseLimit(raw: string | null | undefined, label: string, max: number, emptyAsUndefined = false): number | undefined {
  if (raw === null || raw === undefined || (emptyAsUndefined && raw === '')) return undefined
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0 || n > max) throw new BridgeProtocolError(400, `${label}: limit must be an integer in 1..${max}`)
  return n
}

function parseFlashHeat(raw: string | null): string[] {
  if (raw === null) return []
  const levels = raw.split(',').map(p => p.trim()).filter(Boolean)
  for (const level of levels) {
    if (!(FLASH_HEAT_LEVELS as readonly string[]).includes(level)) {
      throw new BridgeProtocolError(400, `flash: unsupported hot level ${JSON.stringify(level)} (supported: ${FLASH_HEAT_LEVELS.join('/')})`)
    }
  }
  return levels
}

function readRequiredNumber(name: string, raw: string | null | undefined): number {
  if (raw === undefined || raw === null || raw.trim() === '') throw new BridgeProtocolError(400, `prediction history: ${name} is required (epoch ms number)`)
  const value = Number(raw)
  if (!Number.isFinite(value)) throw new BridgeProtocolError(400, `prediction history: ${name} must be a finite number (got ${JSON.stringify(raw)})`)
  return value
}

function parsePredictionHistoryQuery(query: PredictionHistoryQuery): PredictionPriceHistoryRequest {
  const meetingId = (query.meetingId ?? '').trim()
  if (meetingId === '') throw new BridgeProtocolError(400, 'prediction history: meetingId is required (upstream event id)')
  const fromMs = readRequiredNumber('fromMs', query.fromMs)
  const toMs = readRequiredNumber('toMs', query.toMs)
  if (fromMs >= toMs) throw new BridgeProtocolError(400, `prediction history: fromMs must be before toMs (fromMs=${fromMs}, toMs=${toMs})`)
  const rawFidelity = query.fidelityMinutes
  const fidelityMinutes = rawFidelity === undefined || rawFidelity === null || rawFidelity.trim() === '' ? undefined : readRequiredNumber('fidelityMinutes', rawFidelity)
  if (fidelityMinutes !== undefined && fidelityMinutes <= 0) {
    throw new BridgeProtocolError(400, `prediction history: fidelityMinutes must be a positive number of minutes (got ${JSON.stringify(rawFidelity)})`)
  }
  const windowMs = toMs - fromMs
  if (windowMs > PREDICTION_HISTORY_MAX_WINDOW_MS) {
    const fmt = (ms: number) => { const h = ms / 3600_000; return Number.isInteger(h) ? String(h) : h.toFixed(1) }
    throw new BridgeProtocolError(400, `prediction history: window ${fmt(windowMs)}h exceeds the ${fmt(PREDICTION_HISTORY_MAX_WINDOW_MS)}h upstream limit (CLOB prices-history rejects longer startTs/endTs intervals)`)
  }
  return { meetingId, fromMs, toMs, fidelityMinutes }
}

type BridgeHostOptionals = Omit<BridgeHost, 'getMarketService' | 'getTradeService' | 'activeProvider' | 'marketRegistry'>
export function createBridgeHost(services: {
  registry?: MarketDataRegistryLike | undefined; tradeRegistry?: TradeRegistryLike | undefined
  router?: { activeProvider(market: string): string | undefined } | undefined
  legacy(market: MarketId): MarketDataService | undefined
} & { [K in keyof BridgeHostOptionals]?: BridgeHostOptionals[K] | undefined }): BridgeHost {
  return {
    getMarketService: market => services.registry?.active(market)?.service ?? services.legacy(market),
    getTradeService: market => services.tradeRegistry?.active(market)?.service,
    activeProvider: market => services.registry?.active(market)?.provider ?? services.router?.activeProvider(market),
    marketRegistry: services.registry,
    customIndicatorsStore: services.customIndicatorsStore ?? createMemoryCustomIndicatorStore(),
    chartActivationsStore: services.chartActivationsStore ?? createMemoryChartActivationStore(),
    knowledgeStore: services.knowledgeStore ?? createMemoryKnowledgeCardStore(),
    strategyStore: services.strategyStore ?? createMemoryCustomStrategyStore(),
    tombstonesStore: services.tombstonesStore ?? createMemoryBuiltinTombstonesStore(),
    screenerStore: services.screenerStore ?? createMemoryCustomScreenerStore(),
    chartSignalsStore: services.chartSignalsStore ?? createMemoryChartSignalStore(),
    watchlistStore: services.watchlistStore ?? createMemoryWatchlistStore(),
    groupsStore: services.groupsStore ?? createMemoryWatchlistGroupsStore(),
    selectionStore: services.selectionStore ?? createMemorySelectionStore(),
    multiQuoteStore: services.multiQuoteStore ?? createMemoryMultiQuoteStore(),
    holdingsStore: services.holdingsStore ?? createFallbackHoldingsStore(),
    fetchFxRates: services.fetchFxRates, fetchEtfRescue: services.fetchEtfRescue,
    fetchFloatChipConcentration: services.fetchFloatChipConcentration,
    newsRegistry: services.newsRegistry, newsKey: services.newsKey, newsSources: services.newsSources,
    flashFeed: services.flashFeed, macroFeed: services.macroFeed, predictionFeed: services.predictionFeed,
    guiApproval: services.guiApproval,
  }
}

export function createFallbackHoldingsStore(): HoldingsStoreLike { return createMemoryHoldingsStore() }

export function createFallbackFxFetcher(fetchImpl?: FxFetchLike): FxRatesFetcher {
  const service = createFxService(fetchImpl !== undefined ? { fetchImpl } : {})
  return async (base: string): Promise<FxRatesSnapshot> => {
    const q = await service.getRates(base)
    return { base: q.base, rates: q.rates, asOf: q.asOf, stale: q.stale }
  }
}

export function parseNewHolding(body: unknown): NewHoldingInput | HoldingsRejectedWire {
  if (!isObj(body)) return holdingsRejected('holding must be an object')
  const market = readTrimmedString(body.market)
  if (!isHoldingMarket(market)) return holdingsRejected(`holding.market must be one of ${HOLDING_MARKETS.join('/')}`)
  const symbol = readTrimmedString(body.symbol)
  if (symbol === '') return holdingsRejected('holding.symbol is required')
  if (body.side !== undefined && body.side !== 'long') return holdingsRejected("holding.side only supports 'long'")
  if (typeof body.size !== 'number' || !Number.isFinite(body.size) || body.size <= 0) return holdingsRejected('holding.size must be a positive number')
  const patch = parseHoldingPatch(body)
  return 'ok' in patch ? patch : { market, symbol, side: 'long', size: body.size, ...patch }
}

export function parseHoldingPatch(body: Record<string, unknown>): Partial<NewHolding> | HoldingsRejectedWire {
  const out: Partial<NewHolding> = {}
  if (body.market !== undefined) {
    const m = readTrimmedString(body.market)
    if (!isHoldingMarket(m)) return holdingsRejected(`holding.market must be one of ${HOLDING_MARKETS.join('/')}`)
    out.market = m
  }
  if (body.symbol !== undefined) {
    const s = readTrimmedString(body.symbol)
    if (s === '') return holdingsRejected('holding.symbol must be a non-empty string')
    out.symbol = s
  }
  if (body.side !== undefined) {
    if (body.side !== 'long') return holdingsRejected("holding.side only supports 'long'")
    out.side = 'long'
  }
  for (const k of ['size', 'entryPrice'] as const) {
    if (body[k] !== undefined) {
      if (typeof body[k] !== 'number' || !Number.isFinite(body[k]) || body[k] <= 0) return holdingsRejected(`holding.${k} must be a positive number`)
      out[k] = body[k]
    }
  }
  if (body.currency !== undefined) {
    const c = readTrimmedString(body.currency).toUpperCase()
    if (!HOLDING_CURRENCIES.includes(c)) return holdingsRejected(`holding.currency must be one of ${HOLDING_CURRENCIES.join('/')}`)
    out.currency = c as HoldingCurrency
  }
  if (body.account !== undefined) {
    const a = readTrimmedString(body.account)
    if (a === '') return holdingsRejected('holding.account must be a non-empty string')
    out.account = a
  }
  if (body.kind !== undefined) {
    if (typeof body.kind !== 'string' || !HOLDING_KINDS.includes(body.kind)) return holdingsRejected("holding.kind must be 'real' or 'sim'")
    out.kind = body.kind as Holding['kind']
  }
  for (const k of ['name', 'note'] as const) {
    if (body[k] !== undefined) {
      if (typeof body[k] !== 'string') return holdingsRejected(`holding.${k} must be a string`)
      out[k] = body[k]
    }
  }
  return out
}

export function errorPayload(error: unknown): { code: string; message: string } {
  if (error instanceof Error) {
    const raw = (error as { code?: unknown }).code
    return { code: typeof raw === 'string' ? raw : 'TRADING_UNKNOWN', message: error.message }
  }
  return { code: 'TRADING_UNKNOWN', message: String(error) }
}

function buildInstrument(market: string, symbol: string, src: { name?: unknown; form?: unknown; assetClass?: unknown }, groups?: string[]): WatchlistInstrument {
  const form = parseFormField(src.form), assetClass = parseAssetClassField(src.assetClass)
  return {
    market, symbol,
    ...(typeof src.name === 'string' && src.name ? { name: src.name } : {}),
    ...(form !== undefined ? { form } : {}),
    ...(assetClass !== undefined ? { assetClass } : {}),
    ...(groups !== undefined ? { groups } : {}),
  }
}

export class TradingBridge {
  private readonly symbolsCache = new TtlCache<SymbolInfoWire[]>(SYMBOLS_CACHE_TTL_MS, SYMBOLS_CACHE_MAX)
  private readonly fundamentalsCache = new TtlCache<StockFundamentals>(FUNDAMENTALS_CACHE_TTL_MS, FUNDAMENTALS_CACHE_MAX)
  private readonly fundamentalsInflight = new Map<string, Promise<StockFundamentals>>()
  private readonly southboundCache = new TtlCache<SouthboundHoldingHistory>(SOUTHBOUND_CACHE_TTL_MS, SOUTHBOUND_CACHE_MAX)
  private readonly southboundInflight = new Map<string, Promise<SouthboundHoldingHistory>>()
  private readonly etfRescueCache = new TtlCache<EtfRescueHistory>(ETF_RESCUE_CACHE_TTL_MS, ETF_RESCUE_CACHE_MAX)
  private readonly etfRescueInflight = new Map<string, Promise<EtfRescueHistory>>()
  private readonly floatChipCache = new TtlCache<FloatChipConcentrationHistory>(FLOAT_CHIP_CACHE_TTL_MS, FLOAT_CHIP_CACHE_MAX)
  private readonly floatChipInflight = new Map<string, Promise<FloatChipConcentrationHistory>>()
  readonly #fallbackFxFetcher: FxRatesFetcher = createFallbackFxFetcher()

  constructor(private readonly host: BridgeHost) {}

  markets(): MarketsWire {
    const markets: MarketInfoWire[] = []
    for (const id of MARKET_IDS) {
      if (this.host.getMarketService(id) === undefined) continue
      const provider = this.host.activeProvider(id)
      const klineCapabilities = this.#marketKlineCapabilities(id)
      markets.push({ id, ...(provider === undefined ? {} : { provider }), ...(klineCapabilities.length === 0 ? {} : { klineCapabilities }) })
    }
    return { markets }
  }

  #marketKlineCapabilities(market: MarketId): KlineCapabilityWire[] {
    const union = new Map<string, number>()
    for (const entry of this.host.marketRegistry?.list?.(market) ?? []) {
      for (const cap of klineCapabilitiesOf(entry.service)) union.set(cap.interval, Math.max(union.get(cap.interval) ?? 0, cap.maxBars))
    }
    return [...union].map(([interval, maxBars]) => ({ interval, maxBars }))
  }

  #requireMarketId(market: string): MarketId {
    if (!isMarketId(market)) throw new BridgeProtocolError(400, `unknown market ${JSON.stringify(market)}`)
    return market
  }

  #requireMarketService(market: string): MarketDataService {
    const id = this.#requireMarketId(market)
    const service = this.host.getMarketService(id)
    if (service === undefined) throw new BridgeProtocolError(400, `market ${market} is not installed`)
    return service
  }

  #requireMarketSymbol(market: string, symbol: string, label: string): { id: MarketId; symbol: string } {
    const id = this.#requireMarketId(market)
    const trimmed = symbol.trim()
    if (trimmed === '') throw new BridgeProtocolError(400, `${label}: symbol is required`)
    return { id, symbol: trimmed }
  }

  async tickers(market: string, symbols: string[], provider?: string): Promise<TickersWire> {
    const id = this.#requireMarketId(market)
    const unique = [...new Set(symbols.map(s => s.trim()).filter(Boolean))]
    if (unique.length === 0) throw new BridgeProtocolError(400, 'tickers: symbols is required')
    if (unique.length > MAX_SYMBOLS) throw new BridgeProtocolError(400, `tickers: too many symbols (${unique.length} > ${MAX_SYMBOLS})`)
    let service: MarketDataService
    if (provider === undefined) service = this.#requireMarketService(id)
    else {
      const entry = this.host.marketRegistry?.list?.(id)?.find(item => item.provider === provider)
      if (entry === undefined) throw new BridgeProtocolError(400, `tickers: provider ${JSON.stringify(provider)} is not a registered source of market ${id}`)
      service = entry.service
    }
    return { tickers: await this.fetchTickerOutcomes(service, unique) }
  }

  private async fetchTickerOutcome(service: MarketDataService, symbol: string): Promise<TickerOutcome> {
    try { return { ok: true, ticker: await service.getTicker(symbol) } }
    catch (error) { return { ok: false, ...errorPayload(error) } }
  }

  private async fetchTickerOutcomes(service: MarketDataService, symbols: string[]): Promise<Record<string, TickerOutcome>> {
    const tickers: Record<string, TickerOutcome> = {}
    if (typeof service.getTickers !== 'function') {
      const outcomes = await Promise.all(symbols.map(s => this.fetchTickerOutcome(service, s)))
      symbols.forEach((s, i) => { tickers[s] = outcomes[i] as TickerOutcome })
      return tickers
    }
    let batch: Record<string, Ticker> | undefined
    try { batch = await service.getTickers(symbols) }
    catch (error) {
      const env = errorPayload(error)
      for (const s of symbols) tickers[s] = { ok: false, ...env }
      return tickers
    }
    const missing = symbols.filter(s => !isBatchTicker(batch?.[s]))
    const fallback = new Map<string, TickerOutcome>()
    if (missing.length > 0) {
      const outcomes = await Promise.all(missing.map(s => this.fetchTickerOutcome(service, s)))
      missing.forEach((s, i) => { fallback.set(s, outcomes[i] as TickerOutcome) })
    }
    for (const s of symbols) {
      const t = batch?.[s]
      tickers[s] = isBatchTicker(t) ? { ok: true, ticker: t } : fallback.get(s) as TickerOutcome
    }
    return tickers
  }

  async klines(market: string, symbol: string, interval: string, rawLimit: string | null): Promise<KlinesWire> {
    const { id, symbol: trimmed } = this.#requireMarketSymbol(market, symbol, 'klines')
    const limit = parseLimit(rawLimit, 'klines', MAX_KLINE_LIMIT)
    const candidates = this.#resolveKlinesSources(id, interval as Interval, limit)
    if (candidates.length === 0) throw new BridgeProtocolError(400, `market ${market} is not installed`)
    let lastError: unknown
    let runtimeFallbacks = 0
    for (const candidate of candidates) {
      try {
        const klines = await candidate.service.getKlines(trimmed, interval as Interval, limit)
        return candidate.provider === undefined ? { klines } : { klines, provider: candidate.provider }
      } catch (error) {
        lastError = error
        const code = errorPayload(error).code
        if (code === 'TRADING_UNSUPPORTED_INTERVAL') continue
        if (!KLINE_RUNTIME_FAILURE_CODES.has(code) || runtimeFallbacks >= KLINE_RUNTIME_FALLBACK_LIMIT) throw error
        runtimeFallbacks += 1
      }
    }
    throw lastError
  }

  #klineCandidates(market: MarketId): KlineSourceCandidate[] {
    const registry = this.host.marketRegistry
    const registered = registry?.active?.(market)
    const activeService = registered?.service ?? this.host.getMarketService(market)
    if (activeService === undefined) return []
    const candidates: KlineSourceCandidate[] = [registered === undefined ? { service: activeService } : { provider: registered.provider, service: activeService }]
    const rest = [...(registry?.list?.(market) ?? [])].filter(e => e.service !== activeService).sort(cmpProvider)
    for (const e of rest) candidates.push({ provider: e.provider, service: e.service })
    return candidates
  }

  #resolveKlinesSources(market: MarketId, interval: Interval, limit: number | undefined): KlineSourceCandidate[] {
    const candidates = this.#klineCandidates(market)
    if (candidates.length <= 1) return candidates
    const covers = (c: KlineSourceCandidate) => klineCapabilitiesOf(c.service).some(cap => cap.interval === interval && (limit === undefined || cap.maxBars >= limit))
    if (covers(candidates[0] as KlineSourceCandidate)) return candidates
    const chosen = candidates.find((c, i) => i > 0 && covers(c))
    return chosen === undefined ? candidates : [chosen, ...candidates.filter(c => c !== chosen)]
  }

  async symbols(market: string, query?: string): Promise<SymbolsWire> {
    const service = this.#requireMarketService(market)
    if (typeof service.listInstruments !== 'function') return { symbols: [] }
    const trimmed = query?.trim().toLowerCase()
    if (trimmed) {
      try {
        const list = await (service as unknown as { listInstruments(q?: string): Promise<InstrumentRef[]> }).listInstruments(trimmed)
        let symbols: SymbolInfoWire[] = Array.isArray(list) ? list.map(toSymbolInfoWire) : []
        const matches = (s: SymbolInfoWire) => s.symbol.toLowerCase().includes(trimmed) || (s.name !== undefined && s.name.toLowerCase().includes(trimmed))
        if (!symbols.every(matches)) symbols = symbols.filter(matches)
        return { symbols }
      } catch { return { symbols: [] } }
    }
    const cached = this.symbolsCache.getFresh(market, Date.now())
    if (cached !== undefined) return { symbols: cached }
    try {
      const list = await service.listInstruments()
      const symbols: SymbolInfoWire[] = Array.isArray(list) ? list.map(toSymbolInfoWire) : []
      this.symbolsCache.set(market, symbols, Date.now())
      return { symbols }
    } catch { return { symbols: [] } }
  }

  async #marketMethod<R>(market: string, symbol: string, label: string, missingMsg: string, call: (service: MarketDataService, sym: string) => Promise<R> | undefined): Promise<R> {
    const { id, symbol: trimmed } = this.#requireMarketSymbol(market, symbol, label)
    const res = call(this.#requireMarketService(id), trimmed)
    if (res === undefined) notImplemented(missingMsg)
    return res
  }

  async derivatives(market: string, symbol: string): Promise<DerivativesWire> {
    return { ok: true, derivatives: await this.#marketMethod(market, symbol, 'derivatives', `market ${market} provider does not implement derivatives — spot market`, (s, sym) => s.getDerivatives?.(sym)) }
  }
  async derivativesHistory(market: string, symbol: string): Promise<DerivativesHistoryWire> {
    return { ok: true, history: await this.#marketMethod(market, symbol, 'derivatives history', `market ${market} provider does not implement derivatives history`, (s, sym) => s.getDerivativesHistory?.(sym)) }
  }
  async orderbook(market: string, symbol: string): Promise<OrderbookWire> {
    return { ok: true, orderbook: await this.#marketMethod(market, symbol, 'orderbook', `market ${market} provider does not implement orderbook`, (s, sym) => s.getOrderbook?.(sym)) }
  }
  async trades(market: string, symbol: string, rawLimit: string | null): Promise<TradesWire> {
    const { id, symbol: trimmed } = this.#requireMarketSymbol(market, symbol, 'trades')
    const limit = parseLimit(rawLimit, 'trades', MAX_TRADES_LIMIT)
    const service = this.#requireMarketService(id)
    if (typeof service.getRecentTrades !== 'function') notImplemented(`market ${market} provider does not implement recent trades`)
    return { ok: true, trades: await service.getRecentTrades(trimmed, limit) }
  }

  #requireTradeService(market: string): TradeService {
    const id = this.#requireMarketId(market)
    const trade = this.host.getTradeService?.(id)
    if (trade === undefined) throw Object.assign(new BridgeProtocolError(400, `no trade service for market ${market}`), { code: 'TRADING_NO_TRADE_SERVICE' })
    return trade
  }

  async #tradeMethod<R>(market: string, missingMsg: string, call: (t: TradeService) => Promise<R> | undefined): Promise<R> {
    const res = call(this.#requireTradeService(market))
    if (res === undefined) notImplemented(missingMsg)
    return res
  }

  async positions(market: string): Promise<PositionsWire> { return { ok: true, positions: await this.#requireTradeService(market).getPositions() } }
  async balances(market: string): Promise<BalancesWire> { return { ok: true, balances: await this.#tradeMethod(market, 'trade service does not implement balances', t => t.getBalances?.()) } }
  async openOrders(market: string): Promise<OpenOrdersWire> { return { ok: true, orders: await this.#tradeMethod(market, 'trade service does not implement open orders', t => t.listOpenOrders?.()) } }
  async tradeFills(market: string): Promise<TradeFillsWire> { return { ok: true, fills: await this.#tradeMethod(market, 'trade service does not implement trade fills', t => t.listTradeFills?.()) } }

  async #authorizeGuiLiveAction(action: GuiLiveAction, signal?: AbortSignal): Promise<void> {
    const seat = this.host.guiApproval
    if (seat === undefined) throw new GuiApprovalDeniedError('the GUI approval seat is not mounted on this bridge host')
    await seat.authorize(action, { signal })
  }

  async placeOrderFromGui(market: string, body: GuiOrderBody, signal?: AbortSignal): Promise<PlaceOrderWire> {
    const trade = this.#requireTradeService(market)
    const symbol = readTrimmedString(body.symbol)
    const side = body.side === 'sell' ? 'sell' as const : body.side === 'buy' ? 'buy' as const : undefined
    const type = body.type === 'limit' ? 'limit' as const : body.type === 'market' ? 'market' as const : undefined
    const quantity = typeof body.quantity === 'number' ? body.quantity : Number.NaN
    if (symbol === '') throw new BridgeProtocolError(400, 'place order: symbol is required')
    if (side === undefined) throw new BridgeProtocolError(400, 'place order: side must be buy or sell')
    if (type === undefined) throw new BridgeProtocolError(400, 'place order: type must be market or limit')
    if (!Number.isFinite(quantity) || quantity <= 0) throw new BridgeProtocolError(400, 'place order: quantity must be a positive number')
    const price = typeof body.price === 'number' ? body.price : undefined
    if (type === 'limit' && (price === undefined || !Number.isFinite(price) || price <= 0)) throw new BridgeProtocolError(400, 'place order: limit orders require a positive price')
    const requestedDryRun = typeof body.dryRun === 'boolean' ? body.dryRun : false
    const intentId = readTrimmedString(body.intentId)
    const sessionId = readTrimmedString(body.sessionId)
    if (requestedDryRun !== true) {
      if (intentId === '') throw new BridgeProtocolError(400, 'place order: live orders require an intentId')
      await this.#authorizeGuiLiveAction({ action: 'place-order', market, symbol, side, type, quantity, ...(price !== undefined ? { price } : {}), intentId, sessionId }, signal)
    }
    const request: OrderRequest & { readonly intentId?: string } = { symbol, side, type, quantity, ...(price !== undefined ? { price } : {}), dryRun: requestedDryRun, ...(intentId === '' ? {} : { intentId }) }
    return { ok: true, order: await trade.placeOrder(request) }
  }

  async cancelOrderFromGui(
    market: string,
    orderId: string,
    symbol?: string,
    context?: { readonly sessionId?: string | undefined; readonly intentId?: string | undefined; readonly signal?: AbortSignal | undefined },
  ): Promise<{ ok: true; canceled: boolean }> {
    const trade = this.#requireTradeService(market)
    const trimmedId = orderId.trim()
    if (!trimmedId) throw new BridgeProtocolError(400, 'cancel order: id is required')
    const trimmedSymbol = symbol?.trim()
    const intentId = context?.intentId?.trim() ?? ''
    if (intentId === '') throw new BridgeProtocolError(400, 'cancel order: live cancellations require an intentId')
    await this.#authorizeGuiLiveAction({
      action: 'cancel-order', market, orderId: trimmedId,
      ...(trimmedSymbol ? { symbol: trimmedSymbol } : {}),
      intentId, sessionId: context?.sessionId?.trim() ?? '',
    }, context?.signal)
    await trade.cancelOrder(trimmedId, trimmedSymbol)
    return { ok: true, canceled: true }
  }

  async customIndicators(): Promise<CustomIndicatorsWire> {
    return { ok: true, indicators: this.host.customIndicatorsStore ? await this.host.customIndicatorsStore.list() : [] }
  }

  async deleteCustomIndicator(id: string): Promise<{ ok: boolean; removed: boolean }> {
    return { ok: true, removed: this.host.customIndicatorsStore ? await this.host.customIndicatorsStore.remove(id) : false }
  }

  async knowledgeCards(): Promise<KnowledgeCardsWire> {
    return { ok: true, cards: this.host.knowledgeStore ? await this.host.knowledgeStore.list() : [] }
  }

  async importKnowledge(body: unknown): Promise<KnowledgeImportWire> {
    const input = (isObj(body) ? body : {}) as { mode?: unknown; bundle?: unknown }
    const mode = parseKnowledgeImportMode(input.mode)
    if (input.bundle === undefined) throw new BridgeProtocolError(400, 'knowledge import: bundle is required')
    const parsed = parseKnowledgeBundle(knowledgeBundleText(input.bundle))
    if (!parsed.ok) throw new BridgeProtocolError(400, parsed.error)
    const store = this.host.knowledgeStore
    if (store === undefined) {
      return { ok: false, created: 0, updated: 0, skipped: 0, dropped: 0, invalid: 0, remapped: 0, skippedItems: [], invalidItems: [], reason: 'knowledge store is not mounted' }
    }
    const plan = planKnowledgeImport(await store.list(), parsed.bundle.cards, mode)
    const writes = [...plan.create, ...plan.update]
    if (writes.length > 0) {
      if (typeof store.saveMany === 'function') await store.saveMany(writes)
      else for (const card of writes) await store.save(card)
    }
    return {
      ok: true, created: plan.create.length, updated: plan.update.length, skipped: plan.skipped.length,
      dropped: plan.droppedRelated.length, invalid: plan.invalid.length, remapped: plan.remappedIds.length,
      skippedItems: plan.skipped, invalidItems: plan.invalid,
    }
  }

  async holdings(): Promise<HoldingsWire> {
    const store = this.host.holdingsStore
    if (store === undefined) return { ok: true, revision: 0, staged: [], holdings: [] }
    const snap = await store.snapshot()
    return { ok: true, revision: snap.revision, staged: [...snap.staged], holdings: [...snap.holdings] }
  }

  async #holdingsRevision(result: unknown): Promise<number> {
    if (typeof result === 'number' && Number.isFinite(result)) return result
    if (isObj(result) && typeof result.revision === 'number' && Number.isFinite(result.revision)) return result.revision
    return (await this.host.holdingsStore?.snapshot())?.revision ?? 0
  }

  #requireHoldingsStore(): HoldingsStoreLike {
    const store = this.host.holdingsStore
    if (store === undefined) throw Object.assign(new Error('holdings store is not mounted'), { code: 'TRADING_HOLDINGS_UNAVAILABLE' })
    return store
  }

  async stageHoldings(body: unknown): Promise<HoldingsWriteWire | HoldingsRejectedWire> {
    const items = isObj(body) && Array.isArray(body.items) ? body.items : undefined
    if (items === undefined) return holdingsRejected('stage: body.items must be an array')
    if (items.length === 0) return holdingsRejected('stage: items is empty')
    if (items.length > MAX_HOLDINGS_STAGE_ITEMS) return holdingsRejected(`stage: too many items (${items.length} > ${MAX_HOLDINGS_STAGE_ITEMS})`)
    const parsed: NewHoldingInput[] = []
    for (const item of items) {
      const r = parseNewHolding(item)
      if ('ok' in r) return r
      parsed.push(r)
    }
    return { ok: true, revision: await this.#holdingsRevision(await this.#requireHoldingsStore().stage(parsed)) }
  }

  #parseHoldingIds(body: unknown, label: string): string[] | HoldingsRejectedWire {
    if (!isObj(body)) return holdingsRejected(`${label}: body must be an object`)
    const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === 'string' && id !== '') : []
    return ids.length > 0 ? ids : holdingsRejected(`${label}: ids must be a non-empty string array`)
  }

  async confirmHoldings(body: unknown): Promise<HoldingsWriteWire | HoldingsRejectedWire> {
    const ids = this.#parseHoldingIds(body, 'confirm')
    if (!Array.isArray(ids)) return ids
    const rawEdits = (body as { edits?: unknown }).edits
    let edits: Record<string, Partial<NewHolding>> | undefined
    if (rawEdits !== undefined) {
      if (!isObj(rawEdits)) return holdingsRejected('confirm: edits must be an object')
      edits = {}
      for (const [id, patchBody] of Object.entries(rawEdits)) {
        if (!isObj(patchBody)) return holdingsRejected(`confirm: edits[${id}] must be an object`)
        const patch = parseHoldingPatch(patchBody)
        if ('ok' in patch) return patch
        edits[id] = patch
      }
    }
    const store = this.#requireHoldingsStore()
    return { ok: true, revision: await this.#holdingsRevision(edits === undefined ? await store.confirm(ids) : await store.confirm(ids, edits)) }
  }

  async discardHoldings(body: unknown): Promise<HoldingsWriteWire | HoldingsRejectedWire> {
    const ids = this.#parseHoldingIds(body, 'discard')
    if (!Array.isArray(ids)) return ids
    return { ok: true, revision: await this.#holdingsRevision(await this.#requireHoldingsStore().discard(ids)) }
  }

  async addHolding(body: unknown): Promise<HoldingsWriteWire | HoldingsRejectedWire> {
    const parsed = parseNewHolding(body)
    if ('ok' in parsed) return parsed
    const store = this.#requireHoldingsStore()
    const result = await store.add(parsed)
    let id = isObj(result) ? result.id : undefined
    if (typeof id !== 'string' || id === '') id = (await store.snapshot()).holdings.at(-1)?.id
    if (typeof id !== 'string' || id === '') throw Object.assign(new Error('holdings store add() did not yield an id'), { code: 'TRADING_UNKNOWN' })
    return { ok: true, revision: await this.#holdingsRevision(result), id }
  }

  async updateHolding(body: unknown): Promise<HoldingsWriteWire | HoldingsRejectedWire> {
    if (!isObj(body)) return holdingsRejected('update: body must be an object')
    const id = readTrimmedString(body.id)
    if (id === '') return holdingsRejected('update: id is required')
    if (!isObj(body.patch)) return holdingsRejected('update: patch must be an object')
    const patch = parseHoldingPatch(body.patch)
    if ('ok' in patch) return patch
    return { ok: true, revision: await this.#holdingsRevision(await this.#requireHoldingsStore().update(id, patch)) }
  }

  async removeHolding(id: string): Promise<HoldingsWriteWire | HoldingsRejectedWire> {
    const trimmed = id.trim()
    if (trimmed === '') return holdingsRejected('remove: id is required')
    return { ok: true, revision: await this.#holdingsRevision(await this.#requireHoldingsStore().remove(trimmed)) }
  }

  async fx(base: string): Promise<FxRatesSnapshot & { ok: true }> {
    const normalized = base.trim().toUpperCase()
    if (!FX_BASES.includes(normalized)) throw new BridgeProtocolError(400, `fx: unsupported base ${JSON.stringify(base)} (supported: ${FX_BASES.join('/')})`)
    const snap = await (this.host.fetchFxRates ?? this.#fallbackFxFetcher)(normalized)
    return { ok: true, base: snap.base, rates: snap.rates, asOf: snap.asOf, stale: snap.stale }
  }

  async news(market: string, symbol: string | null, rawLimit: string | null): Promise<NewsWire> {
    const id = this.#requireMarketId(market)
    const fallbackAgg: Partial<Record<MarketId, NewsAggregator>> = { cn: aggregateCnNews, hk: aggregateHkNews, us: aggregateUsNews, crypto: aggregateCryptoNews }
    const aggregator = this.host.newsRegistry?.get(id) ?? fallbackAgg[id]
    if (aggregator === undefined) notImplemented(`market ${market} does not have a news provider`)
    const limit = parseLimit(rawLimit, 'news', MAX_NEWS_LIMIT)
    const result = await aggregator({ symbol: symbol ?? undefined, limit: limit ?? 20, windowHours: 24, cryptoPanicKey: this.host.newsKey?.(), sources: this.host.newsSources?.(id) })
    return { ok: true, items: result.items, unavailable: result.unavailable }
  }

  #requireFeed<T>(feed: T | undefined, label: string, connector: string): T {
    if (feed === undefined) notImplemented(`${label} feed is not mounted (install/enable the ${connector} connector)`)
    return feed
  }

  async flash(rawCursor: string | null, rawLimit: string | null, rawKeyword: string | null, rawHot: string | null = null): Promise<FlashWire> {
    const feed = this.#requireFeed(this.host.flashFeed, 'flash', 'jin10')
    const limit = parseLimit(rawLimit, 'flash', MAX_FLASH_LIMIT, true)
    const keyword = rawKeyword === null ? '' : rawKeyword.trim()
    if (keyword.length > 0) return { ok: true, items: await feed.searchFlash(keyword, limit ?? 30), hasMore: false }
    const hot = parseFlashHeat(rawHot)
    const page = await feed.listFlash({ ...(rawCursor ? { cursor: rawCursor } : {}), ...(limit !== undefined ? { limit } : {}), ...(hot.length > 0 ? { hot } : {}) })
    return { ok: true, items: page.items, hasMore: page.hasMore, ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}) }
  }

  async macroCalendar(rawLimit: string | null): Promise<MacroCalendarWire> {
    return { ok: true, items: await this.#requireFeed(this.host.macroFeed, 'macro', 'jin10').listCalendar(parseLimit(rawLimit, 'macro/calendar', MAX_MACRO_CALENDAR_LIMIT, true)) }
  }

  async macroRates(): Promise<MacroRatesWire> {
    return { ok: true, items: await this.#requireFeed(this.host.macroFeed, 'macro', 'jin10').listRates() }
  }

  async predictionFomc(): Promise<PredictionWire> {
    const snap = await this.#requireFeed(this.host.predictionFeed, 'prediction', 'polymarket').listFomcMeetings()
    return { ok: true, fetchedAt: snap.fetchedAt, meetings: snap.meetings }
  }

  async predictionHistory(query: PredictionHistoryQuery): Promise<PredictionHistoryWire> {
    const request = parsePredictionHistoryQuery(query)
    const feed = this.#requireFeed(this.host.predictionFeed, 'prediction', 'polymarket')
    if (typeof feed.listPriceHistory !== 'function') notImplemented('prediction feed does not implement listPriceHistory (connector predates the backfill contract)')
    return { ok: true, ...(await feed.listPriceHistory(request)) }
  }

  async #deleteManaged(rawId: string, isBuiltin: (id: string) => boolean, store: { remove(id: string, archive?: boolean): Promise<boolean> } | undefined): Promise<{ ok: boolean; removed: boolean; scope: 'custom' | 'builtin' }> {
    const id = rawId.trim().toLowerCase()
    if (isBuiltin(id)) {
      await this.host.tombstonesStore?.add(id)
      await store?.remove(id, true)
      return { ok: true, removed: true, scope: 'builtin' }
    }
    return { ok: true, removed: store ? await store.remove(id) : false, scope: 'custom' }
  }

  async #saveManaged<R>(
    body: unknown,
    opts: {
      store: { get(id: string): Promise<R | undefined>; remove(id: string, archive?: boolean): Promise<boolean>; save(rec: R): Promise<unknown> } | undefined
      isBuiltin: (id: string) => boolean
      validate: (input: Record<string, unknown>) => Promise<{ ok: true; record: R } | { ok: false; reason: string }>
      confirmFlag: string; codePrefix: string; noun: string; builtinNoun: string
    },
  ): Promise<{ ok: true; record: R; isOverride: boolean } | { ok: false; code: string; message: string }> {
    if (opts.store === undefined) return { ok: false, code: `${opts.codePrefix}_UNAVAILABLE`, message: `${opts.noun} store is not mounted` }
    const input = isObj(body) ? body : {}
    const id = readTrimmedString(input.id).toLowerCase()
    const isOverride = opts.isBuiltin(id)
    if (isOverride && input[opts.confirmFlag] !== true) {
      return { ok: false, code: `${opts.codePrefix}_OVERRIDE_CONFIRM`, message: `id "${id}" is a ${opts.builtinNoun} — pass ${opts.confirmFlag}:true to confirm overriding it` }
    }
    const result = await opts.validate(input)
    if (!result.ok) return { ok: false, code: `${opts.codePrefix}_INVALID`, message: result.reason }
    if (isOverride) {
      await this.host.tombstonesStore?.remove(id)
      if (await opts.store.get(id) !== undefined) await opts.store.remove(id, true)
    }
    await opts.store.save(result.record)
    return { ok: true, record: result.record, isOverride }
  }

  async #resetManaged(id: string, isBuiltin: (id: string) => boolean, store: { remove(id: string, archive?: boolean): Promise<boolean> } | undefined, code: string, noun: string) {
    if (!isBuiltin(id)) return { ok: false as const, code, message: `"${id}" is not a ${noun} id` }
    const removedOverride = await store?.remove(id, true) ?? false
    const liftedTombstone = await this.host.tombstonesStore?.remove(id) ?? false
    return { ok: true as const, reset: true as const, changed: removedOverride || liftedTombstone, removedOverride, liftedTombstone }
  }

  async customStrategies(): Promise<{ ok: boolean; strategies: CustomStrategyRecord[] }> {
    return { ok: true, strategies: this.host.strategyStore ? await this.host.strategyStore.list() : [] }
  }

  async deleteCustomStrategy(rawId: string): Promise<{ ok: boolean; removed: boolean; scope: 'custom' | 'builtin' }> {
    return this.#deleteManaged(rawId, isBuiltinStrategyId, this.host.strategyStore)
  }

  async saveCustomStrategy(body: unknown): Promise<{ ok: true; strategy: CustomStrategyRecord; overridesBuiltin: boolean } | { ok: false; code: string; message: string }> {
    const res = await this.#saveManaged(body, { store: this.host.strategyStore, isBuiltin: isBuiltinStrategyId, validate: validateCustomStrategyNode, confirmFlag: 'overridesBuiltin', codePrefix: 'TRADING_STRATEGY', noun: 'strategy', builtinNoun: 'built-in paradigm strategy' })
    return res.ok ? { ok: true, strategy: res.record, overridesBuiltin: res.isOverride } : res
  }

  async builtinTombstones(): Promise<{ ok: boolean; deleted: string[] }> {
    return { ok: true, deleted: await this.host.tombstonesStore?.list() ?? [] }
  }

  async resetStrategy(id: string): Promise<{ ok: true; reset: true; changed: boolean; removedOverride: boolean; liftedTombstone: boolean } | { ok: false; code: string; message: string }> {
    return this.#resetManaged(id, isBuiltinStrategyId, this.host.strategyStore, 'TRADING_STRATEGY_NOT_BUILTIN', 'built-in paradigm strategy')
  }

  async customScreeners(): Promise<{ ok: boolean; screeners: CustomScreenerRecord[] }> {
    return { ok: true, screeners: this.host.screenerStore ? await this.host.screenerStore.list() : [] }
  }

  async saveCustomScreener(body: unknown): Promise<{ ok: true; screener: CustomScreenerRecord; overridesScreener: boolean } | { ok: false; code: string; message: string }> {
    const res = await this.#saveManaged(body, { store: this.host.screenerStore, isBuiltin: isBuiltinScreenerId, validate: validateCustomScreenerNode, confirmFlag: 'overridesScreener', codePrefix: 'TRADING_SCREENER', noun: 'screener', builtinNoun: 'built-in screener' })
    return res.ok ? { ok: true, screener: res.record, overridesScreener: res.isOverride } : res
  }

  async deleteCustomScreener(rawId: string): Promise<{ ok: boolean; removed: boolean; scope: 'custom' | 'builtin' }> {
    return this.#deleteManaged(rawId, isBuiltinScreenerId, this.host.screenerStore)
  }

  async resetScreener(id: string): Promise<{ ok: true; reset: true; changed: boolean; removedOverride: boolean; liftedTombstone: boolean } | { ok: false; code: string; message: string }> {
    return this.#resetManaged(id, isBuiltinScreenerId, this.host.screenerStore, 'TRADING_SCREENER_NOT_BUILTIN', 'built-in screener')
  }

  async #cachedFetch<V>(cache: TtlCache<V>, inflight: Map<string, Promise<V>>, key: string, load: () => Promise<V>): Promise<V> {
    const cached = cache.getFresh(key, Date.now())
    if (cached !== undefined) return cached
    const pending = inflight.get(key)
    if (pending !== undefined) return await pending
    const job = (async (): Promise<V> => { const v = await load(); cache.set(key, v, Date.now()); return v })()
    inflight.set(key, job)
    try { return await job } finally { inflight.delete(key) }
  }

  async fundamentals(market: string, symbol: string): Promise<FundamentalsWire> {
    const { id, symbol: trimmed } = this.#requireMarketSymbol(market, symbol, 'fundamentals')
    const service = this.#requireMarketService(id)
    const result = await this.#cachedFetch(this.fundamentalsCache, this.fundamentalsInflight, `${market}:${trimmed}`, async (): Promise<StockFundamentals> => {
      const [snapshot, pkg] = await Promise.all([
        typeof service.getFundamentals === 'function' ? service.getFundamentals(trimmed).catch(() => undefined) : Promise.resolve(undefined),
        this.#fetchPkg(id, trimmed),
      ])
      if (snapshot === undefined && pkg === undefined) notImplemented(`no fundamentals data for ${market}/${trimmed} — provider and drill-down both unavailable`)
      return pkg !== undefined
        ? ({ ...pkg, stock: { ...(pkg.stock ?? {}), ...(snapshot ?? {}) }, timestamp: snapshot?.timestamp ?? Date.now() } as unknown as StockFundamentals)
        : snapshot as StockFundamentals
    })
    return { ok: true, fundamentals: result }
  }

  async southboundHoldings(market: string, symbol: string): Promise<SouthboundHoldingsWire> {
    const { id, symbol: trimmed } = this.#requireMarketSymbol(market, symbol, 'southboundHoldings')
    const service = this.#resolveCapableService(id, hasSouthboundHoldings, false)
    if (service === undefined) notImplemented(`no southbound holdings source for ${market} — no provider implements getSouthboundHoldings`)
    return { ok: true, southboundHoldings: await this.#cachedFetch(this.southboundCache, this.southboundInflight, `${market}:${trimmed}`, () => service.getSouthboundHoldings(trimmed)) }
  }

  async etfRescue(market: string, symbol: string): Promise<EtfRescueWire | EtfRescueRejectedWire> {
    const { id, symbol: trimmed } = this.#requireMarketSymbol(market, symbol, 'etfRescue')
    if (id !== 'cn') return { ok: false, code: 'TRADING_UNSUPPORTED_SYMBOL', message: `etfRescue: only cn publishes an ETF rescue series (got market ${market})` }
    const fetcher = this.host.fetchEtfRescue ?? fetchCnEtfRescue
    return { ok: true, etfRescue: await this.#cachedFetch(this.etfRescueCache, this.etfRescueInflight, `${id}:${trimmed}`, () => fetcher(trimmed)) }
  }

  async floatChipConcentration(market: string, symbol: string): Promise<FloatChipConcentrationWire | { ok: false; code: string; message: string }> {
    const { id, symbol: trimmed } = this.#requireMarketSymbol(market, symbol, 'floatChipConcentration')
    if (id !== 'cn') return { ok: false, code: 'TRADING_UNSUPPORTED_SYMBOL', message: 'floatChipConcentration: only cn publishes a float chip concentration series (got market ' + market + ')' }
    const fetcher = this.host.fetchFloatChipConcentration ?? fetchFloatChipConcentration
    return { ok: true, floatChipConcentration: await this.#cachedFetch(this.floatChipCache, this.floatChipInflight, id + ':' + trimmed, () => fetcher(trimmed)) }
  }

  async activeBuy(market: string, symbol: string): Promise<ActiveBuyWire> {
    const trimmed = symbol.trim()
    if (market !== 'cn') return { ok: true, symbol: trimmed, points: [] }
    if (trimmed === '') throw new BridgeProtocolError(400, 'activeBuy: symbol is required')
    const { snapshots } = await readActiveBuySnapshots()
    let snapshot: ActiveBuySnapshot | undefined
    try {
      const service = this.#resolveCapableService('cn', hasActiveBuySnapshot, true)
      if (service !== undefined) snapshot = await service.getActiveBuySnapshot(trimmed)
    } catch { /* retain file history only */ }
    return mergeActiveBuyPoints(snapshots, trimmed, shanghaiDate(new Date()), snapshot)
  }

  #resolveCapableService<S extends MarketDataService>(market: MarketId, guard: (s: MarketDataService | undefined) => s is S, fallbackLegacy: boolean): S | undefined {
    const registry = this.host.marketRegistry
    const active = registry === undefined ? (fallbackLegacy ? this.host.getMarketService(market) : undefined) : registry.active(market)?.service
    if (guard(active)) return active
    for (const entry of [...(registry?.list?.(market) ?? [])].sort(cmpProvider)) {
      if (guard(entry.service)) return entry.service
    }
    return undefined
  }

  async #fetchPkg(market: MarketId, symbol: string): Promise<FundamentalsPackage | undefined> {
    const fetchers: Partial<Record<MarketId, (s: string) => Promise<FundamentalsPackage>>> = {
      cn: fetchCnFundamentalsPackage, hk: fetchHkFundamentalsPackage, us: fetchUsFundamentalsPackage, crypto: fetchCryptoFundamentalsPackage,
    }
    try {
      const pkg = await fetchers[market]?.(symbol)
      if (pkg === undefined) return undefined
      const hasSubstance = pkg.matrix !== undefined || pkg.stock !== undefined || pkg.crypto !== undefined
        || pkg.profile?.description !== undefined || pkg.profile?.industry !== undefined
        || (pkg.shareholders?.length ?? 0) > 0 || (pkg.reports?.length ?? 0) > 0 || (pkg.mainOperations?.length ?? 0) > 0
        || (pkg.dividends?.length ?? 0) > 0 || pkg.forecast !== undefined || pkg.holderSummary !== undefined
        || pkg.efficiency !== undefined || (pkg.insiderTrades?.length ?? 0) > 0
        || (pkg.institutionalHoldings?.length ?? 0) > 0 || (pkg.splits?.length ?? 0) > 0
      return hasSubstance ? pkg : undefined
    } catch { return undefined }
  }

  async watchlistRows(): Promise<{ ok: boolean; watchlists: WatchlistsMap }> {
    return { ok: true, watchlists: this.host.watchlistStore ? await this.host.watchlistStore.list() : {} }
  }

  async replaceWatchlists(body: unknown): Promise<{ ok: boolean; watchlists: WatchlistsMap }> {
    const store = this.host.watchlistStore
    if (store === undefined) return { ok: true, watchlists: {} }
    const before = await store.list()
    const map = await this.dropUnknownGroups(parseWatchlistsMap(body))
    await store.save(map)
    await this.stripPinsForRemovedRows(before, map)
    return { ok: true, watchlists: await store.list() }
  }

  private async stripPinsForRemovedRows(before: WatchlistsMap, after: WatchlistsMap): Promise<void> {
    const groups = this.host.groupsStore
    if (groups === undefined) return
    const live = new Set<string>()
    for (const [m, rows] of Object.entries(after)) for (const r of rows) live.add(watchlistRowKey(m, r.symbol))
    const stripped = new Set<string>()
    for (const [m, rows] of Object.entries(before)) {
      for (const r of rows) {
        const key = watchlistRowKey(m, r.symbol)
        if (!live.has(key) && !stripped.has(key)) { stripped.add(key); await groups.stripPinned(key) }
      }
    }
  }

  private async filterKnownGroups(groups: readonly string[] | undefined): Promise<string[] | undefined> {
    if (!groups?.length || !this.host.groupsStore) return undefined
    const known = new Set((await this.host.groupsStore.list()).map(g => g.id))
    const kept = groups.filter(id => known.has(id))
    return kept.length > 0 ? kept : undefined
  }

  private async dropUnknownGroups(map: WatchlistsMap): Promise<WatchlistsMap> {
    if (this.host.groupsStore === undefined) return map
    const out: WatchlistsMap = {}
    for (const [m, rows] of Object.entries(map)) {
      out[m] = await Promise.all(rows.map(async r => buildInstrument(r.market, r.symbol, r, await this.filterKnownGroups(r.groups))))
    }
    return out
  }

  async addWatchlistRow(body: unknown): Promise<{ ok: boolean; added: boolean; instrument: WatchlistInstrument }> {
    const parsed = parseInstrumentBody(body)
    const instrument = buildInstrument(parsed.market, parsed.symbol, parsed, await this.filterKnownGroups(parsed.groups))
    const added = this.host.watchlistStore ? await this.host.watchlistStore.add(instrument.market, instrument) : false
    return { ok: true, added, instrument }
  }

  async removeWatchlistRow(market: string, symbol: string): Promise<{ ok: boolean; removed: boolean }> {
    const store = this.host.watchlistStore
    if (store === undefined || !market || !symbol) return { ok: true, removed: false }
    const removed = await store.remove(market, symbol)
    if (this.host.groupsStore !== undefined) await this.host.groupsStore.stripPinned(watchlistRowKey(market, symbol))
    return { ok: true, removed }
  }

  async importWatchlists(body: unknown): Promise<{ ok: boolean; imported: boolean; reason?: string }> {
    const store = this.host.watchlistStore
    if (store === undefined) return { ok: false, imported: false, reason: 'watchlist store is not mounted' }
    if (Object.keys(await store.list()).length > 0) return { ok: false, imported: false, reason: 'host watchlist store is not empty — migration already done (idempotent guard)' }
    await store.save(await this.dropUnknownGroups(parseWatchlistsMap(body)))
    return { ok: true, imported: true }
  }

  async watchlistGroups(): Promise<{ ok: boolean; groups: WatchlistGroup[]; pinned: string[] }> {
    const store = this.host.groupsStore
    return store ? { ok: true, groups: await store.list(), pinned: await store.pinned() } : { ok: true, groups: [], pinned: [] }
  }

  async setWatchlistPin(body: unknown): Promise<{ ok: boolean; changed: boolean; pinned: string[] }> {
    const raw = (body ?? {}) as { key?: unknown; pinned?: unknown }
    if (typeof raw.key !== 'string' || typeof raw.pinned !== 'boolean') throw new BridgeProtocolError(400, 'watchlist pin body requires string key and boolean pinned')
    if (normalizePinnedKey(raw.key) === null) throw new BridgeProtocolError(400, `invalid watchlist pin key: ${JSON.stringify(raw.key)}`)
    const store = this.host.groupsStore
    if (store === undefined) return { ok: true, changed: false, pinned: [] }
    return { ok: true, changed: await store.setPinned(raw.key, raw.pinned), pinned: await store.pinned() }
  }

  async createWatchlistGroup(body: unknown): Promise<{ ok: boolean; created: boolean; group?: WatchlistGroup; code?: 'duplicate' | 'unavailable'; reason?: string }> {
    const name = parseGroupNameBody(body)
    const store = this.host.groupsStore
    if (store === undefined) return { ok: true, created: false, code: 'unavailable' }
    const result = await store.create(name)
    if (result.error === 'duplicate') return { ok: false, created: false, code: 'duplicate', reason: `group name ${JSON.stringify(name)} already exists` }
    if (result.group === undefined) return { ok: false, created: false, code: 'unavailable', reason: 'watchlist group store returned no group' }
    return { ok: true, created: true, group: result.group }
  }

  async renameWatchlistGroup(body: unknown): Promise<{ ok: boolean; renamed: boolean; group?: WatchlistGroup; code?: 'duplicate' | 'not-found' | 'unavailable'; reason?: string }> {
    const id = readTrimmedString((body as { id?: unknown } | undefined)?.id)
    if (!id) throw new BridgeProtocolError(400, 'rename watchlist group body requires string id')
    const name = parseGroupNameBody(body)
    const store = this.host.groupsStore
    if (store === undefined) return { ok: true, renamed: false }
    const result = await store.rename(id, name)
    if (result.error === 'not-found') return { ok: false, renamed: false, code: 'not-found', reason: `no such group id ${JSON.stringify(id)}` }
    if (result.error === 'duplicate') return { ok: false, renamed: false, code: 'duplicate', reason: `group name ${JSON.stringify(name)} already exists` }
    if (result.group === undefined) return { ok: false, renamed: false, code: 'unavailable', reason: 'watchlist group store returned no group' }
    return { ok: true, renamed: true, group: result.group }
  }

  async removeWatchlistGroup(id: string): Promise<{ ok: boolean; removed: boolean }> {
    const store = this.host.groupsStore
    if (store === undefined || !id) return { ok: true, removed: false }
    if (this.host.watchlistStore !== undefined) await this.host.watchlistStore.stripGroup(id)
    return { ok: true, removed: await store.remove(id) }
  }

  async addWatchlistGroupMember(body: unknown): Promise<{ ok: boolean; added: boolean; materialized: boolean; reason?: string }> {
    const { groupsStore: groups, watchlistStore: watchlists } = this.host
    if (groups === undefined) return { ok: true, added: false, materialized: false }
    const input = parseGroupMemberBody(body)
    if (!(await groups.list()).some(g => g.id === input.id)) return { ok: false, added: false, materialized: false, reason: `no such group id ${JSON.stringify(input.id)}` }
    let materialized = false
    if (watchlists !== undefined) {
      const map = await watchlists.list(), rows = map[input.market]
      const entry = { market: input.market, symbol: input.symbol, ...(input.name !== undefined ? { name: input.name } : {}) }
      if (!Array.isArray(rows)) {
        const baseline: WatchlistInstrument[] = (WATCHLIST_SEEDS[input.market] ?? []).map(r => ({ market: r.market, symbol: r.symbol, ...(r.name !== undefined ? { name: r.name } : {}) }))
        if (!baseline.some(r => r.symbol === input.symbol)) baseline.push(entry)
        await watchlists.save({ ...map, [input.market]: baseline })
        materialized = true
      } else if (!rows.some(r => r.symbol === input.symbol)) {
        materialized = await watchlists.add(input.market, entry)
      }
    }
    return { ok: true, added: watchlists ? await watchlists.assignGroup(input.market, input.symbol, input.id, true) : false, materialized }
  }

  async removeWatchlistGroupMember(id: string, market: string, symbol: string): Promise<{ ok: boolean; removed: boolean }> {
    if (!this.host.groupsStore || !this.host.watchlistStore || !id || !market || !symbol) return { ok: true, removed: false }
    return { ok: true, removed: await this.host.watchlistStore.assignGroup(market, symbol, id, false) }
  }

  async chartActivations(): Promise<ChartActivationsWire> {
    return { ok: true, instances: this.host.chartActivationsStore ? await this.host.chartActivationsStore.list() : [] }
  }

  async putChartActivation(body: unknown): Promise<ChartActivationsWire | ChartActivationRejectedWire> {
    const store = this.host.chartActivationsStore
    const raw = (body ?? {}) as { id?: unknown; params?: unknown; market?: unknown; symbol?: unknown; clearSymbol?: unknown; visible?: unknown; applyScope?: unknown }
    const id = readTrimmedString(raw.id)
    if (!id) throw new BridgeProtocolError(400, 'chart activation body requires string id')
    const spec = await resolveIndicatorSpec(id, this.host.customIndicatorsStore)
    if (spec === undefined) {
      return { ok: false, code: 'TRADING_UNKNOWN_INDICATOR', message: `unknown indicator id ${JSON.stringify(id)} — presets and authored custom ids only (see indicator_list)` }
    }
    const overrides: Record<string, number> = {}
    if (isPlainObj(raw.params)) {
      for (const [k, v] of Object.entries(raw.params)) if (typeof v === 'number' && Number.isFinite(v)) overrides[k] = v
    }
    const params = clampActivationParams(spec.params, overrides)
    const market = readTrimmedString(raw.market), symbol = readTrimmedString(raw.symbol)
    const hasVisible = typeof raw.visible === 'boolean'
    const scope = market !== '' && symbol !== '' ? symbolScopeKey(market, symbol) : undefined
    if (scope === undefined && !hasVisible && (market !== '' || symbol !== '')) {
      return { ok: false, code: 'TRADING_INVALID_SCOPE', message: `market and symbol must be supplied together (or neither) — got market=${JSON.stringify(market)}, symbol=${JSON.stringify(symbol)}` }
    }
    const listOr = async (fallback: IndicatorInstance[]) => ({ ok: true as const, instances: store ? await store.list() : fallback })
    const existing = store ? (await store.list()).find(i => i.id === id) : undefined

    if (hasVisible) {
      if (market === '') return { ok: false, code: 'TRADING_INVALID_SCOPE', message: 'visibility write requires market (optionally symbol)' }
      if (existing === undefined) return listOr([])
      const next = withHiddenScopes(existing, symbol !== '' ? symbolScopeKey(market, symbol) : market, raw.visible === true)
      if (store && next !== existing) await store.activate(next)
      return listOr([next])
    }
    if (raw.applyScope !== undefined) {
      if (existing === undefined) return listOr([])
      const applyScope = sanitizeApplyScope(raw.applyScope) ?? {}
      const next = Object.keys(applyScope).length > 0 ? { ...existing, applyScope } : (() => { const rest = { ...existing }; delete rest.applyScope; return rest })()
      if (store && next !== existing) await store.activate(next)
      return listOr([next])
    }
    let instance: IndicatorInstance
    if (scope !== undefined) {
      if (raw.clearSymbol === true && existing === undefined) return listOr([])
      const base = existing ?? defaultActivationInstance(spec)
      const symbolParams: Record<string, Record<string, number>> = { ...(base.symbolParams ?? {}) }
      if (raw.clearSymbol === true) delete symbolParams[scope]; else symbolParams[scope] = params
      instance = {
        id, params: base.params,
        ...(Object.keys(symbolParams).length > 0 ? { symbolParams } : {}),
        ...(base.hiddenScopes !== undefined ? { hiddenScopes: base.hiddenScopes } : {}),
        ...(base.applyScope !== undefined ? { applyScope: base.applyScope } : {}),
      }
    } else {
      instance = carryInstanceExtras(existing ?? defaultActivationInstance(spec), { id, params })
    }
    if (store) await store.activate(instance)
    return listOr([instance])
  }

  async removeChartActivation(id: string): Promise<{ ok: boolean; removed: boolean; instances: IndicatorInstance[] }> {
    const store = this.host.chartActivationsStore
    if (store === undefined) return { ok: true, removed: false, instances: [] }
    return { ok: true, removed: await store.deactivate(id), instances: await store.list() }
  }

  async importChartActivations(body: unknown): Promise<{ ok: boolean; imported: boolean; reason?: string }> {
    const store = this.host.chartActivationsStore
    if (store === undefined) return { ok: false, imported: false, reason: 'chart activation store is not mounted' }
    if ((await store.list()).length > 0) return { ok: false, imported: false, reason: 'host chart activation store is not empty — migration already done (idempotent guard)' }
    await store.replaceAll(parseChartInstances(body))
    return { ok: true, imported: true }
  }

  async chartSignals(): Promise<ChartSignalsWire> {
    return {
      ok: true,
      config: this.host.chartSignalsStore
        ? await this.host.chartSignalsStore.get()
        : sanitizeChartSignalConfig(EMPTY_CHART_SIGNAL_CONFIG),
    }
  }

  async putChartSignal(body: unknown): Promise<ChartSignalsWire | ChartSignalRejectedWire> {
    const store = this.host.chartSignalsStore
    const raw = (body ?? {}) as {
      enabled?: unknown
      strategyId?: unknown
      params?: unknown
      market?: unknown
      symbol?: unknown
      clearSymbol?: unknown
    }
    const market = readTrimmedString(raw.market)
    const symbol = readTrimmedString(raw.symbol)
    if ((market !== '') !== (symbol !== '')) {
      return {
        ok: false,
        code: 'TRADING_INVALID_SCOPE',
        message: `market and symbol must be supplied together (or neither) — got market=${JSON.stringify(market)}, symbol=${JSON.stringify(symbol)}`,
      }
    }
    const scope = market !== '' && symbol !== '' ? signalScopeKey(market, symbol) : undefined

    if (raw.clearSymbol === true) {
      if (scope === undefined) {
        return { ok: false, code: 'TRADING_INVALID_SCOPE', message: 'clearSymbol requires both market and symbol' }
      }
      if (store === undefined) return { ok: true, config: sanitizeChartSignalConfig(EMPTY_CHART_SIGNAL_CONFIG) }
      const config = await store.update(cur => withSymbolChartSignal(cur, scope, undefined))
      return { ok: true, config }
    }

    const currentConfig = store !== undefined ? await store.get() : sanitizeChartSignalConfig(EMPTY_CHART_SIGNAL_CONFIG)
    const existing = scope !== undefined ? currentConfig.symbolBindings?.[scope] : currentConfig.global
    const strategyStore = this.host.strategyStore ?? createMemoryCustomStrategyStore()

    let targetStrategyId: string | null = null
    let definition: StrategyDefinition | undefined
    if (raw.strategyId !== undefined) {
      if (raw.strategyId === null) {
        targetStrategyId = null
      } else if (typeof raw.strategyId === 'string') {
        const trimmed = raw.strategyId.trim()
        if (trimmed === '') {
          targetStrategyId = null
        } else {
          definition = await resolveStrategyDefinition(strategyStore, trimmed, { tombstones: this.host.tombstonesStore })
          if (definition === undefined) {
            const deleted = this.host.tombstonesStore !== undefined ? await this.host.tombstonesStore.list() : []
            if (deleted.includes(trimmed)) {
              return { ok: false, code: 'TRADING_STRATEGY_DELETED', message: `strategy ${JSON.stringify(trimmed)} is deleted — restore it via strategy_reset first` }
            }
            return { ok: false, code: 'TRADING_UNKNOWN_STRATEGY', message: `unknown strategy id ${JSON.stringify(trimmed)} — built-in paradigms and authored custom ids only` }
          }
          targetStrategyId = definition.id
        }
      } else {
        throw new BridgeProtocolError(400, 'chart signal strategyId must be string or null')
      }
    } else {
      targetStrategyId = existing?.strategyId ?? null
      if (targetStrategyId !== null) {
        definition = await resolveStrategyDefinition(strategyStore, targetStrategyId, { tombstones: this.host.tombstonesStore })
      }
    }

    const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : targetStrategyId !== null
    if (enabled && targetStrategyId === null) {
      return { ok: false, code: 'TRADING_SIGNAL_STRATEGY_REQUIRED', message: 'enabled=true requires a valid strategyId' }
    }

    let params: Record<string, number>
    if (targetStrategyId === null) {
      params = {}
    } else if (isPlainObj(raw.params)) {
      const overrides: Record<string, number> = {}
      for (const [k, v] of Object.entries(raw.params)) {
        if (typeof v === 'number' && Number.isFinite(v)) overrides[k] = v
      }
      params = clampStrategyParams(definition?.params, overrides)
    } else if (existing?.strategyId === targetStrategyId) {
      params = clampStrategyParams(definition?.params, existing.params)
    } else {
      params = definition !== undefined ? defaultStrategyParams(definition.params) : {}
    }

    const binding = { enabled, strategyId: targetStrategyId, params }
    if (store === undefined) {
      const config = scope !== undefined
        ? withSymbolChartSignal(currentConfig, scope, binding)
        : withGlobalChartSignal(currentConfig, binding)
      return { ok: true, config }
    }
    const config = await store.update(cur => (
      scope !== undefined
        ? withSymbolChartSignal(cur, scope, binding)
        : withGlobalChartSignal(cur, binding)
    ))
    return { ok: true, config }
  }

  async removeChartSignal(market?: string, symbol?: string): Promise<ChartSignalsWire> {
    const m = readTrimmedString(market)
    const s = readTrimmedString(symbol)
    if ((m !== '') !== (s !== '')) {
      throw new BridgeProtocolError(400, 'delete chart signal: market and symbol must be supplied together')
    }
    const store = this.host.chartSignalsStore
    if (store === undefined) return { ok: true, config: sanitizeChartSignalConfig(EMPTY_CHART_SIGNAL_CONFIG) }
    if (m !== '' && s !== '') {
      const scope = signalScopeKey(m, s)
      const config = await store.update(cur => (
        cur.global.enabled
          ? withSymbolChartSignal(cur, scope, {
            enabled: false,
            strategyId: cur.symbolBindings?.[scope]?.strategyId ?? null,
            params: cur.symbolBindings?.[scope]?.params ?? {},
          })
          : withSymbolChartSignal(cur, scope, undefined)
      ))
      return { ok: true, config }
    }
    await store.set(EMPTY_CHART_SIGNAL_CONFIG)
    return { ok: true, config: await store.get() }
  }

  async selection(): Promise<{ ok: boolean; instrument: WatchlistInstrument | null }> {
    return { ok: true, instrument: this.host.selectionStore ? (await this.host.selectionStore.get()).instrument : null }
  }

  async putSelection(body: unknown): Promise<{ ok: boolean; instrument: WatchlistInstrument | null }> {
    const inst = (body as { instrument?: (WatchlistInstrument & { form?: unknown; assetClass?: unknown }) | null } | undefined)?.instrument
    const form = inst == null ? undefined : parseFormField(inst.form)
    const assetClass = inst == null ? undefined : parseAssetClassField(inst.assetClass)
    const instrument: WatchlistInstrument | null = inst == null ? null : {
      market: String(inst.market ?? ''), symbol: String(inst.symbol ?? ''),
      ...(inst.name !== undefined ? { name: String(inst.name) } : {}),
      ...(form !== undefined ? { form } : {}),
      ...(assetClass !== undefined ? { assetClass } : {}),
    }
    if (this.host.selectionStore) await this.host.selectionStore.set({ instrument })
    return { ok: true, instrument }
  }

  async multiQuote(): Promise<{ ok: boolean; state: MultiQuoteRecord | null }> {
    return { ok: true, state: this.host.multiQuoteStore ? await this.host.multiQuoteStore.get() : null }
  }

  async putMultiQuote(body: unknown): Promise<{ ok: boolean; state: MultiQuoteRecord }> {
    const parsed = parseMultiQuoteBody(body)
    if (this.host.multiQuoteStore) await this.host.multiQuoteStore.set(parsed)
    return { ok: true, state: cloneMultiQuoteRecord(parsed) }
  }
}

function parseKnowledgeImportMode(value: unknown): KnowledgeImportMode {
  if (value === undefined) return 'skip'
  if (value === 'skip' || value === 'overwrite') return value
  throw new BridgeProtocolError(400, 'knowledge import: mode must be "skip" or "overwrite"')
}

function knowledgeBundleText(value: unknown): string {
  if (typeof value === 'string') return value
  if (isObj(value)) return JSON.stringify(value)
  throw new BridgeProtocolError(400, `knowledge import: bundle must be an object or a JSON string (got ${value === null ? 'null' : typeof value})`)
}

function parseWatchlistsMap(body: unknown): WatchlistsMap {
  if (!isObj(body)) throw new BridgeProtocolError(400, 'watchlists body must be an object')
  const raw = body.watchlists ?? body
  if (!isPlainObj(raw)) throw new BridgeProtocolError(400, 'watchlists must be an object keyed by market')
  const out: WatchlistsMap = {}
  for (const [market, rows] of Object.entries(raw)) {
    if (!Array.isArray(rows)) continue
    out[market] = rows.map(row => {
      const r = (row ?? {}) as Record<string, unknown>
      if (typeof r.symbol !== 'string' || !r.symbol) throw new BridgeProtocolError(400, `watchlists[${market}] rows must have string symbol`)
      return buildInstrument(typeof r.market === 'string' ? r.market : market, r.symbol, r, parseGroupsField(r.groups))
    })
  }
  return out
}

function parseInstrumentBody(body: unknown): WatchlistInstrument {
  const raw = (body ?? {}) as Record<string, unknown>
  const market = readTrimmedString(raw.market), symbol = readTrimmedString(raw.symbol)
  if (!market || !symbol) throw new BridgeProtocolError(400, 'instrument body requires string market and symbol')
  return buildInstrument(market, symbol, raw, parseGroupsField(raw.groups))
}

function parseMultiQuoteBody(body: unknown): MultiQuoteRecord {
  if (!isPlainObj(body)) throw new BridgeProtocolError(400, 'multi-quote body must be a JSON object')
  if (!isValidMultiQuoteLayout(body.layout)) throw new BridgeProtocolError(400, 'multi-quote body requires layout <cols>x<rows> with cols,rows in 1..6')
  const layout: MultiQuoteLayoutId = body.layout
  if (!Array.isArray(body.cells) || body.cells.length < 1 || body.cells.length > MAX_MULTI_QUOTE_SLOTS) {
    throw new BridgeProtocolError(400, `multi-quote body requires cells array (1..${MAX_MULTI_QUOTE_SLOTS})`)
  }
  const cells = body.cells as unknown[]
  const parsedCells: MultiQuoteCellRecord[] = Array.from({ length: MAX_MULTI_QUOTE_SLOTS }, (_, i) => {
    if (i >= cells.length) return { id: `slot-${i}`, instrument: null, interval: 'intraday', mainIndicators: [], subIndicator: 'vol' }
    const entry = cells[i]
    if (!isPlainObj(entry)) throw new BridgeProtocolError(400, `multi-quote cells[${i}] must be an object`)
    let instrument: MultiQuoteCellRecord['instrument'] = null
    if (entry.instrument !== undefined && entry.instrument !== null) {
      if (!isPlainObj(entry.instrument)) throw new BridgeProtocolError(400, `multi-quote cells[${i}].instrument must be an object or null`)
      const market = readTrimmedString(entry.instrument.market), symbol = readTrimmedString(entry.instrument.symbol)
      if (!market || !symbol) throw new BridgeProtocolError(400, `multi-quote cells[${i}].instrument requires non-empty string market and symbol`)
      instrument = buildInstrument(market, symbol, entry.instrument)
    }
    const rawInterval = readTrimmedString(entry.interval)
    const subIndicator = entry.subIndicator === null ? null : readTrimmedString(entry.subIndicator) || 'vol'
    return { id: `slot-${i}`, instrument, interval: rawInterval || 'intraday', mainIndicators: sanitizeMultiQuoteMainIndicators(entry.mainIndicators), subIndicator }
  })
  const rawFocus = typeof body.focusedIndex === 'number' && Number.isInteger(body.focusedIndex) ? body.focusedIndex : 0
  return { layout, focusedIndex: Math.max(0, Math.min(multiQuoteLayoutCount(layout) - 1, rawFocus)), syncCrosshair: body.syncCrosshair !== false, cells: parsedCells }
}

function parseGroupsField(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const seen = new Set(raw.filter((x): x is string => typeof x === 'string' && x !== ''))
  return seen.size > 0 ? [...seen].slice(0, 32) : undefined
}

function parseGroupNameBody(body: unknown): string {
  const name = readTrimmedString((body as { name?: unknown } | undefined)?.name)
  if (!name) throw new BridgeProtocolError(400, 'watchlist group body requires non-empty string name')
  if (name.length > 24) throw new BridgeProtocolError(400, 'watchlist group name too long (24 chars max)')
  return name
}

function parseGroupMemberBody(body: unknown): { id: string; market: string; symbol: string; name?: string } {
  const raw = (body ?? {}) as Record<string, unknown>
  const id = readTrimmedString(raw.id), market = readTrimmedString(raw.market), symbol = readTrimmedString(raw.symbol)
  if (!id || !market || !symbol) throw new BridgeProtocolError(400, 'group member body requires string id, market and symbol')
  return { id, market, symbol, ...(typeof raw.name === 'string' && raw.name ? { name: raw.name } : {}) }
}

function parseChartInstances(body: unknown): IndicatorInstance[] {
  const raw = isObj(body) && Array.isArray(body.instances) ? body.instances : Array.isArray(body) ? body : []
  const out: IndicatorInstance[] = []
  for (const item of raw) {
    if (!isObj(item) || typeof item.id !== 'string' || item.id.trim() === '' || !isObj(item.params)) continue
    const clean: Record<string, number> = {}
    for (const [k, v] of Object.entries(item.params)) if (typeof v === 'number' && Number.isFinite(v)) clean[k] = v
    const normalized = sanitizeInstance({ id: item.id, params: clean, symbolParams: item.symbolParams, hiddenScopes: item.hiddenScopes, applyScope: item.applyScope })
    if (normalized !== undefined) out.push(normalized)
  }
  return out
}

export type BridgeInvalidateStore = 'indicators' | 'chart' | 'strategies' | 'watchlists' | 'selection' | 'holdings' | 'knowledge'
export type BridgeRouteResult = { status: number; payload: unknown } | { status: number; payload: unknown; invalidates: readonly BridgeInvalidateStore[] }
interface WriteRouteContext { bridge: TradingBridge; search: URLSearchParams; body: unknown; signal: AbortSignal | undefined }
export interface BridgeWriteRoute {
  readonly method: 'PUT' | 'POST' | 'DELETE'
  readonly pathname: string
  readonly invalidates: readonly BridgeInvalidateStore[]
  handle(context: WriteRouteContext): Promise<{ status: number; payload: unknown }>
}

const ok200 = (payload: unknown) => ({ status: 200, payload })
const wr = (method: 'PUT' | 'POST' | 'DELETE', pathname: string, invalidates: readonly BridgeInvalidateStore[], run: (ctx: WriteRouteContext) => Promise<unknown>): BridgeWriteRoute =>
  ({ method, pathname, invalidates, handle: async ctx => ok200(await run(ctx)) })
const delId = (pathname: string, invalidates: readonly BridgeInvalidateStore[], label: string, run: (bridge: TradingBridge, id: string) => Promise<unknown>): BridgeWriteRoute =>
  wr('DELETE', pathname, invalidates, ({ bridge, search }) => {
    const id = search.get('id') ?? ''
    if (!id) throw new BridgeProtocolError(400, `${label}: id is required`)
    return run(bridge, id)
  })
const postReset = (pathname: string, label: string, run: (bridge: TradingBridge, id: string) => Promise<unknown>): BridgeWriteRoute =>
  wr('POST', pathname, ['strategies'], ({ bridge, body }) => {
    const id = readTrimmedString(isObj(body) ? body.id : undefined)
    if (!id) throw new BridgeProtocolError(400, `${label}: id is required`)
    return run(bridge, id)
  })

export const BRIDGE_WRITE_ROUTES: readonly BridgeWriteRoute[] = [
  delId('/indicators/custom', ['indicators'], 'delete custom indicator', (b, id) => b.deleteCustomIndicator(id)),
  delId('/chart/indicators', ['chart'], 'delete chart activation', (b, id) => b.removeChartActivation(id)),
  wr('DELETE', '/chart/signals', ['chart'], ({ bridge, search }) => bridge.removeChartSignal(search.get('market') ?? undefined, search.get('symbol') ?? undefined)),
  delId('/strategies/custom', ['strategies'], 'delete custom strategy', (b, id) => b.deleteCustomStrategy(id)),
  delId('/strategies/screeners', ['strategies'], 'delete screener', (b, id) => b.deleteCustomScreener(id)),
  wr('DELETE', '/trade/order', [], ({ bridge, search, signal }) => {
    const market = search.get('market') ?? '', orderId = search.get('id') ?? search.get('orderId') ?? ''
    if (!market) throw new BridgeProtocolError(400, 'cancel order: market is required')
    if (!orderId) throw new BridgeProtocolError(400, 'cancel order: id is required')
    return bridge.cancelOrderFromGui(market, orderId, search.get('symbol') ?? undefined, { sessionId: search.get('sessionId') ?? undefined, intentId: search.get('intentId') ?? undefined, signal })
  }),
  wr('DELETE', '/watchlists', ['watchlists'], ({ bridge, search }) => {
    const market = search.get('market') ?? '', symbol = search.get('symbol') ?? ''
    if (!market || !symbol) throw new BridgeProtocolError(400, 'delete watchlist row: market and symbol are required')
    return bridge.removeWatchlistRow(market, symbol)
  }),
  delId('/watchlist-groups', ['watchlists'], 'delete watchlist group', (b, id) => b.removeWatchlistGroup(id)),
  wr('DELETE', '/watchlist-group-members', ['watchlists'], ({ bridge, search }) => {
    const id = search.get('id') ?? '', market = search.get('market') ?? '', symbol = search.get('symbol') ?? ''
    if (!id || !market || !symbol) throw new BridgeProtocolError(400, 'remove group member: id, market and symbol are required')
    return bridge.removeWatchlistGroupMember(id, market, symbol)
  }),
  wr('DELETE', '/holdings', ['holdings'], ({ bridge, search }) => bridge.removeHolding(search.get('id') ?? '')),
  wr('PUT', '/watchlists', ['watchlists'], ({ bridge, body }) => bridge.replaceWatchlists(body)),
  wr('PUT', '/watchlist-groups', ['watchlists'], ({ bridge, body }) => bridge.renameWatchlistGroup(body)),
  wr('PUT', '/watchlist-pins', ['watchlists'], ({ bridge, body }) => bridge.setWatchlistPin(body)),
  wr('PUT', '/selection', ['selection'], ({ bridge, body }) => bridge.putSelection(body)),
  wr('PUT', '/multi-quote', [], ({ bridge, body }) => bridge.putMultiQuote(body)),
  wr('PUT', '/chart/indicators', ['chart'], ({ bridge, body }) => bridge.putChartActivation(body)),
  wr('PUT', '/chart/signals', ['chart'], ({ bridge, body }) => bridge.putChartSignal(body)),
  wr('PUT', '/holdings', ['holdings'], ({ bridge, body }) => bridge.updateHolding(body)),
  wr('PUT', '/strategies/custom', ['strategies'], ({ bridge, body }) => bridge.saveCustomStrategy(body)),
  wr('PUT', '/strategies/screeners', ['strategies'], ({ bridge, body }) => bridge.saveCustomScreener(body)),
  wr('POST', '/trade/order', [], ({ bridge, search, body, signal }) => bridge.placeOrderFromGui(search.get('market') ?? '', body as GuiOrderBody, signal)),
  postReset('/strategies/reset', 'reset strategy', (b, id) => b.resetStrategy(id)),
  postReset('/strategies/screeners/reset', 'reset screener', (b, id) => b.resetScreener(id)),
  wr('POST', '/watchlists', ['watchlists'], ({ bridge, body }) => bridge.addWatchlistRow(body)),
  wr('POST', '/watchlists/import', ['watchlists'], ({ bridge, body }) => bridge.importWatchlists(body)),
  wr('POST', '/watchlist-groups', ['watchlists'], ({ bridge, body }) => bridge.createWatchlistGroup(body)),
  wr('POST', '/watchlist-group-members', ['watchlists'], ({ bridge, body }) => bridge.addWatchlistGroupMember(body)),
  wr('POST', '/chart/indicators/import', ['chart'], ({ bridge, body }) => bridge.importChartActivations(body)),
  wr('POST', '/holdings', ['holdings'], ({ bridge, body }) => bridge.addHolding(body)),
  wr('POST', '/holdings/stage', ['holdings'], ({ bridge, body }) => bridge.stageHoldings(body)),
  wr('POST', '/holdings/confirm', ['holdings'], ({ bridge, body }) => bridge.confirmHoldings(body)),
  wr('POST', '/holdings/discard', ['holdings'], ({ bridge, body }) => bridge.discardHoldings(body)),
  wr('POST', '/knowledge/import', ['knowledge'], ({ bridge, body }) => bridge.importKnowledge(body)),
]

export function resolveWriteRoute(routes: readonly BridgeWriteRoute[], method: string, pathname: string): BridgeWriteRoute | undefined {
  const route = routes.find(item => item.method === method && item.pathname === pathname)
  if (route === undefined) return undefined
  if (!Array.isArray(route.invalidates)) throw new Error(`write route ${method} ${pathname} is not declared with an invalidates list`)
  return route
}

type GetHandler = (bridge: TradingBridge, search: URLSearchParams) => unknown | Promise<unknown>
const GET_ROUTES: Record<string, GetHandler> = {
  '/markets': b => b.markets(),
  '/tickers': (b, s) => { const p = s.get('provider'); return b.tickers(s.get('market') ?? '', (s.get('symbols') ?? '').split(','), p || undefined) },
  '/klines': (b, s) => b.klines(s.get('market') ?? '', s.get('symbol') ?? '', s.get('interval') ?? '1d', s.get('limit')),
  '/symbols': (b, s) => b.symbols(s.get('market') ?? '', s.get('query') ?? undefined),
  '/fundamentals': (b, s) => b.fundamentals(s.get('market') ?? '', s.get('symbol') ?? ''),
  '/active-buy': (b, s) => b.activeBuy(s.get('market') ?? '', s.get('symbol') ?? ''),
  '/southbound-holdings': (b, s) => b.southboundHoldings(s.get('market') ?? '', s.get('symbol') ?? ''),
  '/etf-rescue': (b, s) => b.etfRescue(s.get('market') ?? '', s.get('symbol') ?? ''),
  '/float-chip-concentration': (b, s) => b.floatChipConcentration(s.get('market') ?? '', s.get('symbol') ?? ''),
  '/derivatives': (b, s) => b.derivatives(s.get('market') ?? '', s.get('symbol') ?? ''),
  '/derivatives/history': (b, s) => b.derivativesHistory(s.get('market') ?? '', s.get('symbol') ?? ''),
  '/orderbook': (b, s) => b.orderbook(s.get('market') ?? '', s.get('symbol') ?? ''),
  '/trades': (b, s) => b.trades(s.get('market') ?? '', s.get('symbol') ?? '', s.get('limit')),
  '/trade/positions': (b, s) => b.positions(s.get('market') ?? ''),
  '/trade/balances': (b, s) => b.balances(s.get('market') ?? ''),
  '/trade/orders': (b, s) => b.openOrders(s.get('market') ?? ''),
  '/trade/fills': (b, s) => b.tradeFills(s.get('market') ?? ''),
  '/indicators/custom': b => b.customIndicators(),
  '/chart/indicators': b => b.chartActivations(),
  '/chart/signals': b => b.chartSignals(),
  '/knowledge/cards': b => b.knowledgeCards(),
  '/holdings': b => b.holdings(),
  '/fx': (b, s) => b.fx(s.get('base') ?? 'USD'),
  '/flash': (b, s) => b.flash(s.get('cursor'), s.get('limit'), s.get('keyword'), s.get('hot')),
  '/macro/calendar': (b, s) => b.macroCalendar(s.get('limit')),
  '/macro/rates': b => b.macroRates(),
  '/prediction/fomc': b => b.predictionFomc(),
  '/prediction/history': (b, s) => b.predictionHistory({ meetingId: s.get('meetingId'), fromMs: s.get('fromMs'), toMs: s.get('toMs'), fidelityMinutes: s.get('fidelityMinutes') }),
  '/news': (b, s) => { const m = s.get('market') ?? ''; if (!m) throw new BridgeProtocolError(400, 'news: market is required'); return b.news(m, s.get('symbol'), s.get('limit')) },
  '/strategies/custom': b => b.customStrategies(),
  '/strategies/tombstones': b => b.builtinTombstones(),
  '/strategies/screeners': b => b.customScreeners(),
  '/watchlists': b => b.watchlistRows(),
  '/watchlist-groups': b => b.watchlistGroups(),
  '/selection': b => b.selection(),
  '/multi-quote': b => b.multiQuote(),
}

export async function dispatchBridgeRequest(
  bridge: TradingBridge,
  method: string,
  pathname: string,
  search: URLSearchParams,
  body?: unknown,
  signal?: AbortSignal,
): Promise<BridgeRouteResult> {
  if (method === 'GET') {
    const handler = Object.hasOwn(GET_ROUTES, pathname) ? GET_ROUTES[pathname] : undefined
    if (handler === undefined) throw new BridgeProtocolError(404, `no such endpoint: ${pathname}`)
    return { status: 200, payload: await handler(bridge, search) }
  }
  if (method !== 'PUT' && method !== 'POST' && method !== 'DELETE') throw new BridgeProtocolError(405, 'only GET/PUT/POST/DELETE are supported')
  const route = resolveWriteRoute(BRIDGE_WRITE_ROUTES, method, pathname)
  if (route === undefined) throw new BridgeProtocolError(404, `no such endpoint: ${pathname}`)
  const result = await route.handle({ bridge, search, body, signal })
  return { status: result.status, payload: result.payload, invalidates: route.invalidates }
}
