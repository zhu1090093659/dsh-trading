/**
 * Shared client-side Bridge HTTP client for all `client-ui-*` plugins.
 *
 * Replaces 71 verbose fetch wrappers and 62 repetitive try/catch blocks across
 * `client-ui-trading/src/client/api.ts` and secondary UI plugins.
 * Zero React/DOM runtime dependencies; pure standard fetch + URLSearchParams.
 */

export class BridgeError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message)
    this.name = 'BridgeError'
  }
}

export type QueryParamValue = string | number | boolean | readonly string[] | undefined | null

/** Build a deterministic query string omitting undefined/null/empty values. */
export function buildQueryString(params: Readonly<Record<string, QueryParamValue>>): string {
  const query = new URLSearchParams()
  for (const [key, raw] of Object.entries(params)) {
    if (raw === undefined || raw === null) continue
    if (Array.isArray(raw)) {
      if (raw.length === 0) continue
      query.set(key, raw.join(','))
      continue
    }
    const text = String(raw)
    if (text === '') continue
    query.set(key, text)
  }
  const encoded = query.toString()
  return encoded === '' ? '' : `?${encoded}`
}

export interface BridgeRequestOptions {
  readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | undefined
  readonly query?: Readonly<Record<string, QueryParamValue>> | undefined
  readonly body?: unknown
  readonly signal?: AbortSignal | undefined
  readonly headers?: Record<string, string> | undefined
}

export interface BridgeClientOptions {
  readonly basePath?: string | undefined
  readonly fetchImpl?: typeof fetch | undefined
}

export interface BridgeClient {
  request<T>(path: string, options?: BridgeRequestOptions): Promise<T>
  get<T>(path: string, query?: Readonly<Record<string, QueryParamValue>>, signal?: AbortSignal): Promise<T>
  getOptional<T>(path: string, query?: Readonly<Record<string, QueryParamValue>>, signal?: AbortSignal): Promise<T | null>
  post<T>(path: string, body?: unknown, options?: Omit<BridgeRequestOptions, 'method' | 'body'>): Promise<T>
  put<T>(path: string, body?: unknown, options?: Omit<BridgeRequestOptions, 'method' | 'body'>): Promise<T>
  patch<T>(path: string, body?: unknown, options?: Omit<BridgeRequestOptions, 'method' | 'body'>): Promise<T>
  del<T>(path: string, query?: Readonly<Record<string, QueryParamValue>>, signal?: AbortSignal): Promise<T>
}

function joinPath(basePath: string, path: string): string {
  if (path.startsWith('http://') || path.startsWith('https://') || basePath === '') return path
  const left = basePath.endsWith('/') ? basePath.slice(0, -1) : basePath
  const right = path.startsWith('/') ? path : `/${path}`
  return `${left}${right}`
}

export function createBridgeClient(options: BridgeClientOptions = {}): BridgeClient {
  const basePath = options.basePath ?? '/dshtrading/api'
  const fetchImpl = options.fetchImpl ?? globalThis.fetch

  const request = async <T>(path: string, reqOpts: BridgeRequestOptions = {}): Promise<T> => {
    const querySuffix = reqOpts.query !== undefined ? buildQueryString(reqOpts.query) : ''
    const fullPath = `${joinPath(basePath, path)}${querySuffix}`
    const method = reqOpts.method ?? 'GET'
    const headers: Record<string, string> = {
      accept: 'application/json',
      ...(reqOpts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(reqOpts.headers ?? {}),
    }

    const response = await fetchImpl(fullPath, {
      method,
      headers,
      ...(reqOpts.body !== undefined ? { body: JSON.stringify(reqOpts.body) } : {}),
      ...(reqOpts.signal !== undefined ? { signal: reqOpts.signal } : {}),
    })

    if (response.status === 401) throw new BridgeError(401, 'unauthorized')
    if (response.status === 403) throw new BridgeError(403, 'forbidden')
    if (!response.ok) {
      const body = await response.json().catch(() => undefined) as { code?: string; message?: string } | undefined
      const detail = typeof body?.message === 'string' && body.message !== '' ? `: ${body.message}` : ''
      throw new BridgeError(response.status, `bridge ${fullPath} failed: ${response.status}${detail}`, body?.code)
    }

    const wire = await response.json() as T
    if (wire !== null && typeof wire === 'object' && (wire as { ok?: unknown }).ok === false) {
      const business = wire as { code?: string; message?: string }
      throw new BridgeError(
        200,
        `${business.code ?? 'TRADING_UNKNOWN'}: ${business.message ?? 'bridge business error'}`,
        business.code,
      )
    }
    return wire
  }

  return {
    request,
    get: <T>(path: string, query?: Readonly<Record<string, QueryParamValue>>, signal?: AbortSignal) =>
      request<T>(path, { method: 'GET', query, signal }),
    getOptional: async <T>(path: string, query?: Readonly<Record<string, QueryParamValue>>, signal?: AbortSignal) => {
      try {
        return await request<T>(path, { method: 'GET', query, signal })
      } catch {
        return null
      }
    },
    post: <T>(path: string, body?: unknown, opts?: Omit<BridgeRequestOptions, 'method' | 'body'>) =>
      request<T>(path, { ...opts, method: 'POST', body }),
    put: <T>(path: string, body?: unknown, opts?: Omit<BridgeRequestOptions, 'method' | 'body'>) =>
      request<T>(path, { ...opts, method: 'PUT', body }),
    patch: <T>(path: string, body?: unknown, opts?: Omit<BridgeRequestOptions, 'method' | 'body'>) =>
      request<T>(path, { ...opts, method: 'PATCH', body }),
    del: <T>(path: string, query?: Readonly<Record<string, QueryParamValue>>, signal?: AbortSignal) =>
      request<T>(path, { method: 'DELETE', query, signal }),
  }
}

/* ------------------------------------------------------------------ */
/* Trade-panel read-only row reason mapping                            */
/* ------------------------------------------------------------------ */

export type TradeRowsReason = 'ok' | 'no-trade-service' | 'credentials-missing' | 'unavailable'

export interface TradeRowsResult<Row> {
  readonly rows: Row[] | null
  readonly reason: TradeRowsReason
}

export function tradeRowsReasonOf(error: unknown): TradeRowsReason {
  if (error instanceof BridgeError) {
    if (error.code === 'TRADING_NO_TRADE_SERVICE' || error.status === 400) return 'no-trade-service'
    if (error.code === 'TRADING_CREDENTIALS_MISSING') return 'credentials-missing'
  }
  return 'unavailable'
}

export async function fetchTradeRows<Row, Wire extends Record<string, unknown>>(
  client: BridgeClient,
  path: string,
  field: keyof Wire,
  query?: Readonly<Record<string, QueryParamValue>>,
): Promise<TradeRowsResult<Row>> {
  try {
    const wire = await client.get<Wire>(path, query)
    const raw = wire[field]
    return { rows: Array.isArray(raw) ? (raw as Row[]) : [], reason: 'ok' }
  } catch (error) {
    return { rows: null, reason: tradeRowsReasonOf(error) }
  }
}
