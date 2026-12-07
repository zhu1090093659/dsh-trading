/**
 * @dshtrading/client-ui-bot-gui, node half — /dshtrading/api/bot-gui 桥。
 * 代理多台交易机器人 edge 服务（/v1/cards, /v1/commands），共享 @dshtrading/api/host-http。
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  admittedPeerRejection,
  connectionRejection,
  sendJson,
  type ConnectionLike,
  type WebServerLike,
} from '../../api/src/host-http.ts'

export const name = 'dsh-trading-client-ui-bot-gui'
export const inject: readonly string[] = []
export const MOUNT = '/dshtrading/api/bot-gui'

export interface BotConfig {
  name: string
  baseUrl: string
  deviceId: string
  secret: string
}

export const BotConfig: Schema<BotConfig> = Schema.object({
  name: Schema.string().required().description('机器人名称（用于路由与切换）'),
  baseUrl: Schema.string().required().description('机器人 edge 基础 URL（如 http://127.0.0.1:3901）'),
  deviceId: Schema.string().default('').description('设备 ID（配对所得）'),
  secret: Schema.string().default('').description('设备密钥（配对所得）'),
})

export interface Config {
  bots: BotConfig[]
  timeoutMs: number
}

export const Config: Schema<Config> = Schema.object({
  bots: Schema.array(BotConfig).default([]).description('机器人列表'),
  timeoutMs: Schema.number().default(30_000).description('请求上游超时（毫秒）'),
})

export const ALL_ACTION_KINDS = [
  'ack', 'dismiss', 'open-detail', 'retry-sync', 'approve', 'reject',
  'pause', 'resume', 'kill', 'flatten', 'grant-control', 'revoke-device',
] as const

export const ALL_ACTION_CAPS = ALL_ACTION_KINDS.map((k) => 'action:' + k).join(',')

async function readBody(req: IncomingMessage, maxBytes = 65536): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) { req.destroy(); reject(new Error('Payload too large')); return }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export function createRouteHandler(
  config: Config,
  connection?: ConnectionLike,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
) {
  const botsMap = new Map(config.bots.filter((b) => b.name).map((b) => [b.name, b]))

  return async function handle(req: IncomingMessage, res: ServerResponse, peer?: unknown): Promise<void> {
    const peerDecision = admittedPeerRejection(peer)
    const rejection = peerDecision !== null
      ? peerDecision
      : connection !== undefined
        ? connectionRejection(connection, req)
        : undefined
    if (rejection !== undefined) {
      sendJson(res, rejection, {
        code: rejection === 403 ? 'FORBIDDEN' : 'UNAUTHORIZED',
        message: 'Host connection rejection',
      })
      return
    }

    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://' + (req.headers.host ?? '127.0.0.1'))
    } catch {
      sendJson(res, 400, { code: 'INVALID_URL', message: 'Malformed URL' })
      return
    }

    const sub = url.pathname.slice(MOUNT.length)
    if (sub === '' || sub === '/' || sub === '/status') {
      const botList = config.bots.map((b) => ({ name: b.name, configured: Boolean(b.deviceId && b.secret) }))
      sendJson(res, 200, { bots: botList, activeBot: botList[0]?.name })
      return
    }

    const match = sub.match(/^\/([^/]+)\/(cards|commands)$/)
    if (!match) {
      sendJson(res, 404, { code: 'BOT_ROUTE_NOT_FOUND', message: 'Route not supported: ' + sub })
      return
    }

    const botName = decodeURIComponent(match[1] ?? '')
    const endpoint = match[2] as 'cards' | 'commands'
    const bot = botsMap.get(botName)
    if (!bot) {
      sendJson(res, 404, { code: 'BOT_NOT_FOUND', message: 'Bot not found: ' + botName })
      return
    }

    const expectedMethod = endpoint === 'cards' ? 'GET' : 'POST'
    if (req.method !== expectedMethod) {
      sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: `${endpoint} endpoint requires ${expectedMethod}` })
      return
    }

    const headers: Record<string, string> = { 'x-dsht-caps': ALL_ACTION_CAPS }
    if (bot.deviceId && bot.secret) headers.authorization = `Bearer ${bot.deviceId}.${bot.secret}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), config.timeoutMs)

    try {
      const body = endpoint === 'commands' ? await readBody(req) : undefined
      if (body !== undefined) headers['content-type'] = 'application/json'
      const upstreamRes = await fetchImpl(`${bot.baseUrl.replace(/\/+$/, '')}/v1/${endpoint}`, {
        method: expectedMethod,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: controller.signal,
      })
      const text = await upstreamRes.text()
      res.writeHead(upstreamRes.status, {
        'content-type': upstreamRes.headers.get('content-type') || 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(text)
    } catch (err: unknown) {
      const isAbort = (err as Error)?.name === 'AbortError'
      sendJson(res, isAbort ? 504 : 502, {
        code: isAbort ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_GATEWAY_ERROR',
        message: String((err as Error)?.message || err),
      })
    } finally {
      clearTimeout(timer)
    }
  }
}

export function apply(ctx: Context, config: Config): void {
  ctx.inject(['webServer', 'connection'], (webCtx) => {
    const webServer = webCtx.get('webServer') as unknown as WebServerLike | undefined
    const connection = webCtx.get('connection') as unknown as ConnectionLike | undefined
    if (webServer === undefined) return
    const handler = createRouteHandler(config, connection)
    ctx.effect(
      () => webServer.register({ kind: 'prefix', path: MOUNT, auth: 'required', handler }),
      'dsh-trading-client-ui-bot-gui: ' + MOUNT + ' route',
    )
  })
}
