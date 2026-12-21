import { useEffect, useRef, useState } from 'react'
import type { AuxPoint, AuxSeriesKey, AuxSeriesMap } from '@dshtrading/indicators'
import {
  createAuxRequestGuard,
  createEtfRescueMemo,
  createFloatChipMemo,
  isFloatChipAuxKey,
  isFloatChipSessionWindow,
  loadAuxSeriesSnapshot,
  nextFloatChipAwarePollIntervalMs,
  shouldRefreshFloatChipOnPoll,
} from './aux-series.ts'
import type { ActiveBuyFetcher, AuxSeriesSnapshot, EtfRescueFetcher, FloatChipFetcher, HoldingsFetcher } from './aux-series.ts'
import type { MarketLocaleKey } from './contract.ts'
import type { MarketId } from './types.ts'
import { usePoll } from './usePoll.ts'

export interface AuxSeriesState {
  readonly request: string
  readonly keys: readonly AuxSeriesKey[]
  readonly series: AuxSeriesMap
  readonly liveKeys: readonly AuxSeriesKey[]
  readonly emptyNoticeKeys?: Readonly<Record<string, MarketLocaleKey>>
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
  const retryableKeys: AuxSeriesKey[] = []
  for (const [key, snapshot] of entries) {
    if (snapshot.emptyNoticeKey !== undefined) emptyNoticeKeys[key] = snapshot.emptyNoticeKey
    if (snapshot.retryable === true) retryableKeys.push(key)
    if (snapshot.points === undefined || snapshot.points.length === 0) {
      if (isFloatChipAuxKey(key)) {
        delete series[key]
        continue
      }
      if (previous.request === request && previous.liveKeys.includes(key)) liveKeys.push(key)
      continue
    }
    series[key] = snapshot.points
    if (snapshot.live) liveKeys.push(key)
  }
  return { request, keys, series, liveKeys, emptyNoticeKeys, retryableKeys }
}

const EMPTY: AuxSeriesState = { request: '', keys: [], series: {}, liveKeys: [], emptyNoticeKeys: {}, retryableKeys: [] }

/** 本地派生收敛后的本指标 live 键：必须当前处于 09:15–15:30 盘中窗口且末点日期就是今天上海交易日。 */
export function convergeFloatChipLiveKeys(state: AuxSeriesState, nowMs: number): readonly AuxSeriesKey[] {
  const todayStartMs = Date.parse(new Date(nowMs + 8 * 3_600_000).toISOString().slice(0, 10) + 'T00:00:00Z')
  const inSession = isFloatChipSessionWindow(nowMs)
  return state.liveKeys.filter(key => {
    if (!isFloatChipAuxKey(key)) return true
    if (!inSession) return false
    const s = state.series[key]
    const last = s !== undefined && s.length > 0 ? s[s.length - 1] : undefined
    return last !== undefined && last.date === todayStartMs
  })
}

export function useAuxSeries(
  market: MarketId | undefined,
  symbol: string | undefined,
  keys: readonly AuxSeriesKey[],
  fetchHoldings: HoldingsFetcher,
  fetchActiveBuy: ActiveBuyFetcher,
  fetchEtfRescue?: EtfRescueFetcher,
  fetchFloatChip?: FloatChipFetcher,
): AuxSeriesState {
  const request = market !== undefined && symbol !== undefined ? market + ':' + symbol : ''
  const signature = JSON.stringify(keys)
  const hasFloatChip = keys.some(isFloatChipAuxKey)
  const current = useRef('')
  current.current = request + ':' + signature
  const guard = useRef(createAuxRequestGuard())
  const inFlight = useRef<object | null>(null)
  const [state, setState] = useState<AuxSeriesState>(EMPTY)
  // 挂本指标键时每 60s 本地刷新一次时钟用于收敛徽标（不发任何网络请求）；不挂本指标键不建定时器。
  const [clockNowMs, setClockNowMs] = useState(() => Date.now())
  useEffect(() => {
    if (!hasFloatChip) return
    const updateClock = (): void => setClockNowMs(Date.now())
    updateClock()
    const timer = setInterval(updateClock, 60_000)
    // 切回可见标签页时立即按当前时间收敛徽标，不必等下一次 60s 时钟 tick
    document.addEventListener('visibilitychange', updateClock)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', updateClock)
    }
  }, [hasFloatChip])

  const floatChipRetrying = state.retryableKeys?.some(key => keys.includes(key)) ?? false
  const effectiveLiveKeys = hasFloatChip ? convergeFloatChipLiveKeys(state, clockNowMs) : state.liveKeys
  const floatChipLive = effectiveLiveKeys.some(key => isFloatChipAuxKey(key))

  const refresh = async (initial: boolean): Promise<void> => {
    if (request === '' || market === undefined || symbol === undefined || keys.length === 0 || inFlight.current !== null) return
    const covered = state.request === request && keys.every(key => state.keys.includes(key))
    if (initial && covered) return
    if (!initial && !shouldRefreshFloatChipOnPoll({ market, keys, floatChipRetrying, floatChipLive, covered, nowMs: Date.now() })) return
    const handle = guard.current.start(request)
    const batch = {}
    const identity = current.current
    inFlight.current = batch
    const etfRescue = createEtfRescueMemo(fetchEtfRescue)
    const floatChip = createFloatChipMemo(fetchFloatChip)
    try {
      const entries = await Promise.all(keys.map(async key => [key, await loadAuxSeriesSnapshot(key, market, symbol, fetchHoldings, fetchActiveBuy, etfRescue, floatChip)] as const))
      if (!handle.isCurrent() || current.current !== identity) return
      setState(previous => mergeAuxSeriesState(previous, request, keys, entries))
    } finally {
      if (inFlight.current === batch) inFlight.current = null
    }
  }

  useEffect(() => {
    guard.current.start(request)
    inFlight.current = null
    void refresh(true)
    return () => { guard.current.start(''); inFlight.current = null }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request, signature])

  const pollInterval = nextFloatChipAwarePollIntervalMs({ market, keys, floatChipRetrying, floatChipLive, nowMs: clockNowMs })
  usePoll(() => refresh(false), pollInterval, [request, signature, pollInterval])

  return state.request === request && request !== '' ? { ...state, liveKeys: effectiveLiveKeys } : EMPTY
}
