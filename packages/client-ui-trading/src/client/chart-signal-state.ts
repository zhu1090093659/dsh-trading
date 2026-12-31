/**
 * Client-side mirror store for host-SSOT chart strategy signal bindings.
 * localStorage serves only as a boot cache mirror; host /chart/signals is authoritative.
 */
import {
  EMPTY_CHART_SIGNAL_CONFIG,
  sanitizeChartSignalBinding,
  sanitizeChartSignalConfig,
  signalScopeKey,
  withGlobalChartSignal,
  withSymbolChartSignal,
  type ChartSignalBinding,
  type ChartSignalConfig,
} from '@dshtrading/strategies'
import { createObservable, readJson, writeJson, type WritableObservable } from './store.ts'

const CHART_SIGNAL_KEY = 'dshtrading.chartSignals.v1'

export interface ChartSignalState {
  config: ChartSignalConfig
}

function areBindingsEqual(a: ChartSignalBinding, b: ChartSignalBinding): boolean {
  if (a.enabled !== b.enabled || a.strategyId !== b.strategyId) return false
  const aKeys = Object.keys(a.params)
  const bKeys = Object.keys(b.params)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (!Object.hasOwn(b.params, key) || a.params[key] !== b.params[key]) return false
  }
  return true
}

export function areChartSignalConfigsEqual(a: ChartSignalConfig, b: ChartSignalConfig): boolean {
  if (!areBindingsEqual(a.global, b.global)) return false
  const aSymbols = a.symbolBindings
  const bSymbols = b.symbolBindings
  const aKeys = aSymbols !== undefined ? Object.keys(aSymbols) : []
  const bKeys = bSymbols !== undefined ? Object.keys(bSymbols) : []
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    const ab = aSymbols?.[key]
    const bb = bSymbols?.[key]
    if (ab === undefined || bb === undefined || !areBindingsEqual(ab, bb)) return false
  }
  return true
}

function initialState(): ChartSignalState {
  const persisted = readJson<unknown>(CHART_SIGNAL_KEY, null)
  return { config: sanitizeChartSignalConfig(persisted) }
}

export interface ChartSignalStateStore extends WritableObservable<ChartSignalState> {
  applyHost(config: ChartSignalConfig): void
  setGlobal(binding: ChartSignalBinding): void
  setSymbol(market: string, symbol: string, binding: ChartSignalBinding): void
  clearSymbol(market: string, symbol: string): void
  clearAll(): void
}

export function createChartSignalStateStore(): ChartSignalStateStore {
  const store = createObservable<ChartSignalState>(initialState())

  const commit = (nextRaw: ChartSignalConfig): void => {
    const next = sanitizeChartSignalConfig(nextRaw)
    if (areChartSignalConfigsEqual(store.getSnapshot().config, next)) return
    store.set({ config: next })
    writeJson(CHART_SIGNAL_KEY, next)
  }

  return {
    ...store,
    applyHost(config) {
      commit(config)
    },
    setGlobal(binding) {
      const clean = sanitizeChartSignalBinding(binding)
      if (clean === undefined) return
      commit(withGlobalChartSignal(store.getSnapshot().config, clean))
    },
    setSymbol(market, symbol, binding) {
      const clean = sanitizeChartSignalBinding(binding)
      if (clean === undefined) return
      commit(withSymbolChartSignal(store.getSnapshot().config, signalScopeKey(market, symbol), clean))
    },
    clearSymbol(market, symbol) {
      commit(withSymbolChartSignal(store.getSnapshot().config, signalScopeKey(market, symbol), undefined))
    },
    clearAll() {
      commit(EMPTY_CHART_SIGNAL_CONFIG)
    },
  }
}
