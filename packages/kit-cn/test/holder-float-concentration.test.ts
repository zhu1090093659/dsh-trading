/**
 * 流通市值筹码集中度数据层单测（零真实联网、零 mock 库）：
 * 白名单识别与零请求拒绝、东财两张报表分页完整性、磁盘缓存 TTL、并发合流、
 * 失败不覆盖旧缓存、腾讯交易日历软降级与 resolveAux 组装。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HolderFloatConcentrationHistory } from '@dshtrading/api'
import {
  HOLDER_FLOAT_AUX_KEYS,
  HOLDER_FLOAT_CACHE_TTL_MS,
  HOLDER_FLOAT_SOURCE,
  HOLDER_MV_BASE_AUX_KEY,
  HOLDER_MV_FREE_INST_AUX_KEY,
  HOLDER_MV_INST_AUX_KEY,
  HOLDER_MV_NORTH_AUX_KEY,
  HolderFloatService,
  createHolderFloatResolveAux,
  fetchHolderFloatConcentration,
  type HolderFloatServiceOptions,
} from '../src/holder-float-concentration.js'

const DAY = 86_400_000
const TODAY = '2026-12-21'
const NOW_MS = Date.parse('2026-12-21T02:00:00Z')
const SFLOAT_A = 1_000_500_000

function weekdaysEnding(endIso: string, count: number): string[] {
  const out: string[] = []
  let ms = Date.parse(endIso + 'T00:00:00Z')
  while (out.length < count) {
    const dow = new Date(ms).getUTCDay()
    if (dow !== 0 && dow !== 6) out.push(new Date(ms).toISOString().slice(0, 10))
    ms -= DAY
  }
  return out.reverse()
}

const CALENDAR_DATES = weekdaysEnding(TODAY, 600)

function rawFree(overrides: Record<string, unknown> & { endDate: string; noticeDate: string }): Record<string, unknown> {
  const { endDate, noticeDate, ...rest } = overrides
  return {
    END_DATE: endDate + ' 00:00:00',
    NOTICE_DATE: noticeDate + ' 00:00:00',
    HOLDER_RANK: 1,
    SHARES_TYPE: 'A股',
    HOLDER_NAME: '中国贵州茅台酒厂(集团)有限责任公司',
    HOLDER_TYPE: '其它',
    HOLDER_NEWTYPE: '其他',
    HOLD_NUM: 600_000_000,
    ...rest,
  }
}

function rawNum(endDate: string, noticeDate: string, holderANum = 1_000_000, avgFreeAShares = 1000.5): Record<string, unknown> {
  return {
    END_DATE: endDate + ' 00:00:00',
    NOTICE_DATE: noticeDate + ' 00:00:00',
    HOLDER_A_NUM: holderANum,
    AVG_FREE_A_SHARES: avgFreeAShares,
  }
}

function defaultFixture(): { freeHolders: Record<string, unknown>[]; holderNums: Record<string, unknown>[] } {
  return {
    freeHolders: [
      rawFree({ endDate: '2026-09-30', noticeDate: '2026-10-24', HOLDER_RANK: 1, HOLD_NUM: 600_000_000 }),
      rawFree({ endDate: '2026-09-30', noticeDate: '2026-10-24', HOLDER_RANK: 2, HOLDER_NAME: '香港中央结算有限公司', HOLD_NUM: 100_000_000 }),
      rawFree({ endDate: '2026-09-30', noticeDate: '2026-10-24', HOLDER_RANK: 3, HOLDER_NAME: '易方达蓝筹精选混合型证券投资基金', HOLDER_TYPE: '证券投资基金', HOLDER_NEWTYPE: '基金', HOLD_NUM: 50_000_000 }),
      rawFree({ endDate: '2026-09-30', noticeDate: '2026-10-24', HOLDER_RANK: 4, HOLDER_NAME: '招商中证白酒指数分级证券投资基金', HOLDER_TYPE: '证券投资基金', HOLDER_NEWTYPE: '基金', HOLD_NUM: 40_000_000 }),
      rawFree({ endDate: '2026-09-30', noticeDate: '2026-10-24', SHARES_TYPE: 'H股', HOLDER_NAME: 'HKSCC NOMINEES LIMITED', HOLD_NUM: 999_000_000_000 }),
    ],
    holderNums: [rawNum('2026-09-30', '2026-10-24')],
  }
}

interface StockFixture {
  readonly freeHolders: Record<string, unknown>[]
  readonly holderNums: Record<string, unknown>[]
}

interface PageInfo {
  readonly reportName: string
  readonly canonical: string
  readonly page: number
  readonly count: number
  readonly rows: Record<string, unknown>[]
}

interface UpstreamConfig {
  readonly stockProvider: () => Record<string, StockFixture>
  readonly tencentFail?: () => boolean
  readonly datacenterFail?: () => boolean
  readonly pageResponse?: (info: PageInfo) => unknown
}

function makeUpstream(config: UpstreamConfig): { fetchImpl: typeof fetch; urls: string[] } {
  const urls: string[] = []
  const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    urls.push(url)
    if (url.includes('proxy.finance.qq.com')) {
      if (config.tencentFail?.() === true) return new Response('boom', { status: 500 })
      const end = /param=sh000001,day,,(\d{4}-\d{2}-\d{2}),640,/.exec(url)?.[1] ?? TODAY
      const rows = CALENDAR_DATES.filter(date => date <= end).slice(-640).map(date => [date, '3000.000', '3010.000', '3020.000', '2990.000', '123456'])
      return json({ code: 0, msg: '', data: { sh000001: { day: rows } } })
    }
    if (url.includes('datacenter-web.eastmoney.com')) {
      if (config.datacenterFail?.() === true) return new Response('boom', { status: 500 })
      const parsed = new URL(url)
      const reportName = parsed.searchParams.get('reportName') ?? ''
      const filter = parsed.searchParams.get('filter') ?? ''
      const canonical = /SECUCODE="([^"]+)"/.exec(filter)?.[1] ?? ''
      const page = Number(parsed.searchParams.get('pageNumber') ?? '1')
      const fixture = config.stockProvider()[canonical] ?? { freeHolders: [], holderNums: [] }
      const all = reportName === 'RPT_F10_EH_FREEHOLDERS' ? fixture.freeHolders : fixture.holderNums
      const count = all.length
      const rows = all.slice((page - 1) * 500, page * 500)
      const body = config.pageResponse !== undefined
        ? config.pageResponse({ reportName, canonical, page, count, rows })
        : { result: { count, data: rows } }
      return json(body)
    }
    return new Response('unexpected url', { status: 404 })
  }) as typeof fetch
  return { fetchImpl, urls }
}

const tempDirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'holder-float-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function serviceWith(
  rootDir: string,
  fetchImpl: typeof fetch,
  clock: { ms: number },
  extra: Partial<HolderFloatServiceOptions> = {},
): HolderFloatService {
  return new HolderFloatService({
    rootDir,
    fetchImpl,
    now: () => new Date(clock.ms),
    pause: async () => {},
    minIntervalMs: 1,
    timeoutMs: 5_000,
    ...extra,
  })
}

function optionsOf(rootDir: string, fetchImpl: typeof fetch, clock: { ms: number }): HolderFloatServiceOptions {
  return {
    rootDir,
    fetchImpl,
    now: () => new Date(clock.ms),
    pause: async () => {},
    minIntervalMs: 1,
    timeoutMs: 5_000,
  }
}

describe('白名单识别（零请求拒绝）', () => {
  it('用户传 000001.SH 上证指数被拒而 000001.SZ 平安银行进入取数', async () => {
    // Given 空缓存与只回空表的上游
    const rootDir = await tempDir()
    const clock = { ms: NOW_MS }
    const upstream = makeUpstream({ stockProvider: () => ({}) })
    const service = serviceWith(rootDir, upstream.fetchImpl, clock)
    // When 分别请求上证指数与平安银行
    const index = await service.getHolderFloatConcentration('000001.SH')
    const stock = await service.getHolderFloatConcentration('000001.SZ')
    // Then 指数零请求直接拒绝，平安银行进入取数并因空表返回 no-disclosed-holders
    expect(index).toEqual({ symbol: '000001.SH', status: 'unavailable', reason: 'not-a-share-stock', source: HOLDER_FLOAT_SOURCE, points: [] })
    expect(stock.symbol).toBe('000001.SZ')
    expect(stock.status).toBe('unavailable')
    expect(stock.reason).toBe('no-disclosed-holders')
    expect(upstream.urls.length).toBe(3)
    expect(upstream.urls.some(url => url.includes('proxy.finance.qq.com'))).toBe(true)
    expect(upstream.urls.filter(url => url.includes('SECUCODE%3D%22000001.SZ%22')).length).toBe(2)
  })

  it('用户传 ETF/LOF/B 股/北交所/深证成指与非法符号时全部拒绝且零网络请求', async () => {
    // Given 非沪深 A 股个股代码清单
    const symbols = ['510300.SH', '159915.SZ', '161725.SZ', '900901.SH', '830799.BJ', '000001.SH', '399001.SZ', 'ABC']
    const expectedSymbols = ['510300.SH', '159915.SZ', '161725.SZ', '900901.SH', '830799.BJ', '000001.SH', '399001.SZ', 'ABC']
    const rootDir = await tempDir()
    const clock = { ms: NOW_MS }
    const upstream = makeUpstream({ stockProvider: () => ({}) })
    const service = serviceWith(rootDir, upstream.fetchImpl, clock)
    // When 逐个调用
    const results: HolderFloatConcentrationHistory[] = []
    for (const symbol of symbols) results.push(await service.getHolderFloatConcentration(symbol))
    // Then 全部 not-a-share-stock 且上游一次未被打
    expect(results.map(item => item.symbol)).toEqual(expectedSymbols)
    expect(results.every(item => item.status === 'unavailable' && item.reason === 'not-a-share-stock' && item.points.length === 0)).toBe(true)
    expect(upstream.urls).toEqual([])
  })
})

describe('真实形态 fixture 与分页完整性', () => {
  it('用户首次请求 600519.SH 时得到 ready 阶梯点、元数据与原始行落盘缓存', async () => {
    // Given 含北向、主动机构、被动指数、底仓与 H 股托管行的茅台式 fixture
    const rootDir = await tempDir()
    const clock = { ms: NOW_MS }
    const upstream = makeUpstream({ stockProvider: () => ({ '600519.SH': defaultFixture() }) })
    const options = optionsOf(rootDir, upstream.fetchImpl, clock)
    // When 通过导出函数取数
    const history = await fetchHolderFloatConcentration('600519.SH', options)
    // Then 200/ready 点日期为周六公告的次一交易日 10-26，四值等于独立手算
    expect(history.status).toBe('ready')
    expect(history.symbol).toBe('600519.SH')
    expect(history.source).toBe(HOLDER_FLOAT_SOURCE)
    expect(history.points).toHaveLength(1)
    expect(history.points[0]?.date).toBe(Date.UTC(2026, 9, 26))
    expect(history.points[0]?.instFloatPct).toBeCloseTo((50_000_000 / SFLOAT_A) * 100, 12)
    expect(history.points[0]?.baseFloatPct).toBeCloseTo((600_000_000 / SFLOAT_A) * 100, 12)
    expect(history.points[0]?.northFloatPct).toBeCloseTo((100_000_000 / SFLOAT_A) * 100, 12)
    expect(history.points[0]?.freeInstPct).toBeCloseTo((50_000_000 / (SFLOAT_A - 600_000_000)) * 100, 12)
    expect(history.latestReportDate).toBe('2026-09-30')
    expect(history.latestNoticeDate).toBe('2026-10-24')
    // Then 原始行缓存与日历缓存均已原子落盘
    const raw = JSON.parse(await readFile(join(rootDir, 'raw', '600519.json'), 'utf8')) as { fetchedAtMs: number; freeHolders: unknown[]; holderNums: unknown[] }
    expect(raw.fetchedAtMs).toBe(NOW_MS)
    expect(raw.freeHolders).toHaveLength(5)
    expect(raw.holderNums).toHaveLength(1)
    expect(existsSync(join(rootDir, 'calendar.json'))).toBe(true)
    expect(upstream.urls.length).toBe(3)
  })

  it('用户遇到 FREEHOLDERS count=600 时拉取第 1、2 页并合并 600 行', async () => {
    // Given 旧报告期 300 行加最新报告期 300 行，共 600 行十大流通股东
    const rootDir = await tempDir()
    const clock = { ms: NOW_MS }
    const oldRows: Record<string, unknown>[] = Array.from({ length: 300 }, (_, index) =>
      rawFree({ endDate: '2025-12-31', noticeDate: '2025-04-25', HOLDER_RANK: index + 1, HOLDER_NAME: '旧期股东' + String(index + 1), HOLD_NUM: 1_000 }))
    const latestRows: Record<string, unknown>[] = Array.from({ length: 300 }, (_, index) => {
      const rank = index + 1
      if (rank === 1) return rawFree({ endDate: '2026-09-30', noticeDate: '2026-10-24', HOLDER_RANK: 1, HOLD_NUM: 600_000_000 })
      if (rank === 2) return rawFree({ endDate: '2026-09-30', noticeDate: '2026-10-24', HOLDER_RANK: 2, HOLDER_NAME: '香港中央结算有限公司', HOLD_NUM: 100_000_000 })
      if (rank === 3) return rawFree({ endDate: '2026-09-30', noticeDate: '2026-10-24', HOLDER_RANK: 3, HOLDER_NAME: '某主动机构', HOLDER_TYPE: '证券投资基金', HOLDER_NEWTYPE: '基金', HOLD_NUM: 50_000_000 })
      return rawFree({ endDate: '2026-09-30', noticeDate: '2026-10-24', HOLDER_RANK: rank, HOLDER_NAME: '最新期股东' + String(rank), HOLD_NUM: 1_000 })
    })
    const fixture = { freeHolders: [...oldRows, ...latestRows], holderNums: [rawNum('2026-09-30', '2026-10-24')] }
    const upstream = makeUpstream({ stockProvider: () => ({ '600519.SH': fixture }) })
    const service = serviceWith(rootDir, upstream.fetchImpl, clock)
    // When 调用取数
    const history = await service.getHolderFloatConcentration('600519.SH')
    // Then 两页都请求并合并 600 行，点值按最新期前十大计算
    expect(history.status).toBe('ready')
    expect(history.points[0]?.instFloatPct).toBeCloseTo((50_000_000 / SFLOAT_A) * 100, 12)
    const freeRequests = upstream.urls.filter(url => url.includes('RPT_F10_EH_FREEHOLDERS'))
    expect(freeRequests).toHaveLength(2)
    expect(freeRequests[0]).toContain('pageNumber=1')
    expect(freeRequests[1]).toContain('pageNumber=2')
    const raw = JSON.parse(await readFile(join(rootDir, 'raw', '600519.json'), 'utf8')) as { freeHolders: unknown[] }
    expect(raw.freeHolders).toHaveLength(600)
  })

  it('用户遇到第 2 页少行时抛 TRADING_UPSTREAM_ERROR 且不落残缺缓存', async () => {
    // Given FREEHOLDERS 声明 600 行但第 2 页只回 99 行
    const rootDir = await tempDir()
    const clock = { ms: NOW_MS }
    const rows = Array.from({ length: 600 }, (_, index) => rawFree({ endDate: '2026-09-30', noticeDate: '2026-10-24', HOLDER_RANK: index + 1, HOLD_NUM: 1_000 }))
    const upstream = makeUpstream({
      stockProvider: () => ({ '600519.SH': { freeHolders: rows, holderNums: [rawNum('2026-09-30', '2026-10-24')] } }),
      pageResponse: info => info.reportName === 'RPT_F10_EH_FREEHOLDERS' && info.page === 2
        ? { result: { count: 600, data: info.rows.slice(0, 99) } }
        : { result: { count: info.count, data: info.rows } },
    })
    const service = serviceWith(rootDir, upstream.fetchImpl, clock)
    // When / Then 抛上游错误且 raw 缓存文件不存在
    await expect(service.getHolderFloatConcentration('600519.SH')).rejects.toMatchObject({ code: 'TRADING_UPSTREAM_ERROR' })
    expect(existsSync(join(rootDir, 'raw', '600519.json'))).toBe(false)
  })

  it('用户遇到分页 result 为 null 或 data 非数组时抛 TRADING_UPSTREAM_ERROR 且不落盘', async () => {
    // Given 两种坏响应：第 2 页 result:null 与第 1 页 data:null
    const rootNull = await tempDir()
    const rootBadData = await tempDir()
    const clock = { ms: NOW_MS }
    const rows = Array.from({ length: 600 }, (_, index) => rawFree({ endDate: '2026-09-30', noticeDate: '2026-10-24', HOLDER_RANK: index + 1, HOLD_NUM: 1_000 }))
    const provider = (): Record<string, StockFixture> => ({ '600519.SH': { freeHolders: rows, holderNums: [rawNum('2026-09-30', '2026-10-24')] } })
    const nullUpstream = makeUpstream({
      stockProvider: provider,
      pageResponse: info => info.reportName === 'RPT_F10_EH_FREEHOLDERS' && info.page === 2 ? { result: null } : { result: { count: info.count, data: info.rows } },
    })
    const badDataUpstream = makeUpstream({
      stockProvider: provider,
      pageResponse: info => info.reportName === 'RPT_F10_EH_FREEHOLDERS' && info.page === 1 ? { result: { count: 1, data: null } } : { result: { count: info.count, data: info.rows } },
    })
    // When / Then 两种都抛 TRADING_UPSTREAM_ERROR 且不落残缺缓存
    await expect(serviceWith(rootNull, nullUpstream.fetchImpl, clock).getHolderFloatConcentration('600519.SH')).rejects.toMatchObject({ code: 'TRADING_UPSTREAM_ERROR' })
    await expect(serviceWith(rootBadData, badDataUpstream.fetchImpl, clock).getHolderFloatConcentration('600519.SH')).rejects.toMatchObject({ code: 'TRADING_UPSTREAM_ERROR' })
    expect(existsSync(join(rootNull, 'raw', '600519.json'))).toBe(false)
    expect(existsSync(join(rootBadData, 'raw', '600519.json'))).toBe(false)
  })

  it('用户遇到 HOLDERNUM 501 行时同样翻页拉齐并校验累计行数', async () => {
    // Given 500 行在旧期加 1 行在最新期，共 501 行跨两页
    const rootDir = await tempDir()
    const clock = { ms: NOW_MS }
    const oldNums = Array.from({ length: 500 }, () => rawNum('2025-12-31', '2025-04-25'))
    const fixture = { freeHolders: defaultFixture().freeHolders, holderNums: [...oldNums, rawNum('2026-09-30', '2026-10-24')] }
    const upstream = makeUpstream({ stockProvider: () => ({ '600519.SH': fixture }) })
    const service = serviceWith(rootDir, upstream.fetchImpl, clock)
    // When 取数
    const history = await service.getHolderFloatConcentration('600519.SH')
    // Then 返回 ready，HOLDERNUM 请求两页且缓存 501 行
    expect(history.status).toBe('ready')
    expect(history.points).toHaveLength(1)
    const numRequests = upstream.urls.filter(url => url.includes('RPT_F10_EH_HOLDERNUM'))
    expect(numRequests).toHaveLength(2)
    expect(numRequests[1]).toContain('pageNumber=2')
    const raw = JSON.parse(await readFile(join(rootDir, 'raw', '600519.json'), 'utf8')) as { holderNums: unknown[] }
    expect(raw.holderNums).toHaveLength(501)
  })

  it('用户遇到 HOLDERNUM 第 2 页缺 result 时抛 TRADING_UPSTREAM_ERROR 且不落盘', async () => {
    // Given 501 行户数表且第 2 页 result:null
    const rootDir = await tempDir()
    const clock = { ms: NOW_MS }
    const oldNums = Array.from({ length: 500 }, () => rawNum('2025-12-31', '2025-04-25'))
    const fixture = { freeHolders: defaultFixture().freeHolders, holderNums: [...oldNums, rawNum('2026-09-30', '2026-10-24')] }
    const upstream = makeUpstream({
      stockProvider: () => ({ '600519.SH': fixture }),
      pageResponse: info => info.reportName === 'RPT_F10_EH_HOLDERNUM' && info.page === 2 ? { result: null } : { result: { count: info.count, data: info.rows } },
    })
    const service = serviceWith(rootDir, upstream.fetchImpl, clock)
    // When / Then 抛 TRADING_UPSTREAM_ERROR 且不落缓存
    await expect(service.getHolderFloatConcentration('600519.SH')).rejects.toMatchObject({ code: 'TRADING_UPSTREAM_ERROR' })
    expect(existsSync(join(rootDir, 'raw', '600519.json'))).toBe(false)
  })
})

describe('缓存 TTL、并发合流与失败语义', () => {
  it('用户 TTL 内重复调用（含新实例读磁盘缓存）零新增网络请求', async () => {
    // Given 先跑一次成功取数，记录请求数与结果
    const rootDir = await tempDir()
    const clock = { ms: NOW_MS }
    const upstream1 = makeUpstream({ stockProvider: () => ({ '600519.SH': defaultFixture() }) })
    const options = optionsOf(rootDir, upstream1.fetchImpl, clock)
    const first = await fetchHolderFloatConcentration('600519.SH', options)
    expect(upstream1.urls).toHaveLength(3)
    // When 同 options 再调一次，再用同 rootDir 的新实例调用一次
    const second = await fetchHolderFloatConcentration('600519.SH', options)
    const upstream2 = makeUpstream({ stockProvider: () => ({ '600519.SH': defaultFixture() }) })
    const third = await serviceWith(rootDir, upstream2.fetchImpl, clock).getHolderFloatConcentration('600519.SH')
    // Then 两路都零新增网络请求且结果一致
    expect(upstream1.urls).toHaveLength(3)
    expect(upstream2.urls).toEqual([])
    expect(second).toEqual(first)
    expect(third).toEqual(first)
  })

  it('用户三个并发请求同一标的时只触发一批上游请求', async () => {
    // Given 空缓存与计数上游
    const rootDir = await tempDir()
    const clock = { ms: NOW_MS }
    const upstream = makeUpstream({ stockProvider: () => ({ '600519.SH': defaultFixture() }) })
    const service = serviceWith(rootDir, upstream.fetchImpl, clock)
    // When Promise.all 并发三次
    const results = await Promise.all([
      service.getHolderFloatConcentration('600519.SH'),
      service.getHolderFloatConcentration('600519.SH'),
      service.getHolderFloatConcentration('600519.SH'),
    ])
    // Then 三份结果一致，上游只被请求一轮（日历 1 + 两张报表各 1）
    expect(results[0]).toEqual(results[1])
    expect(results[1]).toEqual(results[2])
    expect(upstream.urls).toHaveLength(3)
  })

  it('用户 TTL 过期后重拉更新缓存与阶梯值', async () => {
    // Given 首次取数后推进 31 分钟，并让最新主动机构持股从 5000 万变 6000 万
    const rootDir = await tempDir()
    const clock = { ms: NOW_MS }
    let instHold = 50_000_000
    const provider = (): Record<string, StockFixture> => ({
      '600519.SH': {
        freeHolders: [
          rawFree({ endDate: '2026-09-30', noticeDate: '2026-10-24', HOLDER_RANK: 1, HOLD_NUM: 600_000_000 }),
          rawFree({ endDate: '2026-09-30', noticeDate: '2026-10-24', HOLDER_RANK: 2, HOLDER_NAME: '某主动机构', HOLDER_TYPE: '证券投资基金', HOLDER_NEWTYPE: '基金', HOLD_NUM: instHold }),
        ],
        holderNums: [rawNum('2026-09-30', '2026-10-24')],
      },
    })
    const upstream = makeUpstream({ stockProvider: provider })
    const options = optionsOf(rootDir, upstream.fetchImpl, clock)
    const first = await fetchHolderFloatConcentration('600519.SH', options)
    expect(upstream.urls).toHaveLength(3)
    expect(HOLDER_FLOAT_CACHE_TTL_MS).toBe(30 * 60 * 1000)
    // When TTL 过期后再次调用
    clock.ms = NOW_MS + HOLDER_FLOAT_CACHE_TTL_MS + 60_000
    instHold = 60_000_000
    const second = await fetchHolderFloatConcentration('600519.SH', options)
    // Then 新增两张报表请求（日历同日仍命中），阶梯点数值更新且缓存 fetchedAtMs 刷新
    expect(upstream.urls).toHaveLength(5)
    expect(second.points[0]?.instFloatPct).toBeCloseTo((60_000_000 / SFLOAT_A) * 100, 12)
    expect(second.points[0]?.instFloatPct).not.toBeCloseTo((50_000_000 / SFLOAT_A) * 100, 6)
    expect(second.points[0]?.instFloatPct).not.toBe(first.points[0]?.instFloatPct)
    const raw = JSON.parse(await readFile(join(rootDir, 'raw', '600519.json'), 'utf8')) as { fetchedAtMs: number }
    expect(raw.fetchedAtMs).toBe(clock.ms)
  })

  it('用户遇到上游 HTTP 500 时抛 TRADING_UPSTREAM_ERROR 而不伪装成 unavailable', async () => {
    // Given 东财端点全回 500、腾讯日历正常
    const rootDir = await tempDir()
    const clock = { ms: NOW_MS }
    const upstream = makeUpstream({ stockProvider: () => ({}), datacenterFail: () => true })
    const service = serviceWith(rootDir, upstream.fetchImpl, clock)
    // When / Then 抛 TRADING_UPSTREAM_ERROR（消息含 HTTP 500），不落盘
    const outcome = await service.getHolderFloatConcentration('600519.SH').catch((error: unknown) => error as { code?: string; message?: string })
    expect(outcome).toMatchObject({ code: 'TRADING_UPSTREAM_ERROR' })
    expect((outcome as { message: string }).message).toContain('HTTP 500')
    expect(existsSync(join(rootDir, 'raw', '600519.json'))).toBe(false)
  })

  it('用户 TTL 过期后上游失败时旧缓存不被覆盖且错误抛给本次调用方', async () => {
    // Given 先成功落盘旧缓存
    const rootDir = await tempDir()
    const clock = { ms: NOW_MS }
    const upstream1 = makeUpstream({ stockProvider: () => ({ '600519.SH': defaultFixture() }) })
    const first = await serviceWith(rootDir, upstream1.fetchImpl, clock).getHolderFloatConcentration('600519.SH')
    const rawBefore = await readFile(join(rootDir, 'raw', '600519.json'), 'utf8')
    // When 推进到 TTL 之后且上游回 500
    clock.ms = NOW_MS + HOLDER_FLOAT_CACHE_TTL_MS + 60_000
    const failing = makeUpstream({ stockProvider: () => ({}), datacenterFail: () => true })
    const service = serviceWith(rootDir, failing.fetchImpl, clock)
    // Then 本次调用抛错（不返回旧缓存伪装成功），磁盘旧缓存原样保留
    await expect(service.getHolderFloatConcentration('600519.SH')).rejects.toMatchObject({ code: 'TRADING_UPSTREAM_ERROR' })
    const rawAfter = await readFile(join(rootDir, 'raw', '600519.json'), 'utf8')
    expect(rawAfter).toBe(rawBefore)
    expect(first.status).toBe('ready')
  })

  it('用户遇到腾讯日历失败但有旧日历缓存时软降级沿用旧日历产出结果', async () => {
    // Given 先成功缓存当日日历与原始行，再跨一天让日历过期
    const rootDir = await tempDir()
    const clock = { ms: NOW_MS }
    const upstream1 = makeUpstream({ stockProvider: () => ({ '600519.SH': defaultFixture() }) })
    const warm = await serviceWith(rootDir, upstream1.fetchImpl, clock).getHolderFloatConcentration('600519.SH')
    clock.ms = NOW_MS + DAY
    const failingCalendar = makeUpstream({
      stockProvider: () => ({ '600519.SH': defaultFixture() }),
      tencentFail: () => true,
    })
    // When 新实例遇到日历拉取失败
    const history = await serviceWith(rootDir, failingCalendar.fetchImpl, clock).getHolderFloatConcentration('600519.SH')
    // Then 用旧日历照常产出同一个点
    expect(history.status).toBe('ready')
    expect(history.points).toEqual(warm.points)
    expect(failingCalendar.urls.some(url => url.includes('proxy.finance.qq.com'))).toBe(true)
    expect(failingCalendar.urls.some(url => url.includes('datacenter-web.eastmoney.com'))).toBe(true)
  })

  it('用户遇到腾讯日历失败且没有旧缓存时抛 TRADING_UPSTREAM_ERROR', async () => {
    // Given 空缓存与腾讯日历 500
    const rootDir = await tempDir()
    const clock = { ms: NOW_MS }
    const upstream = makeUpstream({ stockProvider: () => ({}), tencentFail: () => true })
    const service = serviceWith(rootDir, upstream.fetchImpl, clock)
    // When / Then 抛上游错误
    await expect(service.getHolderFloatConcentration('600519.SH')).rejects.toMatchObject({ code: 'TRADING_UPSTREAM_ERROR' })
  })

  it('用户拉取成功但无有效披露点时返回 unavailable 与 no-disclosed-holders 并缓存空表', async () => {
    // Given 东财两张报表都成功返回 count=0 空表
    const rootDir = await tempDir()
    const clock = { ms: NOW_MS }
    const upstream = makeUpstream({ stockProvider: () => ({ '600519.SH': { freeHolders: [], holderNums: [] } }) })
    const service = serviceWith(rootDir, upstream.fetchImpl, clock)
    // When 取数
    const history = await service.getHolderFloatConcentration('600519.SH')
    // Then 返回 unavailable/no-disclosed-holders（不是抛错、不是零线），原始空表落盘
    expect(history).toEqual({
      symbol: '600519.SH',
      status: 'unavailable',
      reason: 'no-disclosed-holders',
      source: HOLDER_FLOAT_SOURCE,
      points: [],
    })
    expect(upstream.urls).toHaveLength(3)
    expect(existsSync(join(rootDir, 'raw', '600519.json'))).toBe(true)
  })
})

describe('createHolderFloatResolveAux 组装', () => {
  it('用户对 ready 历史拿到四个等长非空序列，对 unavailable、抛错或非 cn 返回 undefined', async () => {
    // Given 一个按标的返回 ready/unavailable/抛错的可计数 fetcher
    const ready: HolderFloatConcentrationHistory = {
      symbol: '600519.SH',
      status: 'ready',
      source: HOLDER_FLOAT_SOURCE,
      latestReportDate: '2026-09-30',
      latestNoticeDate: '2026-10-24',
      points: [
        { date: Date.UTC(2026, 9, 26), instFloatPct: 5.25, baseFloatPct: 60.5, freeInstPct: 13.3, northFloatPct: 9.75 },
        { date: Date.UTC(2026, 10, 2), instFloatPct: 6.5, baseFloatPct: 58.25, freeInstPct: 15.6, northFloatPct: 8.9 },
      ],
    }
    const unavailable: HolderFloatConcentrationHistory = {
      symbol: '510300.SH',
      status: 'unavailable',
      reason: 'not-a-share-stock',
      source: HOLDER_FLOAT_SOURCE,
      points: [],
    }
    const calls: string[] = []
    const resolver = createHolderFloatResolveAux(async (symbol) => {
      calls.push(symbol)
      if (symbol === '600519.SH') return ready
      if (symbol === '510300.SH') return unavailable
      throw new Error('upstream failed')
    })
    // When 分别查询 ready、unavailable、抛错标的与 hk 市场
    const aux = await resolver([...HOLDER_FLOAT_AUX_KEYS], 'cn', '600519.SH')
    const empty = await resolver([...HOLDER_FLOAT_AUX_KEYS], 'cn', '510300.SH')
    const failed = await resolver([...HOLDER_FLOAT_AUX_KEYS], 'cn', '000001.SZ')
    const hk = await resolver([...HOLDER_FLOAT_AUX_KEYS], 'hk', '00700.HK')
    // Then 四键齐全等长且各字段映射正确；其余三类 undefined，hk 零调用
    expect(aux).toBeDefined()
    expect(Object.keys(aux ?? {}).sort()).toEqual([HOLDER_MV_BASE_AUX_KEY, HOLDER_MV_FREE_INST_AUX_KEY, HOLDER_MV_INST_AUX_KEY, HOLDER_MV_NORTH_AUX_KEY].sort())
    expect(aux?.[HOLDER_MV_INST_AUX_KEY]).toEqual([{ date: Date.UTC(2026, 9, 26), value: 5.25 }, { date: Date.UTC(2026, 10, 2), value: 6.5 }])
    expect(aux?.[HOLDER_MV_BASE_AUX_KEY]).toEqual([{ date: Date.UTC(2026, 9, 26), value: 60.5 }, { date: Date.UTC(2026, 10, 2), value: 58.25 }])
    expect(aux?.[HOLDER_MV_FREE_INST_AUX_KEY]).toEqual([{ date: Date.UTC(2026, 9, 26), value: 13.3 }, { date: Date.UTC(2026, 10, 2), value: 15.6 }])
    expect(aux?.[HOLDER_MV_NORTH_AUX_KEY]).toEqual([{ date: Date.UTC(2026, 9, 26), value: 9.75 }, { date: Date.UTC(2026, 10, 2), value: 8.9 }])
    for (const key of HOLDER_FLOAT_AUX_KEYS) expect(aux?.[key]).toHaveLength(ready.points.length)
    expect(empty).toBeUndefined()
    expect(failed).toBeUndefined()
    expect(hk).toBeUndefined()
    expect(calls).toEqual(['600519.SH', '510300.SH', '000001.SZ'])
  })
})

describe('空表与缓存写盘降级复核回归', () => {
  it('用户遇到东财首页返回 9201 空表 result 为 null 时返回 no-disclosed-holders 而非抛上游异常', async () => {
    // Given 东财真实空表载荷（实测 code=9201、message=返回数据为空、result=null）
    const rootDir = await tempDir()
    const clock = { ms: NOW_MS }
    const upstream = makeUpstream({
      stockProvider: () => ({ '600275.SH': { freeHolders: [], holderNums: [] } }),
      pageResponse: () => ({ result: null, success: false, code: 9201, message: '返回数据为空' }),
    })
    // When 调用数据层
    const history = await serviceWith(rootDir, upstream.fetchImpl, clock).getHolderFloatConcentration('600275.SH')
    // Then 返回无披露空态与原因码，不抛错、不触发无限重试语义
    expect(history.status).toBe('unavailable')
    expect(history.reason).toBe('no-disclosed-holders')
    expect(history.points).toEqual([])
  })

  it('用户遇到首页非空表语义的其他 result 为 null 响应时仍抛上游异常不误吞故障', async () => {
    // Given 非空表错误码与消息的 result:null 响应
    const rootDir = await tempDir()
    const clock = { ms: NOW_MS }
    const upstream = makeUpstream({
      stockProvider: () => ({ '600519.SH': { freeHolders: [], holderNums: [] } }),
      pageResponse: () => ({ result: null, success: false, code: 9501, message: '报表配置异常' }),
    })
    // When/Then 抛 TRADING_UPSTREAM_ERROR
    await expect(serviceWith(rootDir, upstream.fetchImpl, clock).getHolderFloatConcentration('600519.SH')).rejects.toMatchObject({ code: 'TRADING_UPSTREAM_ERROR' })
    expect(existsSync(join(rootDir, 'raw', '600519.json'))).toBe(false)
  })

  it('用户遇到原始数据缓存子目录不可写时仍返回已取到的数据并保留内存缓存', async () => {
    // Given raw 子目录被设为只读
    const rootDir = await tempDir()
    mkdirSync(join(rootDir, 'raw'), { recursive: true })
    chmodSync(join(rootDir, 'raw'), 0o555)
    const clock = { ms: NOW_MS }
    const upstream = makeUpstream({ stockProvider: () => ({ '600519.SH': defaultFixture() }) })
    let history: HolderFloatConcentrationHistory | undefined
    let secondCallsBefore = 0
    try {
      const service = serviceWith(rootDir, upstream.fetchImpl, clock)
      history = await service.getHolderFloatConcentration('600519.SH')
      secondCallsBefore = upstream.urls.length
      await service.getHolderFloatConcentration('600519.SH')
    } finally {
      chmodSync(join(rootDir, 'raw'), 0o755)
    }
    // Then 首次与二次读均成功返回 ready，二次命中内存缓存不重复发请求
    expect(history?.status).toBe('ready')
    expect((history?.points.length ?? 0) > 0).toBe(true)
    expect(upstream.urls.length).toBe(secondCallsBefore)
  })
})

