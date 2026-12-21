/**
 * 「筹码集中度」A 股数据层：个股量价换手推演与 ETF 份额/净值分离模型取数、缓存与回填状态机。
 *
 * 分层说明：不进 MarketDataService 行情路由（避开 routeAllows 门控），由桥 /chip-concentration
 * 与 kit-cn 的 cn_get_indicators resolveAux 直接调用。
 * - 日 K 与换手率同源：主用东财 push2his（fqt=1 与 fqt=0 整段同源，f61 换手率），限速 >=250ms、
 *   有界重试（1 次补试）与 30s 内存负缓存；不可达时整段同源回落腾讯 newfqkline 不复权 day
 *   （换手率取 idx 7、成交额 idx 8 万元；腾讯 qfq 为减法扣息且深历史出现负价/压缩失真，故用
 *   row[6].FHcontent 除权除息元数据自上市首根前向构造恒正的上市锚定连续乘法复权序列），绝不跨源拼接。
 *   盘中（todaySh > settled）磁盘 K 线缓存在 60s TTL 到期时只对同一 source 拉小尾页 SWR 刷新 forming bar。
 * - ETF 份额：交易所级按日全市场份额落盘 <root>/etf-shares/{sse,szse}/YYYY-MM-DD.json（union by code
 *   合并 + 原子 tmp+rename 写）；SZSE 用 ≤3 个月 xlsx 窗口并记录 szse-windows.json。
 * - ETF 净值：天天基金 pingzhongdata Data_netWorthTrend（UTC+8 零点 epoch 换算 YYYY-MM-DD），
 *   落 <root>/nav/<code>.json（{ dates, fetchedThrough }）。
 * - 回填与披露尾宽限：非白名单/非收录标的返回空 points；净值/份额仅在右端尾部 ≤5 个交易日未披露
 *   （QDII T+1 净值、傍晚份额/净值披露滞后）时立即出连续前缀正式点并后台节流补刷；存在中间洞或
 *   超宽限缺口时才回填，补抓后仍缺记带 5 分钟 TTL 的错误供后续请求抛出，过期或盘上补齐后自动恢复。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ChipConcentrationHistory, ChipConcentrationPoint } from '@dshtrading/api'
import { isRecord, toFiniteNumber, TradingServiceError } from '@dshtrading/api/connector-kit'
import { dshHomeDir, writeJsonAtomic } from '@dshtrading/dsh-home'
import {
  CHIP_CONCENTRATION_ALGO_VERSION, ETF_CHIP_WARMUP_DAYS, STOCK_CHIP_WARMUP_DAYS,
  computeEtfChipConcentration, computeStockChipConcentration,
  type ChipEtfDayInput, type ChipStockDayInput,
} from '@dshtrading/indicators'
import {
  ETF_RESCUE_START_DATE, addDays, isTradingDate, parseSseEtfShares, parseSzseEtfShares, tradingDateMs,
} from './etf-rescue.js'
import { runBounded } from './etf-rescue-cache.js'
import { groupSzseWindows, lastSettledDate, shanghaiDate } from './etf-rescue-service.js'

export const CHIP_CONCENTRATION_CACHE_DIR = 'chip-concentration'
export const CHIP_CONCENTRATION_LOG_PREFIX = '[dsh-trading/kit-cn/chip-concentration] failed to atomic flush to'
export const CHIP_REQUEST_MIN_INTERVAL_MS = 250
export const CHIP_NEGATIVE_CACHE_TTL_MS = 30_000
export const CHIP_LIVE_KLINE_TTL_MS = 60_000
export const ETF_TAIL_PUBLISH_GRACE_DAYS = 5
export const BACKFILL_ERROR_TTL_MS = 5 * 60 * 1000
export const ETF_TAIL_REFRESH_THROTTLE_MS = 30_000
export const CHIP_RIGHTS_CACHE_TTL_MS = 24 * 3600_000
const DEFAULT_TIMEOUT_MS = 30_000
const SZSE_TIMEOUT_MS = 120_000
const KLINE_ATTEMPTS = 2
const BACKFILL_CONCURRENCY = 4
const DISK_READ_CONCURRENCY = 16
const TENCENT_PAGE_SIZE = 640
const TENCENT_MAX_PAGES = 20
const TAIL_KLINE_COUNT = 10
const BROWSER_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36'

export interface ChipConcentrationOptions {
  readonly fetchImpl?: typeof fetch | undefined
  /** 缓存根目录覆盖（默认 <dshHome>/chip-concentration）；测试传 mkdtemp 临时目录。 */
  readonly rootDir?: string | undefined
  readonly env?: Record<string, string | undefined> | undefined
  readonly now?: (() => Date) | undefined
  /** 节流/退避等待注入（默认 setTimeout Promise；测试传空函数同步驱动）。 */
  readonly pause?: ((ms: number) => Promise<void>) | undefined
  readonly minIntervalMs?: number | undefined
  readonly timeoutMs?: number | undefined
  /** 盘中磁盘 K 线缓存的 forming bar SWR 刷新间隔（默认 60_000ms）。 */
  readonly liveKlineTtlMs?: number | undefined
  /** 回填终态错误缓存 TTL（默认 5 分钟，过期后允许重新触发回填）。 */
  readonly backfillErrorTtlMs?: number | undefined
  /** 可选测试/钩子起点覆盖：只允许把 ETF 计算起点向后收窄，不改生产默认 max(上市日, 2023-01-01)。 */
  readonly etfStartDate?: string | undefined
}

export interface ChipConcentrationCacheOptions {
  readonly rootDir?: string | undefined
  readonly env?: Record<string, string | undefined> | undefined
}

export type ChipShareExchange = 'sse' | 'szse'
export type ChipKlineSource = 'eastmoney' | 'tencent'

export interface ChipRightsIssue {
  readonly date: string
  readonly ratio: number
  readonly price: number
}

export interface ChipKlineBar {
  readonly date: string
  readonly openQ: number
  readonly highQ: number
  readonly lowQ: number
  readonly closeQ: number
  readonly closeRaw: number
  readonly volumeShares: number
  readonly vwapRaw?: number | undefined
  readonly turnoverRate?: number | undefined
}

export interface CachedChipKlines {
  readonly source: ChipKlineSource
  readonly fetchedThrough: string
  readonly fetchedAtMs?: number | undefined
  readonly bars: ChipKlineBar[]
}

export interface CachedChipNav {
  readonly dates: Record<string, number>
  readonly fetchedThrough: string
}

export interface SzseWindowRange {
  readonly start: string
  readonly end: string
}

interface CachedComputedChip {
  readonly algorithmVersion: number
  readonly mode: 'stock' | 'etf'
  readonly fingerprint: string
  readonly points: ChipConcentrationPoint[]
}

export interface ChipSymbolResolution {
  readonly code: string
  readonly exchange: 'SH' | 'SZ'
  readonly canonical: string
  readonly wire: string
  readonly secid: string
  readonly mode?: 'stock' | 'etf' | undefined
  readonly shareExchange?: ChipShareExchange | undefined
}

const defaultPause = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })
const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

async function readJsonFile(filePath: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(filePath, 'utf8')) as unknown
  } catch {
    return undefined
  }
}

function finitePositiveMap(value: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (!isRecord(value)) return out
  for (const [k, raw] of Object.entries(value)) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) out[k] = raw
  }
  return out
}

function optionalNonNegative(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '' || value === '-') return undefined
  const n = toFiniteNumber(value)
  return n !== undefined && n >= 0 ? n : undefined
}

function isSseChipEtfCode(code: string): boolean {
  return /^(?:51|56|58)\d{4}$/.test(code)
}

function isSzseChipEtfCode(code: string): boolean {
  return /^15\d{4}$/.test(code)
}

/**
 * 解析 A 股代码并判定白名单模式：个股沪 60/68、深 00/30；ETF 沪 51/56/58、深 15。
 * 支持 600519 / 600519.SH / 600519.SS / sh600519 等写法，统一归一到 canonical（如 600519.SH）。
 * 000300.SH 指数、501xxx / 16xxxx LOF、8/4/92 北交所等前缀或交易所不匹配的标的 mode 缺席。
 */
export function resolveChipCnSymbol(symbol: string): ChipSymbolResolution | undefined {
  const clean = symbol.trim().toLowerCase()
  const m = /^(?:(sh|sz)(\d{6})|(\d{6})(?:\.(sh|ss|sz))?)$/.exec(clean)
  if (m === null) return undefined
  const code = (m[2] ?? m[3]) as string
  const explicit = m[1] ?? m[4]
  const exchange: 'SH' | 'SZ' = explicit !== undefined
    ? (explicit === 'sz' ? 'SZ' : 'SH')
    : (/^(?:6|5|9)/.test(code) ? 'SH' : 'SZ')
  const base = {
    code,
    exchange,
    canonical: `${code}.${exchange}`,
    wire: `${exchange.toLowerCase()}${code}`,
    secid: `${exchange === 'SH' ? '1' : '0'}.${code}`,
  }
  if ((exchange === 'SH' && /^(?:60|68)/.test(code)) || (exchange === 'SZ' && /^(?:00|30)/.test(code))) {
    return { ...base, mode: 'stock' }
  }
  if (exchange === 'SH' && isSseChipEtfCode(code)) return { ...base, mode: 'etf', shareExchange: 'sse' }
  if (exchange === 'SZ' && isSzseChipEtfCode(code)) return { ...base, mode: 'etf', shareExchange: 'szse' }
  return base
}

function unsupportedHistory(symbol: string): ChipConcentrationHistory {
  return { symbol, algorithmVersion: CHIP_CONCENTRATION_ALGO_VERSION, source: '', status: 'ready', points: [] }
}

export const chipConcentrationCacheDir = (env: Record<string, string | undefined> = process.env): string =>
  join(dshHomeDir(env), CHIP_CONCENTRATION_CACHE_DIR)

function sanitizeKlineBars(value: unknown): ChipKlineBar[] {
  if (!Array.isArray(value)) return []
  const byDate = new Map<string, ChipKlineBar>()
  for (const raw of value) {
    if (!isRecord(raw)) continue
    const date = typeof raw.date === 'string' ? raw.date : ''
    const openQ = toFiniteNumber(raw.openQ), highQ = toFiniteNumber(raw.highQ)
    const lowQ = toFiniteNumber(raw.lowQ), closeQ = toFiniteNumber(raw.closeQ), closeRaw = toFiniteNumber(raw.closeRaw)
    const volumeShares = toFiniteNumber(raw.volumeShares)
    if (!isTradingDate(date) || openQ === undefined || openQ <= 0 || highQ === undefined || highQ <= 0
      || lowQ === undefined || lowQ <= 0 || closeQ === undefined || closeQ <= 0 || closeRaw === undefined || closeRaw <= 0
      || volumeShares === undefined || volumeShares < 0) continue
    const vwapRaw = typeof raw.vwapRaw === 'number' && Number.isFinite(raw.vwapRaw) && raw.vwapRaw > 0 ? raw.vwapRaw : undefined
    const turnoverRate = typeof raw.turnoverRate === 'number' && Number.isFinite(raw.turnoverRate) && raw.turnoverRate >= 0
      ? raw.turnoverRate : undefined
    byDate.set(date, {
      date, openQ, highQ, lowQ, closeQ, closeRaw, volumeShares,
      ...(vwapRaw !== undefined ? { vwapRaw } : {}),
      ...(turnoverRate !== undefined ? { turnoverRate } : {}),
    })
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
}

/** 本地磁盘缓存（全部经 writeJsonAtomic 原子 tmp+rename 落盘，按文件串行写避免并发丢合并）。 */
export class ChipConcentrationCache {
  readonly root: string
  private readonly fileWriteChains = new Map<string, Promise<void>>()

  constructor(options: ChipConcentrationCacheOptions = {}) {
    this.root = options.rootDir ?? chipConcentrationCacheDir(options.env ?? process.env)
  }

  private async runSerial(filePath: string, task: () => Promise<void>): Promise<void> {
    const prev = this.fileWriteChains.get(filePath) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(task)
    this.fileWriteChains.set(filePath, next)
    try {
      await next
    } finally {
      if (this.fileWriteChains.get(filePath) === next) this.fileWriteChains.delete(filePath)
    }
  }

  private writeSerial(filePath: string, payload: unknown): Promise<void> {
    return this.runSerial(filePath, () => writeJsonAtomic(filePath, payload, CHIP_CONCENTRATION_LOG_PREFIX))
  }

  private sharesPath(exchange: ChipShareExchange, date: string): string {
    return join(this.root, 'etf-shares', exchange, `${date}.json`)
  }

  async readShares(exchange: ChipShareExchange, date: string): Promise<Record<string, number> | undefined> {
    const raw = await readJsonFile(this.sharesPath(exchange, date))
    if (!isRecord(raw) || !isRecord(raw.shares)) return undefined
    return finitePositiveMap(raw.shares)
  }

  async hasSharesFile(exchange: ChipShareExchange, date: string): Promise<boolean> {
    return (await this.readShares(exchange, date)) !== undefined
  }

  /** 合并写入某日份额：与盘上已有 code 取并集，绝不丢已有 code。 */
  async writeSharesMerged(exchange: ChipShareExchange, date: string, shares: Record<string, number>): Promise<Record<string, number>> {
    let merged: Record<string, number> = {}
    const prev = this.fileWriteChains.get(this.sharesPath(exchange, date)) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(async () => {
      const filePath = this.sharesPath(exchange, date)
      const existingRaw = await readJsonFile(filePath)
      const existing = isRecord(existingRaw) && isRecord(existingRaw.shares) ? finitePositiveMap(existingRaw.shares) : {}
      merged = { ...existing, ...finitePositiveMap(shares) }
      await writeJsonAtomic(filePath, { exchange, date, shares: merged }, CHIP_CONCENTRATION_LOG_PREFIX)
    })
    this.fileWriteChains.set(this.sharesPath(exchange, date), next)
    try {
      await next
    } finally {
      if (this.fileWriteChains.get(this.sharesPath(exchange, date)) === next) this.fileWriteChains.delete(this.sharesPath(exchange, date))
    }
    return merged
  }

  async readSzseWindows(): Promise<SzseWindowRange[]> {
    const raw = await readJsonFile(join(this.root, 'etf-shares', 'szse-windows.json'))
    if (!isRecord(raw) || !Array.isArray(raw.windows)) return []
    const out: SzseWindowRange[] = []
    for (const item of raw.windows) {
      if (isRecord(item) && typeof item.start === 'string' && typeof item.end === 'string'
        && isTradingDate(item.start) && isTradingDate(item.end) && item.start <= item.end) {
        out.push({ start: item.start, end: item.end })
      }
    }
    return mergeWindows(out)
  }

  async addSzseWindow(range: SzseWindowRange): Promise<void> {
    const filePath = join(this.root, 'etf-shares', 'szse-windows.json')
    await this.runSerial(filePath, async () => {
      const existing = await this.readSzseWindows()
      await writeJsonAtomic(filePath, { windows: mergeWindows([...existing, range]) }, CHIP_CONCENTRATION_LOG_PREFIX)
    })
  }

  async readNav(code: string): Promise<CachedChipNav | undefined> {
    const raw = await readJsonFile(join(this.root, 'nav', `${code}.json`))
    if (!isRecord(raw) || typeof raw.fetchedThrough !== 'string') return undefined
    return { dates: finitePositiveMap(raw.dates), fetchedThrough: raw.fetchedThrough }
  }

  writeNav(code: string, payload: CachedChipNav): Promise<void> {
    return this.writeSerial(join(this.root, 'nav', `${code}.json`), { dates: payload.dates, fetchedThrough: payload.fetchedThrough })
  }

  async readKlines(code: string, source: ChipKlineSource): Promise<CachedChipKlines | undefined> {
    const raw = await readJsonFile(join(this.root, 'klines', `${code}-${source}.json`))
    if (!isRecord(raw) || raw.source !== source || typeof raw.fetchedThrough !== 'string') return undefined
    const fetchedAtMs = typeof raw.fetchedAtMs === 'number' && Number.isFinite(raw.fetchedAtMs) && raw.fetchedAtMs >= 0 ? raw.fetchedAtMs : 0
    return { source, fetchedThrough: raw.fetchedThrough, fetchedAtMs, bars: sanitizeKlineBars(raw.bars) }
  }

  async writeKlines(code: string, payload: CachedChipKlines): Promise<void> {
    return this.writeKlinesSerial(code, payload, false)
  }

  /** 整体替换写盘：用于全量重拉结果，保证不残留本次全量已不含的旧日期 bar。 */
  async replaceKlines(code: string, payload: CachedChipKlines): Promise<void> {
    return this.writeKlinesSerial(code, payload, true)
  }

  private writeKlinesSerial(code: string, payload: CachedChipKlines, replace: boolean): Promise<void> {
    const filePath = join(this.root, 'klines', `${code}-${payload.source}.json`)
    return this.runSerial(filePath, async () => {
      const existing = replace ? undefined : await this.readKlines(code, payload.source)
      const byDate = new Map<string, ChipKlineBar>()
      for (const bar of existing?.bars ?? []) byDate.set(bar.date, bar)
      for (const bar of payload.bars) byDate.set(bar.date, bar)
      const mergedBars = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
      const prevThrough = existing?.fetchedThrough ?? ''
      await writeJsonAtomic(filePath, {
        source: payload.source,
        fetchedThrough: payload.fetchedThrough > prevThrough ? payload.fetchedThrough : prevThrough,
        fetchedAtMs: payload.fetchedAtMs ?? 0,
        bars: mergedBars,
      }, CHIP_CONCENTRATION_LOG_PREFIX)
    })
  }

  async readRights(code: string): Promise<{ issues: ChipRightsIssue[]; fetchedAtMs: number } | undefined> {
    const raw = await readJsonFile(join(this.root, 'rights', `${code}.json`))
    if (!isRecord(raw) || !Array.isArray(raw.issues) || typeof raw.fetchedAtMs !== 'number' || !Number.isFinite(raw.fetchedAtMs)) return undefined
    const issues = sanitizeRightsList(raw.issues)
    return { issues, fetchedAtMs: raw.fetchedAtMs }
  }

  writeRights(code: string, payload: { issues: readonly ChipRightsIssue[]; fetchedAtMs: number }): Promise<void> {
    return this.writeSerial(join(this.root, 'rights', `${code}.json`), { issues: payload.issues, fetchedAtMs: payload.fetchedAtMs })
  }

  async readComputed(code: string): Promise<CachedComputedChip | undefined> {
    const raw = await readJsonFile(join(this.root, 'computed', `${code}.json`))
    if (!isRecord(raw) || raw.algorithmVersion !== CHIP_CONCENTRATION_ALGO_VERSION
      || (raw.mode !== 'stock' && raw.mode !== 'etf') || typeof raw.fingerprint !== 'string' || !Array.isArray(raw.points)) return undefined
    const points: ChipConcentrationPoint[] = []
    for (const item of raw.points) {
      if (!isRecord(item) || typeof item.date !== 'number' || !Number.isFinite(item.date)
        || typeof item.conc90 !== 'number' || !Number.isFinite(item.conc90)
        || typeof item.conc70 !== 'number' || !Number.isFinite(item.conc70)) return undefined
      points.push({ date: item.date, conc90: item.conc90, conc70: item.conc70 })
    }
    return { algorithmVersion: CHIP_CONCENTRATION_ALGO_VERSION, mode: raw.mode, fingerprint: raw.fingerprint, points }
  }

  writeComputed(code: string, payload: CachedComputedChip): Promise<void> {
    return this.writeSerial(join(this.root, 'computed', `${code}.json`), {
      algorithmVersion: CHIP_CONCENTRATION_ALGO_VERSION, mode: payload.mode, fingerprint: payload.fingerprint, points: payload.points,
    })
  }
}

function mergeWindows(windows: readonly SzseWindowRange[]): SzseWindowRange[] {
  const sorted = [...windows].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.end < b.end ? -1 : 1))
  const out: SzseWindowRange[] = []
  for (const w of sorted) {
    const last = out[out.length - 1]
    if (last !== undefined && w.start <= addDays(last.end, 1)) {
      if (w.end > last.end) out[out.length - 1] = { start: last.start, end: w.end }
    } else {
      out.push({ start: w.start, end: w.end })
    }
  }
  return out
}

/** 东财 push2his 单条 kline 解析结果（f51 日期, f52 开, f53 收, f54 高, f55 低, f56 量手, f57 额元, f61 换手%）。 */
export interface ChipRawKlineBar {
  readonly date: string
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly volumeLots: number
  readonly vwapRaw?: number | undefined
  readonly turnoverRate?: number | undefined
  readonly fhContent?: string | undefined
}

function parseEastmoneyKlinePayload(payload: unknown): { empty: boolean; bars: ChipRawKlineBar[] } {
  const data = isRecord(payload) ? payload.data : undefined
  if (data === null || data === undefined) return { empty: true, bars: [] }
  if (!isRecord(data) || !Array.isArray(data.klines)) {
    throw new TradingServiceError('TRADING_UPSTREAM_ERROR', 'chip-concentration eastmoney kline payload missing data.klines')
  }
  const bars: ChipRawKlineBar[] = []
  for (const line of data.klines) {
    if (typeof line !== 'string') continue
    const p = line.split(',')
    const date = (p[0] ?? '').trim()
    const open = Number(p[1]), close = Number(p[2]), high = Number(p[3]), low = Number(p[4]), volumeLots = Number(p[5])
    if (!isTradingDate(date) || ![open, close, high, low, volumeLots].every(Number.isFinite)
      || open <= 0 || close <= 0 || high <= 0 || low <= 0 || volumeLots < 0) continue
    const amountYuan = Number(p[6])
    const vwapRaw = volumeLots > 0 && Number.isFinite(amountYuan) && amountYuan > 0
      ? amountYuan / (volumeLots * 100) : undefined
    const turnoverRate = optionalNonNegative(p[7])
    bars.push({
      date, open, high, low, close, volumeLots,
      ...(vwapRaw !== undefined ? { vwapRaw } : {}),
      ...(turnoverRate !== undefined ? { turnoverRate } : {}),
    })
  }
  return { empty: false, bars }
}

/**
 * 腾讯 newfqkline 行解析：下标 0 日期, 1 开, 2 收, 3 高, 4 低, 5 量(手), 7 换手率(%), 8 成交额(万元)。
 * 真实成交均价 vwapRaw = (amountWan × 10000) / (volumeLots × 100) = amountWan × 100 / volumeLots。
 */
function parseTencentChipPage(payload: unknown, quoteKey: string, fq: 'qfq' | ''): { rawCount: number; bars: ChipRawKlineBar[] } {
  const msg = isRecord(payload) && typeof payload.msg === 'string' ? payload.msg.trim() : ''
  if (msg !== '') throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `chip-concentration tencent kline msg: ${msg}`)
  const data = isRecord(payload) ? payload.data : undefined
  const series = isRecord(data) ? data[quoteKey] : undefined
  if (!isRecord(series)) return { rawCount: 0, bars: [] }
  const key = fq === 'qfq' ? 'qfqday' : 'day'
  const list = Array.isArray(series[key]) ? series[key] as unknown[] : []
  const bars: ChipRawKlineBar[] = []
  for (const raw of list) {
    if (!Array.isArray(raw)) continue
    const date = typeof raw[0] === 'string' ? raw[0].trim() : ''
    const open = Number(raw[1]), close = Number(raw[2]), high = Number(raw[3]), low = Number(raw[4]), volumeLots = Number(raw[5])
    if (!isTradingDate(date) || ![open, close, high, low, volumeLots].every(Number.isFinite)
      || open <= 0 || close <= 0 || high <= 0 || low <= 0 || volumeLots < 0) continue
    const amountWan = Number(raw[8])
    const vwapRaw = volumeLots > 0 && Number.isFinite(amountWan) && amountWan > 0
      ? (amountWan * 100) / volumeLots : undefined
    const turnoverRate = optionalNonNegative(raw[7])
    const fhContent = isRecord(raw[6]) && typeof raw[6].FHcontent === 'string' && raw[6].FHcontent.trim() !== ''
      ? raw[6].FHcontent.trim() : undefined
    bars.push({
      date, open, high, low, close, volumeLots,
      ...(vwapRaw !== undefined ? { vwapRaw } : {}),
      ...(turnoverRate !== undefined ? { turnoverRate } : {}),
      ...(fhContent !== undefined ? { fhContent } : {}),
    })
  }
  return { rawCount: list.length, bars }
}

export function parseTencentChipKlinePayload(payload: unknown, quoteKey: string, fq: 'qfq' | ''): ChipRawKlineBar[] {
  return parseTencentChipPage(payload, quoteKey, fq).bars
}

/**
 * 解析腾讯除权除息说明 FHcontent（支持一条公告含多笔派息/送转与任意基准股数 N，如
 * "10派61.71元"、"10转3股, 10派3元"、"增加特别派息10派219.1元, 10派308.76元"、"20派60元"），
 * 返回每股现金红利与每股送转比例之和（amount/base 逐段累加，与交易所除权参考价公式配套）。
 */
export function parseTencentFhContent(fhContent: string | undefined): { divPerShare: number; bonusPerShare: number } {
  if (typeof fhContent !== 'string' || fhContent === '') return { divPerShare: 0, bonusPerShare: 0 }
  const sumRatios = (re: RegExp): number => {
    let sum = 0
    for (const m of fhContent.matchAll(re)) {
      const base = Number(m[1])
      const amount = Number(m[2])
      if (!Number.isFinite(base) || !Number.isFinite(amount) || base <= 0 || amount <= 0) continue
      sum += amount / base
    }
    return sum
  }
  const divPerShare = sumRatios(/(\d+(?:\.\d+)?)\s*派\s*(\d+(?:\.\d+)?)\s*元/g)
  const songPerShare = sumRatios(/(\d+(?:\.\d+)?)\s*送\s*(\d+(?:\.\d+)?)(?:\s*股)?/g)
  const zhuanPerShare = sumRatios(/(\d+(?:\.\d+)?)\s*转(?:增)?\s*(\d+(?:\.\d+)?)(?:\s*股)?/g)
  return { divPerShare, bonusPerShare: songPerShare + zhuanPerShare }
}

function sanitizeRightsList(value: unknown): ChipRightsIssue[] {
  if (!Array.isArray(value)) return []
  const byDate = new Map<string, ChipRightsIssue>()
  for (const item of value) {
    if (!isRecord(item)) continue
    const date = typeof item.date === 'string' ? item.date : ''
    const ratio = typeof item.ratio === 'number' ? item.ratio : Number.NaN
    const price = typeof item.price === 'number' ? item.price : Number.NaN
    if (!isTradingDate(date) || !Number.isFinite(ratio) || ratio <= 0 || !Number.isFinite(price) || price <= 0) continue
    byDate.set(date, { date, ratio, price })
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
}

/**
 * 解析东财 F10 配股明细 PageAjax 的 pgmx 数组：EX_DIVIDEND_DATEE（双 E）除权日、ISSUE_PRICE 每股配股价、
 * EVENT_EXPLAIN（如「每10股配3股」「每10股配2.37股」）解析配股比例；按 date 升序去重，非法行跳过。
 */
export function parseEastmoneyRightsIssues(payload: unknown): ChipRightsIssue[] {
  const list = isRecord(payload) && Array.isArray(payload.pgmx) ? payload.pgmx : []
  const byDate = new Map<string, ChipRightsIssue>()
  for (const raw of list) {
    if (!isRecord(raw)) continue
    const date = String(raw.EX_DIVIDEND_DATEE ?? '').slice(0, 10)
    const price = Number(raw.ISSUE_PRICE)
    if (!isTradingDate(date) || !Number.isFinite(price) || price <= 0) continue
    const explain = typeof raw.EVENT_EXPLAIN === 'string' ? raw.EVENT_EXPLAIN : ''
    let ratio = Number.NaN
    const primary = /每\s*(\d+(?:\.\d+)?)\s*股\s*配\s*(\d+(?:\.\d+)?)\s*股/.exec(explain)
    if (primary !== null && primary[1] !== undefined && primary[2] !== undefined) {
      const base = Number(primary[1])
      if (base > 0) ratio = Number(primary[2]) / base
    } else {
      const fallback = /配\s*(\d+(?:\.\d+)?)\s*股/.exec(explain)
      if (fallback !== null && fallback[1] !== undefined) ratio = Number(fallback[1]) / 10
    }
    if (!Number.isFinite(ratio) || ratio <= 0) continue
    // 消除二进制除法 1 ULP 抖动（如 2.37/10 -> 0.23700000000000002 归一为精确字面量 0.237）
    const cleanRatio = Number(ratio.toFixed(12))
    if (!Number.isFinite(cleanRatio) || cleanRatio <= 0) continue
    byDate.set(date, { date, ratio: cleanRatio, price })
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
}

/**
 * 东财尾页 SWR 因子一致性检查：重叠日 qfq 收盘比值与 raw 收盘相对差都必须在 ±1e-6 内，且重叠数 > 0；
 * 否则视为发生除权因子重锚定或历史数据修订，调用方须放弃尾页拼接改为全量重拉。
 */
export function isEastmoneyTailFactorConsistent(
  cachedBars: readonly ChipKlineBar[],
  tailAligned: readonly ChipKlineBar[],
): boolean {
  const cachedByDate = new Map<string, ChipKlineBar>()
  for (const b of cachedBars) cachedByDate.set(b.date, b)
  let overlapCount = 0
  for (const t of tailAligned) {
    const c = cachedByDate.get(t.date)
    if (c === undefined) continue
    overlapCount += 1
    if (!(c.closeQ > 0) || !(c.closeRaw > 0)) return false
    const ratioQ = t.closeQ / c.closeQ
    if (!Number.isFinite(ratioQ) || Math.abs(ratioQ - 1) >= 1e-6) return false
    const rawDiff = Math.abs(t.closeRaw - c.closeRaw) / c.closeRaw
    if (!Number.isFinite(rawDiff) || rawDiff >= 1e-6) return false
  }
  return overlapCount > 0
}

function nextScaleFactor(scale: number, prevCloseRaw: number, bar: ChipRawKlineBar, rightsByDate: ReadonlyMap<string, ChipRightsIssue>): number {
  if (!(prevCloseRaw > 0)) return scale
  const { divPerShare, bonusPerShare } = parseTencentFhContent(bar.fhContent)
  const right = rightsByDate.get(bar.date)
  const rightsRatio = right !== undefined && right.ratio > 0 ? right.ratio : 0
  const rightsPrice = right !== undefined && right.price > 0 ? right.price : 0
  if (divPerShare <= 0 && bonusPerShare <= 0 && rightsRatio <= 0) return scale
  // 完整交易所除权参考价：现金分红、送转股与配股（含配股缴款分子项）合并计算。
  const exRef = (prevCloseRaw - divPerShare + rightsRatio * rightsPrice) / (1 + bonusPerShare + rightsRatio)
  if (!Number.isFinite(exRef) || exRef <= 0) return scale
  return scale * (prevCloseRaw / exRef)
}

function scaledKlineBar(bar: ChipRawKlineBar, scale: number): ChipKlineBar {
  return {
    date: bar.date,
    openQ: bar.open * scale,
    highQ: bar.high * scale,
    lowQ: bar.low * scale,
    closeQ: bar.close * scale,
    closeRaw: bar.close,
    volumeShares: bar.volumeLots * 100,
    ...(bar.vwapRaw !== undefined ? { vwapRaw: bar.vwapRaw } : {}),
    ...(bar.turnoverRate !== undefined ? { turnoverRate: bar.turnoverRate } : {}),
  }
}

function isValidRawBar(b: ChipRawKlineBar): boolean {
  return isTradingDate(b.date) && [b.open, b.close, b.high, b.low].every(v => Number.isFinite(v) && v > 0)
}

/**
 * 用腾讯同源不复权 OHLC/量额/换手率 + FHcontent 除权除息信息构造上市锚定的连续乘法复权坐标。
 *
 * 为什么不用腾讯 qfq 字段本身：实测 600519 在 2016 年以前腾讯 qfq 为减法累计扣息（出现 -47 元
 * 负价格，2002 年 OHLC 被压缩在 -339.6 附近失真），无法进对数价格格或取 f_t = C_qfq/C_raw。
 * 本函数自序列首根（scale=1）向前递推：非除权日严格保持原始价格比，除权日按交易所除权参考价
 * exRef = (prevClose - divPerShare)/(1 + bonusPerShare) 以 prevClose/exRef 缩放 scale，所得
 * closeQ 恒正、除权日连续、只依赖前缀 bars[0..t]（前缀截断逐 bit 不变）；C90/C70 为比值，
 * 对整体锚点缩放不变，f_t = closeQ/closeRaw = scale 逐日独立。
 */
export function buildTencentForwardAdjustedBars(
  rawBars: readonly ChipRawKlineBar[],
  rightsIssues: readonly ChipRightsIssue[] = [],
): ChipKlineBar[] {
  const rightsByDate = new Map(rightsIssues.map(r => [r.date, r]))
  const sorted = [...rawBars].filter(isValidRawBar).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  const out: ChipKlineBar[] = []
  let scale = 1
  let prevClose = 0
  for (const bar of sorted) {
    if (prevClose > 0) scale = nextScaleFactor(scale, prevClose, bar, rightsByDate)
    prevClose = bar.close
    out.push(scaledKlineBar(bar, scale))
  }
  return out
}

/**
 * 盘中尾页小批量 SWR 合并纯函数：以缓存序列中紧接尾页最早日期之前那根 bar 的复权因子
 * closeQ/closeRaw 为起始 scale、其 closeRaw 为起始 prevClose，逐日向后推 scale 转换尾页 bar，
 * 再按 date 覆盖合并进缓存 bars（不动更早的已缓存历史 bar）。找不到锚点时返回 undefined。
 */
export function mergeTencentTailKlines(
  cachedBars: readonly ChipKlineBar[],
  rawTailBars: readonly ChipRawKlineBar[],
  rightsIssues: readonly ChipRightsIssue[] = [],
): ChipKlineBar[] | undefined {
  const sortedTail = [...rawTailBars].filter(isValidRawBar).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  if (sortedTail.length === 0) return [...cachedBars]
  const tailMinDate = (sortedTail[0] as ChipRawKlineBar).date
  let anchorIdx = -1
  for (let i = 0; i < cachedBars.length; i += 1) {
    if ((cachedBars[i] as ChipKlineBar).date < tailMinDate) anchorIdx = i
    else break
  }
  if (anchorIdx < 0) return undefined
  const anchor = cachedBars[anchorIdx] as ChipKlineBar
  if (!(anchor.closeRaw > 0) || !(anchor.closeQ > 0)) return undefined
  const rightsByDate = new Map(rightsIssues.map(r => [r.date, r]))
  let scale = anchor.closeQ / anchor.closeRaw
  let prevClose = anchor.closeRaw
  const byDate = new Map<string, ChipKlineBar>()
  for (const b of cachedBars) byDate.set(b.date, b)
  for (const bar of sortedTail) {
    scale = nextScaleFactor(scale, prevClose, bar, rightsByDate)
    prevClose = bar.close
    byDate.set(bar.date, scaledKlineBar(bar, scale))
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
}

/**
 * 天天基金 pingzhongdata 的 Data_netWorthTrend 解析：x 为上海零点 epoch ms（UTC 前一日 16:00），
 * 用 UTC+8 换算回真实交易日 YYYY-MM-DD（UTC 日历日会错前一天），过滤非有限或非正单位净值 y。
 */
export function parseFundNetWorthTrendJs(script: string): Record<string, number> {
  const m = /var Data_netWorthTrend\s*=\s*(\[[\s\S]*?\])\s*;/.exec(script)
    ?? /Data_netWorthTrend\s*=\s*(\[[\s\S]*?\])\s*;/.exec(script)
  if (m === null || m[1] === undefined) {
    throw new TradingServiceError('TRADING_UPSTREAM_ERROR', 'chip-concentration pingzhongdata missing Data_netWorthTrend')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(m[1]) as unknown
  } catch (error) {
    throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `chip-concentration Data_netWorthTrend invalid JSON: ${errorMessage(error)}`, error)
  }
  if (!Array.isArray(parsed)) throw new TradingServiceError('TRADING_UPSTREAM_ERROR', 'chip-concentration Data_netWorthTrend not array')
  const dates: Record<string, number> = {}
  for (const item of parsed) {
    if (!isRecord(item) || typeof item.x !== 'number' || !Number.isFinite(item.x)) continue
    const nav = item.y
    if (typeof nav !== 'number' || !Number.isFinite(nav) || nav <= 0) continue
    const date = new Date(item.x + 8 * 3_600_000).toISOString().slice(0, 10)
    if (isTradingDate(date)) dates[date] = nav
  }
  return dates
}

/** 对齐前复权与不复权序列：按 date 建 Map 一一对齐，缺 rawClose 的日期直接剔除，不串位。 */
export function alignQfqAndRawChipBars(
  qfq: readonly ChipRawKlineBar[],
  raw: readonly ChipRawKlineBar[],
): ChipKlineBar[] {
  const rawByDate = new Map<string, ChipRawKlineBar>()
  for (const r of raw) rawByDate.set(r.date, r)
  const byDate = new Map<string, ChipKlineBar>()
  for (const q of qfq) {
    const r = rawByDate.get(q.date)
    if (r === undefined || !(r.close > 0)) continue
    const vwapRaw = r.vwapRaw ?? q.vwapRaw
    const turnoverRate = r.turnoverRate ?? q.turnoverRate
    byDate.set(q.date, {
      date: q.date, openQ: q.open, highQ: q.high, lowQ: q.low, closeQ: q.close, closeRaw: r.close,
      volumeShares: r.volumeLots * 100,
      ...(vwapRaw !== undefined ? { vwapRaw } : {}),
      ...(turnoverRate !== undefined ? { turnoverRate } : {}),
    })
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
}

/** 对全部参与正式计算 bar 的核心字段做 64 位双通道哈希，确保历史任一根修订/重锚定都使旧结果缓存失效。 */
function barsFingerprintHash(bars: readonly ChipKlineBar[]): string {
    let h1 = 0x811c9dc5 >>> 0
    let h2 = 0x9e3779b1 >>> 0
    for (const b of bars) {
      const s = `${b.date},${b.openQ},${b.highQ},${b.lowQ},${b.closeQ},${b.closeRaw},${b.turnoverRate ?? '-'},${b.vwapRaw ?? '-'},${b.volumeShares};`
      for (let i = 0; i < s.length; i += 1) {
        const c = s.charCodeAt(i)
        h1 = Math.imul(h1 ^ c, 16777619) >>> 0
        h2 = Math.imul(h2 ^ c, 2246822519) >>> 0
      }
    }
    return `${bars.length}:${h1.toString(16)}:${h2.toString(16)}`
  }

function hashShareNavSeries(days: readonly string[], shares: ReadonlyMap<string, number>, navs: Readonly<Record<string, number>>): string {
  let h1 = 0x811c9dc5 >>> 0
  let h2 = 0x9e3779b1 >>> 0
  for (const d of days) {
    const s = `${d},${shares.get(d) ?? '-'},${navs[d] ?? '-'};`
    for (let i = 0; i < s.length; i += 1) {
      const c = s.charCodeAt(i)
      h1 = Math.imul(h1 ^ c, 16777619) >>> 0
      h2 = Math.imul(h2 ^ c, 2246822519) >>> 0
    }
  }
  return `${h1.toString(16)}:${h2.toString(16)}`
}

function toStockInput(bar: ChipKlineBar): ChipStockDayInput {
  return {
    date: tradingDateMs(bar.date), openQ: bar.openQ, highQ: bar.highQ, lowQ: bar.lowQ, closeQ: bar.closeQ,
    closeRaw: bar.closeRaw, volumeShares: bar.volumeShares,
    ...(bar.vwapRaw !== undefined ? { vwapRaw: bar.vwapRaw } : {}),
    ...(bar.turnoverRate !== undefined ? { turnoverRate: bar.turnoverRate } : {}),
  }
}

interface EtfReadiness {
  readonly total: number
  readonly done: number
  readonly sharesByDate: Map<string, number>
  readonly navDates: Record<string, number>
  readonly hasDailyFile: Set<string>
  readonly windows: SzseWindowRange[]
}

export interface EtfCompletenessSummary {
  readonly total: number
  readonly continuousPrefixLen: number
  readonly completeAll: boolean
  /** 严格纯右端尾缺：有正连续完整前缀、其后到末尾每一天都未完整且长度 <= ETF_TAIL_PUBLISH_GRACE_DAYS。 */
  readonly tailGraceOnly: boolean
}

/**
 * ETF 份额/净值完整性纯判定：从 T[0] 起算连续完整前缀长度 continuousPrefixLen（遇到第一个
 * S<=0/缺失 或 NAV<=0/缺失 即停）；completeAll 表示全覆盖；tailGraceOnly 要求 continuousPrefixLen > 0
 * 且 T[continuousPrefixLen..] 全部未完整且长度 <= ETF_TAIL_PUBLISH_GRACE_DAYS（中间洞不算纯尾缺）。
 */
export function analyzeEtfCompleteness(
  targetDays: readonly string[],
  sharesByDate: ReadonlyMap<string, number>,
  navDates: Readonly<Record<string, number>>,
): EtfCompletenessSummary {
  const total = targetDays.length
  const isReady = (d: string): boolean => (sharesByDate.get(d) ?? 0) > 0 && (navDates[d] ?? 0) > 0
  let prefix = 0
  while (prefix < total && isReady(targetDays[prefix] as string)) prefix += 1
  if (total > 0 && prefix === total) {
    return { total, continuousPrefixLen: prefix, completeAll: true, tailGraceOnly: false }
  }
  let tailGraceOnly = prefix > 0 && total - prefix <= ETF_TAIL_PUBLISH_GRACE_DAYS
  if (tailGraceOnly) {
    for (let i = prefix; i < total; i += 1) {
      if (isReady(targetDays[i] as string)) {
        tailGraceOnly = false
        break
      }
    }
  }
  return { total, continuousPrefixLen: prefix, completeAll: false, tailGraceOnly }
}

/**
 * forming 点严格邻接判定：formalPoints 非空且 forming 恰好是「最后一个正式点所在 bar」在 bars 中
 * 紧挨着的下一根日 K 时才允许拼到末尾，保证返回 points 在交易日序列上连续、绝不跨洞跳接。
 */
function isFormingAdjacentToFormal(
  formalPoints: readonly ChipConcentrationPoint[],
  bars: readonly ChipKlineBar[],
  forming: ChipKlineBar | undefined,
): forming is ChipKlineBar {
  if (forming === undefined || formalPoints.length === 0) return false
  const lastPoint = formalPoints[formalPoints.length - 1] as ChipConcentrationPoint
  const lastFormalBarIdx = bars.findLastIndex(b => tradingDateMs(b.date) === lastPoint.date)
  if (lastFormalBarIdx < 0) return false
  const formingBarIdx = bars.findLastIndex(b => b.date === forming.date)
  return formingBarIdx === lastFormalBarIdx + 1
}

/** 交易所 ETF 表收录安全阀：上市后有成交前半段多数目标日期已落份额文件但完全无该 code 且无一天出现过。 */
function isNonIncludedInExchange(targetDays: readonly string[], readiness: Pick<EtfReadiness, 'hasDailyFile' | 'sharesByDate'>): boolean {
  if (targetDays.length === 0) return false
  for (const d of targetDays) {
    if ((readiness.sharesByDate.get(d) ?? 0) > 0) return false
  }
  const firstHalfLen = Math.max(1, Math.ceil(targetDays.length / 2))
  let checked = 0
  for (let i = 0; i < firstHalfLen; i += 1) {
    if (readiness.hasDailyFile.has(targetDays[i] as string)) checked += 1
  }
  return checked >= Math.min(5, firstHalfLen) && checked * 2 >= firstHalfLen
}

function toUpstreamError(error: unknown, label: string): TradingServiceError {
  if (error instanceof TradingServiceError) return error
  return new TradingServiceError('TRADING_UPSTREAM_ERROR', `${label}: ${errorMessage(error)}`, error)
}

/** 筹码集中度数据服务：实例内自持负缓存、in-flight 合流、后台回填单例与终态错误。 */
export class ChipConcentrationService {
  readonly cache: ChipConcentrationCache
  private readonly fetchImpl: typeof fetch
  private readonly now: () => Date
  private readonly pause: (ms: number) => Promise<void>
  private readonly minIntervalMs: number
  private readonly timeoutMs: number
  private readonly liveKlineTtlMs: number
  private readonly backfillErrorTtlMs: number
  private readonly etfStartDateOverride: string | undefined

  private throttleTail: Promise<void> = Promise.resolve()
  private lastRequestStartMs = Number.NEGATIVE_INFINITY
  private eastmoneyDownUntilMs = 0
  private readonly totalFailureCache = new Map<string, { expiresAt: number; error: TradingServiceError }>()
  private readonly lastSourceByCode = new Map<string, ChipKlineSource>()
  private readonly inflightKlines = new Map<string, Promise<{ source: ChipKlineSource; bars: ChipKlineBar[] }>>()
  private readonly inflightShareDates = new Map<string, Promise<void>>()
  private readonly inflightSzseWindows = new Map<string, Promise<void>>()
  private readonly inflightNav = new Map<string, Promise<void>>()
  private readonly inflightRights = new Map<string, Promise<ChipRightsIssue[]>>()
  private readonly backfillTasks = new Map<string, Promise<void>>()
  private readonly backfillErrors = new Map<string, { error: TradingServiceError; failedAtMs: number }>()
  private readonly tailRefreshTasks = new Map<string, Promise<void>>()
  private readonly lastTailRefreshAtMs = new Map<string, number>()
  private readonly nonIncludedSymbols = new Set<string>()
  private readonly computedMemory = new Map<string, CachedComputedChip>()
  private szseWindowMetaQueue: Promise<void> = Promise.resolve()

  constructor(options: ChipConcentrationOptions = {}) {
    this.cache = new ChipConcentrationCache({
      ...(options.rootDir !== undefined ? { rootDir: options.rootDir } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    })
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.now = options.now ?? (() => new Date())
    this.pause = options.pause ?? defaultPause
    this.minIntervalMs = options.minIntervalMs ?? CHIP_REQUEST_MIN_INTERVAL_MS
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.liveKlineTtlMs = options.liveKlineTtlMs ?? CHIP_LIVE_KLINE_TTL_MS
    this.backfillErrorTtlMs = options.backfillErrorTtlMs ?? BACKFILL_ERROR_TTL_MS
    this.etfStartDateOverride = options.etfStartDate !== undefined && isTradingDate(options.etfStartDate)
      ? options.etfStartDate : undefined
  }

  /** 等待指定标的（或全部）当前在跑的后台回填与尾端补刷落定（纯 Promise，不做定时等待）。 */
  async waitForIdle(code?: string): Promise<void> {
    const pending: Promise<void>[] = []
    if (code !== undefined) {
      const p = this.backfillTasks.get(code)
      if (p !== undefined) pending.push(p)
      const t = this.tailRefreshTasks.get(code)
      if (t !== undefined) pending.push(t)
    } else {
      pending.push(...this.backfillTasks.values())
      pending.push(...this.tailRefreshTasks.values())
    }
    await Promise.all(pending)
  }

  private async pace(): Promise<void> {
    const next = this.throttleTail.catch(() => {}).then(async () => {
      if (this.minIntervalMs > 0) {
        const nowMs = this.now().getTime()
        const elapsed = nowMs - this.lastRequestStartMs
        const waitMs = Number.isFinite(elapsed) && elapsed >= 0 ? Math.max(0, this.minIntervalMs - elapsed) : this.minIntervalMs
        await this.pause(waitMs)
      }
      this.lastRequestStartMs = this.now().getTime()
    })
    this.throttleTail = next.catch(() => {})
    await next
  }

  private async withRetry<T>(label: string, run: () => Promise<T>): Promise<T> {
    let last: unknown
    for (let attempt = 1; attempt <= KLINE_ATTEMPTS; attempt += 1) {
      await this.pace()
      try {
        return await run()
      } catch (error) {
        last = error
      }
    }
    throw toUpstreamError(last, `chip-concentration ${label}`)
  }

  private async request(url: string, headers: Record<string, string>, timeoutMs: number): Promise<Response> {
    let response: Response
    try {
      response = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
    } catch (error) {
      throw new TradingServiceError('TRADING_NETWORK', `chip-concentration network error (${url}): ${errorMessage(error)}`, error)
    }
    if (!response.ok) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `chip-concentration HTTP ${response.status} (${url})`)
    }
    return response
  }

  private async requestJson(url: string, headers: Record<string, string>, timeoutMs = this.timeoutMs): Promise<unknown> {
    const res = await this.request(url, headers, timeoutMs)
    const text = await res.text()
    try {
      return JSON.parse(text) as unknown
    } catch (error) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `chip-concentration invalid JSON (${url}): ${text.slice(0, 100)}`, error)
    }
  }

  private async requestText(url: string, headers: Record<string, string>, timeoutMs = this.timeoutMs): Promise<string> {
    const res = await this.request(url, headers, timeoutMs)
    return res.text()
  }

  private async requestBytes(url: string, headers: Record<string, string>, timeoutMs: number): Promise<Uint8Array> {
    const res = await this.request(url, headers, timeoutMs)
    return new Uint8Array(await res.arrayBuffer())
  }

  async getChipConcentration(symbol: string): Promise<ChipConcentrationHistory> {
    const info = resolveChipCnSymbol(symbol)
    if (info === undefined || info.mode === undefined) {
      return unsupportedHistory(info?.canonical ?? symbol.trim().toUpperCase())
    }
    const settled = lastSettledDate(this.now())
    if (info.mode === 'stock') return this.getStockHistory(info, settled)
    return this.getEtfHistory(info, settled, shanghaiDate(this.now()))
  }

  private async getStockHistory(info: ChipSymbolResolution, settled: string): Promise<ChipConcentrationHistory> {
    const { source, bars } = await this.loadKlines(info, settled)
    if (bars.length === 0) return unsupportedHistory(info.canonical)
    const settledBars = bars.filter(b => b.date <= settled)
    if (settledBars.length === 0) {
      return { symbol: info.canonical, mode: 'stock', algorithmVersion: CHIP_CONCENTRATION_ALGO_VERSION, source, status: 'ready', points: [], live: false }
    }
    const lastBar = bars[bars.length - 1] as ChipKlineBar
    const forming = lastBar.date > settled ? lastBar : undefined
    const lastSettledBar = settledBars[settledBars.length - 1] as ChipKlineBar
    const fingerprint = [
      'v2-stock', source, barsFingerprintHash(settledBars), lastSettledBar.date, lastSettledBar.closeQ,
    ].join(':')

    const inputs = settledBars.map(toStockInput)
    let formalPoints = forming === undefined
      ? await this.readFormalCache(info.code, 'stock', fingerprint) : undefined
    if (formalPoints === undefined) {
      formalPoints = computeStockChipConcentration(inputs, { warmupDays: STOCK_CHIP_WARMUP_DAYS })
      await this.writeFormalCache(info.code, { mode: 'stock', fingerprint, points: formalPoints })
    }
    if (isFormingAdjacentToFormal(formalPoints, bars, forming)) {
      const liveDateMs = tradingDateMs(forming.date)
      const liveAll = computeStockChipConcentration([...inputs, toStockInput(forming)], { warmupDays: STOCK_CHIP_WARMUP_DAYS })
      const livePoint = liveAll.find(p => p.date === liveDateMs)
      if (livePoint !== undefined) {
        const points = [...formalPoints.filter(p => p.date !== liveDateMs), livePoint]
        return {
          symbol: info.canonical, mode: 'stock', algorithmVersion: CHIP_CONCENTRATION_ALGO_VERSION, source,
          status: 'ready', points, live: true,
        }
      }
    }
    return {
      symbol: info.canonical, mode: 'stock', algorithmVersion: CHIP_CONCENTRATION_ALGO_VERSION, source,
      status: 'ready', points: formalPoints, live: false,
    }
  }

  private async getEtfHistory(info: ChipSymbolResolution, settled: string, todaySh: string): Promise<ChipConcentrationHistory> {
    const exchange = info.shareExchange as ChipShareExchange
    const { source, bars } = await this.loadKlines(info, settled)
    if (bars.length === 0) return unsupportedHistory(info.canonical)
    const firstDate = (bars[0] as ChipKlineBar).date
    const defaultStart = firstDate > ETF_RESCUE_START_DATE ? firstDate : ETF_RESCUE_START_DATE
    const startDate = this.etfStartDateOverride !== undefined && this.etfStartDateOverride > defaultStart
      ? this.etfStartDateOverride : defaultStart
    const targetBars = bars.filter(b => b.date >= startDate && b.date <= settled)
    const targetDays = targetBars.map(b => b.date)
    if (targetDays.length === 0) {
      return { symbol: info.canonical, mode: 'etf', algorithmVersion: CHIP_CONCENTRATION_ALGO_VERSION, source, status: 'ready', points: [], live: false }
    }

    // 每次请求都必须先读盘算 readiness：只要盘上已满足 a) 或 b) 就清掉旧错误并出连续正式曲线。
    const readiness = await this.readEtfReadiness(exchange, info.code, targetDays)
    if (this.nonIncludedSymbols.has(info.code) || isNonIncludedInExchange(targetDays, readiness)) {
      this.nonIncludedSymbols.add(info.code)
      return { symbol: info.canonical, algorithmVersion: CHIP_CONCENTRATION_ALGO_VERSION, source, status: 'ready', points: [] }
    }

    const summary = analyzeEtfCompleteness(targetDays, readiness.sharesByDate, readiness.navDates)
    if (summary.completeAll || summary.tailGraceOnly) {
      this.backfillErrors.delete(info.code)
      const prefixDays = targetDays.slice(0, summary.continuousPrefixLen)
      const prefixBars = targetBars.slice(0, summary.continuousPrefixLen)
      const lastDay = prefixDays[prefixDays.length - 1] as string
      const sLast = readiness.sharesByDate.get(lastDay) as number
      let shareSum = 0
      for (const d of prefixDays) shareSum += readiness.sharesByDate.get(d) as number
      const shareHash = hashShareNavSeries(prefixDays, readiness.sharesByDate, readiness.navDates)
      const fingerprint = [
        'v2-etf', source, barsFingerprintHash(prefixBars), prefixDays.length, prefixDays[0], lastDay, sLast, shareSum,
        readiness.navDates[lastDay], shareHash,
      ].join(':')

      const etfInputs: ChipEtfDayInput[] = prefixBars.map(b => ({
        date: tradingDateMs(b.date), openQ: b.openQ, highQ: b.highQ, lowQ: b.lowQ, closeQ: b.closeQ, closeRaw: b.closeRaw,
        volumeShares: b.volumeShares,
        ...(b.vwapRaw !== undefined ? { vwapRaw: b.vwapRaw } : {}),
        shares: readiness.sharesByDate.get(b.date) as number,
        navRaw: readiness.navDates[b.date] as number,
      }))
      const cachedFormal = await this.readFormalCache(info.code, 'etf', fingerprint)
      const formalPoints = cachedFormal ?? computeEtfChipConcentration(etfInputs, { warmupDays: ETF_CHIP_WARMUP_DAYS })
      if (cachedFormal === undefined) await this.writeFormalCache(info.code, { mode: 'etf', fingerprint, points: formalPoints })

      const lastBar = bars[bars.length - 1] as ChipKlineBar
      const forming = lastBar.date > settled ? lastBar : undefined
      if (isFormingAdjacentToFormal(formalPoints, bars, forming)) {
        const liveDateMs = tradingDateMs(forming.date)
        const liveInput: ChipEtfDayInput = {
          date: liveDateMs, openQ: forming.openQ, highQ: forming.highQ, lowQ: forming.lowQ, closeQ: forming.closeQ,
          closeRaw: forming.closeRaw, volumeShares: forming.volumeShares,
          ...(forming.vwapRaw !== undefined ? { vwapRaw: forming.vwapRaw } : {}),
          shares: sLast,
        }
        const liveAll = computeEtfChipConcentration([...etfInputs, liveInput], { warmupDays: ETF_CHIP_WARMUP_DAYS })
        const livePoint = liveAll.find(p => p.date === liveDateMs)
        if (livePoint !== undefined) {
          const points = [...formalPoints.filter(p => p.date !== liveDateMs), livePoint]
          return {
            symbol: info.canonical, mode: 'etf', algorithmVersion: CHIP_CONCENTRATION_ALGO_VERSION, source,
            status: 'ready', points, live: true,
            ...(summary.tailGraceOnly ? { pendingTail: true } : {}),
          }
        }
      }

      if (summary.tailGraceOnly) {
        this.ensureTailRefresh(info.code, exchange, targetDays, summary.continuousPrefixLen, todaySh)
      }
      return {
        symbol: info.canonical, mode: 'etf', algorithmVersion: CHIP_CONCENTRATION_ALGO_VERSION, source,
        status: 'ready', points: formalPoints, live: false,
        ...(summary.tailGraceOnly ? { pendingTail: true } : {}),
      }
    }

    // 分支 c：存在中间洞或非宽限长缺口。已有在跑回填则合流等待；有未过期错误才抛错，否则触发一轮自愈。
    const backfillingResult: ChipConcentrationHistory = {
      symbol: info.canonical, mode: 'etf', algorithmVersion: CHIP_CONCENTRATION_ALGO_VERSION, source,
      status: 'backfilling', progress: { done: readiness.done, total: readiness.total }, points: [],
    }
    if (this.backfillTasks.has(info.code)) return backfillingResult
    const nowMs = this.now().getTime()
    const prior = this.backfillErrors.get(info.code)
    if (prior !== undefined) {
      if (nowMs - prior.failedAtMs < this.backfillErrorTtlMs) throw prior.error
      this.backfillErrors.delete(info.code)
    }
    this.ensureBackfill(info.code, exchange, targetDays, todaySh)
    return backfillingResult
  }

  private async readFormalCache(code: string, mode: 'stock' | 'etf', fingerprint: string): Promise<ChipConcentrationPoint[] | undefined> {
    const memKey = `${code}:${mode}:${fingerprint}`
    const mem = this.computedMemory.get(memKey)
    if (mem !== undefined) return mem.points
    const disk = await this.cache.readComputed(code)
    if (disk !== undefined && disk.mode === mode && disk.fingerprint === fingerprint) {
      this.computedMemory.set(memKey, disk)
      return disk.points
    }
    return undefined
  }

  private async writeFormalCache(code: string, entry: Omit<CachedComputedChip, 'algorithmVersion'>): Promise<void> {
    const full: CachedComputedChip = { algorithmVersion: CHIP_CONCENTRATION_ALGO_VERSION, ...entry }
    this.computedMemory.set(`${code}:${entry.mode}:${entry.fingerprint}`, full)
    try {
      await this.cache.writeComputed(code, full)
    } catch {
      // 结果缓存写失败不影响本次已算出的有效读数返回。
    }
  }

  private async readEtfReadiness(exchange: ChipShareExchange, code: string, targetDays: readonly string[]): Promise<EtfReadiness> {
    const navCached = await this.cache.readNav(code)
    const navDates = navCached?.dates ?? {}
    const windows = exchange === 'szse' ? await this.cache.readSzseWindows() : []
    const sharesByDate = new Map<string, number>()
    const hasDailyFile = new Set<string>()
    let done = 0
    await runBounded(targetDays, DISK_READ_CONCURRENCY, async (date) => {
      const shares = await this.cache.readShares(exchange, date)
      if (shares === undefined) return
      hasDailyFile.add(date)
      const s = shares[code]
      const nav = navDates[date]
      if (typeof s === 'number' && Number.isFinite(s) && s > 0) {
        sharesByDate.set(date, s)
        if (typeof nav === 'number' && Number.isFinite(nav) && nav > 0) done += 1
      }
    })
    return { total: targetDays.length, done, sharesByDate, navDates, hasDailyFile, windows }
  }

  private ensureTailRefresh(code: string, exchange: ChipShareExchange, targetDays: readonly string[], continuousPrefixLen: number, todaySh: string): void {
    if (this.tailRefreshTasks.has(code)) return
    const nowMs = this.now().getTime()
    const lastAt = this.lastTailRefreshAtMs.get(code) ?? Number.NEGATIVE_INFINITY
    if (Number.isFinite(lastAt) && nowMs - lastAt < ETF_TAIL_REFRESH_THROTTLE_MS) return
    this.lastTailRefreshAtMs.set(code, nowMs)
    const tailDays = targetDays.slice(continuousPrefixLen)
    const job = this.runTailRefresh(code, exchange, tailDays, todaySh)
      .catch(() => { /* 尾端后台补刷失败不影响本次已返回的连续正式曲线，也不记 backfillErrors。 */ })
      .finally(() => {
        this.tailRefreshTasks.delete(code)
      })
    this.tailRefreshTasks.set(code, job)
  }

  private async runTailRefresh(code: string, exchange: ChipShareExchange, tailDays: readonly string[], todaySh: string): Promise<void> {
    const navJob = this.fetchAndStoreNav(code).catch(() => {})
    if (tailDays.length === 0) {
      await navJob
      return
    }
    if (exchange === 'sse') {
      await runBounded(tailDays, BACKFILL_CONCURRENCY, async (date) => {
        await this.fetchAndStoreSseShares(date).catch(() => {})
      })
    } else {
      const windows = groupSzseWindows(tailDays)
      await runBounded(windows, BACKFILL_CONCURRENCY, async (w) => {
        await this.fetchAndStoreSzseWindow(w.start, w.end, todaySh).catch(() => {})
      })
    }
    await navJob
  }

  private ensureBackfill(code: string, exchange: ChipShareExchange, targetDays: readonly string[], todaySh: string): void {
    if (this.backfillTasks.has(code)) return
    const days = [...targetDays]
    const pending = this.runBackfill(code, exchange, days, todaySh)
      .catch((error: unknown) => {
        this.backfillErrors.set(code, {
          error: toUpstreamError(error, `chip-concentration backfill ${code}`),
          failedAtMs: this.now().getTime(),
        })
      })
      .finally(() => {
        this.backfillTasks.delete(code)
      })
    this.backfillTasks.set(code, pending)
  }

  private async runBackfill(code: string, exchange: ChipShareExchange, targetDays: readonly string[], todaySh: string): Promise<void> {
    // 收集式补抓：单项失败记入 failedItems 而不中断其余日期/窗口；全部跑完统一按盘上 readiness 判定。
    const failedItems: string[] = []
    const navCached = await this.cache.readNav(code)
    const navComplete = targetDays.every(d => (navCached?.dates[d] ?? 0) > 0)
    if (!navComplete) {
      try { await this.fetchAndStoreNav(code) } catch { failedItems.push('nav') }
    }

    const initialReadiness = await this.readEtfReadiness(exchange, code, targetDays)
    const missingShareDays = targetDays.filter(d => !((initialReadiness.sharesByDate.get(d) ?? 0) > 0))
    if (exchange === 'sse') {
      await runBounded(missingShareDays, BACKFILL_CONCURRENCY, async (date) => {
        try { await this.fetchAndStoreSseShares(date) } catch { failedItems.push(date) }
      })
    } else if (missingShareDays.length > 0) {
      const windows = groupSzseWindows(missingShareDays)
      await runBounded(windows, BACKFILL_CONCURRENCY, async (w) => {
        try { await this.fetchAndStoreSzseWindow(w.start, w.end, todaySh) } catch { failedItems.push(`${w.start}..${w.end}`) }
      })
    }

    // 补抓后核验：非收录标的按空态收敛；满足全覆盖或右端尾部披露宽限即正常 resolve，否则抛错由上层记 TTL 错误。
    const after = await this.readEtfReadiness(exchange, code, targetDays)
    if (this.nonIncludedSymbols.has(code) || isNonIncludedInExchange(targetDays, after)) {
      this.nonIncludedSymbols.add(code)
      this.backfillErrors.delete(code)
      return
    }
    const summary = analyzeEtfCompleteness(targetDays, after.sharesByDate, after.navDates)
    if (summary.completeAll || summary.tailGraceOnly) {
      this.backfillErrors.delete(code)
      return
    }
    throw new TradingServiceError(
      'TRADING_UPSTREAM_ERROR',
      `chip-concentration ETF ${code} 补抓后仍缺主体数据（连续完整前缀 ${summary.continuousPrefixLen}/${summary.total} 个交易日，失败项 ${failedItems.length} 个）`,
    )
  }

  private fetchAndStoreNav(code: string): Promise<void> {
    const existing = this.inflightNav.get(code)
    if (existing !== undefined) return existing
    const job = (async (): Promise<void> => {
      const url = `https://fund.eastmoney.com/pingzhongdata/${code}.js`
      const text = await this.withRetry(`fund nav ${code}`, () => this.requestText(url, {
        Referer: 'https://fund.eastmoney.com/', 'User-Agent': BROWSER_USER_AGENT,
      }))
      const fetched = parseFundNetWorthTrendJs(text)
      if (Object.keys(fetched).length === 0) {
        throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `chip-concentration fund nav ${code} parsed empty`)
      }
      const prev = await this.cache.readNav(code)
      const merged: Record<string, number> = { ...(prev?.dates ?? {}), ...fetched }
      const keys = Object.keys(merged).sort()
      const fetchedThrough = keys[keys.length - 1] ?? ''
      await this.cache.writeNav(code, { dates: merged, fetchedThrough })
    })().finally(() => {
      this.inflightNav.delete(code)
    })
    this.inflightNav.set(code, job)
    return job
  }

  private fetchAndStoreSseShares(date: string): Promise<void> {
    const key = `sse:${date}`
    const existing = this.inflightShareDates.get(key)
    if (existing !== undefined) return existing
    const job = (async (): Promise<void> => {
      const url = 'https://query.sse.com.cn/commonQuery.do?isPagination=true&pageHelp.pageSize=10000&pageHelp.pageNo=1'
        + `&pageHelp.beginPage=1&pageHelp.cacheSize=1&pageHelp.endPage=1&sqlId=COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L&STAT_DATE=${date}`
      const shares = await this.withRetry<Record<string, number> | undefined>(`sse shares ${date}`, async () => {
        const payload = await this.requestJson(url, { Referer: 'https://www.sse.com.cn/', Accept: 'application/json', 'User-Agent': BROWSER_USER_AGENT })
        const result = isRecord(payload) ? payload.result : undefined
        // 最新交易日份额尚未披露/非交易日时上游回 result:[] 或 result:null：不落盘也不当硬失败。
        if (result === null || (Array.isArray(result) && result.length === 0)) return undefined
        return this.validateSsePayload(payload, date)
      })
      if (shares !== undefined) await this.cache.writeSharesMerged('sse', date, shares)
    })().finally(() => {
      this.inflightShareDates.delete(key)
    })
    this.inflightShareDates.set(key, job)
    return job
  }

  private validateSsePayload(payload: unknown, date: string): Record<string, number> {
    const result = isRecord(payload) ? payload.result : undefined
    const pageHelp = isRecord(payload) && isRecord(payload.pageHelp) ? payload.pageHelp : undefined
    const total = pageHelp === undefined ? undefined : toFiniteNumber(pageHelp.total)
    if (!Array.isArray(result) || total === undefined || total !== result.length || result.length === 0) {
      throw new TradingServiceError(
        'TRADING_UPSTREAM_ERROR',
        `chip-concentration SSE ${date} incomplete result (len=${Array.isArray(result) ? result.length : 'none'}, total=${String(total)})`,
      )
    }
    const shares = parseSseEtfShares(payload, isSseChipEtfCode)
    if (Object.keys(shares).length === 0) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `chip-concentration SSE ${date} parsed empty ETF shares`)
    }
    return shares
  }

  private fetchAndStoreSzseWindow(startDate: string, endDate: string, todaySh: string): Promise<void> {
    const key = `${startDate}..${endDate}`
    const existing = this.inflightSzseWindows.get(key)
    if (existing !== undefined) return existing
    const job = (async (): Promise<void> => {
      const url = `https://www.szse.cn/api/report/ShowReport?SHOWTYPE=xlsx&CATALOGID=scsj_fund_jjgm&TABKEY=tab1&txtStart=${startDate}&txtEnd=${endDate}&jjlb=ETF&random=0.314159`
      const byDate = await this.withRetry(`szse shares ${key}`, async () => {
        const bytes = await this.requestBytes(url, {
          Referer: 'https://www.szse.cn/market/fund/volume/etf/index.html', 'User-Agent': BROWSER_USER_AGENT,
        }, SZSE_TIMEOUT_MS)
        let parsed: Record<string, Record<string, number>>
        try {
          parsed = parseSzseEtfShares(bytes, isSzseChipEtfCode)
        } catch (error) {
          throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `chip-concentration SZSE xlsx parse ${key}: ${errorMessage(error)}`, error)
        }
        const dates = Object.keys(parsed)
        if (dates.length === 0 || dates.every(d => Object.keys(parsed[d] ?? {}).length === 0)) {
          throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `chip-concentration SZSE xlsx ${key} returned empty table`)
        }
        return parsed
      })
      const dates = Object.keys(byDate).sort()
      for (const date of dates) {
        const dayShares = byDate[date] ?? {}
        if (Object.keys(dayShares).length > 0) await this.cache.writeSharesMerged('szse', date, dayShares)
      }
      if (todaySh > endDate) {
        const prev = this.szseWindowMetaQueue
        const next = prev.catch(() => {}).then(() => this.cache.addSzseWindow({ start: startDate, end: endDate }))
        this.szseWindowMetaQueue = next
        await next
      }
    })().finally(() => {
      this.inflightSzseWindows.delete(key)
    })
    this.inflightSzseWindows.set(key, job)
    return job
  }

  private async loadKlines(info: ChipSymbolResolution, settled: string): Promise<{ source: ChipKlineSource; bars: ChipKlineBar[] }> {
    const key = `${info.code}:${settled}`
    const existing = this.inflightKlines.get(key)
    if (existing !== undefined) return existing
    const job = this.loadKlinesInner(info, settled).finally(() => {
      this.inflightKlines.delete(key)
    })
    this.inflightKlines.set(key, job)
    return job
  }

  private async loadKlinesInner(info: ChipSymbolResolution, settled: string): Promise<{ source: ChipKlineSource; bars: ChipKlineBar[] }> {
    const nowMs = this.now().getTime()
    const emCached = await this.cache.readKlines(info.code, 'eastmoney')
    const txCached = await this.cache.readKlines(info.code, 'tencent')
    const emFresh = emCached !== undefined && emCached.fetchedThrough >= settled
    const txFresh = txCached !== undefined && txCached.fetchedThrough >= settled
    const lastSource = this.lastSourceByCode.get(info.code)
    if (lastSource === 'tencent' && txCached !== undefined && txFresh) {
      return this.refreshCachedKlinesIfDue(txCached, info, settled, nowMs)
    }
    if (emFresh && emCached !== undefined && this.eastmoneyDownUntilMs <= nowMs) {
      return this.refreshCachedKlinesIfDue(emCached, info, settled, nowMs)
    }
    if (txFresh && txCached !== undefined) {
      return this.refreshCachedKlinesIfDue(txCached, info, settled, nowMs)
    }

    const negFailure = this.totalFailureCache.get(info.code)
    if (negFailure !== undefined) {
      if (negFailure.expiresAt > nowMs) throw negFailure.error
      this.totalFailureCache.delete(info.code)
    }

    if (this.eastmoneyDownUntilMs <= nowMs) {
      try {
        const emResult = await this.fetchEastmoneyAll(info.secid)
        if (emResult.length > 0) {
          this.totalFailureCache.delete(info.code)
          this.lastSourceByCode.set(info.code, 'eastmoney')
          await this.safeWriteKlines(info.code, { source: 'eastmoney', fetchedThrough: settled, bars: emResult }, true)
          return { source: 'eastmoney', bars: emResult }
        }
        // 东财返回空 K 线：可能是标的未上市或主源缺数，整段继续用腾讯核验一次，绝不跨源拼接。
      } catch {
        // 30s 内存负缓存：东财断连后 30s 内不再重试东财，直接走整段同源腾讯回落。
        this.eastmoneyDownUntilMs = nowMs + CHIP_NEGATIVE_CACHE_TTL_MS
      }
    }

    try {
      const txResult = await this.fetchTencentAll(info)
      this.totalFailureCache.delete(info.code)
      this.lastSourceByCode.set(info.code, 'tencent')
      await this.safeWriteKlines(info.code, { source: 'tencent', fetchedThrough: settled, bars: txResult }, true)
      return { source: 'tencent', bars: txResult }
    } catch (error) {
      const err = toUpstreamError(error, `chip-concentration daily klines ${info.canonical}`)
      this.totalFailureCache.set(info.code, { expiresAt: nowMs + CHIP_NEGATIVE_CACHE_TTL_MS, error: err })
      throw err
    }
  }

  private async refreshCachedKlinesIfDue(
    cached: CachedChipKlines,
    info: ChipSymbolResolution,
    settled: string,
    nowMs: number,
  ): Promise<{ source: ChipKlineSource; bars: ChipKlineBar[] }> {
    this.lastSourceByCode.set(info.code, cached.source)
    const todaySh = shanghaiDate(this.now())
    const fetchedAtMs = cached.fetchedAtMs ?? 0
    if (cached.bars.length === 0 || !(todaySh > settled) || nowMs - fetchedAtMs < this.liveKlineTtlMs) {
      return { source: cached.source, bars: cached.bars }
    }
    try {
      let nextBars: ChipKlineBar[] | undefined
      let replace = false
      if (cached.source === 'tencent') {
        const rights = await this.getRightsIssues(info)
        const rawTail = await this.fetchTencentTail(info.wire, todaySh)
        nextBars = mergeTencentTailKlines(cached.bars, rawTail, rights)
        if (nextBars === undefined) {
          nextBars = await this.fetchTencentAll(info)
          replace = true
        }
      } else {
        const tailAligned = await this.fetchEastmoneyTail(info.secid)
        // 因子一致性在已结算重叠日上核验（盘中 forming 价本身在动，不属于因子重锚定）。
        if (isEastmoneyTailFactorConsistent(cached.bars.filter(b => b.date <= settled), tailAligned.filter(b => b.date <= settled))) {
          const byDate = new Map<string, ChipKlineBar>()
          for (const b of cached.bars) byDate.set(b.date, b)
          for (const b of tailAligned) byDate.set(b.date, b)
          nextBars = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
        } else {
          // 除权后上游 fqt=1 因子重锚定或历史修订：放弃尾页拼接，全量重拉并整体替换写盘。
          nextBars = await this.fetchEastmoneyAll(info.secid)
          replace = true
        }
      }
      if (nextBars !== undefined && nextBars.length > 0) {
        await this.safeWriteKlines(info.code, { source: cached.source, fetchedThrough: settled, fetchedAtMs: nowMs, bars: nextBars }, replace)
        return { source: cached.source, bars: nextBars }
      }
      return { source: cached.source, bars: cached.bars }
    } catch {
      // SWR 兜底：尾页刷新抛错返回已有缓存且不刷新磁盘 fetchedAtMs，下次调用仍会重试。
      return { source: cached.source, bars: cached.bars }
    }
  }

  private async safeWriteKlines(code: string, payload: CachedChipKlines, replace = false): Promise<void> {
    try {
      const full = { ...payload, fetchedAtMs: payload.fetchedAtMs ?? this.now().getTime() }
      if (replace) await this.cache.replaceKlines(code, full)
      else await this.cache.writeKlines(code, full)
    } catch {
      // 磁盘 K 线缓存写失败不阻断已取到的同源序列。
    }
  }

  private fetchEastmoneyAll(secid: string): Promise<ChipKlineBar[]> {
    return this.fetchEastmoneyKlines(secid, 100_000)
  }

  private fetchEastmoneyTail(secid: string): Promise<ChipKlineBar[]> {
    return this.fetchEastmoneyKlines(secid, TAIL_KLINE_COUNT)
  }

  private async fetchEastmoneyKlines(secid: string, limit: number): Promise<ChipKlineBar[]> {
    const base = 'https://push2his.eastmoney.com/api/qt/stock/kline/get'
      + `?secid=${secid}&klt=101&lmt=${limit}&end=20500101&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f61&fqt=`
    const qfq = await this.withRetry(`eastmoney qfq ${secid}`, async () =>
      parseEastmoneyKlinePayload(await this.requestJson(`${base}1`, { Referer: 'https://quote.eastmoney.com/', 'User-Agent': BROWSER_USER_AGENT })))
    const raw = await this.withRetry(`eastmoney raw ${secid}`, async () =>
      parseEastmoneyKlinePayload(await this.requestJson(`${base}0`, { Referer: 'https://quote.eastmoney.com/', 'User-Agent': BROWSER_USER_AGENT })))
    if (qfq.bars.length === 0 && raw.bars.length === 0) return []
    const aligned = alignQfqAndRawChipBars(qfq.bars, raw.bars)
    if (aligned.length === 0) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `chip-concentration eastmoney ${secid} qfq/raw misaligned`)
    }
    return aligned
  }

  private async fetchTencentTail(wire: string, todaySh: string): Promise<ChipRawKlineBar[]> {
    const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=${wire},day,,${todaySh},${TAIL_KLINE_COUNT},`
    return this.withRetry(`tencent tail ${wire}`, async () =>
      parseTencentChipPage(await this.requestJson(url, { Referer: 'https://gu.qq.com/', 'User-Agent': BROWSER_USER_AGENT }), wire, '').bars)
  }

  private getRightsIssues(info: ChipSymbolResolution): Promise<ChipRightsIssue[]> {
    const existing = this.inflightRights.get(info.code)
    if (existing !== undefined) return existing
    const job = this.loadRightsIssues(info).finally(() => { this.inflightRights.delete(info.code) })
    this.inflightRights.set(info.code, job)
    return job
  }

  private async loadRightsIssues(info: ChipSymbolResolution): Promise<ChipRightsIssue[]> {
    const nowMs = this.now().getTime()
    const cached = await this.cache.readRights(info.code)
    if (cached !== undefined && nowMs - cached.fetchedAtMs < CHIP_RIGHTS_CACHE_TTL_MS) return cached.issues
    const codeParam = `${info.exchange}${info.code}`
    const url = `https://emweb.securities.eastmoney.com/PC_HSF10/BonusFinancing/PageAjax?code=${codeParam}`
    try {
      const payload = await this.withRetry(`rights issues ${info.code}`, () => this.requestJson(url, {
        Referer: `https://emweb.securities.eastmoney.com/PC_HSF10/BonusFinancing/Index?type=web&code=${codeParam}`,
        'User-Agent': BROWSER_USER_AGENT,
      }))
      const issues = parseEastmoneyRightsIssues(payload)
      await this.cache.writeRights(info.code, { issues, fetchedAtMs: nowMs }).catch(() => {})
      return issues
    } catch {
      // 软降级：配股参考接口失败时用旧缓存（若有），否则按无配股继续，绝不阻断行情序列。
      return cached?.issues ?? []
    }
  }

  private async fetchTencentAll(info: ChipSymbolResolution): Promise<ChipKlineBar[]> {
    const rights = await this.getRightsIssues(info)
    const raw = await this.fetchTencentPages(info.wire, '')
    return buildTencentForwardAdjustedBars(raw, rights)
  }

  private async fetchTencentPages(wire: string, fq: 'qfq' | ''): Promise<ChipRawKlineBar[]> {
    const byDate = new Map<string, ChipRawKlineBar>()
    // 起始游标用上海当日日期：包含盘中未结算 forming bar（实测传未来日期如 2050-01-01 会剔除当日 forming bar）。
    let cursor = shanghaiDate(this.now())
    for (let page = 0; page < TENCENT_MAX_PAGES; page += 1) {
      const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=${wire},day,,${cursor},${TENCENT_PAGE_SIZE},${fq}`
      const rows = await this.withRetry(`tencent ${wire} ${fq || 'bfq'} ${cursor}`, async () =>
        parseTencentChipPage(await this.requestJson(url, { Referer: 'https://gu.qq.com/', 'User-Agent': BROWSER_USER_AGENT }), wire, fq))
      if (rows.rawCount === 0 || rows.bars.length === 0) break
      const beforeSize = byDate.size
      let minDate = rows.bars[0]?.date ?? cursor
      for (const row of rows.bars) {
        byDate.set(row.date, row)
        if (row.date < minDate) minDate = row.date
      }
      if (byDate.size === beforeSize) break
      const nextCursor = addDays(minDate, -1)
      if (nextCursor >= cursor) break
      cursor = nextCursor
      if (rows.rawCount < TENCENT_PAGE_SIZE) break
    }
    return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  }
}

let defaultChipService: ChipConcentrationService | undefined
const servicesByOptions = new WeakMap<ChipConcentrationOptions, ChipConcentrationService>()

/**
 * 解析服务实例：options 缺省用进程级共享单例（保证生产 3s 轮询共享同一后台回填单例与缓存）；
 * 传入 options 时按同一 options 对象引用 WeakMap 复用（测试多次调用同一 opts 共享回填去重，不同测试互不串扰）。
 */
export function getChipConcentrationService(options?: ChipConcentrationOptions): ChipConcentrationService {
  if (options === undefined) {
    defaultChipService ??= new ChipConcentrationService()
    return defaultChipService
  }
  const existing = servicesByOptions.get(options)
  if (existing !== undefined) return existing
  const created = new ChipConcentrationService(options)
  servicesByOptions.set(options, created)
  return created
}

/** 桥与工具共用的取数入口。 */
export async function fetchCnChipConcentration(
  symbol: string,
  options?: ChipConcentrationOptions,
): Promise<ChipConcentrationHistory> {
  return getChipConcentrationService(options).getChipConcentration(symbol)
}
