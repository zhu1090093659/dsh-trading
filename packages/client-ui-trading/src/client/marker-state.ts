/**
 * Chart marker visibility state store: manages knowledge event pins toggle
 * (strategy signal bindings moved to host-SSOT chart-signal-state.ts).
 *
 * @module marker-state
 */
import { createObservable, readJson, writeJson } from './store.ts'
import type { WritableObservable } from './store.ts'

const MARKER_KEY = 'dshtrading.markers.v1'

export interface ChartKnowledgeMarker {
  readonly time: number
  readonly title: string
  readonly cardId: string
  readonly credibility: 'high' | 'medium' | 'low'
}

export interface MarkerState {
  showKnowledgeEvents: boolean
}

interface PersistedMarkerState {
  showKnowledgeEvents: boolean
}

function initialState(): MarkerState {
  const persisted = readJson<PersistedMarkerState | null>(MARKER_KEY, null)
  return {
    showKnowledgeEvents: persisted?.showKnowledgeEvents ?? false,
  }
}

export interface MarkerStateStore extends WritableObservable<MarkerState> {
  toggleKnowledgeEvents(): void
}

export function createMarkerStateStore(): MarkerStateStore {
  const store = createObservable<MarkerState>(initialState())

  const persist = (): void => {
    const s = store.getSnapshot()
    writeJson(MARKER_KEY, {
      showKnowledgeEvents: s.showKnowledgeEvents,
    })
  }

  return {
    ...store,
    toggleKnowledgeEvents() {
      store.update(s => ({ ...s, showKnowledgeEvents: !s.showKnowledgeEvents }))
      persist()
    },
  }
}
