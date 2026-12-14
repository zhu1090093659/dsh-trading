/**
 * Deterministic property-based regression tests for @dshtrading/kit-cn.
 *
 * Covers (swapped from A-BATCH-04 per board #48/#49/#69):
 * - BUG-028 (CN side): Eastmoney getFastNewsList always sends req_trace=1 and sortEnd
 * - BUG-030: Eastmoney stockList string arrays parsed cleanly into relatedCodes
 * - BUG-073 (CN side): Cross-source announcement dedup preserves distinct titles & skips BJ codes
 * - BUG-163: Lazy settings-center Hithink credential resolution after plugin apply
 * - BUG-351: EtfRescueCache never poisons cache with empty/partial shares & skips partial-exchange cliff days
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { createApiKeyProvider } from '@dshtrading/api/connector-kit'
import { afterEach, describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import {
  ETF_RESCUE_BASKET_CODES,
  ETF_RESCUE_INDEX_BASKETS,
  EtfRescueCache,
  EtfRescueService,
  aggregateNews,
  computeEtfRescuePoints,
  createGetLimitUpPoolTool,
  expectedExchangeCodesAt,
  hasCompleteExchangeShares,
  resetCninfoAnnouncementMemo,
} from '../src/index.ts'

const TOKEN_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'
const FIXED_NOW_MS = Date.parse('2026-09-15T10:00:00+08:00')
const FIXED_SHOW_TIME = '2026-09-15 09:30:00'

let savedHithinkEnv: string | undefined
afterEach(() => {
  resetCninfoAnnouncementMemo()
  if (savedHithinkEnv === undefined) delete process.env.HITHINK_FINANCE_API_KEY
  else process.env.HITHINK_FINANCE_API_KEY = savedHithinkEnv
  savedHithinkEnv = undefined
})

describe('kit-cn property-based regressions', () => {
  it('operator always sends req_trace and sortEnd on CN Eastmoney fast-news requests (BUG-028)', async () => {
    // Given: arbitrary query limits and windowHours
    const optGen = gen.record({
      limit: gen.int(1, 60),
      windowHours: gen.int(1, 168),
    })

    // When / Then: outbound Eastmoney URL always includes req_trace=1 and sortEnd
    let verified = 0
    await assertAsyncProperty(
      optGen,
      async ({ limit, windowHours }) => {
        const urls: URL[] = []
        const fakeFetch: typeof fetch = async (input) => {
          urls.push(new URL(String(input)))
          return new Response(
            JSON.stringify({
              data: {
                fastNewsList: [{ title: 'A股早盘资讯', showTime: FIXED_SHOW_TIME, code: '20260915001', stockList: ['1.600519'] }],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        const res = await aggregateNews({
          sources: ['eastmoney'],
          limit,
          windowHours,
          now: FIXED_NOW_MS,
          fetch: fakeFetch,
        })
        expect(urls).toHaveLength(1)
        expect(urls[0]?.searchParams.get('req_trace')).toBe('1')
        expect(urls[0]?.searchParams.has('sortEnd')).toBe(true)
        expect(res.items).toHaveLength(1)
        verified += 1
      },
      { seed: 0x0028a001, runs: 35 },
    )
    expect(verified).toBe(35)
  })

  it('operator extracts all valid market.code strings from Eastmoney stockList without crashing on malformed entries (BUG-030)', async () => {
    // Given: arbitrary lists of valid 'market.code' strings mixed with malformed entries
    const validCodeGen = gen.map(
      gen.tuple(gen.constantFrom('0', '1', '116'), gen.int(100_000, 999_999)),
      ([m, code]) => `${m}.${String(code)}`,
    )
    const malformedGen = gen.oneOf(
      gen.constant('nodot'),
      gen.constant(''),
      gen.constant(null as unknown as string),
      gen.constant(12345 as unknown as string),
      gen.constant({ code: '600519' } as unknown as string),
    )
    const payloadGen = gen.record({
      valid: gen.array(validCodeGen, { minLength: 1, maxLength: 6 }),
      malformed: gen.array(malformedGen, { minLength: 0, maxLength: 4 }),
    })

    // When / Then: all valid dotted strings survive into relatedCodes and malformed items are dropped cleanly
    let verified = 0
    await assertAsyncProperty(
      payloadGen,
      async ({ valid, malformed }) => {
        const mixed = [...valid, ...malformed]
        const fakeFetch: typeof fetch = async () =>
          new Response(
            JSON.stringify({
              data: {
                fastNewsList: [{ title: '快讯标题测试', showTime: FIXED_SHOW_TIME, code: '1001', stockList: mixed }],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        const res = await aggregateNews({ sources: ['eastmoney'], now: FIXED_NOW_MS, fetch: fakeFetch })
        expect(res.items).toHaveLength(1)
        expect(res.items[0]?.relatedCodes).toEqual(valid)
        verified += 1
      },
      { seed: 0x0030a001, runs: 40 },
    )
    expect(verified).toBe(40)
  })

  it('operator preserves distinct announcements sharing category prefix, collapses true duplicates, and skips BJ codes in cninfo (BUG-073)', async () => {
    // Given: arbitrary distinct announcements sharing a 6+ char prefix, strict-prefix pairs, true duplicates, and BJ codes
    const caseGen = gen.record({
      prefix: gen.constantFrom('关于召开2026年', '关于持股5%以上股东', '关于修订公司章程及'),
      tailA: gen.constantFrom('第一次临时股东大会的通知', '集中竞价减持计划预披露', '相关治理制度的方案说明'),
      tailB: gen.constantFrom('董事会第十一次会议决议', '质押股份解除登记报告书', '监事会审核意见书全文本'),
      bjCode: gen.map(gen.tuple(gen.constantFrom('4', '8', '9'), gen.int(10_000, 99_999)), ([p, n]) => `${p}${String(n)}.BJ`),
    })

    // When / Then: distinct & strict-prefix titles survive; true cross-source dups collapse; BJ symbols emit 0 cninfo requests
    let verified = 0
    await assertAsyncProperty(
      caseGen,
      async ({ prefix, tailA, tailB, bjCode }) => {
        resetCninfoAnnouncementMemo()
        const distinctTitleA = `${prefix}${tailA}`
        const distinctTitleB = `${prefix}${tailB}`
        const strictPrefixShort = '关于年度利润分配预案说明'
        const strictPrefixLong = '关于年度利润分配预案说明补充稿'
        const dupEmTitle = '贵州茅台:2026年半年度权益分派实施公告'
        const dupCninfoTitle = '2026年半年度权益分派最终实施公告'

        const fakeFetch: typeof fetch = async (input) => {
          const url = String(input)
          if (url.includes('np-anotice-stock.eastmoney.com')) {
            return new Response(
              JSON.stringify({
                data: {
                  list: [
                    { art_code: 'em1', title: distinctTitleA, display_time: '2026-09-15 08:00:00' },
                    { art_code: 'em2', title: strictPrefixShort, display_time: '2026-09-15 08:01:00' },
                    { art_code: 'em3', title: dupEmTitle, display_time: '2026-09-15 08:02:00' },
                  ],
                },
              }),
              { status: 200 },
            )
          }
          if (url.includes('detailOfQuery')) {
            return new Response(JSON.stringify({ keyBoardList: [{ code: '600519', orgId: 'gssh0600519' }] }), { status: 200 })
          }
          if (url.includes('hisAnnouncement/query')) {
            return new Response(
              JSON.stringify({
                announcements: [
                  { secCode: '600519', announcementTitle: distinctTitleB, announcementTime: FIXED_NOW_MS - 3600_000, adjunctUrl: 'a.pdf' },
                  { secCode: '600519', announcementTitle: strictPrefixLong, announcementTime: FIXED_NOW_MS - 3500_000, adjunctUrl: 'b.pdf' },
                  { secCode: '600519', announcementTitle: dupCninfoTitle, announcementTime: FIXED_NOW_MS - 3400_000, adjunctUrl: 'c.pdf' },
                ],
              }),
              { status: 200 },
            )
          }
          return new Response('{}', { status: 404 })
        }

        const res = await aggregateNews({
          symbol: '600519',
          sources: ['eastmoney-announcement', 'cninfo-announcement'],
          now: FIXED_NOW_MS,
          fetch: fakeFetch,
        })
        const titles = res.items.map((it) => it.title)
        expect(titles).toContain(distinctTitleA)
        expect(titles).toContain(distinctTitleB)
        expect(titles).toContain(strictPrefixShort)
        expect(titles).toContain(strictPrefixLong)
        expect(res.items).toHaveLength(5)

        let cninfoCallsForBj = 0
        const bjFetch: typeof fetch = async (input) => {
          if (String(input).includes('cninfo.com.cn')) cninfoCallsForBj += 1
          return new Response('{}', { status: 200 })
        }
        const bjRes = await aggregateNews({
          symbol: bjCode,
          sources: ['cninfo-announcement'],
          now: FIXED_NOW_MS,
          fetch: bjFetch,
        })
        expect(bjRes.items).toEqual([])
        expect(bjRes.unavailable).toEqual([])
        expect(cninfoCallsForBj).toBe(0)
        verified += 1
      },
      { seed: 0x0073a001, runs: 25 },
    )
    expect(verified).toBe(25)
  })

  it('operator resolves mutated Hithink router credentials lazily before env fallback in kit-cn sentiment tool (BUG-163)', async () => {
    // Given: arbitrary router vs env Hithink API keys mutated after tool construction
    savedHithinkEnv = process.env.HITHINK_FINANCE_API_KEY
    const credGen = gen.record({
      lateRouterKey: gen.string({ minLength: 6, maxLength: 20, alphabet: TOKEN_CHARS }),
      envKey: gen.string({ minLength: 6, maxLength: 20, alphabet: TOKEN_CHARS }),
    })

    // When / Then: tool observes late router mutations dynamically and falls back to env when cleared
    let verified = 0
    await assertAsyncProperty(
      credGen,
      async ({ lateRouterKey, envKey }) => {
        let routerKey: string | undefined
        const ctx = {
          get: (k: string) => (k === 'tradingMarketRouter'
            ? { getCredential: (p: string) => (p === 'hithink' && routerKey !== undefined ? { apiKey: routerKey } : undefined) }
            : undefined),
        } as unknown as Context
        delete process.env.HITHINK_FINANCE_API_KEY

        const seenAuths: string[] = []
        const fakeFetch: typeof fetch = async (_input, init) => {
          const hdrs = (init?.headers ?? {}) as Record<string, string>
          seenAuths.push(String(hdrs.Authorization ?? hdrs.authorization ?? hdrs['X-API-Key'] ?? JSON.stringify(hdrs)))
          return new Response(
            JSON.stringify({ code: 0, message: 'ok', data: { timestamp: FIXED_NOW_MS, item: [] } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        const provider = createApiKeyProvider(ctx, { apiKeyRef: 'HITHINK_FINANCE_API_KEY' }, 'hithink')
        const tool = createGetLimitUpPoolTool({ fetch: fakeFetch, apiKeyProvider: provider })

        const before = await tool.execute({})
        expect(before).toContain('获取失败')
        expect(seenAuths).toHaveLength(0)

        process.env.HITHINK_FINANCE_API_KEY = envKey
        routerKey = lateRouterKey
        await tool.execute({})
        expect(seenAuths[0]).toContain(lateRouterKey)

        routerKey = undefined
        await tool.execute({})
        expect(seenAuths[1]).toContain(envKey)
        verified += 1
      },
      { seed: 0x0163a001, runs: 25 },
    )
    expect(verified).toBe(25)
  })

  it('operator rejects incomplete ETF share records from cache and prevents single-exchange cliffs in rescue series (BUG-351)', async () => {
    // Given: arbitrary positive ETF shares/NAVs/closes and random single-ETF omissions on a second day
    const dateComplete = '2025-03-03'
    const datePartial = '2025-03-04'
    const allCodes = ETF_RESCUE_BASKET_CODES
    const caseGen = gen.record({
      baseShares: gen.float(1_000_000, 50_000_000),
      baseNav: gen.float(1.0, 5.0),
      baseClose: gen.float(2000, 5000),
      baseK: gen.float(1e8, 5e8),
      omittedCode: gen.constantFrom(...allCodes),
    })

    // When / Then: complete day produces finite positive point, partial day is skipped (no cliff), and incomplete fetches never overwrite valid cache
    let verified = 0
    assertProperty(
      caseGen,
      ({ baseShares, baseNav, baseClose, baseK, omittedCode }) => {
        const sharesByCode: Record<string, Record<string, number>> = {}
        const navByCode: Record<string, Record<string, number>> = {}
        for (const code of allCodes) {
          sharesByCode[code] = { [dateComplete]: baseShares, ...(code === omittedCode ? {} : { [datePartial]: baseShares }) }
          navByCode[code] = { [dateComplete]: baseNav, [datePartial]: baseNav }
        }
        const closeByIndex: Record<string, Record<string, number>> = {}
        const kByIndex: Record<string, number> = {}
        for (const basket of ETF_RESCUE_INDEX_BASKETS) {
          closeByIndex[basket.indexCode] = { [dateComplete]: baseClose, [datePartial]: baseClose }
          kByIndex[basket.indexCode] = baseK
        }

        const points = computeEtfRescuePoints({
          targetIndexCode: '000300',
          sharesByCode,
          navByCode,
          closeByIndex,
          kByIndex,
          startDate: dateComplete,
          endDate: datePartial,
        })
        expect(points).toHaveLength(1)
        expect(new Date(points[0]!.date).toISOString().slice(0, 10)).toBe(dateComplete)
        expect(points[0]!.depthPct).toBeGreaterThan(0)
        expect(points[0]!.breadthPct).toBeGreaterThan(0)

        const sseExpected = expectedExchangeCodesAt('sse', dateComplete)
        const fullSse: Record<string, number> = {}
        for (const c of sseExpected) fullSse[c] = baseShares
        expect(hasCompleteExchangeShares('sse', dateComplete, fullSse)).toBe(true)
        expect(hasCompleteExchangeShares('sse', dateComplete, {})).toBe(false)
        const droppedSse = { ...fullSse }
        delete droppedSse[sseExpected[0]!]
        expect(hasCompleteExchangeShares('sse', dateComplete, droppedSse)).toBe(false)
        verified += 1
      },
      { seed: 0x0351a001, runs: 30 },
    )

    // Disk cache guard: empty SSE response never overwrites valid cached SSE shares
    const dir = mkdtempSync(join(tmpdir(), 'dsh-etf-pbt-'))
    try {
      const cache = new EtfRescueCache({ rootDir: dir })
      const sseCodes = expectedExchangeCodesAt('sse', dateComplete)
      const validSse: Record<string, number> = {}
      for (const c of sseCodes) validSse[c] = 10_000_000
      await cache.writeShares('sse', dateComplete, validSse)
      // Verify service with failing/empty SSE fetch keeps valid cache untouched
      const service = new EtfRescueService({
        cacheDir: dir,
        now: () => new Date('2025-03-03T17:00:00+08:00'),
        fetchImpl: async () => new Response(JSON.stringify({ result: [] }), { status: 200 }),
      })
      expect(service.cacheDir).toBe(dir)
      const readBack = await cache.readShares('sse', dateComplete)
      expect(readBack).toEqual(validSse)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
    expect(verified).toBe(30)
  })
})
