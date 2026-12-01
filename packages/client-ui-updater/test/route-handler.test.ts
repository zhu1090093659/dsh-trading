/**
 * /dshtrading/api/updater 路由与 connection.admit 认证栅栏单测（零 mock、零 sleep）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createUpdaterRouteHandler, UpdaterService } from '../src/index.js'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeService(): UpdaterService {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-updater-route-'))
  tempDirs.push(dir)
  return new UpdaterService({
    env: {
      familyVersion: '0.9.1',
      profileRoot: undefined,
      desktopMarker: undefined,
      packagesRoot: undefined,
      supported: false,
    },
    repo: 'zhu1090093659/dsh-trading',
    statePath: path.join(dir, 'state.json'),
  })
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
    const service = makeService()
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
})
