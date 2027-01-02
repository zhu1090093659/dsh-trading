/**
 * 冒烟测试：node half 可加载 + /dshtrading/api 路由注册走 webServer
 * 依赖（假件同步解析）。浏览器半不测（构建由
 * tsdown.client.config.mjs 负责，行为需真实宿主验证）。
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { apply } from '../src/index.ts'

interface Route {
  kind: string
  path: string
  auth?: string
  handler: (req: Partial<IncomingMessage>, res: Partial<ServerResponse>, peer?: unknown) => Promise<void>
}

const pendingDisposals: (() => unknown)[] = []

afterEach(async () => {
  for (const dispose of pendingDisposals.splice(0)) await dispose()
})

function makeCtx(options: {
  rejection?: number
  admit?: () => { readonly peer: unknown } | { readonly rejection: 401 | 403 | 503 }
  noFence?: boolean
} = {}): {
  ctx: never
  registered: Route[]
  dispose: () => Promise<void>
} {
  const registered: Route[] = []
  const disposals: (() => unknown)[] = []
  const trackEffect = (fn: () => (() => unknown) | undefined) => {
    const dispose = fn()
    if (typeof dispose === 'function') {
      disposals.push(dispose)
      pendingDisposals.push(dispose)
    }
  }
  const webServer = {
    register: (route: Route) => { registered.push(route) },
  }
  const connection = options.noFence
    ? {}
    : options.admit !== undefined
      ? { admit: options.admit }
      : { requestRejection: () => options.rejection }
  const webCtx = {
    get: (name: string) => {
      if (name === 'webServer') return webServer
      if (name === 'connection') return connection
      if (name === 'tradingCryptoMarketData') {
        return {
          getTicker: async (symbol: string) => ({ symbol, price: 42, timestamp: 1 }),
          getKlines: async () => [],
          subscribeTicker: () => ({ dispose() {} }),
        }
      }
      return undefined
    },
    effect: trackEffect,
    tools: {
      register: () => {},
      get: () => undefined,
    },
  }
  const ctx = {
    inject: (deps: readonly string[], cb: (scoped: typeof webCtx) => void) => {
      if (deps.includes('webServer')) {
        cb(webCtx)
      } else if (deps.includes('tools')) {
        cb(webCtx)
      }
    },
    effect: trackEffect,
  }
  const dispose = async () => {
    for (const fn of disposals.splice(0)) {
      const idx = pendingDisposals.indexOf(fn)
      if (idx >= 0) pendingDisposals.splice(idx, 1)
      await fn()
    }
  }
  return { ctx: ctx as never, registered, dispose }
}

describe('@dshtrading/client-ui-trading node half', () => {
  it('apply 经 ctx.inject 注册 /dshtrading/api 前缀路由', () => {
    const { ctx, registered } = makeCtx()
    apply(ctx)
    expect(registered).toHaveLength(1)
    expect(registered[0]?.kind).toBe('prefix')
    expect(registered[0]?.path).toBe('/dshtrading/api')
    expect(registered[0]?.auth).toBe('required')
  })

  it('/markets 返回已安装市场 JSON（no-store）', async () => {
    const { ctx, registered } = makeCtx()
    apply(ctx)
    const route = registered[0] as Route
    let head: number | undefined
    let headers: Record<string, string> = {}
    let body = ''
    const res = {
      writeHead: (status: number, h: Record<string, string>) => { head = status; headers = h },
      end: (text?: string) => { body = text ?? '' },
    }
    await route.handler({ url: '/dshtrading/api/markets', method: 'GET' } as IncomingMessage, res as unknown as ServerResponse)
    expect(head).toBe(200)
    expect(headers['cache-control']).toBe('no-store')
    expect(JSON.parse(body)).toEqual({ markets: [{ id: 'crypto' }] })
  })

  it('未认证请求被 connection 栅栏拒绝（401，不进桥）', async () => {
    const { ctx, registered } = makeCtx({ rejection: 401 })
    apply(ctx)
    const route = registered[0] as Route
    let head: number | undefined
    let body = ''
    const res = {
      writeHead: (status: number) => { head = status },
      end: (text?: string) => { body = text ?? '' },
    }
    await route.handler({ url: '/dshtrading/api/markets', method: 'GET' } as IncomingMessage, res as unknown as ServerResponse)
    expect(head).toBe(401)
    expect(body).toBe('unauthorized')
  })

  it('未知路径返回 404 BridgeProtocolError JSON', async () => {
    const { ctx, registered } = makeCtx()
    apply(ctx)
    const route = registered[0] as Route
    let head: number | undefined
    let body = ''
    const res = {
      writeHead: (status: number) => { head = status },
      end: (text?: string) => { body = text ?? '' },
    }
    await route.handler({ url: '/dshtrading/api/unknown-path', method: 'GET' } as IncomingMessage, res as unknown as ServerResponse)
    expect(head).toBe(404)
    expect(JSON.parse(body)).toMatchObject({ ok: false, code: 'TRADING_PROTOCOL' })
  })

  it('访客：connection.admit 返回 401/403/503 时拒收，{ peer } 放行，缺方法 fail-closed 401', async () => {
    // Given 四种 0.2.3-alpha.3 连接准入形态：admit 拒绝 401/403/503、admit 返回 peer、无准入方法
    const cases: Array<{
      opt: Parameters<typeof makeCtx>[0]
      status: number
      expectedBody?: string
    }> = [
      { opt: { admit: () => ({ rejection: 401 }) }, status: 401, expectedBody: 'unauthorized' },
      { opt: { admit: () => ({ rejection: 403 }) }, status: 403, expectedBody: 'forbidden' },
      { opt: { admit: () => ({ rejection: 503 }) }, status: 503, expectedBody: 'authentication unavailable' },
      { opt: { noFence: true }, status: 401, expectedBody: 'unauthorized' },
      { opt: { admit: () => ({ peer: {} }) }, status: 200 },
    ]
    // When 逐一通过 /dshtrading/api/markets 路由处理器
    for (const c of cases) {
      const { ctx, registered, dispose } = makeCtx(c.opt)
      try {
        apply(ctx)
        const route = registered[0] as Route
        let head: number | undefined
        let body = ''
        const res = {
          writeHead: (status: number) => { head = status },
          end: (text?: string) => { body = text ?? '' },
        }
        await route.handler({ url: '/dshtrading/api/markets', method: 'GET' } as IncomingMessage, res as unknown as ServerResponse)
        // Then 拒绝返回精确状态与正文，peer 返回 200
        expect(head).toBe(c.status)
        if (c.expectedBody !== undefined) expect(body).toBe(c.expectedBody)
      } finally {
        await dispose()
      }
    }
  })

  it('访客：WebServer 第三参数 peer 优先准入（即使 connection.admit 抛错），非 owner 403，已中止 peer 401', async () => {
    // Given connection.admit 模拟 Cordis 4.2 缺 connection.authentication inject 抛错的上下文
    const { ctx, registered } = makeCtx({
      admit: () => {
        throw new Error('cannot get property "connection.authentication" without inject')
      },
    })
    apply(ctx)
    const route = registered[0] as Route
    const aborted = new AbortController()
    aborted.abort()

    const callWithPeer = async (peer: unknown) => {
      let head: number | undefined
      let body = ''
      const res = {
        writeHead: (status: number) => { head = status },
        end: (text?: string) => { body = text ?? '' },
      }
      await route.handler({ url: '/dshtrading/api/markets', method: 'GET' } as IncomingMessage, res as unknown as ServerResponse, peer)
      return { head, body }
    }

    // When 分别传入活 owner peer、非 owner peer 与已中止 peer
    const liveOwner = await callWithPeer({ id: 'p-1', principal: { kind: 'owner' }, signal: new AbortController().signal })
    const guestPeer = await callWithPeer({ id: 'p-2', principal: { kind: 'guest' }, signal: new AbortController().signal })
    const abortedPeer = await callWithPeer({ id: 'p-3', principal: { kind: 'owner' }, signal: aborted.signal })

    // Then owner peer 直接放行（不触及 connection.admit），非 owner 返回 403，已中止返回 401
    expect(liveOwner.head).toBe(200)
    expect(JSON.parse(liveOwner.body)).toEqual({ markets: [{ id: 'crypto' }] })
    expect(guestPeer).toEqual({ head: 403, body: 'forbidden' })
    expect(abortedPeer).toEqual({ head: 401, body: 'unauthorized' })
  })
})
