/**
 * 「流通市值筹码集中度」（日频净吸筹口径）数据层：
 * 新浪分档资金流日 K（默认全历史单请求）+ 腾讯不复权日 K（收盘价/成交量/换手率）
 * + 个股东财 F10 精确 A 股流通股本表，本地磁盘缓存 + 并发合流 + resolveAux 组装。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import type { FloatChipConcentrationHistory } from '@dshtrading/api'
import { isRecord, TradingServiceError } from '@dshtrading/api/connector-kit'
import { dshHomeDir, writeJsonAtomic } from '@dshtrading/dsh-home'
import {
  DEFAULT_FLOAT_CHIP_WINDOW,
  FLOAT_CHIP_AUX_KEYS,
  FLOAT_CHIP_MAIN_AUX_KEY,
  FLOAT_CHIP_R0_AUX_KEY,
  computeFloatChipDailyRatios,
  type AuxSeriesMap,
  type DailyFloatBarInput,
  type DailyFlowInput,
} from '@dshtrading/indicators'
import { normalizeCnSymbol } from './fundamentals.js'

export const FLOAT_CHIP_CACHE_DIR = 'float-chip-concentration'
export const FLOAT_CHIP_CACHE_TTL_MS = 3 * 60 * 1000
export const FLOAT_CHIP_EQUITY_TTL_MS = 24 * 60 * 60 * 1000
export const FLOAT_CHIP_SOURCE = 'sina-flow-tencent-price-f10-share'

const MIN_INTERVAL_DEFAULT_MS = 200
const DEFAULT_TIMEOUT_MS = 15_000
const TENCENT_PAGE_SIZE = 640
const TENCENT_MAX_PAGES = 20
const EQUITY_PAGE_SIZE = 500
const EQUITY_MAX_PAGES = 10
const DAY_MS = 86_400_000
const WRITE_LOG_PREFIX = '[dsh-trading/kit-cn/float-chip] failed to atomic flush to'
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36'

export type FloatChipAssetKind = 'stock' | 'etf'
export interface ResolvedFloatChipSymbol {
  readonly canonical?: string
  readonly kind?: FloatChipAssetKind
  readonly wire: string
  readonly symbol: string
}

/** 标的解析与白名单：沪个股 60/68、深个股 00/30；沪 ETF 51/56/58、深 ETF 15。指数/LOF/B股/北交所拒绝。 */
export function resolveFloatChipSymbol(symbol: string): ResolvedFloatChipSymbol {
  const raw = String(symbol ?? '').trim()
  let canonical: string | undefined
  try {
    const norm = normalizeCnSymbol(raw)
    canonical = norm?.canonical
  } catch {
    canonical = undefined
  }
  if (canonical === undefined || !/^[0-9]{6}\.(SH|SZ)$/.test(canonical)) {
    return { symbol: raw.length > 0 ? raw : 'UNKNOWN', wire: 'sh000000' }
  }
  const code = canonical.slice(0, 6)
  const suffix = canonical.slice(7)
  const prefix2 = code.slice(0, 2)
  let kind: FloatChipAssetKind | undefined
  if (suffix === 'SH' && (prefix2 === '60' || prefix2 === '68')) kind = 'stock'
  else if (suffix === 'SZ' && (prefix2 === '00' || prefix2 === '30')) kind = 'stock'
  else if (suffix === 'SH' && (prefix2 === '51' || prefix2 === '56' || prefix2 === '58')) kind = 'etf'
  else if (suffix === 'SZ' && prefix2 === '15') kind = 'etf'
  const wire = (suffix === 'SH' ? 'sh' : 'sz') + code
  if (kind === undefined) return { canonical, wire, symbol: canonical }
  return { canonical, kind, wire, symbol: canonical }
}

export function isFloatChipEligibleSymbol(symbol: string): boolean {
  return resolveFloatChipSymbol(symbol).kind !== undefined
}

export interface FloatChipServiceOptions {
  readonly rootDir?: string
  readonly fetchImpl?: typeof fetch
  readonly now?: () => Date
  readonly pause?: (ms: number) => Promise<void>
  readonly minIntervalMs?: number
  readonly cacheTtlMs?: number
  readonly equityCacheTtlMs?: number
  readonly timeoutMs?: number
  readonly env?: Record<string, string | undefined>
}

export type FloatChipResolveAux = (_keys: readonly string[], market: string, symbol: string) => Promise<AuxSeriesMap | undefined>

interface CachedEnvelope<T> {
  readonly fetchedAtMs: number
  readonly items: readonly T[]
}

interface RawKlineRow {
  readonly date: string
  readonly closeRaw: number
  readonly volumeShares: number
  readonly turnoverPct: number
}

interface EquityRow {
  readonly endDate: string
  readonly shares: number
}

interface TimedCache {
  readonly fetchedAtMs: number
  readonly items: readonly unknown[]
}

function isValidIsoDay(v: string): boolean {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(v)) return false
  const ms = Date.parse(v + 'T00:00:00Z')
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === v
}

function shanghaiDay(nowMs: number): string {
  return new Date(nowMs + 8 * 3_600_000).toISOString().slice(0, 10)
}

function shiftDay(isoDay: string, deltaDays: number): string {
  return new Date(Date.parse(isoDay + 'T00:00:00Z') + deltaDays * DAY_MS).toISOString().slice(0, 10)
}

/** 末点对应今天上海交易日且处于盘中时段窗口时视为盘中动态点（供前端显示盘中徽标与 5 分钟轮询）。 */
export function isLiveFloatChipPoint(lastPointDayIso: string, nowMs: number): boolean {
  const sh = new Date(nowMs + 8 * 3_600_000)
  const dow = sh.getUTCDay()
  const minutes = sh.getUTCHours() * 60 + sh.getUTCMinutes()
  if (dow < 1 || dow > 5) return false
  if (minutes < 9 * 60 + 15 || minutes > 15 * 60 + 30) return false
  return lastPointDayIso === shanghaiDay(nowMs)
}

function lastSharesAtOrBefore(rows: readonly EquityRow[], dayIso: string): number | undefined {
  let low = 0
  let high = rows.length - 1
  let hit = -1
  while (low <= high) {
    const mid = (low + high) >> 1
    const row = rows[mid]
    if (row === undefined) break
    if (row.endDate <= dayIso) { hit = mid; low = mid + 1 } else { high = mid - 1 }
  }
  return hit >= 0 ? rows[hit]?.shares : undefined
}

export class FloatChipService {
  private readonly fetchImpl: typeof fetch
  private readonly now: () => Date
  private readonly pause: (ms: number) => Promise<void>
  private readonly minIntervalMs: number
  private readonly cacheTtlMs: number
  private readonly equityTtlMs: number
  private readonly timeoutMs: number
  private readonly rootDir: string
  private readonly memory = new Map<string, TimedCache>()
  private readonly inflight = new Map<string, Promise<FloatChipConcentrationHistory>>()
  private readonly writeChains = new Map<string, Promise<void>>()

  constructor(options: FloatChipServiceOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.now = options.now ?? (() => new Date())
    this.pause = options.pause ?? ((ms: number) => wait(ms))
    this.minIntervalMs = options.minIntervalMs ?? MIN_INTERVAL_DEFAULT_MS
    this.cacheTtlMs = options.cacheTtlMs ?? FLOAT_CHIP_CACHE_TTL_MS
    this.equityTtlMs = options.equityCacheTtlMs ?? FLOAT_CHIP_EQUITY_TTL_MS
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.rootDir = options.rootDir ?? join(dshHomeDir(options.env ?? process.env), FLOAT_CHIP_CACHE_DIR)
  }

  get cacheRoot(): string { return this.rootDir }

  async getFloatChipConcentration(symbol: string): Promise<FloatChipConcentrationHistory> {
    const resolved = resolveFloatChipSymbol(symbol)
    if (resolved.canonical === undefined || resolved.kind === undefined) {
      return {
        symbol: resolved.symbol,
        status: 'unavailable',
        reason: 'unsupported-symbol',
        source: FLOAT_CHIP_SOURCE,
        points: [],
      }
    }
    const key = resolved.kind + ':' + resolved.canonical
    const hit = this.inflight.get(key)
    if (hit !== undefined) return hit
    const job = this.load(resolved.canonical, resolved.kind, resolved.wire)
    const tracked = job.finally(() => { this.inflight.delete(key) })
    this.inflight.set(key, tracked)
    return tracked
  }

  private isFresh(ts: number, ttlMs: number): boolean {
    const nowMs = this.now().getTime()
    // 防止时钟回拨或未来时间戳脏缓存永久新鲜：时间戳最多允许领先当前时钟 60 秒
    return Number.isFinite(ts) && ts <= nowMs + 60_000 && nowMs - ts < ttlMs
  }

  private async load(canonical: string, kind: FloatChipAssetKind, wire: string): Promise<FloatChipConcentrationHistory> {
    const [flows, klines] = await Promise.all([
      this.loadFlows(canonical, wire),
      this.loadKlines(canonical, wire),
    ])
    // 资金流或 K 线任一为空说明该标的无可对齐数据：直接给无历史终态，不再多拉股本表（也避免次要接口故障掩盖空态）
    if (flows.length === 0 || klines.length === 0) {
      return {
        symbol: canonical,
        status: 'unavailable',
        reason: 'no-valid-history',
        source: FLOAT_CHIP_SOURCE,
        points: [],
      }
    }
    const equity = kind === 'stock' ? await this.loadEquity(canonical) : []

    const bars: DailyFloatBarInput[] = []
    for (const k of klines) {
      if (kind === 'stock') {
        const shares = lastSharesAtOrBefore(equity, k.date)
        if (shares === undefined || !(shares > 0)) continue
        bars.push({ date: k.date, closeRaw: k.closeRaw, sharesFloat: shares })
      } else {
        if (!Number.isFinite(k.turnoverPct) || !(k.turnoverPct > 0) || !(k.volumeShares > 0)) continue
        const sharesFloat = k.volumeShares / (k.turnoverPct / 100)
        if (!Number.isFinite(sharesFloat) || !(sharesFloat > 0)) continue
        bars.push({ date: k.date, closeRaw: k.closeRaw, sharesFloat })
      }
    }
    const points = computeFloatChipDailyRatios({ flows, bars })
    if (points.length === 0) {
      return {
        symbol: canonical,
        status: 'unavailable',
        reason: 'no-valid-history',
        source: FLOAT_CHIP_SOURCE,
        points: [],
      }
    }
    const last = points[points.length - 1]
    const lastIso = new Date(last.date).toISOString().slice(0, 10)
    const live = isLiveFloatChipPoint(lastIso, this.now().getTime())
    return {
      symbol: canonical,
      status: 'ready',
      source: FLOAT_CHIP_SOURCE,
      live,
      points,
    }
  }

  private async readCached<T>(key: string, subDir: string, fileName: string, ttlMs: number, parseItem: (v: unknown) => T | undefined): Promise<readonly T[] | undefined> {
    const mem = this.memory.get(key)
    if (mem !== undefined && this.isFresh(mem.fetchedAtMs, ttlMs)) return mem.items as readonly T[]
    try {
      const raw = JSON.parse(await readFile(join(this.rootDir, subDir, fileName), 'utf8')) as unknown
      if (!isRecord(raw) || typeof raw.fetchedAtMs !== 'number' || !Array.isArray(raw.items)) return undefined
      if (!this.isFresh(raw.fetchedAtMs, ttlMs)) return undefined
      const items: T[] = []
      for (const item of raw.items) {
        const parsed = parseItem(item)
        if (parsed === undefined) return undefined
        items.push(parsed)
      }
      this.memory.set(key, { fetchedAtMs: raw.fetchedAtMs, items: items as unknown as readonly unknown[] })
      return items
    } catch {
      return undefined
    }
  }

  private async writeCached<T>(key: string, subDir: string, fileName: string, items: readonly T[]): Promise<void> {
    const env: CachedEnvelope<T> = { fetchedAtMs: this.now().getTime(), items }
    this.memory.set(key, { fetchedAtMs: env.fetchedAtMs, items: env.items as readonly unknown[] })
    const filePath = join(this.rootDir, subDir, fileName)
    try {
      await this.writeSerialized(filePath, env)
    } catch {
      // 持久化失败只放弃本次写盘（内存缓存已更新），不阻断本次已成功获取的数据
    }
  }

  private writeSerialized(filePath: string, payload: unknown): Promise<void> {
    const previous = this.writeChains.get(filePath) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(() => writeJsonAtomic(filePath, payload, WRITE_LOG_PREFIX))
    this.writeChains.set(filePath, run.then(() => undefined, () => undefined))
    return run
  }

  private async requestJson(url: string, headers: Record<string, string>): Promise<unknown> {
    let lastError: unknown
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(this.timeoutMs) })
        if (!res.ok) {
          lastError = new Error('HTTP ' + res.status)
          if (res.status >= 400 && res.status < 500 && res.status !== 429) break
        } else {
          return await res.json()
        }
      } catch (err) {
        lastError = err
      }
      if (attempt === 0) await this.pause(this.minIntervalMs)
    }
    throw new TradingServiceError('TRADING_UPSTREAM_ERROR', 'float-chip upstream request failed: ' + String(url).slice(0, 80) + ' (' + String(lastError) + ')')
  }

  private async loadFlows(canonical: string, wire: string): Promise<readonly DailyFlowInput[]> {
    const key = 'flow:' + canonical
    const parseItem = (v: unknown): DailyFlowInput | undefined => {
      if (!isRecord(v)) return undefined
      const date = String(v.date ?? '')
      const mainNet = Number(v.mainNet)
      const r0Net = Number(v.r0Net)
      if (!isValidIsoDay(date) || !Number.isFinite(mainNet) || !Number.isFinite(r0Net)) return undefined
      return { date, mainNet, r0Net }
    }
    const cached = await this.readCached(key, 'flow', wire + '.json', this.cacheTtlMs, parseItem)
    if (cached !== undefined) return cached
    // 注意：新浪该接口不传 sort/asc 参数时才返回全历史（传 sort 会被截断到 1500 条）
    const url = 'https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/MoneyFlow.ssl_qsfx_zjlrqs?daima=' + wire
    const json = await this.requestJson(url, { 'User-Agent': BROWSER_UA, Referer: 'https://finance.sina.com.cn/', Accept: 'application/json' })
    if (json !== null && !Array.isArray(json) && !(isRecord(json) && Object.keys(json).length === 0)) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', 'float-chip sina flow invalid payload for ' + canonical)
    }
    const list = Array.isArray(json) ? json : []
    const byDate = new Map<string, DailyFlowInput>()
    for (const item of list) {
      if (!isRecord(item)) continue
      const date = String(item.opendate ?? '').slice(0, 10)
      const mainNet = Number(item.netamount)
      const r0Net = Number(item.r0_net)
      if (!isValidIsoDay(date) || !Number.isFinite(mainNet) || !Number.isFinite(r0Net)) continue
      byDate.set(date, { date, mainNet, r0Net })
    }
    const rows = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    await this.writeCached(key, 'flow', wire + '.json', rows)
    return rows
  }

  private parseTencentPage(json: unknown, wire: string): RawKlineRow[] | undefined {
    if (!isRecord(json) || !isRecord(json.data)) return undefined
    // 协议外层合法但某标的无 day 序列（如裸指数代码拼成不存在的深股代码）：视为该标的无 K 线（空数组），而非上游故障
    const node = json.data[wire]
    if (!isRecord(node) || !Array.isArray(node.day)) return []
    const rawRows = node.day
    const out: RawKlineRow[] = []
    for (const row of rawRows) {
      if (!Array.isArray(row) || row.length < 8) continue
      const date = String(row[0] ?? '')
      const closeRaw = Number(row[2])
      const volumeLots = Number(row[5])
      const turnoverPct = Number(row[7])
      if (!isValidIsoDay(date) || !Number.isFinite(closeRaw) || !(closeRaw > 0) || !Number.isFinite(volumeLots) || !(volumeLots >= 0)) continue
      out.push({
        date,
        closeRaw,
        volumeShares: volumeLots * 100,
        turnoverPct: Number.isFinite(turnoverPct) ? turnoverPct : Number.NaN,
      })
    }
    return out
  }

  private async loadKlines(canonical: string, wire: string): Promise<readonly RawKlineRow[]> {
    const key = 'kline:' + canonical
    const parseItem = (v: unknown): RawKlineRow | undefined => {
      if (!isRecord(v)) return undefined
      const date = String(v.date ?? '')
      const closeRaw = Number(v.closeRaw)
      const volumeShares = Number(v.volumeShares)
      const turnoverPct = Number(v.turnoverPct)
      if (!isValidIsoDay(date) || !Number.isFinite(closeRaw) || !(closeRaw > 0) || !Number.isFinite(volumeShares)) return undefined
      return { date, closeRaw, volumeShares, turnoverPct }
    }
    const cached = await this.readCached(key, 'kline', wire + '.json', this.cacheTtlMs, parseItem)
    if (cached !== undefined) return cached
    const byDate = new Map<string, RawKlineRow>()
    let cursor = shanghaiDay(this.now().getTime())
    let prevMinDate: string | undefined
    for (let page = 0; page < TENCENT_MAX_PAGES; page += 1) {
      if (page > 0) await this.pause(this.minIntervalMs)
      const url = 'https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=' + wire + ',day,,' + cursor + ',640,'
      const json = await this.requestJson(url, { 'User-Agent': BROWSER_UA, Referer: 'https://gu.qq.com/', Accept: 'application/json' })
      const rows = this.parseTencentPage(json, wire)
      if (rows === undefined) {
        throw new TradingServiceError('TRADING_UPSTREAM_ERROR', 'float-chip tencent kline invalid payload for ' + canonical)
      }
      if (rows.length === 0) break
      let minDate = rows[0]?.date ?? cursor
      for (const r of rows) {
        if (r.date < minDate) minDate = r.date
        byDate.set(r.date, r)
      }
      if (prevMinDate !== undefined && minDate >= prevMinDate) break
      prevMinDate = minDate
      cursor = shiftDay(minDate, -1)
      // 任一页不足整页即已到最早历史页，立即停止翻页（多打一枪游标页纯属浪费）
      if (rows.length < TENCENT_PAGE_SIZE) break
    }
    const all = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    await this.writeCached(key, 'kline', wire + '.json', all)
    return all
  }

  private async loadEquity(canonical: string): Promise<readonly EquityRow[]> {
    const key = 'equity:' + canonical
    const wireShort = canonical.slice(0, 6)
    const parseItem = (v: unknown): EquityRow | undefined => {
      if (!isRecord(v)) return undefined
      const endDate = String(v.endDate ?? '')
      const shares = Number(v.shares)
      if (!isValidIsoDay(endDate) || !Number.isFinite(shares) || !(shares > 0)) return undefined
      return { endDate, shares }
    }
    const cached = await this.readCached(key, 'equity', wireShort + '.json', this.equityTtlMs, parseItem)
    if (cached !== undefined) return cached
    const filter = encodeURIComponent('(SECUCODE="' + canonical + '")')
    const fetchPage = async (page: number): Promise<{ count: number; data: unknown[] }> => {
      if (page > 1) await this.pause(this.minIntervalMs)
      const url = 'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_F10_EH_EQUITY&columns=ALL&filter=' + filter + '&sortColumns=END_DATE&sortTypes=-1&pageSize=' + EQUITY_PAGE_SIZE + '&pageNumber=' + page
      const payload = await this.requestJson(url, { 'User-Agent': BROWSER_UA, Referer: 'https://data.eastmoney.com/', Accept: 'application/json' })
      if (!isRecord(payload)) throw new TradingServiceError('TRADING_UPSTREAM_ERROR', 'float-chip equity invalid payload')
      const result = payload.result
      if (page === 1 && result === null && (payload.code === 9201 || (payload.success === false && String(payload.message ?? '').includes('为空')))) {
        return { count: 0, data: [] }
      }
      if (!isRecord(result) || typeof result.count !== 'number' || !Number.isFinite(result.count) || result.count < 0 || !Array.isArray(result.data)) {
        throw new TradingServiceError('TRADING_UPSTREAM_ERROR', 'float-chip equity incomplete result page ' + page)
      }
      return { count: result.count, data: result.data }
    }
    const first = await fetchPage(1)
    const totalPages = Math.min(EQUITY_MAX_PAGES, Math.ceil(first.count / EQUITY_PAGE_SIZE))
    const expected = Math.min(first.count, totalPages * EQUITY_PAGE_SIZE)
    const rawAll: unknown[] = [...first.data]
    for (let page = 2; page <= totalPages; page += 1) {
      const next = await fetchPage(page)
      rawAll.push(...next.data)
    }
    if (rawAll.length !== expected) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', 'float-chip equity incomplete rows (' + rawAll.length + ' != ' + expected + ')')
    }
    const map = new Map<string, EquityRow>()
    for (const item of rawAll) {
      if (!isRecord(item)) continue
      const endDate = String(item.END_DATE ?? '').slice(0, 10)
      const shares = Number(item.LISTED_A_SHARES)
      if (!isValidIsoDay(endDate) || !Number.isFinite(shares) || !(shares > 0)) continue
      map.set(endDate, { endDate, shares })
    }
    const rows = [...map.values()].sort((a, b) => (a.endDate < b.endDate ? -1 : a.endDate > b.endDate ? 1 : 0))
    await this.writeCached(key, 'equity', wireShort + '.json', rows)
    return rows
  }
}

let defaultService: FloatChipService | undefined
const optionsServices = new WeakMap<object, FloatChipService>()

function serviceFor(options?: FloatChipServiceOptions): FloatChipService {
  if (options === undefined) {
    defaultService ??= new FloatChipService()
    return defaultService
  }
  const hit = optionsServices.get(options)
  if (hit !== undefined) return hit
  const created = new FloatChipService(options)
  optionsServices.set(options, created)
  return created
}

export async function fetchFloatChipConcentration(
  symbol: string,
  options?: FloatChipServiceOptions,
): Promise<FloatChipConcentrationHistory> {
  return serviceFor(options).getFloatChipConcentration(symbol)
}

export function createFloatChipResolveAux(
  fetcher?: (symbol: string) => Promise<FloatChipConcentrationHistory>,
): FloatChipResolveAux {
  const fetchHistory = fetcher ?? ((symbol: string) => fetchFloatChipConcentration(symbol))
  return async (_keys, market, symbol) => {
    if (market !== 'cn') return undefined
    const history = await fetchHistory(symbol).catch(() => undefined)
    if (history === undefined || history.status !== 'ready' || history.points.length === 0) return undefined
    return {
      [FLOAT_CHIP_MAIN_AUX_KEY]: history.points.map(point => ({ date: point.date, value: point.mainFloatPct })),
      [FLOAT_CHIP_R0_AUX_KEY]: history.points.map(point => ({ date: point.date, value: point.r0FloatPct })),
    }
  }
}

export { FLOAT_CHIP_AUX_KEYS, FLOAT_CHIP_MAIN_AUX_KEY, FLOAT_CHIP_R0_AUX_KEY, DEFAULT_FLOAT_CHIP_WINDOW }
