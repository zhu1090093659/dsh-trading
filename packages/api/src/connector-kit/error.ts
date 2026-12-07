/**
 * Shared connector runtime error carrier and HTTP status mapping.
 *
 * Single canonical runtime Error class matching the {@link TradingError} contract
 * in `@dshtrading/api`, replacing 22 copy-pasted definitions across `connector-*`.
 */
import type { TradingError, TradingErrorCode } from '../index.ts'

export class TradingServiceError extends Error implements TradingError {
  readonly code: TradingErrorCode

  constructor(code: TradingErrorCode, message: string, cause?: unknown) {
    super(message)
    this.name = 'TradingServiceError'
    this.code = code
    if (cause !== undefined) this.cause = cause
  }
}

export function isTradingServiceError(
  error: unknown,
  code?: TradingErrorCode,
): error is TradingServiceError {
  if (!(error instanceof TradingServiceError)) return false
  return code === undefined || error.code === code
}

/** Map non-2xx upstream HTTP status codes into stable TradingErrorCode values. */
export function httpStatusToTradingErrorCode(status: number): TradingErrorCode {
  if (status === 401 || status === 403) return 'TRADING_AUTH_FAILED'
  if (status === 404) return 'TRADING_SYMBOL_NOT_FOUND'
  if (status === 429) return 'TRADING_RATE_LIMITED'
  return 'TRADING_UPSTREAM_ERROR'
}

export function createHttpStatusError(
  provider: string,
  status: number,
  detail?: string,
  cause?: unknown,
): TradingServiceError {
  const code = httpStatusToTradingErrorCode(status)
  const suffix = detail !== undefined && detail.trim() !== '' ? ` — ${detail.trim().slice(0, 200)}` : ''
  return new TradingServiceError(code, `${provider} request failed: HTTP ${status}${suffix}`, cause)
}
