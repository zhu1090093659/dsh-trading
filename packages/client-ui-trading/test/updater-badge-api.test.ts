/**
 * 侧栏更新徽标取数层单测（真实本地 node:http 服务 + 真 fetch，零 mock、零 sleep）。
 * 覆盖 /dshtrading/api/updater/state 的 ready / updating / available / idle 与缺失降级。
 */
import { createServer, type Server } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fetchUpdateBadge } from '../src/client/api.ts'

let server: Server
let baseUrl = ''

beforeEach(async () => {
  server = createServer((req, res) => {
    const url = req.url ?? ''
    if (url.includes('/404')) {
      res.statusCode = 404
      res.end('{}')
      return
    }
    res.statusCode = 200
    res.setHeader('content-type', 'application/json')
    if (url.includes('/ready')) {
      res.end(JSON.stringify({
        environment: { supported: true },
        check: { available: false, latest: { version: '0.10.3' } },
        apply: { phase: 'done', targetVersion: '0.10.3' },
        restartRequired: true,
        pendingVersion: '0.10.3',
      }))
      return
    }
    if (url.includes('/updating')) {
      res.end(JSON.stringify({
        environment: { supported: true },
        check: { available: true, latest: { version: '0.10.3' } },
        apply: { phase: 'running', targetVersion: '0.10.3' },
      }))
      return
    }
    if (url.includes('/available')) {
      res.end(JSON.stringify({
        environment: { supported: true },
        check: { available: true, latest: { version: '0.10.3' } },
        apply: { phase: 'idle' },
      }))
      return
    }
    res.end(JSON.stringify({
      environment: { supported: false },
      check: { available: true, latest: { version: '0.10.3' } },
    }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  baseUrl = `http://127.0.0.1:${port}`
})

afterEach(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const realFetch = globalThis.fetch

async function withRoute<T>(suffix: string, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    return realFetch(baseUrl + String(input) + suffix, init)
  }) as typeof globalThis.fetch
  try {
    return await run()
  } finally {
    globalThis.fetch = original
  }
}

describe('fetchUpdateBadge（侧栏更新状态取数）', () => {
  it('用户新版本在后台安装就绪时，侧栏拿到 ready 状态与目标版本号', async () => {
    // Given updater 快照报告 restartRequired=true 且 pendingVersion=0.10.3
    // When 侧栏读取更新状态
    const badge = await withRoute('/ready', () => fetchUpdateBadge())

    // Then 映射为 ready 且保留版本号供「新版本 0.10.3 已就绪 + 重启」展示
    expect(badge).toEqual({ status: 'ready', available: true, version: '0.10.3' })
  })

  it('用户遇到后台正在下载安装时，侧栏拿到 updating 状态', async () => {
    // Given apply.phase=running
    // When 侧栏读取更新状态
    const badge = await withRoute('/updating', () => fetchUpdateBadge())

    // Then 映射为 updating，提示用户无需手动操作
    expect(badge).toEqual({ status: 'updating', available: false, version: '0.10.3' })
  })

  it('用户处于需手动操作或禁用自动更新时，侧栏拿到 available 状态', async () => {
    // Given apply 空闲且 check.available=true
    // When 侧栏读取更新状态
    const badge = await withRoute('/available', () => fetchUpdateBadge())

    // Then 映射为 available
    expect(badge).toEqual({ status: 'available', available: true, version: '0.10.3' })
  })

  it('运营面对非桌面环境与桥缺失（404）时，分别安全降级为 idle 与 null', async () => {
    // Given unsupported=true 与 404 端点
    // When 分别取数
    const unsupported = await withRoute('/unsupported', () => fetchUpdateBadge())
    const missing = await withRoute('/404', () => fetchUpdateBadge())

    // Then 不支持的宿主返回 idle，桥缺席返回 null
    expect(unsupported).toEqual({ status: 'idle', available: false })
    expect(missing).toBeNull()
  })
})
