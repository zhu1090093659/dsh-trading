/**
 * client-ui-special-indicators, node half — /dshtrading/api/special-indicators bridge + agent tools.
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  authorizeHostRequest,
  sendJson,
  type ConnectionLike,
  type WebServerLike,
} from '../../api/src/host-http.ts'
import { createFileCachePersistence, defaultCacheFilePath } from './cache-file.ts'
import { FinanceClient, FinanceError } from './finance-client.ts'
import { createSpecialIndicatorTools } from './indicator-tools.ts'
import { ROUTES, tierTtlMs } from './routes.ts'

export const name = 'dsh-trading-client-ui-special-indicators'
export const inject: readonly string[] = []
export const MOUNT = '/dshtrading/api/special-indicators'

export interface Config {
  baseUrl: string
  sentimentMethodology: number
  username: string
  password: string
  usernameEnv: string
  passwordEnv: string
  timeoutMs: number
  snapshotCacheMs: number
  historyCacheMs: number
  cacheFile: string
}

export const Config: Schema<Config> = Schema.object({
  baseUrl: Schema.string().default('https://finance.chatwithai.icu').description('自有 finance 服务地址（docs/api.md）'),
  sentimentMethodology: Schema.number().default(3).description('恐慌指数方法学版本（finance 支持 1/2/3）'),
  username: Schema.string().default('api').description('finance HTTP Basic 用户名'),
  password: Schema.string().default('').description('finance HTTP Basic 密码（空 = 走凭据链兜底）'),
  usernameEnv: Schema.string().default('FINANCE_API_USER').description('用户名环境变量名'),
  passwordEnv: Schema.string().default('FINANCE_API_PASSWORD').description('密码环境变量名'),
  timeoutMs: Schema.number().default(60_000).description('单次上游请求超时（ms）'),
  snapshotCacheMs: Schema.number().default(60_000).description('快照类路由内存缓存（ms）'),
  historyCacheMs: Schema.number().default(300_000).description('历史/明细类路由内存缓存（ms）'),
  cacheFile: Schema.string().default('').description('桥缓存落盘文件路径（空 = $DSH_HOME/special-indicators/cache.json）'),
})

interface RouterLike { getCredential?(provider: string): Record<string, string> | undefined }
interface ToolsLike { register(definition: unknown): () => void; get(name: string): unknown }

export function createCredentialProviders(ctx: Context, config: Config): { username: () => string; password: () => string } {
  const readRouter = (): Record<string, string> | undefined =>
    ((ctx as unknown as { get?: (key: string, strict?: boolean) => unknown }).get?.('tradingMarketRouter', false) as RouterLike | undefined)?.getCredential?.('finance')
  return {
    username: () => readRouter()?.username || config.username || process.env[config.usernameEnv] || 'api',
    password: () => readRouter()?.password || config.password || process.env[config.passwordEnv] || '',
  }
}

export function createRouteHandler(client: FinanceClient, config: Config, connection: ConnectionLike) {
  return async (req: IncomingMessage, res: ServerResponse, peer?: unknown): Promise<void> => {
    const rejection = authorizeHostRequest(connection, req, peer)
    if (rejection !== undefined) {
      res.writeHead(rejection)
      res.end(rejection === 401 ? 'unauthorized' : rejection === 503 ? 'authentication unavailable' : 'forbidden')
      return
    }
    const url = new URL(req.url ?? '/', 'http://dsh.local')
    const raw = url.pathname
    const sub = raw === MOUNT || raw.startsWith(MOUNT + '/') ? raw.slice(MOUNT.length) || '/' : raw

    if (req.method === 'GET' && sub === '/status') {
      sendJson(res, 200, { ok: true, configured: client.configured(), baseUrl: config.baseUrl, username: config.username })
      return
    }

    const route = ROUTES.find((candidate) => candidate.sub === sub)
    if (req.method !== 'GET' || route === undefined) {
      sendJson(res, 404, { ok: false, code: 'SPECIAL_INDICATORS_ROUTE_NOT_FOUND', message: 'unknown special-indicators route: ' + sub })
      return
    }
    const upstream = route.upstream(url, config)
    if (upstream === null) {
      sendJson(res, 400, { ok: false, code: 'SPECIAL_INDICATORS_BAD_PARAMS', message: 'invalid query params for ' + sub })
      return
    }
    try {
      const { payload, meta } = await client.getWithMeta(upstream, tierTtlMs(route.tier, config))
      sendJson(res, 200, { ok: true, data: payload, stale: meta.stale === true || undefined })
    } catch (error) {
      if (error instanceof FinanceError) {
        const status = error.code === 'FINANCE_NOT_CONFIGURED' ? 200 : error.code === 'FINANCE_RATE_LIMITED' ? 503 : 502
        sendJson(res, status, { ok: false, code: error.code, message: error.message })
        return
      }
      sendJson(res, 200, { ok: false, code: 'SPECIAL_INDICATORS_UNKNOWN', message: error instanceof Error ? error.message : String(error) })
    }
  }
}

export function apply(ctx: Context, config: Config): void {
  const credentials = createCredentialProviders(ctx, config)
  const client = new FinanceClient({
    baseUrl: config.baseUrl,
    username: credentials.username,
    password: credentials.password,
    timeoutMs: config.timeoutMs,
    persistence: createFileCachePersistence({ baseUrl: config.baseUrl, filePath: config.cacheFile || defaultCacheFilePath() }),
  })

  ctx.inject(['webServer', 'connection'], (webCtx) => {
    const webServer = webCtx.get('webServer') as unknown as WebServerLike | undefined
    const connection = webCtx.get('connection') as unknown as ConnectionLike | undefined
    if (webServer === undefined || connection === undefined) return
    ctx.effect(
      () => webServer.register({ kind: 'prefix', path: MOUNT, auth: 'required', handler: createRouteHandler(client, config, connection) }),
      'dsh-trading-client-ui-special-indicators: ' + MOUNT + ' route',
    )
  })

  ctx.inject(['tools'], (toolCtx) => {
    const tools = toolCtx.get('tools') as unknown as ToolsLike | undefined
    if (tools === undefined) return
    for (const tool of createSpecialIndicatorTools(client, config)) {
      let existing: unknown
      try { existing = tools.get(tool.name) }
      catch (error) { if ((error as { code?: unknown } | undefined)?.code !== 'TOOL_REGISTRY_UNAVAILABLE') throw error }
      if (existing !== undefined) continue
      ctx.effect(() => {
        try { return tools.register(tool) }
        catch (error) {
          if (error instanceof Error && error.message.includes('is already registered')) return () => {}
          throw error
        }
      }, 'dsh-trading-client-ui-special-indicators: tool ' + tool.name)
    }
  })
}

export { FinanceClient, FinanceError } from './finance-client.ts'
export type { CachePersistence, PersistedCacheEntry } from './finance-client.ts'
export { createFileCachePersistence, defaultCacheFilePath } from './cache-file.ts'
export { ROUTES, SECTOR_CODE_RE, buildUpstreamPath, clampInt, tierOf, tierTtlMs } from './routes.ts'
export type { CacheTierConfig, RouteConfig, RouteDef, RouteTier } from './routes.ts'
export { createSpecialIndicatorTools, INDICATOR_TOOL_NAMES } from './indicator-tools.ts'
export type { IndicatorToolConfig } from './indicator-tools.ts'
