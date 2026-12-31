/**
 * Strategy roster loader for client-ui-trading: composes built-in paradigms
 * with host custom strategies and tombstones via applyStrategyManagement.
 */
import {
  applyStrategyManagement,
  strategyParadigms,
  validateCustomStrategy,
  type CustomStrategyRecord,
  type StrategyDefinition,
} from '@dshtrading/strategies'
import { createObservable, type Observable } from './store.ts'
import { loadCustomStrategies, loadStrategyTombstones } from './api.ts'

export interface StrategyRosterSnapshot {
  readonly strategies: readonly StrategyDefinition[]
  readonly records: readonly CustomStrategyRecord[]
  readonly tombstones: readonly string[]
  readonly loaded: boolean
  readonly error: string | null
}

export interface StrategyRosterLoader extends Observable<StrategyRosterSnapshot> {
  load(): Promise<void>
  reload(): Promise<void>
  bridgeReady(): Promise<void>
}

export interface StrategyRosterLoaderDeps {
  fetchCustom?: () => Promise<CustomStrategyRecord[]>
  fetchTombstones?: () => Promise<string[]>
  validate?: (raw: CustomStrategyRecord) => Promise<{ ok: true; definition: StrategyDefinition; record: CustomStrategyRecord } | { ok: false; reason: string }>
}

const initialSnapshot = (): StrategyRosterSnapshot => ({
  strategies: strategyParadigms,
  records: [],
  tombstones: [],
  loaded: false,
  error: null,
})

export function createStrategyRosterLoader(deps: StrategyRosterLoaderDeps = {}): StrategyRosterLoader {
  const fetchCustom = deps.fetchCustom ?? loadCustomStrategies
  const fetchTombstones = deps.fetchTombstones ?? loadStrategyTombstones
  const validate = deps.validate ?? (raw => validateCustomStrategy(raw))
  const store = createObservable<StrategyRosterSnapshot>(initialSnapshot())
  let generation = 0

  const runLoad = async (): Promise<void> => {
    const gen = ++generation
    try {
      const [rawRecords, deleted] = await Promise.all([fetchCustom(), fetchTombstones()])
      const customDefs: StrategyDefinition[] = []
      const validRecords: CustomStrategyRecord[] = []
      for (const raw of rawRecords) {
        const result = await validate(raw)
        if (result.ok) {
          customDefs.push(result.definition)
          validRecords.push(result.record)
        }
      }
      if (gen !== generation) return
      store.set({
        strategies: applyStrategyManagement(strategyParadigms, customDefs, deleted),
        records: validRecords,
        tombstones: deleted,
        loaded: true,
        error: null,
      })
    } catch (err) {
      if (gen !== generation) return
      const message = err instanceof Error ? err.message : String(err)
      const prev = store.getSnapshot()
      store.set({
        ...prev,
        loaded: true,
        error: message,
      })
    }
  }

  return {
    getSnapshot: store.getSnapshot,
    subscribe: store.subscribe,
    load: runLoad,
    reload: runLoad,
    bridgeReady: runLoad,
  }
}

export const strategyRoster: StrategyRosterLoader = createStrategyRosterLoader()
