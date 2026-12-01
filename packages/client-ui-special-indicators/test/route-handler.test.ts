/**
 * 路由 handler 契约测试：browser-auth 栅栏、白名单子路由、参数校验、
 * 错误映射与 /status 不回显密码。零 mock：req/res 为最小契约 fake，
 * FinanceClient 以注入 fetch 的 fake 上游落地。
 */
import { describe, expect, it } from 'vitest'
import type { IncomingMessage } from 'node:http'
import { fakeHttpRes } from '@dshtrading/test-support'
import { FinanceClient } from '../src/finance-client.ts'
import { MOUNT, ROUTES, createRouteHandler, type Config } from '../src/index.ts'

const BASE_CONFIG: Config = {
  baseUrl: 'https://finance.example.test',
  sentimentMethodology: 3,
  username: 'api',
  password: 'secret',
  usernameEnv: 'FINANCE_API_USER',
  passwordEnv: 'FINANCE_API_PASSWORD',
  timeoutMs: 5_000,
  snapshotCacheMs: 60_000,
  historyCacheMs: 300_000,
  cacheFile: '',
}

/** 最小契约 fake res：捕获状态行与 JSON 负载。 */
const fakeRes = () => fakeHttpRes('json-response')
function fakeReq(method: string, sub: string): IncomingMessage {
  return { method, url: MOUNT + sub, headers: { host: '127.0.0.1' } } as unknown as IncomingMessage
}

function makeHandler(overrides: {
  rejection?: number
  password?: string
  upstreamBody?: unknown
  upstreamStatus?: number
  upstreamBodies?: unknown[]
  now?: () => number
  config?: Partial<Config>
}) {
  const calls: string[] = []
  let call = 0
  const fetchImpl = (async (input: string | URL | Request) => {
    calls.push(String(input))
    const bodies = overrides.upstreamBodies
    const body = bodies === undefined ? overrides.upstreamBody ?? { ready: true } : bodies[Math.min(call, bodies.length - 1)]
    call += 1
    return new Response(JSON.stringify(body), {
      status: overrides.upstreamStatus ?? 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof globalThis.fetch
  const client = new FinanceClient({
    baseUrl: BASE_CONFIG.baseUrl,
    username: () => 'api',
    password: () => overrides.password ?? 'secret',
    fetchImpl,
    now: overrides.now,
  })
  const connection = { requestRejection: () => overrides.rejection }
  const handler = createRouteHandler(client, { ...BASE_CONFIG, ...overrides.config }, connection)
  return { handler, calls }
}

describe('特殊指标桥路由栅栏', () => {
  it('访客未过浏览器认证时被栅栏拒绝且零上游调用', async () => {
    // Given: connection 判定 401
    const { handler, calls } = makeHandler({ rejection: 401 })
    const { res, state } = fakeRes()
    // When: 访客请求数据路由
    await handler(fakeReq('GET', '/basis/snapshot'), res)
    // Then: 401 直出，不触网（未认证流量绝不穿透到自有服务）
    expect(state.status).toBe(401)
    expect(calls.length).toBe(0)
  })

  it('访客：connection.admit 拒绝 401/403/503 且缺方法 fail-closed 401，{ peer } 放行', async () => {
    // Given 真 FinanceClient（注入 fetch）与 0.2.3-alpha.3 connection.admit 形态
    const calls: string[] = []
    const client = new FinanceClient({
      baseUrl: BASE_CONFIG.baseUrl,
      username: () => 'api',
      password: () => 'secret',
      fetchImpl: (async (input: string | URL | Request) => {
        calls.push(String(input))
        return new Response(JSON.stringify({ ready: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      }) as typeof globalThis.fetch,
    })
    // When 依次校验 reject 403 / 503 / 缺失 fail-closed / admit peer
    for (const [conn, expectedStatus] of [
      [{ admit: () => ({ rejection: 403 }) }, 403],
      [{ admit: () => ({ rejection: 503 }) }, 503],
      [{}, 401],
    ] as const) {
      const handler = createRouteHandler(client, BASE_CONFIG, conn as never)
      const { res, state } = fakeRes()
      await handler(fakeReq('GET', '/basis/snapshot'), res)
      expect(state.status).toBe(expectedStatus)
    }
    expect(calls.length).toBe(0)
    const allowHandler = createRouteHandler(client, BASE_CONFIG, { admit: () => ({ peer: {} }) })
    const { res, state } = fakeRes()
    await allowHandler(fakeReq('GET', '/status'), res)
    // Then 拒绝时不触网，{ peer } 正常放行
    expect(state.status).toBe(200)
  })

  it('访客：WebServer 第三参数 peer 优先准入（connection.admit 抛错仍放行），非 owner 403，已中止 401', async () => {
    // Given connection.admit 抛 Cordis 未 inject 错误的连接替身与真 FinanceClient
    const calls: string[] = []
    const client = new FinanceClient({
      baseUrl: BASE_CONFIG.baseUrl,
      username: () => 'api',
      password: () => 'secret',
      fetchImpl: (async (input: string | URL | Request) => {
        calls.push(String(input))
        return new Response(JSON.stringify({ ready: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      }) as typeof globalThis.fetch,
    })
    const handler = createRouteHandler(client, BASE_CONFIG, {
      admit: () => {
        throw new Error('cannot get property "connection.authentication" without inject')
      },
    })
    const aborted = new AbortController()
    aborted.abort()

    const callWithPeer = async (pathSub: string, peer: unknown) => {
      const { res, state } = fakeRes()
      await handler(fakeReq('GET', pathSub), res, peer)
      return state.status
    }

    // When 分别以活 owner peer、guest peer 与已中止 peer 调用
    const ownerStatus = await callWithPeer('/basis/snapshot', { id: 'p-1', principal: { kind: 'owner' }, signal: new AbortController().signal })
    const guestStatus = await callWithPeer('/basis/snapshot', { id: 'p-2', principal: { kind: 'guest' }, signal: new AbortController().signal })
    const abortedStatus = await callWithPeer('/basis/snapshot', { id: 'p-3', principal: { kind: 'owner' }, signal: aborted.signal })

    // Then owner peer 正常请求上游，guest 403 且零触网，已中止 401
    expect(ownerStatus).toBe(200)
    expect(calls.length).toBe(1)
    expect(guestStatus).toBe(403)
    expect(abortedStatus).toBe(401)
  })

  it('用户访问白名单外路径得到 404 业务码', async () => {
    // Given: 已通过栅栏
    const { handler } = makeHandler({ rejection: undefined })
    const { res, state, json } = fakeRes()
    // When: 用户请求未登记子路径
    await handler(fakeReq('GET', '/admin/dump'), res)
    // Then: 404 + ROUTE_NOT_FOUND（固定白名单，非通用代理）
    expect(state.status).toBe(404)
    expect(json().code).toBe('SPECIAL_INDICATORS_ROUTE_NOT_FOUND')
  })

  it('用户查询 status 时回显配置面但不回显密码', async () => {
    // Given: 已配置凭据
    const { handler } = makeHandler({})
    const { res, state, json } = fakeRes()
    // When: 用户查询 /status
    await handler(fakeReq('GET', '/status'), res)
    // Then: configured=true、baseUrl 可见，负载任何字段都不含密码值
    expect(state.status).toBe(200)
    expect(json().configured).toBe(true)
    expect(JSON.stringify(json())).not.toContain('secret')
  })
})

describe('特殊指标桥子路由映射', () => {
  it('用户请求恐慌指数快照时上游带 market=cn 与配置里的方法学版本', async () => {
    // Given: 已通过栅栏，配置为默认方法学 v3
    const { handler, calls } = makeHandler({})
    const { res, state } = fakeRes()
    // When: 用户请求情绪快照
    await handler(fakeReq('GET', '/sentiment/snapshot'), res)
    // Then: 上游路径带上**固定的**方法学参数（docs/api.md：调用方应固定方法，避免历史拼接混用）
    expect(state.status).toBe(200)
    expect(calls[0]).toBe('https://finance.example.test/api/sentiment/snapshot?market=cn&methodology=3')
  })

  it('用户把方法学配回 v2 时快照与历史两端一起回退，不出现一半 v2 一半 v3', async () => {
    // Given: 行配置把 sentimentMethodology 设为 2
    const { handler, calls } = makeHandler({ config: { sentimentMethodology: 2 } })
    // When: 用户依次请求快照与历史
    await handler(fakeReq('GET', '/sentiment/snapshot'), fakeRes().res)
    await handler(fakeReq('GET', '/sentiment/history'), fakeRes().res)
    // Then: 两条路由都用同一个方法学版本（同一会话内不得混用两种方法）
    expect(calls).toEqual([
      'https://finance.example.test/api/sentiment/snapshot?market=cn&methodology=2',
      'https://finance.example.test/api/sentiment/history?market=cn&methodology=2&days=750',
    ])
  })

  it('用户把方法学配成越界值时如实透传，由上游 422 显式拒绝而不是静默改口径', async () => {
    // Given: 行配置写了一个 finance 不支持的版本
    const { handler, calls } = makeHandler({ config: { sentimentMethodology: 9 }, upstreamStatus: 422 })
    // When: 用户请求情绪快照
    const { state } = await (async () => { const r = fakeRes(); await handler(fakeReq('GET', '/sentiment/snapshot'), r.res); return r })()
    // Then: 上游收到 9（不做本地夹取），错误如实上抛
    expect(calls[0]).toBe('https://finance.example.test/api/sentiment/snapshot?market=cn&methodology=9')
    expect(state.status).toBe(502)
  })

  it('用户请求基差历史时 days 被夹取到 10–500 的服务端边界', async () => {
    // Given: 已通过栅栏
    const { handler, calls } = makeHandler({})
    const { res } = fakeRes()
    // When: 用户请求 days=9999 的历史
    await handler(fakeReq('GET', '/basis/history?days=9999'), res)
    // Then: 上游 days=500（夹取上限，下游无法放大抓取面）
    expect(calls[0]).toBe('https://finance.example.test/api/v2/basis/history?days=500')
  })

  it('用户传入非法板块代码时得到 400 且不触网', async () => {
    // Given: 已通过栅栏
    const { handler, calls } = makeHandler({})
    const { res, state, json } = fakeRes()
    // When: 用户请求带路径注入意图的板块代码
    await handler(fakeReq('GET', '/sectors/detail?code=../../etc'), res)
    // Then: 400 + BAD_PARAMS，零上游调用
    expect(state.status).toBe(400)
    expect(json().code).toBe('SPECIAL_INDICATORS_BAD_PARAMS')
    expect(calls.length).toBe(0)
  })

  it('用户未配置凭据时数据路由回 NOT_CONFIGURED 业务码', async () => {
    // Given: 凭据链为空
    const { handler } = makeHandler({ password: '' })
    const { res, json } = fakeRes()
    // When: 用户请求数据
    await handler(fakeReq('GET', '/basis/snapshot'), res)
    // Then: 业务码 NOT_CONFIGURED（前端据此渲染设置引导，而非裸错误）
    expect(json().code).toBe('FINANCE_NOT_CONFIGURED')
  })

  it('用户遭遇上游 401 时桥回 502 + FINANCE_AUTH_FAILED', async () => {
    // Given: 上游一律 401
    const { handler } = makeHandler({ upstreamStatus: 401, upstreamBody: 'unauthorized' })
    const { res, state, json } = fakeRes()
    // When: 用户请求数据
    await handler(fakeReq('GET', '/basis/snapshot'), res)
    // Then: 502（上游侧失败）+ 认证失败业务码
    expect(state.status).toBe(502)
    expect(json().code).toBe('FINANCE_AUTH_FAILED')
  })
})

describe('特殊指标桥陈旧回源', () => {
  it('用户在缓存窗口内请求时桥直回缓存且不附加 stale 标记', async () => {
    // Given: 可控时钟 + 首拉已落地
    let clock = 1_000_000
    const { handler } = makeHandler({ now: () => clock })
    const first = fakeRes()
    await handler(fakeReq('GET', '/basis/snapshot'), first.res)
    // When: 用户在窗口内再次请求
    clock += 30_000
    const { res, state, json } = fakeRes()
    await handler(fakeReq('GET', '/basis/snapshot'), res)
    // Then: 信封恰好为 ok+data，无 stale 标记（fresh 缓存不误报滞后）
    expect(state.status).toBe(200)
    expect(json()).toEqual({ ok: true, data: { ready: true } })
    expect(first.json().stale).toBeUndefined()
  })

  it('用户在缓存窗口外请求时桥立即回陈旧缓存并带 stale 标记', async () => {
    // Given: 可控时钟 + 上游两拍负载（第二拍供后台再验证）
    let clock = 1_000_000
    const { handler, calls } = makeHandler({
      now: () => clock,
      upstreamBodies: [{ ready: true }, { ready: 'refreshed' }],
    })
    await handler(fakeReq('GET', '/basis/snapshot'), fakeRes().res)
    // When: 用户推进时钟出窗后再请求
    clock += 61_000
    const { res, state, json } = fakeRes()
    await handler(fakeReq('GET', '/basis/snapshot'), res)
    // Then: 立即 200 陈旧负载 + stale 标记；后台再验证已同步并发发起
    expect(state.status).toBe(200)
    expect(json()).toEqual({ ok: true, data: { ready: true }, stale: true })
    expect(calls.length).toBe(2)
  })
})

describe('子路由白名单完整性', () => {
  it('运营核对四组指标各至少一条路由且全部只读 GET 语义', () => {
    // Given: 路由表
    const subs = ROUTES.map((r) => r.sub)
    // When: 按指标域分组
    const groups = ['basis', 'sentiment', 'hk-short', 'sectors'].map((g) => subs.filter((s) => s.startsWith('/' + g)))
    // Then: 四组全覆盖，且所有 upstream 生成器产出 /api/ 前缀只读路径
    for (const g of groups) expect(g.length).toBeGreaterThan(0)
    for (const route of ROUTES) {
      const upstream = route.upstream(new URL('http://dsh.local' + MOUNT + route.sub + '?days=30&window=5&code=801738'), BASE_CONFIG)
      expect(upstream === null || upstream.startsWith('/api/')).toBe(true)
    }
  })
})
