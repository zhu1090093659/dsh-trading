/**
 * Shared connector HTTP, parsing, interval, symbol, and polling helpers.
 *
 * Zero external runtime dependencies; pure TypeScript usable by all 24 connectors.
 */
import type { Disposable, Interval, Ticker } from '../index.ts'
import { TradingServiceError, createHttpStatusError } from './error.ts'

export const DEFAULT_CONNECTOR_TIMEOUT_MS = 10_000

export const ALL_INTERVALS = [
  '1m', '3m', '5m', '15m', '30m',
  '1h', '2h', '4h', '6h', '8h', '12h',
  '1d', '3d', '1w', '1M',
] as const satisfies readonly Interval[]

const INTERVAL_SECONDS: Readonly<Record<Interval, number>> = {
  '1m': 60,
  '3m': 3 * 60,
  '5m': 5 * 60,
  '15m': 15 * 60,
  '30m': 30 * 60,
  '1h': 3_600,
  '2h': 2 * 3_600,
  '4h': 4 * 3_600,
  '6h': 6 * 3_600,
  '8h': 8 * 3_600,
  '12h': 12 * 3_600,
  '1d': 86_400,
  '3d': 3 * 86_400,
  '1w': 7 * 86_400,
  '1M': 30 * 86_400,
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Coerce numeric strings or numbers to a finite number.
 * Empty/whitespace strings return `undefined` (never coerced to 0).
 */
export function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return undefined
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

export function parseIntervalSeconds(interval: string, provider = 'connector'): number {
  const seconds = (INTERVAL_SECONDS as Record<string, number | undefined>)[interval]
  if (seconds === undefined) {
    throw new TradingServiceError(
      'TRADING_UNSUPPORTED_INTERVAL',
      `${provider}: unsupported interval ${JSON.stringify(interval)}`,
    )
  }
  return seconds
}

export function parseIntervalMs(interval: string, provider = 'connector'): number {
  return parseIntervalSeconds(interval, provider) * 1000
}

export function assertSupportedInterval<T extends Interval>(
  interval: string,
  supported: readonly T[],
  provider = 'connector',
): T {
  if ((supported as readonly string[]).includes(interval)) return interval as T
  throw new TradingServiceError(
    'TRADING_UNSUPPORTED_INTERVAL',
    `${provider}: unsupported interval ${JSON.stringify(interval)} (supported: ${supported.join(', ')})`,
  )
}

export function normalizeUsSymbol(raw: string, provider = 'connector'): string {
  const clean = typeof raw === 'string' ? raw.trim().toUpperCase() : ''
  if (clean === '') {
    throw new TradingServiceError(
      'TRADING_UNSUPPORTED_SYMBOL',
      `${provider}: symbol must be a non-empty string`,
    )
  }
  return clean
}

export interface ConnectorFetchOptions {
  readonly provider: string
  readonly fetchImpl?: typeof fetch | undefined
  readonly method?: string | undefined
  readonly headers?: Record<string, string> | undefined
  readonly body?: string | undefined
  readonly timeoutMs?: number | undefined
  readonly retries?: number | undefined
  readonly retryStatuses?: readonly number[] | undefined
  readonly mapStatusError?: ((status: number, bodyText: string) => TradingServiceError) | undefined
}

function isRetryableStatus(status: number, retryStatuses?: readonly number[]): boolean {
  if (retryStatuses !== undefined) return retryStatuses.includes(status)
  return status === 502 || status === 503 || status === 504
}

/**
 * Execute an HTTP request with AbortController timeout, bounded retries on network
 * or 5xx errors, and structured TradingServiceError mapping.
 */
export async function fetchTextWithTimeout(
  url: string,
  options: ConnectorFetchOptions,
): Promise<string> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONNECTOR_TIMEOUT_MS
  const maxAttempts = Math.max(1, Math.trunc(options.retries ?? 0) + 1)

  let lastError: TradingServiceError | undefined
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController()
    const timer = timeoutMs > 0 && Number.isFinite(timeoutMs)
      ? setTimeout(() => controller.abort(), timeoutMs)
      : undefined
    try {
      const init: RequestInit = {
        method: options.method ?? 'GET',
        signal: controller.signal,
        ...(options.headers !== undefined ? { headers: options.headers } : {}),
        ...(options.body !== undefined ? { body: options.body } : {}),
      }
      const res = await fetchImpl(url, init)
      if (!res.ok) {
        const bodyText = await res.text().catch(() => '')
        const err = options.mapStatusError !== undefined
          ? options.mapStatusError(res.status, bodyText)
          : createHttpStatusError(options.provider, res.status, bodyText)
        if (attempt < maxAttempts && isRetryableStatus(res.status, options.retryStatuses)) {
          lastError = err
          continue
        }
        throw err
      }
      return await res.text()
    } catch (error) {
      if (error instanceof TradingServiceError) throw error
      const isAbort = error instanceof Error && error.name === 'AbortError'
      const message = isAbort
        ? `${options.provider} request timed out after ${timeoutMs}ms`
        : `${options.provider} network error: ${error instanceof Error ? error.message : String(error)}`
      const wrapped = new TradingServiceError('TRADING_NETWORK', message, error)
      if (attempt < maxAttempts) {
        lastError = wrapped
        continue
      }
      throw wrapped
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
  throw lastError ?? new TradingServiceError('TRADING_NETWORK', `${options.provider} request failed`)
}

export async function fetchJsonWithTimeout<T>(
  url: string,
  options: ConnectorFetchOptions,
): Promise<T> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...(options.headers ?? {}),
  }
  const text = await fetchTextWithTimeout(url, { ...options, headers })
  try {
    return JSON.parse(text) as T
  } catch (error) {
    throw new TradingServiceError(
      'TRADING_UPSTREAM_ERROR',
      `${options.provider} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      error,
    )
  }
}

export interface PollingSubscriptionOptions {
  readonly intervalMs?: number | undefined
  readonly minIntervalMs?: number | undefined
  readonly onError?: ((error: unknown) => void) | undefined
}

/** Standard polling-based subscribeTicker helper with immediate first tick and clean dispose. */
export function createPollingTickerSubscription(
  fetchTicker: () => Promise<Ticker>,
  cb: (ticker: Ticker) => void,
  options: PollingSubscriptionOptions = {},
): Disposable {
  const minMs = options.minIntervalMs ?? 1_000
  const ms = Math.max(options.intervalMs ?? 5_000, minMs)
  let disposed = false
  const tick = (): void => {
    if (disposed) return
    void fetchTicker().then(
      (ticker) => { if (!disposed) cb(ticker) },
      (error) => { options.onError?.(error) },
    )
  }
  tick()
  const timer = setInterval(tick, ms)
  return {
    dispose(): void {
      if (disposed) return
      disposed = true
      clearInterval(timer)
    },
  }
}
