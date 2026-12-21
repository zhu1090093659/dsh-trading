/**
 * 指标外部序列的客户端接线（契约 §5）：宿主按 definition.aux 声明的键预取日频
 * 序列，取不到（undefined / 空序列）即隐藏该副图 pane——「空 ≠ 0」，不画零线。
 *
 * 为什么单独成模块：QuoteStage 的取数与调度要留下三条可回归的纯逻辑点——
 * 「取 holdRatio 口径」「无数据则整体隐藏」「换标的丢弃在途应答」；渲染层在 jsdom
 * 里挂不起图表（lightweight-charts 需 canvas），纯函数是唯一能钉住行为的落点。
 */
import type { AuxBarSeriesMap, AuxPoint, AuxSeriesKey, AuxSeriesMap, IndicatorDefinition, IndicatorInstance } from '@dshtrading/indicators'
import { isDefinitionAvailableOn } from '@dshtrading/indicators'
import type { EtfRescueHistory, FloatChipConcentrationHistory, FloatChipUnavailableReason, SouthboundHoldingHistory } from '@dshtrading/api'
import type { ActiveBuyHistory } from './api.ts'
import type { MarketLocaleKey } from './contract.ts'
import type { MarketId } from './types.ts'

/** 港股通持股比例的外部序列键（冻结字面量，与预置 definition.aux 同名）。 */
export const HK_CONNECT_HOLDING_KEY: AuxSeriesKey = 'hk-connect-holding'
export const CN_ACTIVE_BUY_KEY: AuxSeriesKey = 'cn-active-buy'
/**
 * 「ETF 托底」副图的两条外部序列键（冻结字面量，与预置 cn-etf-rescue 的 definition.aux
 * 同名）：深度 = 该标的所属宽基指数篮子的 ETF 渗透率，广度 = 除沪深300 外六指数合计。
 * 两条键的数据来自**同一次** GET /dshtrading/api/etf-rescue 应答（见 createEtfRescueMemo）。
 */
export const CN_ETF_RESCUE_DEPTH_KEY: AuxSeriesKey = 'cn-etf-rescue-depth'
export const CN_ETF_RESCUE_BREADTH_KEY: AuxSeriesKey = 'cn-etf-rescue-breadth'
/**
 * 「流通市值筹码集中度」副图的两条外部序列键（冻结字面量，与预置 definition.aux 同名）：
 * 主力档与超大单档日净流入占流通市值基础比例序列，数据来自同一次桥接口应答。
 */
export const FLOAT_CHIP_MAIN_KEY: AuxSeriesKey = 'float-chip-main-pct'
export const FLOAT_CHIP_R0_KEY: AuxSeriesKey = 'float-chip-r0-pct'
export const FLOAT_CHIP_AUX_KEYS: readonly AuxSeriesKey[] = [FLOAT_CHIP_MAIN_KEY, FLOAT_CHIP_R0_KEY]
export type ActiveBuyFetcher = (market: MarketId, symbol: string) => Promise<ActiveBuyHistory | undefined>
export type EtfRescueFetcher = (market: MarketId, symbol: string) => Promise<EtfRescueHistory | undefined>
export type FloatChipFetcher = (market: MarketId, symbol: string, signal?: AbortSignal) => Promise<FloatChipConcentrationHistory | undefined>

/** 是否为流通市值筹码集中度两条外部序列键之一（前端本地判据）。 */
export function isFloatChipAuxKey(key: AuxSeriesKey): boolean {
  return key === FLOAT_CHIP_MAIN_KEY || key === FLOAT_CHIP_R0_KEY
}

export type HoldingsFetcher = (market: MarketId, symbol: string) => Promise<SouthboundHoldingHistory | undefined>

/**
 * 港股通持股历史 → 外部序列。口径冻结为 holdRatio（持股比例，百分比数值）；
 * 取数失败或空 points 一律 undefined（标的不在港股通范围时上游返回空序列，
 * 语义与失败同为「没有可画的数据」）。
 */
export function southboundHoldingsToAuxPoints(history: SouthboundHoldingHistory | undefined): readonly AuxPoint[] | undefined {
  if (history === undefined) return undefined
  const points = history.points.map(point => ({ date: point.date, value: point.holdRatio }))
  return points.length === 0 ? undefined : points
}

/**
 * 「ETF 托底」历史 → 外部序列：同一份应答按**键**取不同口径（深度/广度），所以两条
 * 键天然共享一次取数。取数失败、空 points、或键不在本指标声明范围 → undefined
 * （空 ≠ 0：消费方据此整体隐藏副图，不画零线）。
 */
export function etfRescueToAuxPoints(history: EtfRescueHistory | undefined, key: AuxSeriesKey): readonly AuxPoint[] | undefined {
  if (history === undefined || history.points.length === 0) return undefined
  if (key === CN_ETF_RESCUE_DEPTH_KEY) return history.points.map(point => ({ date: point.date, value: point.depthPct }))
  if (key === CN_ETF_RESCUE_BREADTH_KEY) return history.points.map(point => ({ date: point.date, value: point.breadthPct }))
  return undefined
}

/**
 * 请求级 memo（同键 in-flight 去重）：两条 ETF 托底键读的是同一个端点，把 memo 之后
 * 的取数函数交给一次 chart 刷新里的两次 loadAuxSeriesSnapshot，对两条键只发一次请求。
 *
 * 生命周期归调用方：useAuxSeries 每次刷新建一个 memo，于是「换标的/换指标组合」自然
 * 换一份缓存——旧标的的在途应答不会喂给新标的（竞态守卫仍在 useAuxSeries 里，这一层
 * 只负责去重，不负责跨请求复用）。fetcher 缺席 → 恒 undefined，等于该能力未接线。
 */
export function createEtfRescueMemo(fetcher: EtfRescueFetcher | undefined): EtfRescueFetcher {
  const inFlight = new Map<string, Promise<EtfRescueHistory | undefined>>()
  return (market, symbol) => {
    if (fetcher === undefined) return Promise.resolve(undefined)
    const key = `${market}:${symbol}`
    const hit = inFlight.get(key)
    if (hit !== undefined) return hit
    const pending = fetcher(market, symbol)
    inFlight.set(key, pending)
    return pending
  }
}

/**
 * 「流通市值筹码集中度」日频基础比例历史 → 外部序列：仅当 status === 'ready' 且 points 非空时
 * 按冻结键取对应字段；净流入日占比可正可负可为 0（真值 0 保留），只剔除 NaN/非有限点。
 */
export function floatChipToAuxPoints(history: FloatChipConcentrationHistory | undefined, key: AuxSeriesKey): readonly AuxPoint[] | undefined {
  if (history === undefined || history.status !== 'ready' || history.points.length === 0) return undefined
  if (!isFloatChipAuxKey(key)) return undefined
  const points: AuxPoint[] = []
  for (const point of history.points) {
    const value = key === FLOAT_CHIP_MAIN_KEY ? point.mainFloatPct : point.r0FloatPct
    if (!Number.isFinite(point.date) || !Number.isFinite(value)) continue
    points.push({ date: point.date, value })
  }
  return points.length === 0 ? undefined : points
}

/** 请求级 memo：两条键每批刷新只发一次 GET；下一批换标的或换指标组合自然换新缓存。 */
export function createFloatChipMemo(fetcher: FloatChipFetcher | undefined): FloatChipFetcher {
  const inFlight = new Map<string, Promise<FloatChipConcentrationHistory | undefined>>()
  return (market, symbol, signal) => {
    if (fetcher === undefined) return Promise.resolve(undefined)
    const key = market + ':' + symbol
    const hit = inFlight.get(key)
    if (hit !== undefined) return hit
    const pending = fetcher(market, symbol, signal)
    inFlight.set(key, pending)
    return pending
  }
}

export function activeBuyToAuxPoints(history: ActiveBuyHistory | undefined): readonly AuxPoint[] | undefined {
  if (history === undefined || history.points.length === 0) return undefined
  return history.points.map(point => ({ date: Date.parse(`${point.date}T00:00:00Z`), value: point.netSharePct }))
}

/**
 * Asia/Shanghai（UTC+8，无夏令时），起止分钟均包含。
 * 尾段延至 15:12，覆盖 15:05 采集任务落盘后的五分钟复取，使 live 收敛为 close。
 * 15:00 收盘至 close 行落盘前仍取 live 点、显示「盘中」（数值即当日终值读数）；
 * 这段差异是有意的，不按时间猜徽标：节假日无 live 点，数据门控保证徽标不误显。
 */
export function isCnPollingWindow(nowMs: number): boolean {
  const shanghai = new Date(nowMs + 8 * 60 * 60 * 1000)
  const day = shanghai.getUTCDay()
  const minute = shanghai.getUTCHours() * 60 + shanghai.getUTCMinutes()
  return day >= 1 && day <= 5 && ((minute >= 9 * 60 + 25 && minute <= 11 * 60 + 32) || (minute >= 12 * 60 + 58 && minute <= 15 * 60 + 12))
}

export interface AuxSeriesSnapshot {
  readonly points: readonly AuxPoint[] | undefined
  readonly live: boolean
  /** 取数失败可重试（仅 holder 键失败时给出：前端据此 30s 自动重试）。 */
  readonly retryable?: boolean
  /** 该键专属空态文案（动态区分不适用/无披露历史/取数失败）。 */
  readonly emptyNoticeKey?: MarketLocaleKey
}

function floatChipRetrySnapshot(): AuxSeriesSnapshot {
  return { points: undefined, live: false, retryable: true, emptyNoticeKey: 'indicator.auxEmpty.cnFloatChipFetchFailed' }
}

function floatChipUnavailableSnapshot(reason: FloatChipUnavailableReason | undefined): AuxSeriesSnapshot {
  return {
    points: undefined,
    live: false,
    emptyNoticeKey: reason === 'no-valid-history' ? 'indicator.auxEmpty.cnFloatChipNoData' : 'indicator.auxEmpty.cnFloatChipUnsupported',
  }
}

export async function loadAuxSeriesSnapshot(
  key: AuxSeriesKey,
  market: MarketId,
  symbol: string,
  fetchHoldings: HoldingsFetcher,
  fetchActiveBuy?: ActiveBuyFetcher,
  fetchEtfRescue?: EtfRescueFetcher,
  fetchFloatChip?: FloatChipFetcher,
): Promise<AuxSeriesSnapshot> {
  if (isFloatChipAuxKey(key)) {
    if (fetchFloatChip === undefined) return floatChipRetrySnapshot()
    const history = await fetchFloatChip(market, symbol).catch(() => undefined)
    if (history === undefined) return floatChipRetrySnapshot()
    if (history.status === 'unavailable') return floatChipUnavailableSnapshot(history.reason)
    const points = floatChipToAuxPoints(history, key)
    if (points !== undefined) return { points, live: history.live === true }
    return floatChipRetrySnapshot()
  }
  if (key === CN_ETF_RESCUE_DEPTH_KEY || key === CN_ETF_RESCUE_BREADTH_KEY) {
    if (fetchEtfRescue === undefined) return { points: undefined, live: false }
    const history = await fetchEtfRescue(market, symbol).catch(() => undefined)
    return { points: etfRescueToAuxPoints(history, key), live: false }
  }
  if (key !== HK_CONNECT_HOLDING_KEY && key !== CN_ACTIVE_BUY_KEY) return { points: undefined, live: false }
  if (key === CN_ACTIVE_BUY_KEY) {
    const history = await fetchActiveBuy?.(market, symbol).catch(() => undefined)
    return { points: activeBuyToAuxPoints(history), live: history?.points.some(point => point.phase === 'live') ?? false }
  }
  const history = await fetchHoldings(market, symbol).catch(() => undefined)
  return { points: southboundHoldingsToAuxPoints(history), live: false }
}

export async function loadAuxSeries(
  key: AuxSeriesKey,
  market: MarketId,
  symbol: string,
  fetchHoldings: HoldingsFetcher,
  fetchActiveBuy?: ActiveBuyFetcher,
  fetchEtfRescue?: EtfRescueFetcher,
  fetchFloatChip?: FloatChipFetcher,
): Promise<readonly AuxPoint[] | undefined> {
  return (await loadAuxSeriesSnapshot(key, market, symbol, fetchHoldings, fetchActiveBuy, fetchEtfRescue, fetchFloatChip)).points
}

export const FLOAT_CHIP_RETRY_POLL_INTERVAL_MS = 30_000
export const FLOAT_CHIP_LIVE_POLL_INTERVAL_MS = 5 * 60 * 1000

/** 本指标盘中会话窗口（与数据层 live 窗口完全一致）：工作日上海 09:15–15:30。 */
export function isFloatChipSessionWindow(nowMs: number): boolean {
  const sh = new Date(nowMs + 8 * 3_600_000)
  const dow = sh.getUTCDay()
  const m = sh.getUTCHours() * 60 + sh.getUTCMinutes()
  return dow >= 1 && dow <= 5 && m >= 9 * 60 + 15 && m <= 15 * 60 + 30
}

/** 本指标宽轮询窗口：工作日上海 09:00–15:35（盘前挂住定时器保证进入 09:15 后自动复取，收盘后停）。 */
export function isFloatChipWideWindow(nowMs: number): boolean {
  const sh = new Date(nowMs + 8 * 3_600_000)
  const dow = sh.getUTCDay()
  const m = sh.getUTCHours() * 60 + sh.getUTCMinutes()
  return dow >= 1 && dow <= 5 && m >= 9 * 60 && m <= 15 * 60 + 35
}

/** 轮询间隔优先级：取数失败重试 30s > 本指标宽交易窗口内 5min（时间窗驱动）> 原主动买盘 5min > null。 */
export function nextFloatChipAwarePollIntervalMs(input: {
  market: MarketId | undefined
  keys: readonly AuxSeriesKey[]
  floatChipRetrying: boolean
  floatChipLive: boolean
  nowMs: number
}): number | null {
  if (input.market === 'cn' && input.keys.some(isFloatChipAuxKey) && input.floatChipRetrying) return FLOAT_CHIP_RETRY_POLL_INTERVAL_MS
  if (input.market === 'cn' && input.keys.some(isFloatChipAuxKey) && isFloatChipWideWindow(input.nowMs)) return FLOAT_CHIP_LIVE_POLL_INTERVAL_MS
  return input.market === 'cn' && input.keys.includes(CN_ACTIVE_BUY_KEY) ? 300_000 : null
}

/** 轮询 tick 是否实际执行：重试不受交易窗限制；本指标在 09:15–15:30 会话窗内复取；主动买盘保持原窗。 */
export function shouldRefreshFloatChipOnPoll(input: {
  market: MarketId | undefined
  keys: readonly AuxSeriesKey[]
  floatChipRetrying: boolean
  floatChipLive: boolean
  covered: boolean
  nowMs: number
}): boolean {
  if (!input.covered) return false
  if (input.market === 'cn' && input.keys.some(isFloatChipAuxKey) && input.floatChipRetrying) return true
  if (input.market === 'cn' && input.keys.some(isFloatChipAuxKey)) return isFloatChipSessionWindow(input.nowMs)
  return input.market === 'cn' && input.keys.includes(CN_ACTIVE_BUY_KEY) && isCnPollingWindow(input.nowMs)
}

/**
 * 当前需要预取的外部序列键（去重、保持首现序）：只统计在当前市场可用的
 * definition（决策 5 白名单）所声明的键。无声明 = 无需取数。
 */
export function requiredAuxKeys(
  instances: readonly IndicatorInstance[],
  market: MarketId | undefined,
  getDefinition: (id: string) => IndicatorDefinition | undefined,
): AuxSeriesKey[] {
  const keys: AuxSeriesKey[] = []
  for (const instance of instances) {
    const definition = getDefinition(instance.id)
    if (definition === undefined || !isDefinitionAvailableOn(definition, market)) continue
    for (const key of definition.aux ?? []) {
      if (!keys.includes(key)) keys.push(key)
    }
  }
  return keys
}

/**
 * 该 definition 的外部序列是否已就绪：未声明 aux → 恒真（走 compute）；声明了 →
 * 每个键都要有**非空**序列。空数组按未取到处理（决策 3：整体隐藏副图，不是画空线）。
 */
export function auxSeriesReady(definition: Pick<IndicatorDefinition, 'aux'>, series: AuxSeriesMap): boolean {
  const keys = definition.aux ?? []
  if (keys.length === 0) return true
  return keys.every(key => (series[key]?.length ?? 0) > 0)
}

/**
 * 未就绪时的**空态文案**归属：由声明键（数据域身份）决定，不由 definition.id 决定——
 * 同一个键上的多个 definition（含用户自定义指标）说同一件事，按 id 分派就得每加一个
 * 定义补一条文案，而且自定义定义根本不在名册里。多键定义取首个声明键（当前无此形态），
 * 未登记的键回落通用文案（见 dispatch 的占位组）。
 */
export function auxEmptyNoticeKey(key: AuxSeriesKey): MarketLocaleKey {
  if (key === HK_CONNECT_HOLDING_KEY) return 'indicator.auxEmpty.hkConnectHolding'
  if (key === CN_ACTIVE_BUY_KEY) return 'indicator.auxEmpty.cnActiveBuy'
  // 同一块副图的两条键各说各话：深度缺 = 这个标的没映射到宽基指数（或份额未采集），
  // 广度缺 = 六指数篮子整体取不到——两句话的排查方向不同，不能共用一条。
  if (key === CN_ETF_RESCUE_DEPTH_KEY) return 'indicator.auxEmpty.cnEtfRescueDepth'
  if (key === CN_ETF_RESCUE_BREADTH_KEY) return 'indicator.auxEmpty.cnEtfRescueBreadth'
  if (isFloatChipAuxKey(key)) return 'indicator.auxEmpty.cnFloatChipLoading'
  return 'indicator.auxEmpty.generic'
}

/**
 * 该 definition 的逐根序列是否齐备（barAux 通道）：声明非空，且每个声明键的数组长度
 * 都严格等于 bars 根数。与 auxSeriesReady 的语义差异是有意的——aux「取不到就整体隐藏
 * 实例」，barAux「取不到就回落 compute，实例照常渲染」：档位色缺失只该退化成没有档位
 * 色的柱，没有理由把整个副图藏掉。长度不符一律按未就绪处理（不截断、不补齐）：逐根
 * 通道按下标对齐，错位着色比不着色更坏。
 */
export function barAuxSeriesReady(
  definition: Pick<IndicatorDefinition, 'barAux'>,
  series: AuxBarSeriesMap,
  barCount: number,
): boolean {
  const keys = definition.barAux ?? []
  if (keys.length === 0 || barCount === 0) return false
  return keys.every(key => series[key]?.length === barCount)
}

/** 在途取数句柄：只有自己的请求键仍是当前键时 isCurrent() 为真。 */
export interface AuxRequestHandle {
  readonly key: string
  isCurrent(): boolean
}

/**
 * 每次 start 都生成新代际，换标的后再切回同一键也不能复活旧应答。
 */
export function createAuxRequestGuard(): { start: (key: string) => AuxRequestHandle } {
  let generation = 0
  return {
    start(key) {
      const requestGeneration = ++generation
      return { key, isCurrent: () => generation === requestGeneration }
    },
  }
}
