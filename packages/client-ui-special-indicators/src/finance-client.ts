/**
 * Finance 上游客户端（HTTP Basic + TTL/SWR 缓存 + in-flight 去重 + 落盘补水）。
 */

export interface FinanceClientOptions {
  baseUrl: string
  username: () => string | undefined
  password: () => string | undefined
  timeoutMs?: number
  fetchImpl?: typeof globalThis.fetch
  now?: () => number
  persistence?: CachePersistence
}

export class FinanceError extends Error {
  constructor(readonly code: string, message: string, readonly status?: number) {
    super(message)
    this.name = 'FinanceError'
  }
}

export interface CacheMeta { stale: boolean; revalidated: Promise<void> | null }
export interface PersistedCacheEntry { at: number; payload: unknown }
export interface CachePersistence {
  load(): Record<string, PersistedCacheEntry>
  save(entries: Record<string, PersistedCacheEntry>): void
}

const MAX_PERSIST_AGE_MS = 7 * 24 * 60 * 60 * 1000
const MAX_PERSIST_ENTRIES = 256

export class FinanceClient {
  private readonly baseUrl: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly now: () => number
  private readonly persistence: CachePersistence | undefined
  private readonly cache = new Map<string, PersistedCacheEntry>()
  private readonly inflight = new Map<string, Promise<unknown>>()

  constructor(private readonly options: FinanceClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.timeoutMs = options.timeoutMs ?? 60_000
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.now = options.now ?? Date.now
    this.persistence = options.persistence
    this.hydrate()
  }

  private hydrate(): void {
    if (!this.persistence) return
    let entries: Record<string, PersistedCacheEntry>
    try { entries = this.persistence.load() } catch { return }
    const now = this.now()
    for (const [key, entry] of Object.entries(entries)) {
      if (entry && typeof entry === 'object' && typeof entry.at === 'number' && Number.isFinite(entry.at) && now - entry.at <= MAX_PERSIST_AGE_MS) {
        this.cache.set(key, { at: entry.at, payload: entry.payload })
      }
    }
  }

  private persist(): void {
    if (!this.persistence) return
    try {
      const all = [...this.cache.entries()]
      const kept = all.length <= MAX_PERSIST_ENTRIES ? all : all.sort((a, b) => b[1].at - a[1].at).slice(0, MAX_PERSIST_ENTRIES)
      this.persistence.save(Object.fromEntries(kept.map(([k, v]) => [k, { at: v.at, payload: v.payload }])))
    } catch {}
  }

  configured(): boolean { return (this.options.password() ?? '') !== '' }

  private refresh(path: string, ttlMs: number): Promise<unknown> {
    const pending = this.inflight.get(path)
    if (pending) return pending
    const promise = this.fetchUpstream(path)
      .then((payload) => {
        if (ttlMs > 0) { this.cache.set(path, { at: this.now(), payload }); this.persist() }
        return payload
      })
      .finally(() => { this.inflight.delete(path) })
    this.inflight.set(path, promise)
    return promise
  }

  /** SWR cache lookup: fresh -> hit; expired -> serve stale + single background refresh (BUG-180). */
  async getWithMeta(path: string, ttlMs: number): Promise<{ payload: unknown; meta: CacheMeta }> {
    if (ttlMs > 0) {
      const hit = this.cache.get(path)
      if (hit !== undefined) {
        if (this.now() - hit.at < ttlMs) return { payload: hit.payload, meta: { stale: false, revalidated: null } }
        return { payload: hit.payload, meta: { stale: true, revalidated: this.refresh(path, ttlMs).then(() => undefined, () => undefined) } }
      }
    }
    return { payload: await this.refresh(path, ttlMs), meta: { stale: false, revalidated: null } }
  }

  async get(path: string, ttlMs: number): Promise<unknown> { return (await this.getWithMeta(path, ttlMs)).payload }

  private async fetchUpstream(path: string): Promise<unknown> {
    const username = this.options.username() ?? 'api'
    const password = this.options.password() ?? ''
    if (!password) {
      throw new FinanceError('FINANCE_NOT_CONFIGURED', 'finance 凭据未配置：设置中心 credentials.finance、行配置 password 或环境变量 FINANCE_API_PASSWORD')
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const res = await this.fetchImpl(this.baseUrl + path, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          authorization: 'Basic ' + Buffer.from(`${username}:${password}`, 'utf8').toString('base64'),
          'user-agent': 'dsh-trading-special-indicators/0.1',
        },
        signal: controller.signal,
      })
      if (res.status === 401) throw new FinanceError('FINANCE_AUTH_FAILED', 'finance 凭据被拒绝（401）：检查用户名/密码', 401)
      if (res.status === 403 || res.status === 429) throw new FinanceError('FINANCE_RATE_LIMITED', `finance 入口限流/拒绝（${res.status}）：稍后重试`, res.status)
      if (!res.ok) throw new FinanceError('FINANCE_UPSTREAM_ERROR', `finance 上游错误：HTTP ${res.status}`, res.status)
      const payload = await res.json() as unknown
      if (payload && typeof payload === 'object' && typeof (payload as { error?: unknown }).error === 'string') {
        throw new FinanceError('FINANCE_BUSINESS_ERROR', (payload as { error: string }).error)
      }
      return payload
    } catch (error) {
      if (error instanceof FinanceError) throw error
      if (error instanceof Error && error.name === 'AbortError') {
        throw new FinanceError('FINANCE_TIMEOUT', `finance 请求超时（${this.timeoutMs}ms）：冷缓存上游重算可能较慢，可重试`)
      }
      throw new FinanceError('FINANCE_UNAVAILABLE', 'finance 服务不可达：' + (error instanceof Error ? error.message : String(error)))
    } finally {
      clearTimeout(timer)
    }
  }
}
