/**
 * 「ETF 托底」编排：现场采集 + 本地增量缓存 + 三源对齐出点。
 */
import type { EtfRescueHistory } from '@dshtrading/api'
import { TradingServiceError } from '@dshtrading/connector-akshare'
import {
  ETF_RESCUE_BASKET_CODES, ETF_RESCUE_INDEX_BASKETS, ETF_RESCUE_START_DATE,
  addDays, computeEtfRescuePoints, etfListedSince, hasCompleteExchangeShares,
  resolveEtfRescueTarget, tradingDateMs,
} from './etf-rescue.js'
import { EtfRescueCache, runBounded, type CachedCloses, type IndexCalibrationEntry, type SzseWindowRecord } from './etf-rescue-cache.js'
import { EtfRescueSource, type EtfRescueSourceOptions } from './etf-rescue-source.js'

export const ETF_RESCUE_CALIBRATION_TTL_MS = 90 * 24 * 60 * 60 * 1000
const SHARE_CONCURRENCY = 4
const NAV_CONCURRENCY = 4
const CACHE_READ_CONCURRENCY = 16
const SZSE_WINDOW_MONTHS = 3

export interface EtfRescueServiceOptions extends EtfRescueSourceOptions {
  readonly cacheDir?: string | undefined
  readonly env?: Record<string, string | undefined> | undefined
  readonly calibrationTtlMs?: number | undefined
  readonly shareConcurrency?: number | undefined
  readonly navConcurrency?: number | undefined
}

export const shanghaiDate = (instant: Date): string => new Date(instant.getTime() + 8 * 3_600_000).toISOString().slice(0, 10)

export function lastSettledDate(now: Date): string {
  const shanghai = new Date(now.getTime() + 8 * 3_600_000)
  const date = shanghai.toISOString().slice(0, 10)
  return shanghai.getUTCHours() >= 16 ? date : addDays(date, -1)
}

export function addMonths(date: string, months: number): string {
  const base = new Date(tradingDateMs(date))
  const target = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + months, 1))
  const daysInTarget = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate()
  return new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), Math.min(base.getUTCDate(), daysInTarget))).toISOString().slice(0, 10)
}

interface SzseWindow { readonly start: string; readonly end: string; readonly dates: readonly string[] }

export function groupSzseWindows(dates: readonly string[]): SzseWindow[] {
  const windows: SzseWindow[] = []
  let current: string[] = []
  for (const date of [...dates].sort()) {
    const first = current[0]
    if (first !== undefined && date > addMonths(first, SZSE_WINDOW_MONTHS)) {
      windows.push({ start: first, end: current[current.length - 1] as string, dates: current })
      current = []
    }
    current.push(date)
  }
  if (current[0] !== undefined) windows.push({ start: current[0], end: current[current.length - 1] as string, dates: current })
  return windows
}

const windowSettled = (record: SzseWindowRecord, end: string): boolean => {
  const fetchedAt = new Date(record.fetchedAt)
  return !Number.isNaN(fetchedAt.getTime()) && shanghaiDate(fetchedAt) > end
}

interface EtfRescueLoadedData {
  readonly closes: Record<string, Record<string, number>>
  readonly navs: Record<string, Record<string, number>>
  readonly shares: Record<string, Record<string, number>>
  readonly ks: Record<string, number>
}

export class EtfRescueService {
  private readonly cache: EtfRescueCache
  private readonly source: EtfRescueSource
  private readonly now: () => Date
  private readonly calibrationTtlMs: number
  private readonly shareConcurrency: number
  private readonly navConcurrency: number
  private readonly inflightLoads = new Map<string, Promise<EtfRescueLoadedData>>()

  constructor(options: EtfRescueServiceOptions = {}) {
    this.cache = new EtfRescueCache({
      ...(options.cacheDir === undefined ? {} : { rootDir: options.cacheDir }),
      ...(options.env === undefined ? {} : { env: options.env }),
    })
    this.source = new EtfRescueSource(options)
    this.now = options.now ?? (() => new Date())
    this.calibrationTtlMs = options.calibrationTtlMs ?? ETF_RESCUE_CALIBRATION_TTL_MS
    this.shareConcurrency = options.shareConcurrency ?? SHARE_CONCURRENCY
    this.navConcurrency = options.navConcurrency ?? NAV_CONCURRENCY
  }

  get cacheDir(): string { return this.cache.root }

  async getEtfRescue(symbol: string): Promise<EtfRescueHistory> {
    const target = resolveEtfRescueTarget(symbol)
    if (target.basket === undefined) return { symbol: target.symbol, indexCode: '', depthLabel: '', points: [] }
    const settled = lastSettledDate(this.now())
    const loaded = await this.loadAllCoalesced(settled)
    return {
      symbol: target.symbol,
      indexCode: target.basket.indexCode,
      depthLabel: target.basket.depthLabel,
      points: computeEtfRescuePoints({
        targetIndexCode: target.basket.indexCode, sharesByCode: loaded.shares,
        navByCode: loaded.navs, closeByIndex: loaded.closes, kByIndex: loaded.ks,
        startDate: ETF_RESCUE_START_DATE, endDate: settled,
      }),
    }
  }

  private loadAllCoalesced(settled: string): Promise<EtfRescueLoadedData> {
    const existing = this.inflightLoads.get(settled)
    if (existing !== undefined) return existing
    const pending = this.loadAll(settled).finally(() => { this.inflightLoads.delete(settled) })
    this.inflightLoads.set(settled, pending)
    return pending
  }

  private async loadAll(settled: string): Promise<EtfRescueLoadedData> {
    const closes = await this.loadCloses(settled)
    const tradingDays = this.tradingDays(closes, settled)
    if (tradingDays.length === 0) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `etf-rescue: 七个宽基指数都没有 ${ETF_RESCUE_START_DATE} 之后的收盘，无法确定交易日序列`)
    }
    return { closes, navs: await this.loadNavs(tradingDays), shares: await this.loadShares(tradingDays), ks: await this.loadKs() }
  }

  private tradingDays(closes: Record<string, Record<string, number>>, settled: string): string[] {
    const days = new Set<string>()
    for (const basket of ETF_RESCUE_INDEX_BASKETS) {
      for (const date of Object.keys(closes[basket.indexCode] ?? {})) {
        if (date >= ETF_RESCUE_START_DATE && date <= settled) days.add(date)
      }
    }
    return [...days].sort()
  }

  private async loadCloses(settled: string): Promise<Record<string, Record<string, number>>> {
    const cachedByIndex = new Map<string, CachedCloses | undefined>()
    const fetchedFromByIndex = new Map<string, string>()
    const out: Record<string, Record<string, number>> = {}
    const today = shanghaiDate(this.now()), previousDay = addDays(settled, -1)

    for (const basket of ETF_RESCUE_INDEX_BASKETS) {
      const cached = await this.cache.readCloses(basket.indexCode)
      cachedByIndex.set(basket.indexCode, cached)
      if (cached !== undefined && cached.fetchedThrough >= settled) { out[basket.indexCode] = cached.closes; continue }
      const from = !cached?.fetchedThrough ? basket.listedSince : addDays(cached.fetchedThrough, 1)
      if (from > settled) { out[basket.indexCode] = cached?.closes ?? {}; continue }
      fetchedFromByIndex.set(basket.indexCode, from)
      const merged: Record<string, number> = { ...(cached?.closes ?? {}), ...(await this.source.fetchIndexCloses(basket.indexCode, from, settled)) }
      const nextThrough = settled === today && !((merged[settled] ?? 0) > 0)
        ? (cached !== undefined && cached.fetchedThrough > previousDay ? cached.fetchedThrough : previousDay) : settled
      await this.cache.writeCloses(basket.indexCode, { closes: merged, fetchedThrough: nextThrough })
      cachedByIndex.set(basket.indexCode, { closes: merged, fetchedThrough: nextThrough })
      out[basket.indexCode] = merged
    }

    const allDays = this.tradingDays(out, settled)
    for (const basket of ETF_RESCUE_INDEX_BASKETS) {
      const closes = out[basket.indexCode] ?? {}
      const firstMissing = allDays.find((d) => d >= basket.listedSince && !((closes[d] ?? 0) > 0))
      if (firstMissing === undefined) continue
      const fetchedFrom = fetchedFromByIndex.get(basket.indexCode)
      let merged = closes
      if (fetchedFrom === undefined || firstMissing < fetchedFrom) {
        merged = { ...closes, ...(await this.source.fetchIndexCloses(basket.indexCode, firstMissing, settled)) }
        out[basket.indexCode] = merged
      }
      const stillMissing = allDays.find((d) => d >= basket.listedSince && !((merged[d] ?? 0) > 0))
      const cappedThrough = stillMissing === undefined
        ? (settled === today && !((merged[settled] ?? 0) > 0) ? previousDay : settled) : addDays(stillMissing, -1)
      if (merged !== closes || cappedThrough !== (cachedByIndex.get(basket.indexCode)?.fetchedThrough ?? '')) {
        await this.cache.writeCloses(basket.indexCode, { closes: merged, fetchedThrough: cappedThrough })
      }
    }
    return out
  }

  private async loadNavs(tradingDays: readonly string[]): Promise<Record<string, Record<string, number>>> {
    const out: Record<string, Record<string, number>> = {}
    await runBounded(ETF_RESCUE_BASKET_CODES, this.navConcurrency, async (code) => {
      const cached = await this.cache.readNav(code)
      const expectedDays = tradingDays.filter((d) => d >= etfListedSince(code))
      const firstMissing = expectedDays.find((d) => !((cached?.dates[d] ?? 0) > 0))
      if (firstMissing === undefined) { out[code] = cached?.dates ?? {}; return }
      const fetched = await this.source.fetchFundNav(code, firstMissing)
      const merged: Record<string, number> = { ...(cached?.dates ?? {}), ...fetched }
      let fetchedThrough = cached?.fetchedThrough ?? ''
      for (const date of Object.keys(merged)) {
        if (date > fetchedThrough && (merged[date] ?? 0) > 0) fetchedThrough = date
      }
      const stillMissing = expectedDays.find((d) => !((merged[d] ?? 0) > 0))
      if (stillMissing !== undefined) {
        const cap = addDays(stillMissing, -1)
        if (fetchedThrough > cap) fetchedThrough = cap
      }
      if (cached === undefined || Object.keys(fetched).length > 0 || fetchedThrough !== cached.fetchedThrough) {
        await this.cache.writeNav(code, { dates: merged, fetchedThrough })
      }
      out[code] = merged
    })
    return out
  }

  private async loadShares(tradingDays: readonly string[]): Promise<Record<string, Record<string, number>>> {
    const sharesByCode: Record<string, Record<string, number>> = {}
    const put = (date: string, shares: Record<string, number>): void => {
      for (const [code, value] of Object.entries(shares)) (sharesByCode[code] ??= {})[date] = value
    }

    const findMissing = async (exchange: 'sse' | 'szse'): Promise<string[]> => {
      const missing: string[] = []
      await runBounded(tradingDays, CACHE_READ_CONCURRENCY, async (date) => {
        const cached = await this.cache.readShares(exchange, date)
        if (cached === undefined || !hasCompleteExchangeShares(exchange, date, cached)) missing.push(date)
        else put(date, cached)
      })
      return missing
    }

    await runBounded(await findMissing('sse'), this.shareConcurrency, async (date) => {
      const shares = await this.source.fetchSseShares(date)
      if (!hasCompleteExchangeShares('sse', date, shares)) return
      await this.cache.writeShares('sse', date, shares)
      put(date, shares)
    })

    const szseMissing = await findMissing('szse')
    if (szseMissing.length > 0) {
      const covered = await this.cache.readSzseWindows()
      const added: SzseWindowRecord[] = []
      for (const window of groupSzseWindows(szseMissing)) {
        const fetched = await this.source.fetchSzseShares(window.start, window.end)
        const returned = Object.keys(fetched).filter((d) => hasCompleteExchangeShares('szse', d, fetched[d] ?? {})).sort()
        await runBounded(returned, this.shareConcurrency, async (date) => {
          const shares = fetched[date] as Record<string, number>
          await this.cache.writeShares('szse', date, shares)
          put(date, shares)
        })
        const fetchedAt = this.now().toISOString()
        if (window.dates.every((d) => hasCompleteExchangeShares('szse', d, fetched[d] ?? {})) && windowSettled({ start: window.start, end: window.end, fetchedAt }, window.end)) {
          added.push({ start: window.start, end: window.end, fetchedAt })
        }
      }
      if (added.length > 0) await this.cache.writeSzseWindows([...covered, ...added])
    }
    return sharesByCode
  }

  private async loadKs(): Promise<Record<string, number>> {
    const cached = await this.cache.readCalibrations()
    const nowMs = this.now().getTime()
    const out: Record<string, number> = {}
    const next: Record<string, IndexCalibrationEntry> = { ...cached }
    let changed = false
    for (const basket of ETF_RESCUE_INDEX_BASKETS) {
      const entry = cached[basket.indexCode]
      if (entry !== undefined && nowMs - Date.parse(entry.calibratedAt) < this.calibrationTtlMs) { out[basket.indexCode] = entry.k; continue }
      const calibrated = await this.source.calibrateIndex(basket.indexCode)
      if (calibrated !== undefined) {
        out[basket.indexCode] = calibrated.k
        next[basket.indexCode] = { k: calibrated.k, close: calibrated.close, calibratedAt: this.source.nowIso(), source: calibrated.source }
        changed = true
        continue
      }
      if (entry !== undefined) { out[basket.indexCode] = entry.k; continue }
      throw new TradingServiceError(
        'TRADING_UPSTREAM_ERROR',
        `etf-rescue: 指数 ${basket.indexCode} 的流通市值标定失败，且缓存里没有历史 k（${this.cache.root}/index-k.json）；恢复东财快照端点或先放入上次 k 再重试`,
      )
    }
    if (changed) await this.cache.writeCalibrations(next)
    return out
  }
}
