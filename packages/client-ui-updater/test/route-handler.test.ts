/**
 * /dshtrading/api/updater 路由与 connection.admit 认证栅栏单测（零 mock、零 sleep）。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { createUpdaterRouteHandler, UpdaterService } from '../src/index.js'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeService(): { service: UpdaterService; statePath: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-updater-route-'))
  tempDirs.push(dir)
  const statePath = path.join(dir, 'state.json')
  const service = new UpdaterService({
    env: {
      familyVersion: '0.9.1',
      hostVersion: undefined,
      profileRoot: undefined,
      desktopMarker: undefined,
      packagesRoot: undefined,
      supported: false,
    },
    repo: 'zhu1090093659/dsh-trading',
    statePath,
  })
  return { service, statePath }
}

function fakeRes() {
  let status: number | undefined
  let body = ''
  const res = {
    writeHead: (code: number) => { status = code },
    end: (text?: string) => { body = text ?? '' },
  } as unknown as ServerResponse
  return { res, read: () => ({ status, body }) }
}

describe('/dshtrading/api/updater 认证栅栏与路由', () => {
  it('访客：connection.admit 拒绝 401/403/503 且缺方法 fail-closed 401，{ peer } 放行 /state', async () => {
    // Given 真 UpdaterService 与五种 0.2.3-alpha.3 连接准入形态
    const { service } = makeService()
    const cases = [
      { conn: { admit: () => ({ rejection: 401 as const }) }, status: 401, text: 'unauthorized' },
      { conn: { admit: () => ({ rejection: 403 as const }) }, status: 403, text: 'forbidden' },
      { conn: { admit: () => ({ rejection: 503 as const }) }, status: 503, text: 'authentication unavailable' },
      { conn: {}, status: 401, text: 'unauthorized' },
    ]
    // When 分别请求 /dshtrading/api/updater/state
    for (const c of cases) {
      const handler = createUpdaterRouteHandler(service, c.conn)
      const { res, read } = fakeRes()
      await handler({ method: 'GET', url: '/dshtrading/api/updater/state', headers: {} } as IncomingMessage, res)
      // Then 未认证与缺失准入能力的请求被精确拒收
      expect(read()).toEqual({ status: c.status, body: c.text })
    }
    const allow = createUpdaterRouteHandler(service, { admit: () => ({ peer: {} }) })
    const allowedRes = fakeRes()
    await allow({ method: 'GET', url: '/dshtrading/api/updater/state', headers: {} } as IncomingMessage, allowedRes.res)
    // And { peer } 放行返回 updater 快照
    expect(allowedRes.read().status).toBe(200)
    expect(JSON.parse(allowedRes.read().body).environment.familyVersion).toBe('0.9.1')
    service.dispose()
  })

  it('访客：WebServer 第三参数 peer 优先准入（connection.admit 抛错仍放行），非 owner 403，已中止 401', async () => {
    // Given connection.admit 抛 Cordis 未 inject 错误的连接替身与真 UpdaterService
    const { service } = makeService()
    const handler = createUpdaterRouteHandler(service, {
      admit: () => {
        throw new Error('cannot get property "connection.authentication" without inject')
      },
    })
    const aborted = new AbortController()
    aborted.abort()

    const callWithPeer = async (peer: unknown) => {
      const r = fakeRes()
      await handler({ method: 'GET', url: '/dshtrading/api/updater/state', headers: {} } as IncomingMessage, r.res, peer)
      return r.read()
    }

    // When 分别以活 owner peer、guest peer 与已中止 peer 调用
    const okOut = await callWithPeer({ id: 'p-1', principal: { kind: 'owner' }, signal: new AbortController().signal })
    const guestOut = await callWithPeer({ id: 'p-2', principal: { kind: 'guest' }, signal: new AbortController().signal })
    const abortedOut = await callWithPeer({ id: 'p-3', principal: { kind: 'owner' }, signal: aborted.signal })

    // Then owner peer 放行返回 200，非 owner 403，已中止 401
    expect(okOut.status).toBe(200)
    expect(JSON.parse(okOut.body).environment.familyVersion).toBe('0.9.1')
    expect(guestOut).toEqual({ status: 403, body: 'forbidden' })
    expect(abortedOut).toEqual({ status: 401, body: 'unauthorized' })
    service.dispose()
  })

  it('用户：POST /settings 持久化 autoInstall 开关并校验非法请求体与权限栅栏', async () => {
    // Given 一个真 UpdaterService 与认证路由处理器
    const { service, statePath } = makeService()
    const handler = createUpdaterRouteHandler(service, {})
    const ownerPeer = { id: 'p-owner', principal: { kind: 'owner' }, signal: new AbortController().signal }
    const postSettings = async (raw: string, peer: unknown = ownerPeer) => {
      const req = Readable.from([Buffer.from(raw)]) as unknown as IncomingMessage
      req.method = 'POST'
      req.url = '/dshtrading/api/updater/settings'
      req.headers = {}
      const r = fakeRes()
      await handler(req, r.res, peer)
      return r.read()
    }

    // When 先切换 autoInstall 为 false，再发送非布尔载荷与 guest 权限请求
    const offRes = await postSettings(JSON.stringify({ autoInstall: false }))
    const invalidRes = await postSettings(JSON.stringify({ autoInstall: 'yes' }))
    const guestRes = await postSettings(JSON.stringify({ autoInstall: true }), {
      id: 'p-guest',
      principal: { kind: 'guest' },
      signal: new AbortController().signal,
    })

    // Then 合法请求返回 200 并落盘 state.json，非法载荷返回 400，guest 返回 403
    expect(offRes.status).toBe(200)
    expect(JSON.parse(offRes.body).settings.autoInstall).toBe(false)
    expect((JSON.parse(readFileSync(statePath, 'utf8')) as { autoInstall: boolean }).autoInstall).toBe(false)
    expect(invalidRes.status).toBe(400)
    expect(JSON.parse(invalidRes.body).code).toBe('UPDATER_INVALID_SETTINGS')
    expect(guestRes.status).toBe(403)
    service.dispose()
  })
})
