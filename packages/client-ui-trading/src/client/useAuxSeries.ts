import { useEffect, useRef, useState } from 'react'
import type { AuxPoint, AuxSeriesKey, AuxSeriesMap } from '@dshtrading/indicators'
import {
  createAuxRequestGuard,
  createChipConcentrationMemo,
  createEtfRescueMemo,
  isChipConcentrationKey,
  loadAuxSeriesSnapshot,
  nextAuxPollIntervalMs,
  shouldRefreshAuxOnPoll,
} from './aux-series.ts'
import type { ActiveBuyFetcher, AuxSeriesSnapshot, ChipConcentrationFetcher, EtfRescueFetcher, HoldingsFetcher } from './aux-series.ts'
import type { MarketLocaleKey } from './contract.ts'
import type { MarketId } from './types.ts'
import { usePoll } from './usePoll.ts'

export interface AuxSeriesState {
  readonly request: string
  readonly keys: readonly AuxSeriesKey[]
  readonly series: AuxSeriesMap
  readonly liveKeys: readonly AuxSeriesKey[]
  /** 按外部序列键给出的动态空态文案覆盖（缺省回落 auxEmptyNoticeKey）。 */
  readonly emptyNoticeKeys?: Readonly<Record<string, MarketLocaleKey>>
  /** 当前仍处于回填状态的外部序列键。 */
  readonly backfillingKeys?: readonly AuxSeriesKey[]
  /** 已出前缀但右端尾数据仍在补齐的外部序列键（继续 30s 慢轮询）。 */
  readonly pendingTailKeys?: readonly AuxSeriesKey[]
  /** 取数失败待自动重试的外部序列键（继续 30s 慢轮询）。 */
  readonly retryableKeys?: readonly AuxSeriesKey[]
}

export function mergeAuxSeriesState(
  previous: AuxSeriesState,
  request: string,
  keys: readonly AuxSeriesKey[],
  entries: ReadonlyArray<readonly [AuxSeriesKey, AuxSeriesSnapshot]>,
): AuxSeriesState {
  const series: Record<string, readonly AuxPoint[]> = previous.request === request ? { ...previous.series } : {}
  const liveKeys: AuxSeriesKey[] = []
  const emptyNoticeKeys: Record<string, MarketLocaleKey> = {}
  const backfillingKeys: AuxSeriesKey[] = []
  const pendingTailKeys: AuxSeriesKey[] = []
  const retryableKeys: AuxSeriesKey[] = []
  for (const [key, snapshot] of entries) {
    if (snapshot.emptyNoticeKey !== undefined) emptyNoticeKeys[key] = snapshot.emptyNoticeKey
    if (snapshot.backfilling === true) backfillingKeys.push(key)
    if (snapshot.pendingTail === true) pendingTailKeys.push(key)
    if (snapshot.retryable === true) retryableKeys.push(key)
    const isEmpty = snapshot.points === undefined || snapshot.points.length === 0
    // 筹码键在回填、取数失败或空点时一律清掉同请求残留序列与 live 徽标，让调度出对应文案占位组；
    // 非筹码存量键仅在 backfilling 时清序列，普通空响应保持原保留最近真实值与 live 徽标语义。
    if (snapshot.backfilling === true || (isChipConcentrationKey(key) && isEmpty)) {
      delete series[key]
      continue
    }
    if (isEmpty) {
      if (previous.request === request && previous.liveKeys.includes(key)) liveKeys.push(key)
      continue
    }
    series[key] = snapshot.points
    if (snapshot.live) liveKeys.push(key)
  }
  return { request, keys, series, liveKeys, emptyNoticeKeys, backfillingKeys, pendingTailKeys, retryableKeys }
}

const EMPTY: AuxSeriesState = { request: '', keys: [], series: {}, liveKeys: [], emptyNoticeKeys: {}, backfillingKeys: [], pendingTailKeys: [], retryableKeys: [] }

export function useAuxSeries(
  market: MarketId | undefined,
  symbol: string | undefined,
  keys: readonly AuxSeriesKey[],
  fetchHoldings: HoldingsFetcher,
  fetchActiveBuy: ActiveBuyFetcher,
  fetchEtfRescue?: EtfRescueFetcher,
  fetchChip?: ChipConcentrationFetcher,
): AuxSeriesState {
  const request = market !== undefined && symbol !== undefined ? `${market}:${symbol}` : ''
  const signature = JSON.stringify(keys)
  const current = useRef('')
  current.current = `${request}:${signature}`
  const guard = useRef(createAuxRequestGuard())
  const inFlight = useRef<object | null>(null)
  const backfillPollsRef = useRef(0)
  const [state, setState] = useState<AuxSeriesState>(EMPTY)

  const refresh = async (initial: boolean): Promise<void> => {
    if (request === '' || market === undefined || symbol === undefined || keys.length === 0 || inFlight.current !== null) return
    const covered = state.request === request && keys.every(key => state.keys.includes(key))
    if (initial && covered) return
    if (!initial) {
      const backfilling = (state.request === request ? state.backfillingKeys ?? [] : []).length > 0
      const currentAux = state.request === request ? state : undefined
      const pendingTail = (currentAux?.pendingTailKeys ?? []).some(key => keys.includes(key))
      const retryableError = (currentAux?.retryableKeys ?? []).some(key => keys.includes(key))
      const chipLive = (state.request === request ? state.liveKeys : []).some(key => isChipConcentrationKey(key))
      if (!shouldRefreshAuxOnPoll({ market, keys, covered, backfilling, pendingTail, retryableError, chipLive, backfillPollCount: backfillPollsRef.current, nowMs: Date.now() })) return
      if (backfilling) backfillPollsRef.current += 1
    }
    const handle = guard.current.start(request)
    const batch = {}
    const identity = current.current
    inFlight.current = batch
    // 「ETF 托底」「筹码集中度」各自的两条键分别读同一个端点：每次刷新建一份请求级 memo，
    // 于是本批同一端点的两条键只发一次 GET；下一批（换标的/换指标/重新可见）自然是新 memo，
    // 旧应答仍由下面的 handle/identity 守卫丢弃——去重不承担跨请求复用。
    const etfRescue = createEtfRescueMemo(fetchEtfRescue)
    const chip = createChipConcentrationMemo(fetchChip)
    try {
      const entries = await Promise.all(keys.map(async key => [key, await loadAuxSeriesSnapshot(key, market, symbol, fetchHoldings, fetchActiveBuy, etfRescue, chip)] as const))
      if (!handle.isCurrent() || current.current !== identity) return
      if (!entries.some(([, snapshot]) => snapshot.backfilling === true)) backfillPollsRef.current = 0
      setState(previous => mergeAuxSeriesState(previous, request, keys, entries))
    } finally {
      if (inFlight.current === batch) inFlight.current = null
    }
  }

  useEffect(() => {
    guard.current.start(request)
    inFlight.current = null
    backfillPollsRef.current = 0
    void refresh(true)
    return () => { guard.current.start(''); inFlight.current = null }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request, signature])

  const activeState = state.request === request && request !== '' ? state : EMPTY
  const chipBackfilling = (activeState.backfillingKeys ?? []).some(key => keys.includes(key))
  const chipPendingTail = (activeState.pendingTailKeys ?? []).some(key => keys.includes(key))
  const chipRetryable = (activeState.retryableKeys ?? []).some(key => keys.includes(key))
  const chipLive = activeState.liveKeys.some(key => isChipConcentrationKey(key) && keys.includes(key))
  const pollInterval = nextAuxPollIntervalMs({
    market,
    keys,
    backfilling: chipBackfilling,
    pendingTail: chipPendingTail,
    retryableError: chipRetryable,
    chipLive,
    backfillPollCount: backfillPollsRef.current,
    nowMs: Date.now(),
  })

  usePoll(() => refresh(false), pollInterval, [request, signature, pollInterval])

  return activeState
}
