import { useEffect, useRef, useState } from 'react'
import type { AuxPoint, AuxSeriesKey, AuxSeriesMap } from '@dshtrading/indicators'
import {
  createAuxRequestGuard,
  createEtfRescueMemo,
  createHolderFloatMemo,
  isHolderFloatAuxKey,
  loadAuxSeriesSnapshot,
  nextHolderAwarePollIntervalMs,
  shouldRefreshHolderAwareOnPoll,
} from './aux-series.ts'
import type { ActiveBuyFetcher, AuxSeriesSnapshot, EtfRescueFetcher, HolderFloatFetcher, HoldingsFetcher } from './aux-series.ts'
import type { MarketLocaleKey } from './contract.ts'
import type { MarketId } from './types.ts'
import { usePoll } from './usePoll.ts'

export interface AuxSeriesState {
  readonly request: string
  readonly keys: readonly AuxSeriesKey[]
  readonly series: AuxSeriesMap
  readonly liveKeys: readonly AuxSeriesKey[]
  /** 每条键专属的空态文案（如 holder 键区分不适用/无披露历史/取数失败）。 */
  readonly emptyNoticeKeys?: Readonly<Record<string, MarketLocaleKey>>
  /** 当前需要自动重试的键（holder 键取数失败时非空：30s 自动重拉，转 ready/unavailable 后清空）。 */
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
      // holder 键没有数据时清除旧曲线：副图出空态占位，而不是残留上一条线。
      if (isHolderFloatAuxKey(key)) {
        delete series[key]
        continue
      }
      // 存量键（港股通/主动买盘/ETF 托底）保持原逻辑：失败/空响应不清空已画曲线。
      if (previous.request === request && previous.liveKeys.includes(key)) liveKeys.push(key)
      continue
    }
    series[key] = snapshot.points
    if (snapshot.live) liveKeys.push(key)
  }
  return { request, keys, series, liveKeys, emptyNoticeKeys, retryableKeys }
}

const EMPTY: AuxSeriesState = { request: '', keys: [], series: {}, liveKeys: [], emptyNoticeKeys: {}, retryableKeys: [] }

export function useAuxSeries(
  market: MarketId | undefined,
  symbol: string | undefined,
  keys: readonly AuxSeriesKey[],
  fetchHoldings: HoldingsFetcher,
  fetchActiveBuy: ActiveBuyFetcher,
  fetchEtfRescue?: EtfRescueFetcher,
  fetchHolder?: HolderFloatFetcher,
): AuxSeriesState {
  const request = market !== undefined && symbol !== undefined ? `${market}:${symbol}` : ''
  const signature = JSON.stringify(keys)
  const current = useRef('')
  current.current = `${request}:${signature}`
  const guard = useRef(createAuxRequestGuard())
  const inFlight = useRef<object | null>(null)
  const [state, setState] = useState<AuxSeriesState>(EMPTY)
  const holderRetrying = state.retryableKeys?.some(key => keys.includes(key)) ?? false

  const refresh = async (initial: boolean): Promise<void> => {
    if (request === '' || market === undefined || symbol === undefined || keys.length === 0 || inFlight.current !== null) return
    const covered = state.request === request && keys.every(key => state.keys.includes(key))
    if (initial && covered) return
    if (!initial && !shouldRefreshHolderAwareOnPoll({ market, keys, holderRetrying, covered, nowMs: Date.now() })) return
    const handle = guard.current.start(request)
    const batch = {}
    const identity = current.current
    inFlight.current = batch
    // 「ETF 托底」两条键 / 「流通市值筹码集中度」四条键读同一个端点：每次刷新建一份请求级
    // memo，于是同批多条键只发一次 GET；下一批（换标的/换指标/重新可见）自然是新 memo，
    // 旧应答仍由下面的 handle/identity 守卫丢弃——去重不承担跨请求复用。
    const etfRescue = createEtfRescueMemo(fetchEtfRescue)
    const holderFloat = createHolderFloatMemo(fetchHolder)
    try {
      const entries = await Promise.all(keys.map(async key => [key, await loadAuxSeriesSnapshot(key, market, symbol, fetchHoldings, fetchActiveBuy, etfRescue, holderFloat)] as const))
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

  const pollInterval = nextHolderAwarePollIntervalMs({ market, keys, holderRetrying, nowMs: Date.now() })
  usePoll(() => refresh(false), pollInterval, [request, signature, pollInterval])

  return state.request === request && request !== '' ? state : EMPTY
}
