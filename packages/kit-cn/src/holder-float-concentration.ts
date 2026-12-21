/**
 * 「流通市值筹码集中度」数据层：东财 F10 两张股东名册报表（十大流通股东 + 股东户数）
 * 与腾讯上证指数交易日历，本地磁盘缓存 + 并发合流 + 注入缝 resolveAux 组装。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import type { HolderFloatConcentrationHistory } from '@dshtrading/api'
import { isRecord, TradingServiceError } from '@dshtrading/api/connector-kit'
import { dshHomeDir, writeJsonAtomic } from '@dshtrading/dsh-home'
import {
  HOLDER_FLOAT_AUX_KEYS,
  HOLDER_MV_BASE_AUX_KEY,
  HOLDER_MV_FREE_INST_AUX_KEY,
  HOLDER_MV_INST_AUX_KEY,
  HOLDER_MV_NORTH_AUX_KEY,
  buildHolderFloatPitSeries,
  type AuxSeriesKey,
  type AuxSeriesMap,
  type FreeHolderRowInput,
  type HolderNumRowInput,
} from '@dshtrading/indicators'
import { normalizeCnSymbol } from './fundamentals.js'

export const HOLDER_FLOAT_CACHE_DIR = 'holder-float-concentration'
export const HOLDER_FLOAT_CACHE_TTL_MS = 30 * 60 * 1000
export const HOLDER_FLOAT_SOURCE = 'eastmoney-f10-registry'

const HOLDER_FLOAT_MIN_INTERVAL_MS = 150
const HOLDER_FLOAT_DEFAULT_TIMEOUT_MS = 15_000
const HOLDER_FLOAT_CALENDAR_PAGES = 6
const HOLDER_FLOAT_CALENDAR_PAGE_SIZE = 640
const HOLDER_FLOAT_REPORT_PAGE_SIZE = 500
const HOLDER_FLOAT_REPORT_MAX_PAGES = 10
const HOLDER_FLOAT_WRITE_LOG_PREFIX = '[dsh-trading/kit-cn/holder-float] failed to atomic flush to'
const BROWSER_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36'
const EASTMONEY_HEADERS: Record<string, string> = {
  'User-Agent': BROWSER_USER_AGENT,
  Referer: 'https://data.eastmoney.com/',
  Accept: 'application/json',
}
const TENCENT_HEADERS: Record<string, string> = {
  'User-Agent': BROWSER_USER_AGENT,
  Referer: 'https://gu.qq.com/',
  Accept: 'application/json',
}

const FREE_HOLDER_REPORT = 'RPT_F10_EH_FREEHOLDERS'
const HOLDER_NUM_REPORT = 'RPT_F10_EH_HOLDERNUM'

export interface HolderFloatServiceOptions {
  readonly rootDir?: string | undefined
  readonly env?: Record<string, string | undefined> | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly now?: (() => Date) | undefined
  readonly pause?: ((ms: number) => Promise<void>) | undefined
  readonly minIntervalMs?: number | undefined
  readonly cacheTtlMs?: number | undefined
  readonly timeoutMs?: number | undefined
}

export interface HolderFloatSymbolResolution {
  readonly symbol: string
  readonly canonical: string | undefined
}

export type HolderFloatResolveAux = (
  keys: readonly AuxSeriesKey[],
  market: string,
  symbol: string,
) => Promise<AuxSeriesMap | undefined>

interface CachedRawRows {
  readonly fetchedAtMs: number
  readonly freeHolders: readonly FreeHolderRowInput[]
  readonly holderNums: readonly HolderNumRowInput[]
}

interface CalendarCache {
  readonly fetchedDate: string
  readonly dates: readonly number[]
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const MS_PER_DAY = 86_400_000
const SHANGHAI_OFFSET_MS = 8 * 3_600_000

function parseIsoDateMs(value: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined
  const ms = Date.parse(value + 'T00:00:00Z')
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) return undefined
  return ms
}

function toShanghaiDate(instant: Date): string {
  return new Date(instant.getTime() + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10)
}

function addDaysIso(date: string, delta: number): string {
  const ms = parseIsoDateMs(date)
  if (ms === undefined) return date
  return new Date(ms + delta * MS_PER_DAY).toISOString().slice(0, 10)
}

export function resolveHolderFloatSymbol(symbol: string): HolderFloatSymbolResolution {
  try {
    const { canonical } = normalizeCnSymbol(symbol)
    return { symbol: canonical, canonical }
  } catch {
    return { symbol: symbol.trim().toUpperCase(), canonical: undefined }
  }
}

/** 白名单：沪市 60/68 开头，深市 00/30 开头；ETF/指数/LOF/B 股/北交所全部排除。 */
export function isAHolderFloatEligible(canonical: string): boolean {
  const match = /^(\d{6})\.(SH|SZ)$/.exec(canonical)
  if (match === null) return false
  const code = match[1] as string
  if (match[2] === 'SH') return code.startsWith('60') || code.startsWith('68')
  return code.startsWith('00') || code.startsWith('30')
}

export class HolderFloatService {
  private readonly fetchImpl: typeof fetch
  private readonly now: () => Date
  private readonly pause: (ms: number) => Promise<void>
  private readonly minIntervalMs: number
  private readonly cacheTtlMs: number
  private readonly timeoutMs: number
  private readonly rootDir: string
  private readonly inflight = new Map<string, Promise<HolderFloatConcentrationHistory>>()
  private readonly rawMemory = new Map<string, CachedRawRows>()
  private readonly writeChains = new Map<string, Promise<void>>()
  private calendarCache: CalendarCache | undefined
  private calendarInflight: Promise<readonly number[]> | undefined

  constructor(options: HolderFloatServiceOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.now = options.now ?? (() => new Date())
    this.pause = options.pause ?? ((ms: number) => wait(ms))
    this.minIntervalMs = options.minIntervalMs ?? HOLDER_FLOAT_MIN_INTERVAL_MS
    this.cacheTtlMs = options.cacheTtlMs ?? HOLDER_FLOAT_CACHE_TTL_MS
    this.timeoutMs = options.timeoutMs ?? HOLDER_FLOAT_DEFAULT_TIMEOUT_MS
    this.rootDir = options.rootDir ?? join(dshHomeDir(options.env ?? process.env), HOLDER_FLOAT_CACHE_DIR)
  }

  get cacheRoot(): string { return this.rootDir }

  async getHolderFloatConcentration(symbol: string): Promise<HolderFloatConcentrationHistory> {
    const resolved = resolveHolderFloatSymbol(symbol)
    if (resolved.canonical === undefined || !isAHolderFloatEligible(resolved.canonical)) {
      return {
        symbol: resolved.symbol,
        status: 'unavailable',
        reason: 'not-a-share-stock',
        source: HOLDER_FLOAT_SOURCE,
        points: [],
      }
    }
    return this.loadCoalesced(resolved.canonical)
  }

  private loadCoalesced(canonical: string): Promise<HolderFloatConcentrationHistory> {
    const existing = this.inflight.get(canonical)
    if (existing !== undefined) return existing
    const job = this.load(canonical)
    const tracked = job.finally(() => { this.inflight.delete(canonical) })
    this.inflight.set(canonical, tracked)
    return tracked
  }

  private isFresh(fetchedAtMs: number, nowMs: number): boolean {
    return Number.isFinite(fetchedAtMs) && nowMs - fetchedAtMs < this.cacheTtlMs
  }

  private async load(canonical: string): Promise<HolderFloatConcentrationHistory> {
    const nowMs = this.now().getTime()
    let raw: CachedRawRows | undefined
    const memory = this.rawMemory.get(canonical)
    if (memory !== undefined && this.isFresh(memory.fetchedAtMs, nowMs)) raw = memory
    if (raw === undefined) {
      const disk = await this.readRawCache(canonical)
      if (disk !== undefined && this.isFresh(disk.fetchedAtMs, nowMs)) {
        raw = disk
        this.rawMemory.set(canonical, disk)
      }
    }
    if (raw === undefined) {
      const freeHolders = await this.fetchFreeHolders(canonical)
      const holderNums = await this.fetchHolderNums(canonical)
      const fresh: CachedRawRows = { fetchedAtMs: this.now().getTime(), freeHolders, holderNums }
      this.rawMemory.set(canonical, fresh)
      try {
        await this.writeJsonSerialized(this.rawCachePath(canonical), fresh)
      } catch {
        // 持久化写盘失败只放弃本次落盘（内存缓存已更新），不阻断已成功取到的数据
      }
      raw = fresh
    }
    const tradingDays = await this.loadCalendar()
    return this.assemble(canonical, raw, tradingDays)
  }

  private assemble(
    canonical: string,
    raw: CachedRawRows,
    tradingDays: readonly number[],
  ): HolderFloatConcentrationHistory {
    const series = buildHolderFloatPitSeries({
      freeHolders: raw.freeHolders,
      holderNums: raw.holderNums,
      tradingDays,
    })
    if (series.points.length === 0) {
      return {
        symbol: canonical,
        status: 'unavailable',
        reason: 'no-disclosed-holders',
        source: HOLDER_FLOAT_SOURCE,
        points: [],
      }
    }
    return {
      symbol: canonical,
      status: 'ready',
      source: HOLDER_FLOAT_SOURCE,
      points: series.points,
      ...(series.latestReportDate === undefined ? {} : { latestReportDate: series.latestReportDate }),
      ...(series.latestNoticeDate === undefined ? {} : { latestNoticeDate: series.latestNoticeDate }),
    }
  }

  private rawCachePath(canonical: string): string {
    const code = canonical.split('.')[0] ?? canonical
    return join(this.rootDir, 'raw', `${code}.json`)
  }

  private calendarCachePath(): string {
    return join(this.rootDir, 'calendar.json')
  }

  private writeJsonSerialized(filePath: string, payload: unknown): Promise<void> {
    const previous = this.writeChains.get(filePath) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(() => writeJsonAtomic(filePath, payload, HOLDER_FLOAT_WRITE_LOG_PREFIX))
    this.writeChains.set(filePath, run.then(() => undefined, () => undefined))
    return run
  }

  private async readRawCache(canonical: string): Promise<CachedRawRows | undefined> {
    let text: string
    try { text = await readFile(this.rawCachePath(canonical), 'utf8') } catch { return undefined }
    let parsed: unknown
    try { parsed = JSON.parse(text) as unknown } catch { return undefined }
    if (!isRecord(parsed) || typeof parsed.fetchedAtMs !== 'number' || !Number.isFinite(parsed.fetchedAtMs)) return undefined
    if (!Array.isArray(parsed.freeHolders) || !Array.isArray(parsed.holderNums)) return undefined
    return {
      fetchedAtMs: parsed.fetchedAtMs,
      freeHolders: parsed.freeHolders.map(readFreeHolderFromCache).filter((row): row is FreeHolderRowInput => row !== undefined),
      holderNums: parsed.holderNums.map(readHolderNumFromCache).filter((row): row is HolderNumRowInput => row !== undefined),
    }
  }

  private async readCalendarCache(): Promise<CalendarCache | undefined> {
    let text: string
    try { text = await readFile(this.calendarCachePath(), 'utf8') } catch { return undefined }
    let parsed: unknown
    try { parsed = JSON.parse(text) as unknown } catch { return undefined }
    if (!isRecord(parsed) || typeof parsed.fetchedDate !== 'string' || !Array.isArray(parsed.dates)) return undefined
    const dates = [...new Set(parsed.dates.filter((value): value is number => typeof value === 'number' && Number.isFinite(value)))]
      .sort((a, b) => a - b)
    if (dates.length === 0) return undefined
    return { fetchedDate: parsed.fetchedDate, dates }
  }

  private async loadCalendar(): Promise<readonly number[]> {
    const today = toShanghaiDate(this.now())
    if (this.calendarCache !== undefined && this.calendarCache.fetchedDate === today && this.calendarCache.dates.length > 500) {
      return this.calendarCache.dates
    }
    if (this.calendarInflight !== undefined) return await this.calendarInflight
    const job = this.loadCalendarInner(today)
    this.calendarInflight = job
    try { return await job } finally { if (this.calendarInflight === job) this.calendarInflight = undefined }
  }

  private async loadCalendarInner(today: string): Promise<readonly number[]> {
    const disk = await this.readCalendarCache()
    if (disk !== undefined && disk.fetchedDate === today && disk.dates.length > 500) {
      this.calendarCache = disk
      return disk.dates
    }
    let dates: readonly number[]
    try {
      dates = await this.fetchTradingDays(today)
    } catch (error) {
      const fallback = disk ?? this.calendarCache
      if (fallback !== undefined && fallback.dates.length > 0) {
        this.calendarCache = fallback
        return fallback.dates
      }
      if (error instanceof TradingServiceError) throw error
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `holder-float: calendar fetch failed: ${errorMessage(error)}`, error)
    }
    const cache: CalendarCache = { fetchedDate: today, dates }
    this.calendarCache = cache
    try {
      await this.writeJsonSerialized(this.calendarCachePath(), cache)
    } catch {
      // 日历持久化失败不阻断已拉取的交易日历
    }
    return dates
  }

  private async fetchTradingDays(today: string): Promise<readonly number[]> {
    const collected = new Set<number>()
    let end = today
    for (let page = 1; page <= HOLDER_FLOAT_CALENDAR_PAGES; page += 1) {
      if (page > 1) await this.pause(this.minIntervalMs)
      const rows = await this.fetchCalendarPage(end)
      if (rows.length === 0) break
      let earliest: string | undefined
      for (const date of rows) {
        const ms = parseIsoDateMs(date)
        if (ms === undefined) continue
        collected.add(ms)
        const iso = new Date(ms).toISOString().slice(0, 10)
        if (earliest === undefined || iso < earliest) earliest = iso
      }
      if (rows.length < HOLDER_FLOAT_CALENDAR_PAGE_SIZE || earliest === undefined) break
      const nextEnd = addDaysIso(earliest, -1)
      if (nextEnd >= end) break
      end = nextEnd
    }
    const dates = [...collected].sort((a, b) => a - b)
    if (dates.length === 0) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', 'holder-float: tencent calendar returned no trading days')
    }
    return dates
  }

  private async fetchCalendarPage(endDate: string): Promise<string[]> {
    const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=sh000001,day,,${endDate},${HOLDER_FLOAT_CALENDAR_PAGE_SIZE},`
    const payload = await this.requestJson(url, TENCENT_HEADERS)
    if (!isRecord(payload)) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `holder-float: tencent calendar invalid payload for ${endDate}`)
    }
    const msg = payload.msg
    if (typeof msg === 'string' && msg.trim() !== '') {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `holder-float: tencent calendar ${endDate}: ${msg}`)
    }
    const data = payload.data
    const series = isRecord(data) ? data.sh000001 : undefined
    if (!isRecord(series)) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `holder-float: tencent calendar missing data.sh000001 for ${endDate}`)
    }
    const rows = Array.isArray(series.day) ? series.day : Array.isArray(series.qfqday) ? series.qfqday : undefined
    if (rows === undefined) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `holder-float: tencent calendar missing day rows for ${endDate}`)
    }
    const dates: string[] = []
    for (const row of rows) {
      if (!Array.isArray(row)) continue
      const raw = row[0]
      if (typeof raw !== 'string') continue
      const date = raw.trim().slice(0, 10)
      if (parseIsoDateMs(date) !== undefined) dates.push(date)
    }
    return dates
  }

  private reportUrl(reportName: string, canonical: string, pageNumber: number): string {
    const params = new URLSearchParams()
    params.set('reportName', reportName)
    params.set('columns', 'ALL')
    params.set('filter', `(SECUCODE="${canonical}")`)
    params.set('sortColumns', 'END_DATE')
    params.set('sortTypes', '-1')
    params.set('pageSize', String(HOLDER_FLOAT_REPORT_PAGE_SIZE))
    params.set('pageNumber', String(pageNumber))
    return `https://datacenter-web.eastmoney.com/api/data/v1/get?${params.toString()}`
  }

  private async fetchReportPage(reportName: string, canonical: string, pageNumber: number): Promise<{ count: number; data: unknown[] }> {
    const url = this.reportUrl(reportName, canonical, pageNumber)
    const payload = await this.requestJson(url, EASTMONEY_HEADERS)
    if (!isRecord(payload)) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `holder-float: ${reportName} page ${pageNumber} invalid payload for ${canonical}`)
    }
    const result = payload.result
    if (pageNumber === 1) {
      const isEastmoneyEmpty = result === null
        && (payload.code === 9201 || (payload.success === false && String(payload.message ?? '').includes('为空')))
      if (isEastmoneyEmpty) return { count: 0, data: [] }
      if (isRecord(result) && result.count === 0 && (result.data === null || Array.isArray(result.data))) {
        return { count: 0, data: [] }
      }
    }
    if (!isRecord(result)) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `holder-float: ${reportName} page ${pageNumber} missing result for ${canonical}`)
    }
    const count = result.count
    if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `holder-float: ${reportName} page ${pageNumber} invalid count for ${canonical}`)
    }
    const data = result.data
    if (!Array.isArray(data)) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `holder-float: ${reportName} page ${pageNumber} data is not an array for ${canonical}`)
    }
    return { count, data }
  }

  private async fetchReportRows(reportName: string, canonical: string): Promise<unknown[]> {
    const first = await this.fetchReportPage(reportName, canonical, 1)
    const totalPages = Math.min(HOLDER_FLOAT_REPORT_MAX_PAGES, Math.ceil(first.count / HOLDER_FLOAT_REPORT_PAGE_SIZE))
    const expected = Math.min(first.count, totalPages * HOLDER_FLOAT_REPORT_PAGE_SIZE)
    const rows = [...first.data]
    for (let page = 2; page <= totalPages; page += 1) {
      await this.pause(this.minIntervalMs)
      const next = await this.fetchReportPage(reportName, canonical, page)
      rows.push(...next.data)
    }
    if (rows.length !== expected) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `holder-float: ${reportName} incomplete rows for ${canonical} (got ${rows.length}, expected ${expected})`)
    }
    return rows
  }

  private async fetchFreeHolders(canonical: string): Promise<FreeHolderRowInput[]> {
    const rows = await this.fetchReportRows(FREE_HOLDER_REPORT, canonical)
    return rows.map((raw): FreeHolderRowInput => {
      const record = isRecord(raw) ? raw : {}
      return {
        endDate: String(record.END_DATE ?? '').slice(0, 10),
        noticeDate: String(record.NOTICE_DATE ?? '').slice(0, 10),
        rank: Number(record.HOLDER_RANK),
        sharesType: String(record.SHARES_TYPE ?? ''),
        holderName: String(record.HOLDER_NAME ?? ''),
        holderType: String(record.HOLDER_TYPE ?? ''),
        holderNewType: String(record.HOLDER_NEWTYPE ?? ''),
        holdNum: Number(record.HOLD_NUM),
      }
    })
  }

  private async fetchHolderNums(canonical: string): Promise<HolderNumRowInput[]> {
    const rows = await this.fetchReportRows(HOLDER_NUM_REPORT, canonical)
    return rows.map((raw): HolderNumRowInput => {
      const record = isRecord(raw) ? raw : {}
      return {
        endDate: String(record.END_DATE ?? '').slice(0, 10),
        noticeDate: String(record.NOTICE_DATE ?? '').slice(0, 10),
        holderANum: Number(record.HOLDER_A_NUM),
        avgFreeAShares: Number(record.AVG_FREE_A_SHARES),
      }
    })
  }

  private async requestJson(url: string, headers: Record<string, string>): Promise<unknown> {
    let response: Response
    try {
      response = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(this.timeoutMs) })
    } catch (error) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `holder-float: network error (${url}): ${errorMessage(error)}`, error)
    }
    if (!response.ok) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `holder-float: HTTP ${response.status} ${response.statusText} (${url})`)
    }
    let text: string
    try { text = await response.text() } catch (error) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `holder-float: read error (${url}): ${errorMessage(error)}`, error)
    }
    try { return JSON.parse(text) as unknown } catch (error) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `holder-float: invalid JSON (${url}): ${text.slice(0, 120)}`, error)
    }
  }
}

function readFreeHolderFromCache(value: unknown): FreeHolderRowInput | undefined {
  if (!isRecord(value)) return undefined
  return {
    endDate: String(value.endDate ?? ''),
    noticeDate: String(value.noticeDate ?? ''),
    rank: Number(value.rank),
    sharesType: String(value.sharesType ?? ''),
    holderName: String(value.holderName ?? ''),
    holderType: String(value.holderType ?? ''),
    holderNewType: String(value.holderNewType ?? ''),
    holdNum: Number(value.holdNum),
  }
}

function readHolderNumFromCache(value: unknown): HolderNumRowInput | undefined {
  if (!isRecord(value)) return undefined
  return {
    endDate: String(value.endDate ?? ''),
    noticeDate: String(value.noticeDate ?? ''),
    holderANum: Number(value.holderANum),
    avgFreeAShares: Number(value.avgFreeAShares),
  }
}

let defaultHolderFloatService: HolderFloatService | undefined
const optionsServices = new WeakMap<object, HolderFloatService>()

function serviceFor(options?: HolderFloatServiceOptions): HolderFloatService {
  if (options === undefined) {
    defaultHolderFloatService ??= new HolderFloatService()
    return defaultHolderFloatService
  }
  const existing = optionsServices.get(options)
  if (existing !== undefined) return existing
  const created = new HolderFloatService(options)
  optionsServices.set(options, created)
  return created
}

export async function fetchHolderFloatConcentration(
  symbol: string,
  options?: HolderFloatServiceOptions,
): Promise<HolderFloatConcentrationHistory> {
  return serviceFor(options).getHolderFloatConcentration(symbol)
}

export function createHolderFloatResolveAux(
  fetcher?: (symbol: string) => Promise<HolderFloatConcentrationHistory>,
): HolderFloatResolveAux {
  const fetchHistory = fetcher ?? ((symbol: string) => fetchHolderFloatConcentration(symbol))
  return async (_keys, market, symbol) => {
    if (market !== 'cn') return undefined
    const history = await fetchHistory(symbol).catch(() => undefined)
    if (history === undefined || history.status !== 'ready' || history.points.length === 0) return undefined
    return {
      [HOLDER_MV_INST_AUX_KEY]: history.points.map(point => ({ date: point.date, value: point.instFloatPct })),
      [HOLDER_MV_BASE_AUX_KEY]: history.points.map(point => ({ date: point.date, value: point.baseFloatPct })),
      [HOLDER_MV_FREE_INST_AUX_KEY]: history.points.map(point => ({ date: point.date, value: point.freeInstPct })),
      [HOLDER_MV_NORTH_AUX_KEY]: history.points.map(point => ({ date: point.date, value: point.northFloatPct })),
    }
  }
}

export {
  HOLDER_FLOAT_AUX_KEYS,
  HOLDER_MV_BASE_AUX_KEY,
  HOLDER_MV_FREE_INST_AUX_KEY,
  HOLDER_MV_INST_AUX_KEY,
  HOLDER_MV_NORTH_AUX_KEY,
}
