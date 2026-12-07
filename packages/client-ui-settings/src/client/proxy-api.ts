/**
 * Browser-side client wrappers for `/dshtrading/api/proxy/*`.
 */
import { BridgeError, createBridgeClient } from '../../../dsh-i18n/src/ui/bridge-client.ts'

export { BridgeError as ProxyBridgeError }
export type ProxyMode = 'system' | 'custom' | 'direct'
export type ProxyTestTarget = 'okx' | 'binance' | 'yahoo' | 'github'

export interface ProxyStatusSnapshot {
  mode: ProxyMode
  active: boolean
  source: string
  httpProxy?: string
  httpsProxy?: string
  noProxy: string
  detectedSystem: { source: string; httpProxy?: string; httpsProxy?: string; noProxy?: string; pacUrl?: string }
  diagnostics: readonly string[]
}

export interface ProxyConnectivityTestResult {
  ok: boolean
  target: ProxyTestTarget
  status?: number
  latencyMs: number
  proxied: boolean
  proxy?: string
  error?: string
}

const client = createBridgeClient({
  basePath: '/dshtrading/api/proxy',
  fetchImpl: (input, init) => globalThis.fetch(input, init),
})

export const fetchProxyStatus = (refresh = false): Promise<ProxyStatusSnapshot> =>
  client.get<ProxyStatusSnapshot>('/status', refresh ? { refresh: 1 } : undefined)

export async function requestProxyTest(params: {
  target: ProxyTestTarget
  override?: { mode: ProxyMode; url?: string; noProxy?: string }
}): Promise<ProxyConnectivityTestResult> {
  const path = '/dshtrading/api/proxy/test'
  const res = await globalThis.fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(params),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => undefined) as { code?: string; message?: string } | undefined
    const detail = typeof body?.message === 'string' && body.message !== '' ? `: ${body.message}` : ''
    throw new BridgeError(res.status, `${path} failed (${String(res.status)})${detail}`, body?.code)
  }
  return await res.json() as ProxyConnectivityTestResult
}
