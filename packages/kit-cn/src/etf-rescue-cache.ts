/**
 * 「ETF 托底」本地缓存：trading home 下 <home>/etf-rescue/，增量语义。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isRecord } from '@dshtrading/api/connector-kit'
import { dshHomeDir, writeJsonAtomic } from '@dshtrading/dsh-home'

export const ETF_RESCUE_CACHE_DIR = 'etf-rescue'
export const ETF_RESCUE_LOG_PREFIX = '[dsh-trading/connector-akshare/etf-rescue] failed to atomic flush to'

export type EtfShareExchange = 'sse' | 'szse'
export interface SzseWindowRecord { readonly start: string; readonly end: string; readonly fetchedAt: string }
export interface IndexCalibrationEntry { readonly k: number; readonly close: number; readonly calibratedAt: string; readonly source: string }
export interface CachedNav { readonly dates: Record<string, number>; readonly fetchedThrough: string }
export interface CachedCloses { readonly closes: Record<string, number>; readonly fetchedThrough: string }
export interface EtfRescueCacheOptions { readonly rootDir?: string | undefined; readonly env?: Record<string, string | undefined> | undefined }

export const etfRescueCacheDir = (env: Record<string, string | undefined> = process.env): string => join(dshHomeDir(env), ETF_RESCUE_CACHE_DIR)

async function readJsonFile(filePath: string): Promise<unknown> {
  try { return JSON.parse(await readFile(filePath, 'utf8')) as unknown } catch { return undefined }
}

function numberMap(value: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (typeof value !== 'object' || value === null) return out
  for (const [k, raw] of Object.entries(value)) {
    if (typeof raw === 'number' && Number.isFinite(raw)) out[k] = raw
  }
  return out
}

export async function runBounded<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return
  let cursor = 0
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++] as T
      await run(item)
    }
  }))
}

export class EtfRescueCache {
  private readonly rootDir: string
  constructor(options: EtfRescueCacheOptions = {}) {
    this.rootDir = options.rootDir ?? etfRescueCacheDir(options.env ?? process.env)
  }
  get root(): string { return this.rootDir }
  private flush(filePath: string, payload: unknown): Promise<void> { return writeJsonAtomic(filePath, payload, ETF_RESCUE_LOG_PREFIX) }

  async readShares(exchange: EtfShareExchange, date: string): Promise<Record<string, number> | undefined> {
    const raw = await readJsonFile(join(this.rootDir, 'shares', exchange, `${date}.json`))
    return isRecord(raw) && isRecord(raw.shares) ? numberMap(raw.shares) : undefined
  }
  writeShares(exchange: EtfShareExchange, date: string, shares: Record<string, number>): Promise<void> {
    return this.flush(join(this.rootDir, 'shares', exchange, `${date}.json`), { exchange, date, shares })
  }

  async readSzseWindows(): Promise<readonly SzseWindowRecord[]> {
    const raw = await readJsonFile(join(this.rootDir, 'shares', 'szse-covered.json'))
    if (!isRecord(raw) || !Array.isArray(raw.windows)) return []
    const out: SzseWindowRecord[] = []
    for (const e of raw.windows) {
      if (isRecord(e) && typeof e.start === 'string' && typeof e.end === 'string' && typeof e.fetchedAt === 'string') {
        out.push({ start: e.start, end: e.end, fetchedAt: e.fetchedAt })
      }
    }
    return out
  }
  writeSzseWindows(windows: readonly SzseWindowRecord[]): Promise<void> {
    return this.flush(join(this.rootDir, 'shares', 'szse-covered.json'), { windows })
  }

  async readNav(code: string): Promise<CachedNav | undefined> {
    const raw = await readJsonFile(join(this.rootDir, 'nav', `${code}.json`))
    return isRecord(raw) && typeof raw.fetchedThrough === 'string' ? { dates: numberMap(raw.dates), fetchedThrough: raw.fetchedThrough } : undefined
  }
  writeNav(code: string, payload: CachedNav): Promise<void> {
    return this.flush(join(this.rootDir, 'nav', `${code}.json`), { code, fetchedThrough: payload.fetchedThrough, dates: payload.dates })
  }

  async readCloses(indexCode: string): Promise<CachedCloses | undefined> {
    const raw = await readJsonFile(join(this.rootDir, 'index', `${indexCode}.json`))
    return isRecord(raw) && typeof raw.fetchedThrough === 'string' ? { closes: numberMap(raw.closes), fetchedThrough: raw.fetchedThrough } : undefined
  }
  writeCloses(indexCode: string, payload: CachedCloses): Promise<void> {
    return this.flush(join(this.rootDir, 'index', `${indexCode}.json`), { indexCode, fetchedThrough: payload.fetchedThrough, closes: payload.closes })
  }

  async readCalibrations(): Promise<Record<string, IndexCalibrationEntry>> {
    const raw = await readJsonFile(join(this.rootDir, 'index-k.json'))
    if (!isRecord(raw) || !isRecord(raw.calibrations)) return {}
    const out: Record<string, IndexCalibrationEntry> = {}
    for (const [indexCode, e] of Object.entries(raw.calibrations)) {
      if (isRecord(e) && typeof e.k === 'number' && Number.isFinite(e.k) && e.k > 0
        && typeof e.close === 'number' && Number.isFinite(e.close) && e.close > 0
        && typeof e.calibratedAt === 'string' && typeof e.source === 'string') {
        out[indexCode] = { k: e.k, close: e.close, calibratedAt: e.calibratedAt, source: e.source }
      }
    }
    return out
  }
  writeCalibrations(calibrations: Record<string, IndexCalibrationEntry>): Promise<void> {
    return this.flush(join(this.rootDir, 'index-k.json'), { calibrations })
  }
}
