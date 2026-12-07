/**
 * 【模板】交易所 REST 客户端骨架 —— 由生成器展开为新交易所插件后逐项填充。
 *
 * @module @dshtrading/connector-__EXCHANGE_SLUG__/rest
 */

import type {
  AccountBalance,
  Interval,
  Kline,
  Order,
  Position,
  Ticker,
} from '@dshtrading/api'
import {
  DEFAULT_CONNECTOR_TIMEOUT_MS,
  TradingServiceError,
  fetchTextWithTimeout,
  isRecord,
} from '@dshtrading/api/connector-kit'

export { TradingServiceError }

export interface ExchangeRestOptions {
  baseUrl?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

type JsonRecord = Record<string, unknown>

export interface ExchangeCredentials {
  readonly key: string
  readonly secret: string
  readonly passphrase?: string
}

export class ExchangeRestClient {
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(options: ExchangeRestOptions = {}) {
    this.baseUrl = options.baseUrl ?? 'https://TODO.example.invalid'
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CONNECTOR_TIMEOUT_MS
  }

  protected async authHeaders(
    _method: 'GET' | 'POST',
    _path: string,
    _body?: string,
    _credentials?: ExchangeCredentials,
  ): Promise<Record<string, string>> {
    return {}
  }

  protected simulationHeaders(): Record<string, string> {
    return {}
  }

  protected async request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: JsonRecord,
    credentials?: ExchangeCredentials,
  ): Promise<T> {
    const bodyStr = body !== undefined ? JSON.stringify(body) : undefined
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(bodyStr !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...this.simulationHeaders(),
      ...(await this.authHeaders(method, path, bodyStr, credentials)),
    }
    const text = await fetchTextWithTimeout(this.baseUrl + path, {
      provider: '__EXCHANGE_SLUG__',
      fetchImpl: this.fetchImpl,
      method,
      headers,
      body: bodyStr,
      timeoutMs: this.timeoutMs,
      mapStatusError: (status, bodyText) => this.mapError(status, parseJsonLoose(bodyText)),
    })
    const json = parseJsonLoose(text)
    if (isRecord(json) && json.code !== undefined && json.code !== 0 && json.code !== '0') {
      this.mapError(200, json)
    }
    return json as T
  }

  protected mapError(httpStatus: number, body: unknown): never {
    const detail = isRecord(body)
      ? `${String(body.code ?? '')} ${String(body.msg ?? body.message ?? '')}`.trim()
      : String(body ?? '')
    throw new TradingServiceError(
      'TRADING_EXCHANGE_ERROR',
      `__EXCHANGE_SLUG__ request failed (HTTP ${httpStatus})${detail ? `: ${detail}` : ''}`,
    )
  }

  async getTicker(symbol: string): Promise<Ticker> {
    return this.parseTicker(await this.request<JsonRecord>('GET', `/TODO/ticker/${encodeURIComponent(symbol)}`))
  }

  async getKlines(symbol: string, _interval: Interval, _limit?: number): Promise<Kline[]> {
    return this.parseKlines(await this.request<JsonRecord>('GET', `/TODO/klines/${encodeURIComponent(symbol)}`))
  }

  async placeOrder(_params: JsonRecord, _credentials: ExchangeCredentials): Promise<JsonRecord[]> {
    throw new TradingServiceError('TRADING_EXCHANGE_ERROR', 'TODO(connector): implement placeOrder — see connector-okx/src/rest.ts')
  }

  async cancelOrder(_symbol: string, _orderId: string, _credentials: ExchangeCredentials): Promise<JsonRecord[]> {
    throw new TradingServiceError('TRADING_EXCHANGE_ERROR', 'TODO(connector): implement cancelOrder — see connector-okx/src/rest.ts')
  }

  async getOrder(_symbol: string, _orderId: string, _credentials: ExchangeCredentials): Promise<JsonRecord[]> {
    throw new TradingServiceError('TRADING_EXCHANGE_ERROR', 'TODO(connector): implement getOrder — see connector-okx/src/rest.ts')
  }

  async getBalance(_credentials: ExchangeCredentials): Promise<JsonRecord[]> {
    throw new TradingServiceError('TRADING_EXCHANGE_ERROR', 'TODO(connector): implement getBalance — see connector-okx/src/rest.ts')
  }

  async getPositions(_credentials: ExchangeCredentials): Promise<JsonRecord[]> {
    throw new TradingServiceError('TRADING_EXCHANGE_ERROR', 'TODO(connector): implement getPositions — see connector-okx/src/rest.ts')
  }

  protected parseTicker(_json: JsonRecord): Ticker {
    throw new TradingServiceError('TRADING_EXCHANGE_ERROR', 'TODO(connector): implement parseTicker — see connector-okx/src/rest.ts')
  }

  protected parseKlines(_json: JsonRecord): Kline[] {
    throw new TradingServiceError('TRADING_EXCHANGE_ERROR', 'TODO(connector): implement parseKlines — see connector-okx/src/rest.ts')
  }
}

export function parseJsonLoose(text: string): unknown {
  try { return JSON.parse(text) } catch { return text }
}

export type { AccountBalance, Interval, Kline, Order, Position, Ticker }
