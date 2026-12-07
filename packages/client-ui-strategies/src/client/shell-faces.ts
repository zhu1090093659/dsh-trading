/** Minimal shell selection face and resilient localStorage JSON helpers. */

export interface SelectionState {
  instrument: { market: string; symbol: string; name?: string } | null
}

export function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw === null ? fallback : (JSON.parse(raw) as T)
  } catch {
    return fallback
  }
}

export function writeJson(key: string, value: unknown): void {
  try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* unavailable */ }
}
