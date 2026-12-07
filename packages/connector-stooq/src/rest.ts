/**
 * Stooq 公共 CSV 客户端（dsh-trading us 切片）。
 * @module @dshtrading/connector-stooq/rest
 */
import type { Interval, Kline, Ticker } from '@dshtrading/api'
import { DEFAULT_CONNECTOR_TIMEOUT_MS, TradingServiceError, toFiniteNumber } from '@dshtrading/api/connector-kit'

export { TradingServiceError }

const STOOQ_SYMBOL_PATTERN = /^[a-z0-9]{1,10}(?:\.[a-z]{1,3})?$/
const DAY_MS = 86_400_000
const INTERVAL_TO_STOOQ: ReadonlyMap<Interval, string> = new Map([
  ['1m', '1'], ['5m', '5'], ['15m', '15'], ['30m', '30'], ['1h', '60'], ['1d', 'd'], ['1w', 'w'], ['1M', 'm'],
])
export const INTERVAL_VOCABULARY: readonly string[] = [...INTERVAL_TO_STOOQ.keys()]
export const isSupportedInterval = (value: Interval): boolean => INTERVAL_TO_STOOQ.has(value)

export function normalizeStooqSymbol(symbol: string): string {
  if (typeof symbol !== 'string' || !symbol.trim()) {
    throw new TradingServiceError('TRADING_UNSUPPORTED_SYMBOL', 'Symbol must be a non-empty string, e.g. AAPL or aapl.us')
  }
  const lower = symbol.trim().toLowerCase()
  const normalized = lower.includes('.') ? lower : `${lower}.us`
  if (!STOOQ_SYMBOL_PATTERN.test(normalized)) {
    throw new TradingServiceError('TRADING_UNSUPPORTED_SYMBOL', `Symbol ${JSON.stringify(symbol)} is not a valid Stooq symbol (expected like AAPL / aapl.us)`)
  }
  return normalized
}

function dailyDateToEpochMs(date: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (!m) throw new Error(`invalid stooq daily date ${JSON.stringify(date)}`)
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
}

export function easternWallTimeToEpochMs(value: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value)
  if (!m) throw new Error(`invalid stooq intraday timestamp ${JSON.stringify(value)}`)
  const [, y, mo, d, h, mi, s] = m
  const guess = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s ?? 0))
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date(guess))
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? '0')
  const offsetMs = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second')) - guess
  return guess - offsetMs
}

function splitCsvLine(line: string): string[] {
  const fields: string[] = []
  let current = '', inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inQuotes) {
      if (ch === '"') { if (line[i + 1] === '"') { current += '"'; i++ } else inQuotes = false } else current += ch
    } else if (ch === '"') inQuotes = true
    else if (ch === ',') { fields.push(current); current = '' } else current += ch
  }
  fields.push(current)
  return fields
}

export interface StooqRestOptions { readonly baseUrl?: string; readonly timeoutMs?: number; readonly fetchImpl?: typeof fetch }

export class StooqRestClient {
  readonly #baseUrl: string
  readonly #timeoutMs: number
  readonly #fetchImpl: typeof fetch

  constructor(options: StooqRestOptions = {}) {
    this.#baseUrl = options.baseUrl ?? 'https://stooq.com'
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_CONNECTOR_TIMEOUT_MS
    this.#fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
  }

  async #requestCsv(path: string, params: Record<string, string>): Promise<string> {
    const target = `${this.#baseUrl}${path}?${new URLSearchParams(params).toString()}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new DOMException(`request timed out after ${this.#timeoutMs}ms`, 'TimeoutError')), this.#timeoutMs)
    let res: Response
    try {
      res = await this.#fetchImpl(target, { signal: controller.signal, headers: { accept: 'text/csv,text/html,*/*' } })
    } catch (cause) {
      throw new TradingServiceError('TRADING_NETWORK', controller.signal.aborted ? `Stooq ${path}: request timed out after ${this.#timeoutMs}ms` : `Stooq ${path}: network error`, cause)
    } finally { clearTimeout(timer) }
    const text = await res.text().catch(() => '')
    if (text.includes('__verify') || text.includes('requires JavaScript to verify')) {
      throw new TradingServiceError('TRADING_RATE_LIMITED', `Stooq ${path}: the endpoint served an anti-bot JavaScript challenge instead of CSV data. Open stooq.com once in a normal browser (or use a different egress) so the session clears its check, then retry.`)
    }
    const trimmed = text.trim()
    if (trimmed === 'Access denied' || trimmed === 'Odmowa dostępu' || trimmed === 'Przekroczony dzienny limit wywołań') {
      throw new TradingServiceError('TRADING_AUTH_FAILED', `Stooq ${path}: upstream denied anonymous data access ("${trimmed}"). Stooq restricts CSV downloads by egress/account policy — personal non-commercial use boundary is governed by stooq.com terms.`)
    }
    if (!res.ok) throw new TradingServiceError(res.status === 429 ? 'TRADING_RATE_LIMITED' : 'TRADING_EXCHANGE_ERROR', `Stooq ${path}: HTTP ${res.status} ${res.statusText}`)
    if (!trimmed) throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `Stooq ${path}: empty response`)
    return text
  }

  async getHistorical(symbol: string, interval: Interval): Promise<Kline[]> {
    const sym = normalizeStooqSymbol(symbol)
    const i = INTERVAL_TO_STOOQ.get(interval)
    if (i === undefined) throw new TradingServiceError('TRADING_UNSUPPORTED_INTERVAL', `Stooq klines: unsupported interval ${String(interval)} — supported: ${INTERVAL_VOCABULARY.join('/')}`)
    const lines = (await this.#requestCsv('/q/d/l/', { s: sym, i })).trim().split(/\r?\n/)
    if (lines[0] !== 'Date,Open,High,Low,Close,Volume') {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `Stooq klines for ${sym}: unexpected payload (expected "Date,Open,High,Low,Close,Volume" header)`)
    }
    const intraday = i !== 'd' && i !== 'w' && i !== 'm'
    const klines: Kline[] = []
    for (const line of lines.slice(1)) {
      if (!line.trim()) continue
      const f = splitCsvLine(line)
      if (f.length < 6) throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `Stooq klines for ${sym}: malformed row ${JSON.stringify(line)}`)
      const open = toFiniteNumber(f[1]), high = toFiniteNumber(f[2]), low = toFiniteNumber(f[3]), close = toFiniteNumber(f[4])
      if (open === undefined || high === undefined || low === undefined || close === undefined) {
        throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `Stooq klines for ${sym}: malformed row values ${JSON.stringify(line)}`)
      }
      const openTime = intraday ? easternWallTimeToEpochMs(f[0]!) : dailyDateToEpochMs(f[0]!)
      klines.push({
        openTime, open, high, low, close, volume: toFiniteNumber(f[5]) ?? 0,
        closeTime: intraday ? openTime + 60_000 * Number(i) - 1 : openTime + DAY_MS - 1,
      })
    }
    if (klines.length === 0) throw new TradingServiceError('TRADING_UNSUPPORTED_SYMBOL', `Stooq klines for ${sym}: no data rows (unknown/delisted symbol?)`)
    return klines
  }

  async getTicker(symbol: string): Promise<Ticker> {
    const sym = normalizeStooqSymbol(symbol)
    const klines = await this.getHistorical(sym, '1d')
    const last = klines[klines.length - 1]
    if (!last) throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `Stooq ticker for ${sym}: no data rows`)
    return { symbol: sym.toUpperCase().replace(/\.US$/, ''), price: last.close, volume: last.volume, timestamp: last.closeTime }
  }
}
