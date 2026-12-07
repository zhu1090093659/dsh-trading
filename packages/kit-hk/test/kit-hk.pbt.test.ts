/**
 * Deterministic property-based regression tests for @dshtrading/kit-hk.
 *
 * Covers (swapped from A-BATCH-04 per board #48/#49/#69):
 * - BUG-028 (HK side): Eastmoney HK fast-news URL includes req_trace=1 & sortEnd and filters strictly to 116./HK-relevant items
 * - BUG-073 (HK side): Cross-source announcement dedup preserves distinct titles & parses Asia/Shanghai dates cleanly
 */
import { afterEach, describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import {
  aggregateNews,
  isHkRelevant,
  parseHkShowTime,
  parseHkexDateTime,
  resetHkexAnnouncementMemo,
} from '../src/news.ts'

const FIXED_NOW_MS = Date.parse('2026-09-15T10:00:00+08:00')
const FIXED_SHOW_TIME = '2026-09-15 09:30:00'

afterEach(() => {
  resetHkexAnnouncementMemo()
})

describe('kit-hk property-based regressions', () => {
  it('operator sends req_trace and sortEnd on HK Eastmoney requests and retains only HK-relevant items (BUG-028)', async () => {
    // Given: arbitrary limits and mixed HK (116.*/HK keyword) vs non-HK fast-news items
    const caseGen = gen.record({
      limit: gen.int(1, 40),
      hkCode: gen.map(gen.int(1, 9999), (n) => `116.${String(n).padStart(5, '0')}`),
      hkKeyword: gen.constantFrom('港股', '港交所', '香港', '恒指', '恒生'),
      nonHkCode: gen.map(gen.int(600_000, 605_000), (n) => `1.${String(n)}`),
    })

    // When / Then: URL always carries req_trace=1 & sortEnd, and non-HK items are filtered out
    let verified = 0
    await assertAsyncProperty(
      caseGen,
      async ({ limit, hkCode, hkKeyword, nonHkCode }) => {
        const urls: URL[] = []
        const fakeFetch: typeof fetch = async (input) => {
          urls.push(new URL(String(input)))
          return new Response(
            JSON.stringify({
              data: {
                fastNewsList: [
                  { title: '公司业绩更新', showTime: FIXED_SHOW_TIME, code: '1', stockList: [hkCode] },
                  { title: `${hkKeyword}市场动态`, showTime: FIXED_SHOW_TIME, code: '2', stockList: [] },
                  { title: '纯A股盘面消息', showTime: FIXED_SHOW_TIME, code: '3', stockList: [nonHkCode] },
                ],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        const res = await aggregateNews({ sources: ['eastmoney'], limit, now: FIXED_NOW_MS, fetch: fakeFetch })
        expect(urls).toHaveLength(1)
        expect(urls[0]?.searchParams.get('req_trace')).toBe('1')
        expect(urls[0]?.searchParams.has('sortEnd')).toBe(true)
        expect(res.items.every((it) => isHkRelevant(it))).toBe(true)
        expect(res.items.some((it) => it.title === '纯A股盘面消息')).toBe(false)
        verified += 1
      },
      { seed: 0x0028b001, runs: 35 },
    )
    expect(verified).toBe(35)
  })

  it('operator preserves distinct HK announcements sharing category prefix, collapses true duplicates, and parses +08:00 timestamps (BUG-073)', async () => {
    // Given: arbitrary distinct HK announcement titles sharing prefix, strict-prefix pairs, true dups, and +08:00 timestamps
    const timeGen = gen.record({
      day: gen.int(1, 28),
      hour: gen.int(0, 23),
      minute: gen.int(0, 59),
    })

    // When / Then: parseHkexDateTime and parseHkShowTime agree on Asia/Shanghai (+08:00) epoch milliseconds
    assertProperty(
      timeGen,
      ({ day, hour, minute }) => {
        const dd = String(day).padStart(2, '0')
        const hh = String(hour).padStart(2, '0')
        const mm = String(minute).padStart(2, '0')
        const fromHkex = parseHkexDateTime(`${dd}/09/2026 ${hh}:${mm}`)
        const fromShow = parseHkShowTime(`2026-09-${dd} ${hh}:${mm}:00`)
        expect(fromHkex).toBe(fromShow)
        expect(fromHkex).toBe(Date.parse(`2026-09-${dd}T${hh}:${mm}:00+08:00`))
      },
      { seed: 0x0073b001, runs: 40 },
    )

    const titleGen = gen.record({
      prefix: gen.constantFrom('翌日披露報表股份發行', '海外監管公告董事會', '截至2026年8月31日'),
      tailA: gen.constantFrom('購回股份註銷說明', '第一季度業績摘要', '月報表證券變動'),
      tailB: gen.constantFrom('發行新股配售結果', '中期股息派發通知', '股東周年大會通告'),
    })
    let verified = 0
    await assertAsyncProperty(
      titleGen,
      async ({ prefix, tailA, tailB }) => {
        resetHkexAnnouncementMemo()
        const distinctA = `${prefix}${tailA}`
        const distinctB = `${prefix}${tailB}`
        const dupEm = `騰訊控股:${prefix}主要交易公告`
        const dupHkex = `${prefix}重大主要交易公告`

        const fakeFetch: typeof fetch = async (input) => {
          const url = String(input)
          if (url.includes('np-anotice-stock.eastmoney.com')) {
            return new Response(
              JSON.stringify({
                data: {
                  list: [
                    { art_code: 'em1', title_ch: distinctA, display_time: '2026-09-15 08:30:00' },
                    { art_code: 'em2', title_ch: dupEm, display_time: '2026-09-15 08:35:00' },
                  ],
                },
              }),
              { status: 200 },
            )
          }
          if (url.includes('prefix.do')) {
            return new Response('callback({"stockInfo":[{"stockId":4589,"code":"00700"}]});', { status: 200 })
          }
          if (url.includes('titleSearchServlet.do')) {
            return new Response(
              JSON.stringify({
                result: JSON.stringify([
                  { STOCK_CODE: '00700', TITLE: distinctB, DATE_TIME: '15/09/2026 08:31', FILE_LINK: '/listedco/a.pdf' },
                  { STOCK_CODE: '00700', TITLE: dupHkex, DATE_TIME: '15/09/2026 08:36', FILE_LINK: '/listedco/b.pdf' },
                ]),
              }),
              { status: 200 },
            )
          }
          return new Response('{}', { status: 404 })
        }

        const res = await aggregateNews({
          symbol: '00700.HK',
          sources: ['eastmoney-announcement', 'hkex-announcement'],
          now: FIXED_NOW_MS,
          fetch: fakeFetch,
        })
        const titles = res.items.map((it) => it.title)
        expect(titles).toContain(distinctA)
        expect(titles).toContain(distinctB)
        expect(res.items).toHaveLength(3)
        verified += 1
      },
      { seed: 0x0073b002, runs: 25 },
    )
    expect(verified).toBe(25)
  })
})
