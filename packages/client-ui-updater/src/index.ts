/**
 * dsh-trading auto-update, node half — /dshtrading/api/updater HTTP bridge.
 */
import type { Context } from '@deepseek-ai/cordis'
import { dshHomeDir } from '@dshtrading/dsh-home'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  HostHttpError,
  authorizeHostRequest,
  readJsonBody,
  sendJson,
  type ConnectionLike,
  type WebServerLike,
} from '../../api/src/host-http.ts'
import { discoverEnvironment } from './environment.ts'
import { UpdaterError, UpdaterService } from './updater-service.ts'

export const inject: readonly string[] = []
export const UPDATE_REPO = 'zhu1090093659/dsh-trading'
const MOUNT = '/dshtrading/api/updater'

function repoSlug(): string {
  const configured = process.env.DSH_TRADING_UPDATE_REPO?.trim()
  return configured ? configured : UPDATE_REPO
}

export function createUpdaterRouteHandler(
  service: UpdaterService,
  connection: ConnectionLike,
): (req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> {
  return async (req: IncomingMessage, res: ServerResponse, peer?: unknown) => {
    const rejection = authorizeHostRequest(connection, req, peer)
    if (rejection !== undefined) {
      res.writeHead(rejection)
      res.end(rejection === 401 ? 'unauthorized' : rejection === 503 ? 'authentication unavailable' : 'forbidden')
      return
    }
    const url = new URL(req.url ?? '/', 'http://dsh.local')
    const raw = url.pathname
    const sub = raw === MOUNT || raw.startsWith(`${MOUNT}/`) ? raw.slice(MOUNT.length) || '/' : raw
    try {
      if (req.method === 'GET' && sub === '/state') {
        sendJson(res, 200, service.snapshot())
        return
      }
      if (req.method === 'GET' && sub === '/check') {
        sendJson(res, 200, await service.check(url.searchParams.get('force') === '1'))
        return
      }
      if (req.method === 'POST' && sub === '/apply') {
        sendJson(res, 200, await service.apply())
        return
      }
      if (req.method === 'POST' && sub === '/settings') {
        const body = await readJsonBody(req, {
          maxBytes: 4096,
          tooLargeCode: 'UPDATER_INVALID_SETTINGS',
          invalidJsonCode: 'UPDATER_INVALID_SETTINGS',
        })
        const autoInstall = typeof body === 'object' && body !== null
          ? (body as { autoInstall?: unknown }).autoInstall
          : undefined
        if (typeof autoInstall !== 'boolean') {
          throw new UpdaterError('UPDATER_INVALID_SETTINGS', 'autoInstall must be a boolean')
        }
        sendJson(res, 200, service.setAutoInstall(autoInstall))
        return
      }
      sendJson(res, 404, { ok: false, code: 'UPDATER_ROUTE_NOT_FOUND', message: 'unknown updater route: ' + sub })
    } catch (error) {
      if (error instanceof HostHttpError) {
        sendJson(res, 400, { ok: false, code: error.code, message: error.message })
        return
      }
      if (error instanceof UpdaterError) {
        sendJson(res, error.code === 'UPDATER_BUSY' ? 409 : 400, { ok: false, code: error.code, message: error.message })
        return
      }
      sendJson(res, 200, { ok: false, code: 'UPDATER_UNKNOWN', message: error instanceof Error ? error.message : String(error) })
    }
  }
}

export function apply(ctx: Context): void {
  const apiBase = process.env.DSH_TRADING_UPDATE_API_BASE
  const service = new UpdaterService({
    env: discoverEnvironment(),
    repo: repoSlug(),
    statePath: process.env.DSH_TRADING_UPDATER_STATE ?? path.join(dshHomeDir(), 'trading-updater', 'state.json'),
    ...(apiBase ? { github: { apiBase } } : {}),
  })

  ctx.effect(() => {
    service.start()
    return () => { service.dispose() }
  }, 'dsh-trading-client-ui-updater: service')

  ctx.inject(['webServer', 'connection'], (webCtx) => {
    const webServer = webCtx.get('webServer') as unknown as WebServerLike | undefined
    const connection = webCtx.get('connection') as unknown as ConnectionLike | undefined
    if (webServer === undefined || connection === undefined) return
    ctx.effect(
      () => webServer.register({ kind: 'prefix', path: MOUNT, auth: 'required', handler: createUpdaterRouteHandler(service, connection) }),
      'dsh-trading-client-ui-updater: /dshtrading/api/updater route',
    )
  })
}

export { UpdaterError, UpdaterService } from './updater-service.ts'
export type {
  UpdaterChangelogEntry, UpdaterLatest, UpdaterManualReason, UpdaterSnapshot, UpdaterUpdateMode,
} from './updater-service.ts'
export { discoverEnvironment } from './environment.ts'
export { extractReleaseNotes } from './notes.ts'
