import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import { Agent, Pool, ProxyAgent, fetch as undiciFetch, getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from 'undici'
import {
  captureLaunchProxyEnv, detectSystemProxy, isSocksProxyUrl, mergeNoProxy, normalizeProxyMode,
  normalizeProxyUrlForUndici, proxyForUrl, redactProxyUrl, resolveEffectiveProxyPolicy,
  type DetectedSystemProxy, type LaunchProxyEnvSnapshot, type ProxyConfig, type ProxyMode, type ProxySource, type ResolvedProxyPolicy,
} from './system-proxy.ts'

export const TRADING_NETWORK_PROXY_KEY = 'tradingNetworkProxy'
export const PROXY_TEST_TARGETS = {
  okx: 'https://www.okx.com/api/v5/public/time',
  binance: 'https://api.binance.com/api/v3/ping',
  yahoo: 'https://query1.finance.yahoo.com/v1/test/getcrumb',
  github: 'https://api.github.com/zen',
} as const
export type ProxyTestTarget = keyof typeof PROXY_TEST_TARGETS

export function isProxyTestTarget(value: unknown): value is ProxyTestTarget {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PROXY_TEST_TARGETS, value)
}

export interface NetworkProxyStatusSnapshot {
  mode: ProxyMode; active: boolean; source: ProxySource; httpProxy?: string; httpsProxy?: string; noProxy: string
  detectedSystem: { source: ProxySource; httpProxy?: string; httpsProxy?: string; noProxy?: string; pacUrl?: string }
  diagnostics: readonly string[]
}
export interface ProxyConnectivityTestOptions { target?: ProxyTestTarget | undefined; override?: ProxyConfig | undefined; timeoutMs?: number | undefined }
export interface ProxyConnectivityTestResult { ok: boolean; target: ProxyTestTarget; status?: number; latencyMs: number; proxied: boolean; proxy?: string; error?: string }
export interface NetworkProxyServiceOptions {
  env?: Record<string, string | undefined>; detectSystem?: () => DetectedSystemProxy
  getDispatcher?: () => Dispatcher; setDispatcher?: (dispatcher: Dispatcher) => void
  fetchImpl?: typeof undiciFetch; targetUrlResolver?: (target: ProxyTestTarget) => string
}

const MANAGED_ENV_NAMES = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'no_proxy', 'NO_PROXY', 'NODE_USE_ENV_PROXY'] as const

function applyEnvPatch(env: Record<string, string | undefined>, patch: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
}

export function createProxyDispatcher(policy: ResolvedProxyPolicy): Dispatcher {
  if (policy.httpProxy === undefined && policy.httpsProxy === undefined) return new Agent()
  return new Agent({
    factory(origin, passedOptions) {
      const { factory: _outer, ...poolOptions } = (passedOptions ?? {}) as Record<string, unknown>
      const proxy = proxyForUrl(policy, new URL(origin.toString()))
      return proxy === undefined ? new Pool(origin, poolOptions) : new ProxyAgent({ ...poolOptions, uri: normalizeProxyUrlForUndici(proxy) })
    },
  })
}

export function publishProxyEnv(
  policy: ResolvedProxyPolicy,
  env: Record<string, string | undefined>,
  originalEnv: Record<string, string | undefined>,
): void {
  const active = policy.httpProxy !== undefined || policy.httpsProxy !== undefined
  const clearAll: Record<string, string | undefined> = {
    http_proxy: undefined, HTTP_PROXY: undefined, https_proxy: undefined, HTTPS_PROXY: undefined,
    all_proxy: undefined, ALL_PROXY: undefined, NODE_USE_ENV_PROXY: undefined,
  }
  if (!active || policy.mode === 'direct') {
    applyEnvPatch(env, {
      ...clearAll,
      no_proxy: policy.mode === 'direct' ? policy.noProxy : originalEnv.no_proxy,
      NO_PROXY: policy.mode === 'direct' ? policy.noProxy : originalEnv.NO_PROXY,
    })
    return
  }
  if (isSocksProxyUrl(policy.httpProxy) || isSocksProxyUrl(policy.httpsProxy)) {
    const socks = policy.httpsProxy ?? policy.httpProxy
    applyEnvPatch(env, { ...clearAll, all_proxy: socks, ALL_PROXY: socks, no_proxy: policy.noProxy, NO_PROXY: policy.noProxy })
    return
  }
  applyEnvPatch(env, {
    ...clearAll,
    http_proxy: policy.httpProxy, HTTP_PROXY: policy.httpProxy,
    https_proxy: policy.httpsProxy, HTTPS_PROXY: policy.httpsProxy,
    no_proxy: policy.noProxy, NO_PROXY: policy.noProxy, NODE_USE_ENV_PROXY: '1',
  })
}

function formatProbeError(error: unknown): string {
  const parts: string[] = []
  let current: unknown = error
  for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
    const code = (current as { code?: unknown }).code
    const msg = `${typeof code === 'string' && code ? `${code}: ` : ''}${current.message}`
    if (!parts.includes(msg)) parts.push(msg)
    current = current.cause
  }
  return (parts.length > 0 ? parts.join(' -> ') : String(error)).replace(/(https?|socks5h?|socks):\/\/[^/@\s]+@/gi, '$1://***@')
}

export class NetworkProxyService extends Service {
  private readonly env: Record<string, string | undefined>
  private readonly originalEnv: Record<string, string | undefined>
  private readonly launchSnapshot: LaunchProxyEnvSnapshot
  private readonly detectSystemFn: () => DetectedSystemProxy
  private readonly getDispatcherFn: () => Dispatcher
  private readonly setDispatcherFn: (dispatcher: Dispatcher) => void
  private readonly fetchImpl: typeof undiciFetch
  private readonly targetUrlResolver: (target: ProxyTestTarget) => string
  private currentConfig: ProxyConfig = { mode: 'system' }
  private detectedSystem: DetectedSystemProxy = { source: 'none' }
  private systemDetectedOnce = false
  private currentPolicy: ResolvedProxyPolicy = { mode: 'system', source: 'none', noProxy: mergeNoProxy(), diagnostics: [] }
  private originalDispatcher: Dispatcher | undefined
  private ownedDispatcher: Dispatcher | undefined
  private hasApplied = false
  private disposed = false
  private queue: Promise<unknown> = Promise.resolve()

  constructor(ctx: Context, options: NetworkProxyServiceOptions = {}) {
    super(ctx, TRADING_NETWORK_PROXY_KEY)
    this.env = options.env ?? (process.env as Record<string, string | undefined>)
    this.originalEnv = Object.fromEntries(MANAGED_ENV_NAMES.map((name) => [name, this.env[name]]))
    this.launchSnapshot = captureLaunchProxyEnv(this.env)
    this.detectSystemFn = options.detectSystem ?? (() => detectSystemProxy({ desktopHint: this.launchSnapshot.desktopSystemHint }))
    this.getDispatcherFn = options.getDispatcher ?? getGlobalDispatcher
    this.setDispatcherFn = options.setDispatcher ?? setGlobalDispatcher
    this.fetchImpl = options.fetchImpl ?? undiciFetch
    this.targetUrlResolver = options.targetUrlResolver ?? ((target) => PROXY_TEST_TARGETS[target])
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.queue.then(fn)
    this.queue = task.catch(() => undefined)
    return task
  }

  private ensureSystemDetected(force = false): void {
    if (!force && this.systemDetectedOnce) return
    this.detectedSystem = this.detectSystemFn()
    this.systemDetectedOnce = true
  }

  snapshot(): NetworkProxyStatusSnapshot {
    const httpProxy = redactProxyUrl(this.currentPolicy.httpProxy)
    const httpsProxy = redactProxyUrl(this.currentPolicy.httpsProxy)
    const dHttp = redactProxyUrl(this.detectedSystem.httpProxy)
    const dHttps = redactProxyUrl(this.detectedSystem.httpsProxy)
    return {
      mode: this.currentPolicy.mode,
      active: this.currentPolicy.httpProxy !== undefined || this.currentPolicy.httpsProxy !== undefined,
      source: this.currentPolicy.source,
      ...(httpProxy ? { httpProxy } : {}),
      ...(httpsProxy ? { httpsProxy } : {}),
      noProxy: this.currentPolicy.noProxy,
      detectedSystem: {
        source: this.detectedSystem.source,
        ...(dHttp ? { httpProxy: dHttp } : {}),
        ...(dHttps ? { httpsProxy: dHttps } : {}),
        ...(this.detectedSystem.noProxy !== undefined ? { noProxy: this.detectedSystem.noProxy } : {}),
        ...(this.detectedSystem.pacUrl !== undefined ? { pacUrl: this.detectedSystem.pacUrl } : {}),
      },
      diagnostics: [...this.currentPolicy.diagnostics],
    }
  }

  applyConfig(config: ProxyConfig, options: { refreshSystem?: boolean } = {}): Promise<NetworkProxyStatusSnapshot> {
    return this.enqueue(() => this.applyConfigLocked(config, options))
  }

  private async applyConfigLocked(config: ProxyConfig, options: { refreshSystem?: boolean }): Promise<NetworkProxyStatusSnapshot> {
    if (this.disposed) return this.snapshot()
    this.currentConfig = { ...config }
    this.ensureSystemDetected(options.refreshSystem === true)
    const policy = resolveEffectiveProxyPolicy(this.currentConfig, this.launchSnapshot, this.detectedSystem)
    const nextDispatcher = createProxyDispatcher(policy)
    if (this.originalDispatcher === undefined) this.originalDispatcher = this.getDispatcherFn()
    const previousOwned = this.ownedDispatcher
    this.setDispatcherFn(nextDispatcher)
    this.ownedDispatcher = nextDispatcher
    this.hasApplied = true
    this.currentPolicy = policy
    publishProxyEnv(policy, this.env, this.originalEnv)
    await previousOwned?.close().catch(() => undefined)
    return this.snapshot()
  }

  refreshSystemProxy(): Promise<NetworkProxyStatusSnapshot> {
    return this.enqueue(async () => {
      if (this.disposed) return this.snapshot()
      this.ensureSystemDetected(true)
      return normalizeProxyMode(this.currentConfig.mode) === 'system' || !this.hasApplied
        ? this.applyConfigLocked(this.currentConfig, { refreshSystem: false })
        : this.snapshot()
    })
  }

  async testConnectivity(options: ProxyConnectivityTestOptions = {}): Promise<ProxyConnectivityTestResult> {
    const target: ProxyTestTarget = options.target ?? 'okx'
    const timeoutMs = Math.min(30000, Math.max(1000, options.timeoutMs ?? 8000))
    let policy: ResolvedProxyPolicy
    if (options.override !== undefined) {
      this.ensureSystemDetected()
      policy = resolveEffectiveProxyPolicy(options.override, this.launchSnapshot, this.detectedSystem)
      if (normalizeProxyMode(options.override.mode) === 'custom' && policy.httpProxy === undefined && policy.httpsProxy === undefined) {
        return { ok: false, target, latencyMs: 0, proxied: false, error: policy.diagnostics[0] ?? 'Custom proxy URL is empty or invalid' }
      }
    } else if (this.hasApplied) {
      policy = this.currentPolicy
    } else {
      this.ensureSystemDetected()
      policy = resolveEffectiveProxyPolicy(this.currentConfig, this.launchSnapshot, this.detectedSystem)
    }

    const url = this.targetUrlResolver(target)
    const matchedProxy = proxyForUrl(policy, new URL(url))
    const proxy = redactProxyUrl(matchedProxy)
    const dispatcher = createProxyDispatcher(policy)
    const started = Date.now()
    try {
      const response = await this.fetchImpl(url, { method: 'GET', dispatcher, signal: AbortSignal.timeout(timeoutMs) })
      await response.body?.cancel().catch(() => undefined)
      const ok = response.status >= 200 && response.status < 500 && response.status !== 407
      return {
        ok, target, status: response.status, latencyMs: Date.now() - started, proxied: matchedProxy !== undefined,
        ...(proxy ? { proxy } : {}), ...(ok ? {} : { error: `HTTP ${String(response.status)}` }),
      }
    } catch (error) {
      return { ok: false, target, latencyMs: Date.now() - started, proxied: matchedProxy !== undefined, ...(proxy ? { proxy } : {}), error: formatProbeError(error) }
    } finally {
      await dispatcher.close().catch(() => undefined)
    }
  }

  dispose(): Promise<void> {
    this.disposed = true
    return this.enqueue(async () => {
      if (this.originalDispatcher !== undefined) this.setDispatcherFn(this.originalDispatcher)
      applyEnvPatch(this.env, this.originalEnv)
      const owned = this.ownedDispatcher
      this.ownedDispatcher = undefined
      await owned?.close().catch(() => undefined)
    })
  }
}
