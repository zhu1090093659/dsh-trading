/**
 * Host-SSOT synchronization for chart strategy signal bindings (mirrors host-chart-sync.ts).
 *
 * - Boot: GET /chart/signals -> applyHost(config).
 * - Writes: serialized host-first queue (PUT/DELETE /chart/signals -> applyHost(res.config)).
 * - SSE: 'chart' invalidation signal -> refetch host and overwrite local mirror.
 */
import type { ChartSignalBinding } from '@dshtrading/strategies'
import type { ChartSignalStateStore } from './chart-signal-state.ts'
import {
  deleteChartSignal,
  fetchChartSignals,
  putChartSignal,
  subscribeTradingEvents,
} from './api.ts'

export interface HostChartSignalSyncOptions {
  chartSignals: ChartSignalStateStore
}

export function wireHostChartSignalSync(options: HostChartSignalSyncOptions): () => void {
  const { chartSignals } = options

  const syncFromHost = async (): Promise<void> => {
    try {
      const config = await fetchChartSignals()
      chartSignals.applyHost(config)
    } catch {
      /* Bridge unavailable; retain local mirror */
    }
  }

  void syncFromHost()

  let pending: Promise<void> = Promise.resolve()
  const enqueue = (task: () => Promise<void>): void => {
    pending = pending.then(task, task)
  }

  chartSignals.setGlobal = (binding: ChartSignalBinding): void => {
    enqueue(async () => {
      const res = await putChartSignal({
        enabled: binding.enabled,
        strategyId: binding.strategyId,
        params: binding.params,
      })
      if (res !== null && res.ok) chartSignals.applyHost(res.config)
      else console.warn('[dsh-trading] chart signal global update failed on host:', res?.message ?? 'unavailable')
    })
  }

  chartSignals.setSymbol = (market: string, symbol: string, binding: ChartSignalBinding): void => {
    enqueue(async () => {
      const res = await putChartSignal({
        market,
        symbol,
        enabled: binding.enabled,
        strategyId: binding.strategyId,
        params: binding.params,
      })
      if (res !== null && res.ok) chartSignals.applyHost(res.config)
      else console.warn('[dsh-trading] chart signal symbol update failed on host:', res?.message ?? 'unavailable')
    })
  }

  chartSignals.clearSymbol = (market: string, symbol: string): void => {
    enqueue(async () => {
      const res = await putChartSignal({ market, symbol, clearSymbol: true })
      if (res !== null && res.ok) chartSignals.applyHost(res.config)
      else console.warn('[dsh-trading] chart signal clear symbol failed on host:', res?.message ?? 'unavailable')
    })
  }

  chartSignals.clearAll = (): void => {
    enqueue(async () => {
      const res = await deleteChartSignal()
      if (res !== null && res.ok) chartSignals.applyHost(res.config)
      else console.warn('[dsh-trading] chart signal clear all failed on host')
    })
  }

  return subscribeTradingEvents({
    chart: () => { void syncFromHost() },
  })
}
