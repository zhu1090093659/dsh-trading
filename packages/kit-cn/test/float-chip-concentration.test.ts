/**
 * 流通市值筹码集中度数据层用例（零 mock 库，闭包 DI fetchImpl + mkdtemp 临时缓存）：
 * 白名单零请求、新浪全历史 URL 不带 sort 参数、个股精确 F10 股本分母、ETF 换手折算分母、
 * 腾讯不复权 K 线翻页、股本表分页完整性、TTL 与并发合流、异常不伪装空态、盘中 live 标记。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  FLOAT_CHIP_CACHE_TTL_MS,
  FloatChipService,
  createFloatChipResolveAux,
  isLiveFloatChipPoint,
  resolveFloatChipSymbol,
} from '../src/float-chip-concentration.js'

const DAY = 86_400_000
const tmpDirs: string[] = []
afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function newDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'float-chip-test-'))
  tmpDirs.push(d)
  return d
}

function weekdaysEnding(endIso: string, count: number): string[] {
  const out: string[] = []
  let ms = Date.parse(endIso + 'T00:00:00Z')
  while (out.length < count) {
    const dow = new Date(ms).getUTCDay()
    if (dow !== 0 && dow !== 6) out.unshift(new Date(ms).toISOString().slice(0, 10))
    ms -= DAY
  }
  return out
}

interface FixtureOpts {
  readonly dayCount?: number
  readonly flowEmpty?: boolean
  readonly failSina?: boolean
  readonly equityCount?: number
  readonly corruptEquityPage2?: boolean
}

function makeUpstream(opts: FixtureOpts = {}) {
  const dayCount = opts.dayCount ?? 30
  const dates = weekdaysEnding('2026-12-21', dayCount)
  const equityCount = opts.equityCount ?? 2
  const urls: string[] = []
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    urls.push(url)
    const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    if (url.includes('money.finance.sina.com.cn')) {
      if (opts.failSina === true) return json({ error: 'fail' }, 500)
      if (opts.flowEmpty === true) return json([])
      const rows = dates.map((d, i) => ({
        opendate: d,
        netamount: String(((i % 5) - 2) * 2_000_000),
        ratioamount: '0.01',
        r0_net: String(((i % 3) - 1) * 1_500_000),
        r0_ratio: '0.005',
      }))
      return json(rows.slice().reverse())
    }
    if (url.includes('proxy.finance.qq.com')) {
      const m = /param=([a-z0-9]+),day,,([0-9-]+),640,/.exec(url)
      const cursor = m?.[2] ?? '2026-12-21'
      const allRows = dates.map((d, i) => [d, '19.5', String(20 + i * 0.1), '21', '19', '5000', {}, '2.5', '1000.0', '0.00'])
      const eligible = allRows.filter(r => String(r[0]) <= cursor)
      const pageRows = eligible.slice(-640)
      const wire = m?.[1] ?? 'sh600519'
      return json({ code: 0, data: { [wire]: { day: pageRows } } })
    }
    if (url.includes('reportName=RPT_F10_EH_EQUITY')) {
      const pageNum = Number(/[?&]pageNumber=([0-9]+)/.exec(url)?.[1] ?? '1')
      const items = Array.from({ length: equityCount }, (_, i) => ({
        END_DATE: dates[0] + ' 00:00:00',
        LISTED_A_SHARES: 50_000_000 + i,
        NOTICE_DATE: dates[0] + ' 00:00:00',
      }))
      if (opts.corruptEquityPage2 === true && pageNum === 2) return json({ result: { count: equityCount, data: [] } })
      const slice = items.slice((pageNum - 1) * 500, pageNum * 500)
      return json({ success: true, code: 0, result: { count: equityCount, data: slice } })
    }
    return json({ unexpected: url }, 404)
  }) as unknown as typeof fetch
  return { fetchImpl, urls }
}

function makeService(rootDir: string, fetchImpl: typeof fetch, nowMs = Date.parse('2026-12-21T08:00:00Z')) {
  return new FloatChipService({
    rootDir,
    fetchImpl,
    now: () => new Date(nowMs),
    pause: async () => {},
  })
}

describe('resolveFloatChipSymbol 白名单与零网络拒绝', () => {
  it('用户给个股 ETF 指数 LOF B股北交所代码时白名单精确区分', () => {
    // Given 混合代码列表
    // When 解析
    const a = ['600519.SH', '688981.SH', '000001.SZ', '300750.SZ'].map(resolveFloatChipSymbol)
    const b = ['510300.SH', '588000.SH', '159915.SZ'].map(resolveFloatChipSymbol)
    const bad = ['000001.SH', '000300.SH', '399001.SZ', '501018.SH', '160119.SZ', '900901.SH', '200011.SZ'].map(resolveFloatChipSymbol)
    // Then 个股 kind=stock、ETF kind=etf、其余 kind 均为 undefined
    expect(a.every(r => r.kind === 'stock')).toBe(true)
    expect(b.every(r => r.kind === 'etf')).toBe(true)
    expect(bad.every(r => r.kind === undefined)).toBe(true)
  })

  it('用户请求指数或 LOF 时数据层零网络请求直接返回 unsupported-symbol', async () => {
    // Given 计数上游
    const up = makeUpstream()
    const svc = makeService(newDir(), up.fetchImpl)
    // When 请求三个非白名单标的
    const r = await Promise.all(['000001.SH', '501018.SH', '399001.SZ'].map(s => svc.getFloatChipConcentration(s)))
    // Then 全部 unsupported-symbol 且 fetch 调用次数严格为 0
    expect(r.every(h => h.status === 'unavailable' && h.reason === 'unsupported-symbol' && h.points.length === 0)).toBe(true)
    expect(up.urls).toEqual([])
  })
})

describe('FloatChipService 个股与 ETF 计算口径与缓存', () => {
  it('用户请求个股时新浪 URL 不带 sort 参数且分母使用 F10 精确流通股本与不复权收盘价', async () => {
    // Given 30 个交易日夹具，F10 流通股本 50,000,000 股，收盘从 20 递增
    const root = newDir()
    const up = makeUpstream({ dayCount: 30, equityCount: 1 })
    const svc = makeService(root, up.fetchImpl, Date.parse('2026-12-21T16:00:00+08:00'))
    // When 拉取历史
    const h = await svc.getFloatChipConcentration('600519.SH')
    // Then 30 个日频点且第一点比例精确等于手算公式、URL 不含 sort=
    expect(h.status).toBe('ready')
    expect(h.points).toHaveLength(30)
    // 股本唯一一条 50,000,000 股
    // 最后一条（i=29）：mainNet = ((29%5)-2)*2e6 = (4-2)*2e6 = 4,000,000，closeRaw = 20+29*0.1 = 22.900000000000002
    const mc = (20 + 29 * 0.1) * 50_000_000
    expect(h.points[29]?.mainFloatPct).toBeCloseTo((4_000_000 / mc) * 100, 10)
    const sinaUrls = up.urls.filter(u => u.includes('sina.com.cn'))
    expect(sinaUrls.length).toBe(1)
    expect(sinaUrls[0]).not.toContain('sort=')
    expect(sinaUrls[0]).not.toContain('asc=')
    expect(h.live).toBe(false)
  })

  it('用户请求 ETF 时不拉股本表而按成交量与换手率折算份额且负值零值正常保留', async () => {
    // Given ETF 夹具（volLots=5000 -> 50 万股，换手率 2.5% -> 份额 2000 万股）
    const root = newDir()
    const up = makeUpstream({ dayCount: 20 })
    const svc = makeService(root, up.fetchImpl)
    // When 拉取 510300.SH
    const h = await svc.getFloatChipConcentration('510300.SH')
    // Then equity 接口零请求；份额 = 500000/(0.025)=20,000,000，比值与手算一致且包含正负值
    expect(up.urls.some(u => u.includes('EQUITY'))).toBe(false)
    expect(h.status).toBe('ready')
    const p0 = h.points[0]
    // i=0 net=-4,000,000，close=20，shares=500000/(0.025)=20,000,000 -> mc=4e8 -> ratio = -1%
    expect(p0?.mainFloatPct).toBeCloseTo(-1, 10)
    expect(h.points.some(p => p.mainFloatPct === 0)).toBe(true)
    expect(h.points.some(p => p.mainFloatPct < 0)).toBe(true)
    expect(FLOAT_CHIP_CACHE_TTL_MS).toBeGreaterThan(0)
  })

  it('用户处于盘中时段且末点为今天时标记 live=true，盘后或非交易日为 false', () => {
    // Given 周一 10:30 上海时间与周五盘后时间
    const monIntraday = Date.parse('2026-12-21T10:30:00+08:00')
    const monAfter = Date.parse('2026-12-21T16:30:00+08:00')
    // When 判断
    // Then 盘中为 true，盘后与非当日为 false
    expect(isLiveFloatChipPoint('2026-12-21', monIntraday)).toBe(true)
    expect(isLiveFloatChipPoint('2026-12-21', monAfter)).toBe(false)
    expect(isLiveFloatChipPoint('2026-12-18', monIntraday)).toBe(false)
  })

  it('用户在同 TTL 内并发与重复请求时共享一批上游且二次命中内存缓存零请求', async () => {
    // Given 计数上游与单实例
    const up = makeUpstream()
    const svc = makeService(newDir(), up.fetchImpl)
    // When 并发 3 个请求后再发 1 个
    const [a, b, c] = await Promise.all([svc.getFloatChipConcentration('600519'), svc.getFloatChipConcentration('600519.SH'), svc.getFloatChipConcentration('sh600519')])
    const before = up.urls.length
    const d = await svc.getFloatChipConcentration('600519.SH')
    // Then 四次结果一致且并发只拉一批，第四次 0 新增网络
    expect(a.points).toEqual(b.points)
    expect(b.points).toEqual(c.points)
    expect(d.points).toEqual(a.points)
    expect(before).toBeGreaterThan(0)
    expect(up.urls.length).toBe(before)
  })

  it('用户新浪资金流为空数组时返回 unavailable/no-valid-history 而不抛上游错误也不造点', async () => {
    // Given flowEmpty=true 但行情与股本正常
    const up = makeUpstream({ flowEmpty: true })
    const svc = makeService(newDir(), up.fetchImpl)
    // When 拉取个股
    const h = await svc.getFloatChipConcentration('600519.SH')
    // Then status unavailable、reason no-valid-history、points 空
    expect(h.status).toBe('unavailable')
    expect(h.reason).toBe('no-valid-history')
    expect(h.points).toEqual([])
    expect(existsSync(join(svc.cacheRoot, 'flow'))).toBe(true)
  })

  it('用户新浪返回非空非数组错误结构或 HTTP 500 持续失败时抛 TRADING_UPSTREAM_ERROR 不伪装空态', async () => {
    // Given 新浪 500（内置一次重试后仍失败）
    const up = makeUpstream({ failSina: true })
    const svc = makeService(newDir(), up.fetchImpl)
    // When / Then 抛 TRADING_UPSTREAM_ERROR
    await expect(svc.getFloatChipConcentration('600519.SH')).rejects.toMatchObject({ code: 'TRADING_UPSTREAM_ERROR' })
  })

  it('用户股本分页第二页数据残缺时抛 TRADING_UPSTREAM_ERROR 不落残缺股本缓存', async () => {
    // Given equityCount=600 触发两页分页且第 2 页返回空 data
    const root = newDir()
    const up = makeUpstream({ equityCount: 600, corruptEquityPage2: true })
    const svc = makeService(root, up.fetchImpl)
    // When / Then 抛错且股本缓存文件未生成
    await expect(svc.getFloatChipConcentration('600519.SH')).rejects.toMatchObject({ code: 'TRADING_UPSTREAM_ERROR' })
    expect(existsSync(join(root, 'equity', '600519.json'))).toBe(false)
  })

  it('用户股本变动生效日切换时历史日期使用当时股本而不拿未来股本倒填', async () => {
    // Given 自定义 fetch 让第 10 个交易日发生股本从 1 亿增至 2 亿
    const dates = weekdaysEnding('2026-12-21', 30)
    const cutDate = dates[15] ?? '2026-12-01'
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input)
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 })
      if (url.includes('sina')) return json(dates.map(() => ({ opendate: '', netamount: '0', r0_net: '0' })).filter(Boolean).map((_, i) => ({ opendate: dates[i], netamount: '1000000', r0_net: '0' })).reverse())
      if (url.includes('qq.com')) return json({ data: { sh600519: { day: dates.map((d, i) => [d, '10', '10', '10', '10', '1000', {}, '2', '1', '0']) } } })
      if (url.includes('EQUITY')) {
        return json({ result: { count: 2, data: [
          { END_DATE: cutDate + ' 00:00:00', LISTED_A_SHARES: 200_000_000 },
          { END_DATE: (dates[0] ?? '2026-01-01') + ' 00:00:00', LISTED_A_SHARES: 100_000_000 },
        ] } })
      }
      return json({})
    }) as unknown as typeof fetch
    const svc = makeService(newDir(), fetchImpl)
    // When 拉取
    const h = await svc.getFloatChipConcentration('600519.SH')
    // Then 生效日前比例 = 100万/(10*1亿)*100=0.1%，生效日及之后 = 100万/(10*2亿)*100=0.05%
    const cutMs = Date.parse(cutDate + 'T00:00:00Z')
    const beforeP = h.points.filter(p => p.date < cutMs)
    const afterP = h.points.filter(p => p.date >= cutMs)
    expect(beforeP.length).toBeGreaterThan(0)
    expect(afterP.length).toBeGreaterThan(0)
    expect(beforeP[0]?.mainFloatPct).toBeCloseTo(0.1, 10)
    expect(afterP[0]?.mainFloatPct).toBeCloseTo(0.05, 10)
  })
})

describe('createFloatChipResolveAux 组装', () => {
  it('用户对 ready 历史输出两条非空序列，对 unavailable 或抛错返回 undefined', async () => {
    // Given 可控 fetcher
    const resolveAux = createFloatChipResolveAux(async (symbol) => {
      if (symbol === 'BAD') throw new Error('fail')
      if (symbol === 'EMPTY') return { symbol, status: 'unavailable', source: 'test', points: [] }
      return { symbol, status: 'ready', source: 'test', live: false, points: [
        { date: Date.parse('2026-12-18T00:00:00Z'), mainFloatPct: -0.2, r0FloatPct: 0 },
        { date: Date.parse('2026-12-21T00:00:00Z'), mainFloatPct: 0.5, r0FloatPct: 0.1 },
      ] }
    })
    // When 分别请求 4 种情况
    const ok = await resolveAux([], 'cn', 'OK')
    const nonCn = await resolveAux([], 'us', 'OK')
    const empty = await resolveAux([], 'cn', 'EMPTY')
    const bad = await resolveAux([], 'cn', 'BAD')
    // Then 字段值与负数保留正确，异常与空返回 undefined
    expect(ok?.['float-chip-main-pct']?.[0]?.value).toBe(-0.2)
    expect(ok?.['float-chip-r0-pct']?.[1]?.value).toBe(0.1)
    expect(nonCn).toBeUndefined()
    expect(empty).toBeUndefined()
    expect(bad).toBeUndefined()
  })
})
describe('复核 M1 与分页时钟边界回归', () => {
  it('用户传入空串乱码或非标准后缀 symbol 时返回 unsupported-symbol 终态且零网络请求', async () => {
    // Given 异常输入集合与计数上游
    const up = makeUpstream()
    const svc = makeService(newDir(), up.fetchImpl)
    // When 逐个传入非法格式输入
    const outs = await Promise.all(['', 'AAPL', '600519.SS', '???', '12'].map(s => svc.getFloatChipConcentration(s)))
    // Then 全部返回 unsupported-symbol 不抛错且零网络请求
    expect(outs.every(h => h.status === 'unavailable' && h.reason === 'unsupported-symbol' && h.points.length === 0)).toBe(true)
    expect(up.urls).toEqual([])
  })

  it('用户裸指数 000300 被前缀映射成不存在的深代码导致腾讯空 K 线时返回 no-valid-history 终态而非抛错重试', async () => {
    // Given 自定义 fetch：腾讯对 sz000300 返回 HTTP 200 空 day 数组（真实上游形态）
    const dates = weekdaysEnding('2026-12-21', 10)
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input)
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 })
      if (url.includes('sina')) return json(dates.map(d => ({ opendate: d, netamount: '1000', r0_net: '500' })))
      if (url.includes('sz000300')) return json({ code: 0, data: { sz000300: { day: [] } } })
      return json({})
    }) as unknown as typeof fetch
    const svc = makeService(newDir(), fetchImpl)
    // When 请求裸 000300
    const h = await svc.getFloatChipConcentration('000300')
    // Then 返回 unavailable/no-valid-history 空态而非抛错触发无限重试
    expect(h.status).toBe('unavailable')
    expect(h.reason).toBe('no-valid-history')
    expect(h.points).toEqual([])
  })

  it('用户 K 线历史超过 640 根需要翻页时按游标推进并在短页立即终止不多打空页', async () => {
    // Given 700 个交易日夹具
    const up = makeUpstream({ dayCount: 700 })
    const svc = makeService(newDir(), up.fetchImpl)
    // When 拉取个股
    const h = await svc.getFloatChipConcentration('600519.SH')
    // Then 请求腾讯 2 次（第 1 页 640、第 2 页 60 < 640 直接停）且 700 个点日期严格递增无重复
    expect(h.status).toBe('ready')
    expect(h.points).toHaveLength(700)
    expect(up.urls.filter(u => u.includes('proxy.finance.qq.com'))).toHaveLength(2)
    for (let i = 1; i < h.points.length; i += 1) expect(h.points[i]?.date).toBeGreaterThan(h.points[i - 1]?.date ?? 0)
  })

  it('用户缓存时间戳异常未来超过一分钟时判定为不新鲜并重拉上游', async () => {
    // Given 第一次正常拉取写入缓存后把时钟回拨 10 分钟到早于缓存写入时间的时刻
    const root = newDir()
    const up = makeUpstream()
    const t1 = Date.parse('2026-12-21T10:00:00Z')
    let clockMs = t1
    const svc = new FloatChipService({ rootDir: root, fetchImpl: up.fetchImpl, now: () => new Date(clockMs), pause: async () => {} })
    await svc.getFloatChipConcentration('600519.SH')
    const before = up.urls.length
    // When 时钟回拨 10 分钟后再请求（内存和磁盘 ts 都比 now 领先 10 分钟 > 60s 容差）
    clockMs = t1 - 10 * 60 * 1000
    await svc.getFloatChipConcentration('600519.SH')
    // Then 判定缓存不新鲜重新请求上游
    expect(up.urls.length).toBeGreaterThan(before)
  })
})

