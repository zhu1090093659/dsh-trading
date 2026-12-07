import { readFile } from 'node:fs/promises'
import { writeJsonAtomic } from '@dshtrading/dsh-home'

export const FX_BASES = ['USD', 'CNY', 'HKD'] as const
export type FxBase = (typeof FX_BASES)[number]

const FRANKFURTER_LATEST = 'https://api.frankfurter.dev/v1/latest'
const LOG_TAG = '[dsh-trading/holdings/fx]'

export class FxInvalidBaseError extends Error {
  readonly code = 'TRADING_FX_INVALID_BASE'
  constructor(base: string) {
    super(`unsupported fx base ${JSON.stringify(base)}（支持 ${FX_BASES.join('/')}）`)
    this.name = 'FxInvalidBaseError'
  }
}

export interface FxQuote { readonly base: FxBase; readonly rates: Record<string, number>; readonly asOf: number; readonly stale: boolean }
export interface FxService { getRates(base: string): Promise<FxQuote> }
export type FxFetchLike = (url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>
export interface FxServiceOptions { cacheFilePath?: string; ttlMs?: number; timeoutMs?: number; fetchImpl?: FxFetchLike; now?: () => number }

interface FxCacheEntry { rates: Record<string, number>; asOf: number }
interface FxCacheFile { version: 1; entries: Partial<Record<FxBase, FxCacheEntry>> }

export function createFxService(options: FxServiceOptions = {}): FxService {
  const ttlMs = options.ttlMs ?? 3_600_000
  const timeoutMs = options.timeoutMs ?? 5000
  const fetchImpl: FxFetchLike = options.fetchImpl ?? ((url, init) => fetch(url, { signal: init.signal }))
  const now = options.now ?? (() => Date.now())
  const memory = new Map<FxBase, FxCacheEntry>()
  const inflight = new Map<FxBase, Promise<FxCacheEntry>>()

  async function fetchFresh(base: FxBase): Promise<FxCacheEntry> {
    const res = await fetchImpl(`${FRANKFURTER_LATEST}?base=${base}&symbols=${FX_BASES.join(',')}`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) throw new Error(`frankfurter responded HTTP ${res.status}`)
    const raw = ((await res.json()) as { rates?: Record<string, unknown> } | null)?.rates ?? {}
    const out: Record<string, number> = { [base]: 1 }
    for (const c of FX_BASES) {
      if (c !== base && typeof raw[c] === 'number' && Number.isFinite(raw[c]) && (raw[c] as number) > 0) out[c] = 1 / (raw[c] as number)
    }
    if (out.USD !== undefined) out.USDT = out.USD
    return { rates: out, asOf: now() }
  }

  async function readCacheFile(): Promise<Partial<Record<FxBase, FxCacheEntry>> | undefined> {
    if (options.cacheFilePath === undefined) return undefined
    try {
      const parsed = JSON.parse(await readFile(options.cacheFilePath, 'utf8')) as Partial<FxCacheFile> | null
      return parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : undefined
    } catch { return undefined }
  }

  async function writeFileCache(base: FxBase, entry: FxCacheEntry): Promise<void> {
    if (options.cacheFilePath === undefined) return
    try {
      const entries = { ...(await readCacheFile()), [base]: entry }
      await writeJsonAtomic(options.cacheFilePath, { version: 1, entries } satisfies FxCacheFile, `${LOG_TAG} failed to atomic flush to`)
    } catch { /* non-fatal */ }
  }

  const quoteOf = (base: FxBase, e: FxCacheEntry, stale: boolean): FxQuote => ({ base, rates: { ...e.rates }, asOf: e.asOf, stale })

  return {
    async getRates(baseInput: string): Promise<FxQuote> {
      const normalized = baseInput.trim().toUpperCase()
      if (!(FX_BASES as readonly string[]).includes(normalized)) throw new FxInvalidBaseError(baseInput)
      const base = normalized as FxBase
      const mem = memory.get(base)
      if (mem && now() - mem.asOf < ttlMs) return quoteOf(base, mem, false)
      try {
        let job = inflight.get(base)
        if (job === undefined) {
          job = (async () => { const fresh = await fetchFresh(base); memory.set(base, fresh); await writeFileCache(base, fresh); return fresh })()
          inflight.set(base, job)
          try { await job } finally { inflight.delete(base) }
        }
        return quoteOf(base, await job, false)
      } catch {
        if (mem) return quoteOf(base, mem, true)
        const entry = (await readCacheFile())?.[base]
        if (entry && typeof entry.asOf === 'number' && entry.rates && typeof entry.rates === 'object') {
          const cached = { rates: { ...entry.rates }, asOf: entry.asOf }
          memory.set(base, cached)
          return quoteOf(base, cached, true)
        }
        return { base, rates: { [base]: 1, ...(base === 'USD' ? { USDT: 1 } : {}) }, asOf: 0, stale: true }
      }
    },
  }
}
