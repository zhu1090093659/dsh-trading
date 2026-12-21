/**
 * kit-cn 筹码集中度数据层与 resolveAux 接线单测。
 * 全部经显式 DI 注入 fetchImpl、now、pause 与 mkdtemp 临时缓存目录（finally 清理），
 * 绝不触碰真实业务 home，也不用任何测试替身框架或定时等待。
 */
import { describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import type { ChipConcentrationHistory } from '@dshtrading/api'
import { CHIP_CONC70_AUX_KEY, CHIP_CONC90_AUX_KEY, CHIP_CONCENTRATION_AUX_KEYS } from '@dshtrading/indicators'
import { createGetIndicatorsTool } from '@dshtrading/indicators/tool'
import {
  parseSseEtfShares, parseSzseEtfShares, parseSzseSheetXml, tradingDateMs,
} from '../src/etf-rescue.js'
import {
  BACKFILL_ERROR_TTL_MS, CHIP_LIVE_KLINE_TTL_MS, CHIP_RIGHTS_CACHE_TTL_MS, ETF_TAIL_PUBLISH_GRACE_DAYS,
  ChipConcentrationCache, ChipConcentrationService, analyzeEtfCompleteness, fetchCnChipConcentration,
  buildTencentForwardAdjustedBars, isEastmoneyTailFactorConsistent, mergeTencentTailKlines,
  parseEastmoneyRightsIssues, parseFundNetWorthTrendJs, parseTencentFhContent, resolveChipCnSymbol,
} from '../src/chip-concentration.js'
import { createCnChipResolveAux } from '../src/index.js'

const DAY_MS = 86_400_000
const INTRADAY_NOW = new Date('2026-12-21T10:00:00+08:00')
const AFTER_CLOSE_NOW = new Date('2026-12-21T16:30:00+08:00')

function addDaysIso(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
}

function weekdaysEnding(endDate: string, count: number): string[] {
  const out: string[] = []
  let cursor = endDate
  while (out.length < count) {
    const dow = new Date(`${cursor}T00:00:00Z`).getUTCDay()
    if (dow !== 0 && dow !== 6) out.push(cursor)
    cursor = addDaysIso(cursor, -1)
  }
  return out.reverse()
}

interface EmLine {
  readonly date: string; readonly open: number; readonly close: number; readonly high: number; readonly low: number;
  readonly volumeLots: number; readonly amountYuan: number; readonly turnover: string
}

function makeEmLines(dates: readonly string[], basePrice = 10): EmLine[] {
  return dates.map((date, i) => {
    const close = basePrice + i * 0.02
    return {
      date, open: close - 0.03, close, high: close + 0.08, low: close - 0.08,
      volumeLots: 50_000 + i * 100, amountYuan: Math.round((close - 0.01) * (50_000 + i * 100) * 100),
      turnover: (0.5 + (i % 5) * 0.2).toFixed(2),
    }
  })
}

function emKlineStrings(lines: readonly EmLine[]): string[] {
  return lines.map(l => [
    l.date, l.open.toFixed(3), l.close.toFixed(3), l.high.toFixed(3), l.low.toFixed(3),
    String(l.volumeLots), String(l.amountYuan), l.turnover,
  ].join(','))
}

function sheetXmlOf(rows: readonly (readonly string[])[]): string {
  const all: string[][] = [['日期', '基金代码', '基金简称', '基金规模(份)'], ...rows.map(r => [...r])]
  const cols = ['A', 'B', 'C', 'D']
  let body = ''
  for (let i = 0; i < all.length; i += 1) {
    const row = all[i] as string[]
    let cells = ''
    for (let j = 0; j < row.length; j += 1) {
      cells += `<c r="${cols[j]}${i + 1}" s="2" t="inlineStr"><is><t>${row[j]}</t></is></c>`
    }
    body += `<row r="${i + 1}">${cells}</row>`
  }
  return `<worksheet><sheetData>${body}</sheetData></worksheet>`
}

function xlsxResponseOf(rows: readonly (readonly string[])[]): Response {
  return new Response(zipSync({ 'xl/worksheets/sheet1.xml': strToU8(sheetXmlOf(rows)) }), { status: 200 })
}

interface FakeUpstreamOptions {
  emMode?: 'ok' | 'fail-qfq' | 'fail-both' | 'fail-raw' | 'empty'
  emLinesQfq?: readonly EmLine[]
  emLinesRaw?: readonly EmLine[]
  txDates?: readonly string[]
  txTurnover?: number
  txBoostByDate?: Readonly<Record<string, number>>
  failTencentTail?: boolean
  sseDates?: readonly string[]
  sseCodes?: readonly string[]
  sseOmitCodesOnDates?: Readonly<Record<string, readonly string[]>>
  sseIncomplete?: boolean
  sseFailDates?: readonly string[]
  sseNullResultDates?: readonly string[]
  szseDates?: readonly string[]
  szseCodes?: readonly string[]
  navDates?: readonly string[]
  navOmitDates?: readonly string[]
  failAll?: boolean
  gate?: Promise<void>
}

function fakeChipUpstream(options: FakeUpstreamOptions = {}) {
  const urls: string[] = []
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

  const impl = (async (input: unknown) => {
    const url = String(input)
    urls.push(url)
    if (options.failAll === true) return json({ error: 'boom' }, 502)

    if (url.includes('PC_HSF10/BonusFinancing/PageAjax')) {
      return json({ pgmx: [] })
    }

    if (url.includes('push2his.eastmoney.com')) {
      const mode = options.emMode ?? 'ok'
      const isQfq = /[?&]fqt=1/.test(url)
      if (mode === 'fail-both' || (mode === 'fail-qfq' && isQfq) || (mode === 'fail-raw' && !isQfq)) {
        return json({ error: 'disconnected' }, 502)
      }
      if (mode === 'empty') return json({ rc: 0, data: null })
      const lmt = Number(/[?&]lmt=(\d+)/.exec(url)?.[1] ?? '100000')
      const allLines = isQfq ? (options.emLinesQfq ?? []) : (options.emLinesRaw ?? [])
      const lines = allLines.slice(-Math.max(1, Math.min(allLines.length, lmt)))
      return json({ rc: 0, data: { klines: emKlineStrings(lines) } })
    }

    if (url.includes('newfqkline/get')) {
      const param = /[?&]param=([^&]*)/.exec(url)?.[1] ?? ''
      const parts = param.split(',')
      const wire = parts[0] ?? 'sh600519'
      const end = parts[3] ?? '2050-01-01'
      const count = Number(parts[4] ?? '640')
      const fq = parts[5] ?? ''
      if (options.failTencentTail === true && count < 640) return json({ error: 'tail boom' }, 502)
      const allDays = (options.txDates ?? []).filter(d => d <= end)
      const pageDays = allDays.slice(-Math.max(1, count))
      const rows = pageDays.map((date) => {
        const dayNum = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.UTC(2026, 0, 1)) / DAY_MS)
        const base = 10 + (dayNum % 50) * 0.02 + (options.txBoostByDate?.[date] ?? 0)
        return [
          date, base.toFixed(3), (base + 0.02).toFixed(3), (base + 0.06).toFixed(3), (base - 0.04).toFixed(3),
          '100000', {}, (options.txTurnover ?? 0.8).toFixed(2), '100500.5', '',
        ]
      })
      const key = fq === 'qfq' ? 'qfqday' : 'day'
      return json({ code: 0, msg: '', data: { [wire]: { [key]: rows } } })
    }

    if (url.includes('query.sse.com.cn')) {
      if (options.gate !== undefined) await options.gate
      const date = /STAT_DATE=(\d{4}-\d{2}-\d{2})/.exec(url)?.[1] ?? ''
      if ((options.sseFailDates ?? []).includes(date)) return json({ error: 'sse 502' }, 502)
      if ((options.sseNullResultDates ?? []).includes(date)) return json({ result: null, pageHelp: { total: 0 } })
      const sseDates = new Set(options.sseDates ?? [])
      const sseCodes = options.sseCodes ?? ['510300']
      const omit = new Set(options.sseOmitCodesOnDates?.[date] ?? [])
      const codes = sseCodes.filter(c => !omit.has(c))
      const rows = sseDates.has(date)
        ? codes.map((code, idx) => ({ SEC_CODE: code, STAT_DATE: date, TOT_VOL: String(1_000_000 + idx * 100) }))
        : []
      return json({ result: rows, pageHelp: { total: options.sseIncomplete === true ? rows.length + 3 : rows.length } })
    }

    if (url.includes('www.szse.cn/api/report/ShowReport')) {
      const start = /txtStart=(\d{4}-\d{2}-\d{2})/.exec(url)?.[1] ?? ''
      const end = /txtEnd=(\d{4}-\d{2}-\d{2})/.exec(url)?.[1] ?? ''
      const szseDates = new Set(options.szseDates ?? [])
      const szseCodes = options.szseCodes ?? ['159915']
      const rows: string[][] = []
      for (const d of [...szseDates].sort()) {
        if (d < start || d > end) continue
        for (const c of szseCodes) rows.push([d, c, 'ETF', '20000000000'])
      }
      return xlsxResponseOf(rows)
    }

    if (url.includes('pingzhongdata/')) {
      const navDates = options.navDates ?? options.txDates ?? []
      const omitNav = new Set(options.navOmitDates ?? [])
      const items = navDates.filter(d => !omitNav.has(d)).map(d => {
        const x = Date.parse(`${d}T00:00:00Z`) - 8 * 3_600_000
        return { x, y: 4.05, equityReturn: 0, unitMoney: '' }
      })
      return new Response(`var Data_netWorthTrend = ${JSON.stringify(items)};`, { status: 200 })
    }

    return json({ error: `unexpected url ${url}` }, 404)
  }) as typeof fetch

  return { impl, urls }
}

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'chip-cn-vitest-'))
  try {
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function makeServiceOptions(dir: string, fetchImpl: typeof fetch, now: Date = INTRADAY_NOW) {
  const pauses: number[] = []
  const clock = { current: now }
  return {
    opts: {
      fetchImpl,
      rootDir: dir,
      env: { DSH_HOME: dir },
      now: () => clock.current,
      pause: async (ms: number) => { pauses.push(ms) },
    },
    pauses,
    clock,
  }
}

describe('筹码集中度份额解析器与标的白名单', () => {
  it('用户调用 ETF 份额解析器时，includeCode 默认值保持原 ETF 托底行为且单位换算正确', () => {
    // Given 同时含篮子内 510300/159915 与非篮子 510010/159001 的 SSE JSON 与 SZSE xlsx
    const ssePayload = {
      result: [
        { SEC_CODE: '510300', TOT_VOL: '6349008.77' },
        { SEC_CODE: '510010', TOT_VOL: '12652.44' },
      ],
      pageHelp: { total: 2 },
    }
    const sheetXml = sheetXmlOf([
      ['2026-12-18', '159915', '创业板ETF', '25100000000.00'],
      ['2026-12-18', '159001', '非篮子ETF', '88000000.00'],
    ])
    const xlsx = zipSync({ 'xl/worksheets/sheet1.xml': strToU8(sheetXml) })
    // When 分别不传 includeCode 与传 () => true 调用三个解析器
    const sseDefault = parseSseEtfShares(ssePayload)
    const sseAll = parseSseEtfShares(ssePayload, () => true)
    const szseDefault = parseSzseEtfShares(xlsx)
    const szseAll = parseSzseEtfShares(xlsx, () => true)
    const xmlAll = parseSzseSheetXml(sheetXml, () => true)
    // Then 默认只含篮子代码；SSE 万份乘 1 万得份，SZSE cells.D 原值已是份；includeCode 放行非篮子代码
    expect(sseDefault['510300']).toBeCloseTo(63490087700, 2)
    expect(Object.keys(sseDefault)).toEqual(['510300'])
    expect(sseAll['510010']).toBe(126524400)
    expect(szseDefault).toEqual({ '2026-12-18': { '159915': 25100000000 } })
    expect(szseAll['2026-12-18']).toEqual({ '159915': 25100000000, '159001': 88000000 })
    expect(xmlAll).toEqual(szseAll)
  })

  it('用户给非白名单 cn 标的（指数/LOF/北交所）时，直接返回无 mode 的空 points 且零网络请求', async () => {
    // Given 指数 000300.SH、LOF 501018 与 160123、北交所 830799/430047 等标的
    const symbols = ['000300.SH', '501018.SH', '501018', '160123.SZ', '160123', '830799.BJ', '430047', '920001']
    await withTempDir(async (dir) => {
      const fake = fakeChipUpstream()
      // When 逐个查询筹码集中度
      const results = await Promise.all(symbols.map(s => fetchCnChipConcentration(s, makeServiceOptions(dir, fake.impl).opts)))
      // Then 全部返回 status ready、空 points、mode 缺席，且一次网络请求都没发
      for (let i = 0; i < results.length; i += 1) {
        const r = results[i]!
        expect(r.status).toBe('ready')
        expect(r.algorithmVersion).toBe(1)
        expect(r.source).toBe('')
        expect(r.points).toEqual([])
        expect('mode' in r).toBe(false)
      }
      expect(fake.urls).toEqual([])
    })
  })

  it('用户传入不同后缀与裸代码时，统一归一到 canonical 与白名单 mode', () => {
    // Given 各种等价输入写法
    // When 规范化
    const a = resolveChipCnSymbol('sh600519')
    const b = resolveChipCnSymbol('600519.SS')
    const c = resolveChipCnSymbol('600519')
    const etf1 = resolveChipCnSymbol('510300')
    const etf2 = resolveChipCnSymbol('159915.SZ')
    // Then canonical、secid、mode、份额交易所归属正确
    expect(a?.canonical).toBe('600519.SH')
    expect(b?.canonical).toBe('600519.SH')
    expect(c?.canonical).toBe('600519.SH')
    expect(a?.secid).toBe('1.600519')
    expect(c?.mode).toBe('stock')
    expect(etf1).toMatchObject({ canonical: '510300.SH', mode: 'etf', shareExchange: 'sse' })
    expect(etf2).toMatchObject({ canonical: '159915.SZ', mode: 'etf', shareExchange: 'szse' })
  })
})

describe('个股日 K 同源与缓存回落', () => {
  it('用户在东财主源可用时拿到 stock 序列与盘中 live 点，盘后覆盖当日点且不改更早点，同水位走磁盘缓存零网络', async () => {
    // Given 71 个交易日（末根 2026-12-21 盘中），东财 qfq/raw 均可返回
    const days = weekdaysEnding('2026-12-21', 71)
    const lines = makeEmLines(days, 100)
    await withTempDir(async (dir) => {
      const fake = fakeChipUpstream({ emMode: 'ok', emLinesQfq: lines, emLinesRaw: lines, txDates: days })
      const s1 = makeServiceOptions(dir, fake.impl, INTRADAY_NOW)
      const svc = new ChipConcentrationService(s1.opts)
      // When 盘中查询一次、再查一次，再推进时钟到盘后 16:30 查询
      const intraday = await svc.getChipConcentration('600519.SH')
      const repeat = await svc.getChipConcentration('600519.SH')
      const callsAfterTwo = fake.urls.length
      s1.clock.current = AFTER_CLOSE_NOW
      const afterClose = await svc.getChipConcentration('600519.SH')
      // Then 盘中 live=true 且末点是 2026-12-21，第二次同水位读盘零新增请求
      expect(intraday.mode).toBe('stock')
      expect(intraday.source).toBe('eastmoney')
      expect(intraday.status).toBe('ready')
      expect(intraday.live).toBe(true)
      expect(intraday.points[intraday.points.length - 1]?.date).toBe(tradingDateMs('2026-12-21'))
      expect(repeat.points).toEqual(intraday.points)
      expect(callsAfterTwo).toBe(2)
      expect(afterClose.live).toBe(false)
      expect(afterClose.points).toHaveLength(51)
      expect(afterClose.points.slice(0, -1)).toEqual(intraday.points.slice(0, -1))
      expect(s1.pauses[0]).toBe(250)
      expect(s1.pauses.every(ms => ms >= 0)).toBe(true)
    })
  })

  it('用户在东财部分失败时整段回落腾讯不混源，并用 30s 负缓存避免连续轰炸东财与腾讯分页抓全历史', async () => {
    // Given 东财 raw 502（即使 qfq 能拿也不拼接），腾讯备 1500 根历史
    const txDays = weekdaysEnding('2026-12-18', 1500)
    const emLines = makeEmLines(txDays.slice(-200), 500)
    await withTempDir(async (dir) => {
      const fake = fakeChipUpstream({ emMode: 'fail-raw', emLinesQfq: emLines, emLinesRaw: emLines, txDates: txDays, txTurnover: 1.25 })
      const s = makeServiceOptions(dir, fake.impl, AFTER_CLOSE_NOW)
      const svc = new ChipConcentrationService(s.opts)
      // When 请求股票 A 触发回落，再请求不同股票 B（同一服务实例，30s 负缓存窗口内）
      const ra = await svc.getChipConcentration('600519.SH')
      const emCallsBeforeB = fake.urls.filter(u => u.includes('push2his.eastmoney.com')).length
      const rb = await svc.getChipConcentration('000001.SZ')
      const emCallsAfterB = fake.urls.filter(u => u.includes('push2his.eastmoney.com')).length
      // When 推进时钟 31s 后请求第三只未缓存股票 C（负缓存过期，重新尝试东财）
      s.clock.current = new Date(s.clock.current.getTime() + 31_000)
      const beforeC = fake.urls.filter(u => u.includes('push2his.eastmoney.com')).length
      await svc.getChipConcentration('300750.SZ')
      const afterC = fake.urls.filter(u => u.includes('push2his.eastmoney.com')).length
      // Then A、B 均为纯 tencent 源；A 全历史 1500 根产出 1480 点；B 在 30s 内零东财请求；31s 后 C 重新尝试东财
      expect(ra.source).toBe('tencent')
      expect(ra.points).toHaveLength(1500 - 20)
      expect(rb.source).toBe('tencent')
      expect(emCallsAfterB).toBe(emCallsBeforeB)
      expect(emCallsBeforeB).toBeGreaterThan(0)
      expect(afterC).toBeGreaterThan(beforeC)
      const txBfqPagesForSh = fake.urls.filter(u => u.includes('param=sh600519,day,,')).filter(u => u.endsWith(',640,')).length
      expect(txBfqPagesForSh).toBe(3)
    })
  })

  it('用户在腾讯回落源下构造复权坐标时，分红与送转后价格恒正连续、前缀截断逐 bit 一致', () => {
    // Given 含现金分红（10派61.71元）、送转+分红（10转3股, 10派3元）与普通日的原始日线
    const raw = [
      { date: '2016-06-28', open: 287.02, high: 289.66, low: 286.32, close: 288.21, volumeLots: 24282.23, turnoverRate: 0.19, vwapRaw: 288 },
      { date: '2016-06-29', open: 287.55, high: 289.45, low: 284.20, close: 288.18, volumeLots: 28147.60, turnoverRate: 0.22, vwapRaw: 288 },
      { date: '2016-06-30', open: 290.02, high: 298.20, low: 290.02, close: 291.92, volumeLots: 38022.40, turnoverRate: 0.3, vwapRaw: 292 },
      { date: '2016-07-01', open: 287.20, high: 291.88, low: 284.00, close: 286.17, volumeLots: 26014.95, turnoverRate: 0.21, vwapRaw: 287, fhContent: '10派61.71元' },
      { date: '2016-07-04', open: 225, high: 230, low: 222, close: 228, volumeLots: 30000, turnoverRate: 0.25, vwapRaw: 227, fhContent: '10转3股, 10派3元' },
      { date: '2016-07-05', open: 231, high: 233, low: 229, close: 232, volumeLots: 28000, turnoverRate: 0.2, vwapRaw: 231 },
    ]
    // When 计算上市锚定连续复权序列与解析分红送转比例
    const full = buildTencentForwardAdjustedBars(raw)
    const prefix = buildTencentForwardAdjustedBars(raw.slice(0, 4))
    const fh1 = parseTencentFhContent('增加特别派息10派219.1元')
    const fh2 = parseTencentFhContent('10送1股, 10派2元')
    // Then 所有复权 OHLC 严格为正且 f_t 恒正；非除权日 scale=1（closeQ===closeRaw）；除息日收益率连续不跳水
    expect(fh1).toEqual({ divPerShare: 21.91, bonusPerShare: 0 })
    expect(fh2).toEqual({ divPerShare: 0.2, bonusPerShare: 0.1 })
    for (const b of full) {
      expect(b.openQ).toBeGreaterThan(0)
      expect(b.lowQ).toBeGreaterThan(0)
      expect(b.closeQ / b.closeRaw).toBeGreaterThan(0)
    }
    expect(full[2]?.closeQ).toBe(full[2]?.closeRaw)
    // 2016-07-01 真实收益 = 286.17 / (291.92 - 6.171) = +0.147%，而非 raw 表象的 -2%
    const r1 = (full[3]!.closeQ / full[2]!.closeQ - 1) * 100
    expect(r1).toBeCloseTo(0.14734, 3)
    // 10转3派3 除权参考价 = (286.17 - 0.3)/1.3 = 219.9，当日收 228 -> 正收益约 +3.68%
    const r2 = (full[4]!.closeQ / full[3]!.closeQ - 1) * 100
    expect(r2).toBeCloseTo((228 / ((286.17 - 0.3) / 1.3) - 1) * 100, 10)
    expect(prefix).toEqual(full.slice(0, 4))
  })

  it('用户在东财部分成功时绝不混拼东财 qfq 与腾讯 raw，结果与纯腾讯序列完全一致', async () => {
    // Given 东财 qfq 200 根但 raw 失败（part），另一实例东财直接全失败走纯腾讯
    const txDays = weekdaysEnding('2026-12-18', 200)
    await withTempDir(async (dir) => {
      const partial = fakeChipUpstream({ emMode: 'fail-raw', emLinesQfq: makeEmLines(txDays, 999), txDates: txDays })
      const pureTx = fakeChipUpstream({ emMode: 'fail-both', txDates: txDays })
      // When 分别计算
      const rPartial = await fetchCnChipConcentration('600519.SH', makeServiceOptions(dir, partial.impl, AFTER_CLOSE_NOW).opts)
      await rm(join(dir, 'klines'), { recursive: true, force: true })
      const rPure = await fetchCnChipConcentration('600519.SH', makeServiceOptions(dir, pureTx.impl, AFTER_CLOSE_NOW).opts)
      // Then 两者逐字一致且 source 都是 tencent
      expect(rPartial.source).toBe('tencent')
      expect(rPartial.points).toEqual(rPure.points)
      expect(rPartial.points.length).toBeGreaterThan(0)
    })
  })

  it('用户在东财与腾讯双双不可达时，30s 内存负缓存让重复请求直接抛错而不反复打上游', async () => {
    // Given 上游全部返回 502 的假面
    await withTempDir(async (dir) => {
      const fake = fakeChipUpstream({ failAll: true })
      const s = makeServiceOptions(dir, fake.impl, AFTER_CLOSE_NOW)
      // When 同一标的在 30s 内连续查询两次，再推进时钟 31s 查询第三次
      await expect(fetchCnChipConcentration('600519.SH', s.opts)).rejects.toBeTruthy()
      const callsAfterFirst = fake.urls.length
      await expect(fetchCnChipConcentration('600519.SH', s.opts)).rejects.toBeTruthy()
      const callsAfterSecond = fake.urls.length
      s.clock.current = new Date(s.clock.current.getTime() + 31_000)
      await expect(fetchCnChipConcentration('600519.SH', s.opts)).rejects.toBeTruthy()
      const callsAfterThird = fake.urls.length
      // Then 第二次零新增网络请求，第三次过期后重新尝试上游
      expect(callsAfterFirst).toBeGreaterThan(0)
      expect(callsAfterSecond).toBe(callsAfterFirst)
      expect(callsAfterThird).toBeGreaterThan(callsAfterSecond)
    })
  })

  it('用户查询无日 K 的未上市代码时，两源均空返回明确空 points 而不报错', async () => {
    // Given 东财 data:null 且腾讯空数组
    await withTempDir(async (dir) => {
      const fake = fakeChipUpstream({ emMode: 'empty', txDates: [] })
      const s = makeServiceOptions(dir, fake.impl, AFTER_CLOSE_NOW)
      // When 查询未上市个股代码
      const r = await fetchCnChipConcentration('609999.SH', s.opts)
      // Then ready 空 points 不抛错
      expect(r.status).toBe('ready')
      expect(r.points).toEqual([])
    })
  })
})

describe('ETF 份额与净值回填状态机', () => {
  const ETF_CODE = '510300'
  const ETF_DAYS = weekdaysEnding('2026-12-21', 71)
  const SETTLED_DAYS = ETF_DAYS.filter(d => d <= '2026-12-18')

  it('用户首次请求缺份额 ETF 时立即拿到 backfilling 与进度，后台并发去重落盘后轮询转 ready 且盘中附 live 点', async () => {
    await withTempDir(async (dir) => {
      let release!: () => void
      const gate = new Promise<void>((r) => { release = r })
      const fake = fakeChipUpstream({
        emLinesQfq: makeEmLines(ETF_DAYS, 4), emLinesRaw: makeEmLines(ETF_DAYS, 4),
        txDates: ETF_DAYS, sseDates: SETTLED_DAYS, sseCodes: [ETF_CODE], navDates: SETTLED_DAYS, gate,
      })
      const s = makeServiceOptions(dir, fake.impl, INTRADAY_NOW)
      const svc = new ChipConcentrationService(s.opts)
      // When 门闩未放时连续 3 次轮询，再放行门闩并等后台任务落定
      const p1 = await svc.getChipConcentration(`${ETF_CODE}.SH`)
      const p2 = await svc.getChipConcentration(`${ETF_CODE}.SH`)
      const p3 = await svc.getChipConcentration(`${ETF_CODE}.SH`)
      const sseCallsBeforeRelease = fake.urls.filter(u => u.includes('query.sse.com.cn')).length
      release()
      await svc.waitForIdle(ETF_CODE)
      const ready = await svc.getChipConcentration(`${ETF_CODE}.SH`)
      const sseCallsAfterReady = fake.urls.filter(u => u.includes('query.sse.com.cn')).length
      const readyAgain = await svc.getChipConcentration(`${ETF_CODE}.SH`)
      // Then 三次轮询都不阻塞在门闩上、返回 backfilling 与真实进度，points 恒空
      for (const r of [p1, p2, p3]) {
        expect(r.status).toBe('backfilling')
        expect(r.mode).toBe('etf')
        expect(r.algorithmVersion).toBe(1)
        expect(r.points).toEqual([])
        expect(r.progress?.total).toBe(70)
        expect(r.progress?.done ?? 0).toBeLessThan(70)
      }
      // 3 次轮询在后台甚至还没发出首批 SSE 请求时就已全部返回，且并发爬虫始终只有 1 个（<=4 并发）。
      expect(sseCallsBeforeRelease).toBeLessThanOrEqual(4)
      const sseUrls = fake.urls.filter(u => u.includes('query.sse.com.cn'))
      expect(new Set(sseUrls).size).toBe(sseUrls.length)
      expect(fake.urls.filter(u => u.includes('pingzhongdata/')).length).toBe(1)
      expect(ready.status).toBe('ready')
      expect(ready.live).toBe(true)
      expect(ready.points).toHaveLength(11)
      expect(ready.points[ready.points.length - 1]?.date).toBe(tradingDateMs('2026-12-21'))
      expect(ready.points.every(p => p.conc90 >= 0 && p.conc90 < 100)).toBe(true)
      expect(readyAgain.points).toEqual(ready.points)
      expect(fake.urls.filter(u => u.includes('query.sse.com.cn')).length).toBe(sseCallsAfterReady)
      const sampleFile = JSON.parse(await readFile(join(dir, 'etf-shares', 'sse', `${SETTLED_DAYS[0]}.json`), 'utf8'))
      expect(sampleFile).toEqual({ exchange: 'sse', date: SETTLED_DAYS[0], shares: { [ETF_CODE]: 1_000_000 * 10_000 } })
      const navFile = JSON.parse(await readFile(join(dir, 'nav', `${ETF_CODE}.json`), 'utf8'))
      expect(navFile.fetchedThrough).toBe(SETTLED_DAYS[SETTLED_DAYS.length - 1])
      expect(navFile.dates[SETTLED_DAYS[0]]).toBe(4.05)
    })
  })

  it('用户在 ETF 份额盘后补齐新交易日落盘后，当日正式点覆盖原盘中临时点且不改更早正式点', async () => {
    await withTempDir(async (dir) => {
      const fake = fakeChipUpstream({
        emLinesQfq: makeEmLines(ETF_DAYS, 4), emLinesRaw: makeEmLines(ETF_DAYS, 4),
        txDates: ETF_DAYS, sseDates: ETF_DAYS, sseCodes: [ETF_CODE], navDates: ETF_DAYS,
      })
      const s = makeServiceOptions(dir, fake.impl, INTRADAY_NOW)
      const svc = new ChipConcentrationService(s.opts)
      // When 先完成截至昨日的回填拿盘中 ready，再切到盘后（多一天目标日需要补份额）并补齐后轮询
      await svc.getChipConcentration(`${ETF_CODE}.SH`)
      await svc.waitForIdle(ETF_CODE)
      const intradayReady = await svc.getChipConcentration(`${ETF_CODE}.SH`)
      s.clock.current = AFTER_CLOSE_NOW
      const postCloseFirst = await svc.getChipConcentration(`${ETF_CODE}.SH`)
      await svc.waitForIdle(ETF_CODE)
      const afterClose = await svc.getChipConcentration(`${ETF_CODE}.SH`)
      // Then 盘中 live=true 11 点；盘后份额晚披露先按右端尾宽限出 70 天前缀 ready，后台尾刷补份额后转 71 天全正式
      expect(intradayReady.live).toBe(true)
      expect(intradayReady.points).toHaveLength(11)
      expect(postCloseFirst.status).toBe('ready')
      expect(postCloseFirst.live).toBe(false)
      expect(postCloseFirst.pendingTail).toBe(true)
      expect(postCloseFirst.points).toHaveLength(10)
      expect(afterClose.status).toBe('ready')
      expect(afterClose.live).toBe(false)
      expect(afterClose.pendingTail).toBeUndefined()
      expect(afterClose.points).toHaveLength(11)
      expect(afterClose.points.slice(0, 10)).toEqual(postCloseFirst.points)
      expect(afterClose.points.slice(0, -1)).toEqual(intradayReady.points.slice(0, -1))
      expect(afterClose.points[afterClose.points.length - 1]?.date).toBe(tradingDateMs('2026-12-21'))
    })
  })

  it('用户遇到份额残页（result 长度与 pageHelp.total 不一致）时拒绝落盘并把后台终态错误抛给后续请求', async () => {
    await withTempDir(async (dir) => {
      const fake = fakeChipUpstream({
        emLinesQfq: makeEmLines(ETF_DAYS, 4), emLinesRaw: makeEmLines(ETF_DAYS, 4),
        txDates: ETF_DAYS, sseDates: SETTLED_DAYS, sseCodes: [ETF_CODE], navDates: SETTLED_DAYS, sseIncomplete: true,
      })
      const s = makeServiceOptions(dir, fake.impl, INTRADAY_NOW)
      const svc = new ChipConcentrationService(s.opts)
      // When 首次返回 backfilling，等后台补抓失败落定后再次请求
      const first = await svc.getChipConcentration(`${ETF_CODE}.SH`)
      await svc.waitForIdle(ETF_CODE)
      const callsBeforePolls = fake.urls.length
      const [e1, e2] = await Promise.all([
        svc.getChipConcentration(`${ETF_CODE}.SH`).catch(e => e),
        svc.getChipConcentration(`${ETF_CODE}.SH`).catch(e => e),
      ])
      // Then 首次是 backfilling，残页拒写任何日份额文件，后续请求直接抛 TRADING_UPSTREAM_ERROR 且零新增网络
      expect(first.status).toBe('backfilling')
      expect(e1).toMatchObject({ code: 'TRADING_UPSTREAM_ERROR' })
      expect(e2).toMatchObject({ code: 'TRADING_UPSTREAM_ERROR' })
      expect(existsSync(join(dir, 'etf-shares', 'sse'))).toBe(false)
      expect(fake.urls.length).toBe(callsBeforePolls)
    })
  })

  it('用户遇到部分交易日缺该 ETF 份额或缺净值但非完全未收录时，补抓一次后仍缺即报错而不用昨日份额顶替', async () => {
    await withTempDir(async (dir) => {
      const missingShareDay = SETTLED_DAYS[40] as string
      const missingNavDay = SETTLED_DAYS[41] as string
      const fake = fakeChipUpstream({
        emLinesQfq: makeEmLines(ETF_DAYS, 4), emLinesRaw: makeEmLines(ETF_DAYS, 4),
        txDates: ETF_DAYS, sseDates: SETTLED_DAYS, sseCodes: [ETF_CODE, '510500'],
        sseOmitCodesOnDates: { [missingShareDay]: [ETF_CODE] },
        navDates: SETTLED_DAYS, navOmitDates: [missingNavDay],
      })
      const s = makeServiceOptions(dir, fake.impl, INTRADAY_NOW)
      const svc = new ChipConcentrationService(s.opts)
      // When 首次 backfilling，等后台补抓完成后再查
      const first = await svc.getChipConcentration(`${ETF_CODE}.SH`)
      await svc.waitForIdle(ETF_CODE)
      // Then 其他天份额已落盘但缺份额/净值的天不算 done，终态抛 TRADING_UPSTREAM_ERROR
      expect(first.status).toBe('backfilling')
      await expect(svc.getChipConcentration(`${ETF_CODE}.SH`)).rejects.toMatchObject({ code: 'TRADING_UPSTREAM_ERROR' })
      const dayFile = JSON.parse(await readFile(join(dir, 'etf-shares', 'sse', `${SETTLED_DAYS[10]}.json`), 'utf8'))
      expect(dayFile.shares[ETF_CODE]).toBeGreaterThan(0)
    })
  })

  it('用户遇到前缀像 ETF 但从未出现在交易所 ETF 表中的标的时，补抓后判不支持返回无 mode 空 points 并停止轮询', async () => {
    await withTempDir(async (dir) => {
      const fake = fakeChipUpstream({
        emLinesQfq: makeEmLines(ETF_DAYS, 4), emLinesRaw: makeEmLines(ETF_DAYS, 4),
        txDates: ETF_DAYS, sseDates: SETTLED_DAYS, sseCodes: ['510300'], navDates: SETTLED_DAYS,
      })
      const s = makeServiceOptions(dir, fake.impl, INTRADAY_NOW)
      const svc = new ChipConcentrationService(s.opts)
      // When 对从未被 SSE 报表收录的 588999 首次查询触发回填，落定后再查两次
      const first = await svc.getChipConcentration('588999.SH')
      await svc.waitForIdle('588999')
      const second = await svc.getChipConcentration('588999.SH')
      const callsAfterSecond = fake.urls.length
      const third = await svc.getChipConcentration('588999.SH')
      // Then second 与 third 都是 ready 空 points、mode 省略，且不再触发任何回填网络请求
      expect(first.status).toBe('backfilling')
      for (const r of [second, third]) {
        expect(r.status).toBe('ready')
        expect(r.points).toEqual([])
        expect('mode' in r).toBe(false)
      }
      expect(fake.urls.length).toBe(callsAfterSecond)
    })
  })

  it('用户对深交所 ETF 用 xlsx 窗口回填、窗口覆盖日合并保留已有 code，并记录完整窗口元数据', async () => {
    await withTempDir(async (dir) => {
      const code = '159915'
      // 预置窗口中段某天的日文件含另一个已有 code（该天也在窗口 byDate 内，会被窗口写覆盖合并）
      const midDay = SETTLED_DAYS[30] as string
      const cache = new ChipConcentrationCache({ rootDir: dir, env: { DSH_HOME: dir } })
      await cache.writeSharesMerged('szse', midDay, { '159001': 777_000_000, [code]: 123 })
      const fake = fakeChipUpstream({
        emLinesQfq: makeEmLines(ETF_DAYS, 4), emLinesRaw: makeEmLines(ETF_DAYS, 4),
        txDates: ETF_DAYS, szseDates: SETTLED_DAYS, szseCodes: [code], navDates: SETTLED_DAYS,
      })
      const s = makeServiceOptions(dir, fake.impl, INTRADAY_NOW)
      const svc = new ChipConcentrationService(s.opts)
      // When 对 159915.SZ 触发回填并等待完成后再查询
      const first = await svc.getChipConcentration(`${code}.SZ`)
      await svc.waitForIdle(code)
      const ready = await svc.getChipConcentration(`${code}.SZ`)
      // Then 全程用 SHOWTYPE=xlsx；ready 出点；midDay 原 code 159001 保留且 159915 被窗口新值更新；窗口元数据落盘
      expect(first.status).toBe('backfilling')
      const szseUrls = fake.urls.filter(u => u.includes('www.szse.cn'))
      expect(szseUrls.length).toBeGreaterThan(0)
      expect(szseUrls.every(u => u.includes('SHOWTYPE=xlsx'))).toBe(true)
      expect(ready.status).toBe('ready')
      expect(ready.mode).toBe('etf')
      expect(ready.points.length).toBeGreaterThanOrEqual(10)
      const mergedMid = JSON.parse(await readFile(join(dir, 'etf-shares', 'szse', `${midDay}.json`), 'utf8'))
      expect(mergedMid.shares['159001']).toBe(777_000_000)
      expect(mergedMid.shares[code]).toBe(20_000_000_000)
      const winMeta = JSON.parse(await readFile(join(dir, 'etf-shares', 'szse-windows.json'), 'utf8'))
      expect(Array.isArray(winMeta.windows)).toBe(true)
      expect(winMeta.windows.length).toBeGreaterThan(0)
      expect(winMeta.windows[0]).toEqual({ start: expect.any(String), end: expect.any(String) })
    })
  })

  it('用户并发写同一日期多个 code 与多日期份额时，串行合并原子写不丢 code 且无临时文件残留', async () => {
    await withTempDir(async (dir) => {
      const cache = new ChipConcentrationCache({ rootDir: dir })
      // When 并发向同一天写 20 个不同 code，并向 20 个不同日期各写一份
      await Promise.all(Array.from({ length: 20 }, (_, i) =>
        cache.writeSharesMerged('sse', '2026-12-18', { [`510${String(i).padStart(3, '0')}`]: 1000 + i })))
      await Promise.all(Array.from({ length: 20 }, (_, i) =>
        cache.writeSharesMerged('sse', `2026-10-${String(i + 1).padStart(2, '0')}`, { '510300': 1000 + i })))
      await cache.writeNav('510300', { dates: { '2026-10-01': 4.1 }, fetchedThrough: '2026-10-01' })
      // When 递归遍历目录收集全部文件名
      const files: string[] = []
      const walk = async (sub: string): Promise<void> => {
        for (const entry of await readdir(sub, { withFileTypes: true })) {
          const full = join(sub, entry.name)
          if (entry.isDirectory()) await walk(full)
          else files.push(entry.name)
        }
      }
      await walk(dir)
      const sameDay = await cache.readShares('sse', '2026-12-18')
      // Then 同一天 20 个 code 全保留，目录 42 个文件全是 .json 无 .tmp
      expect(Object.keys(sameDay ?? {})).toHaveLength(20)
      expect(sameDay?.['510000']).toBe(1000)
      expect(files.length).toBe(22)
      expect(files.every(f => f.endsWith('.json') && !f.includes('.tmp.'))).toBe(true)
    })
  })
})

describe('pingzhongdata 净值解析与 kit-cn resolveAux 接线', () => {
  it('用户解析 pingzhongdata 净值脚本时，按 UTC+8 还原交易日并过滤非正与非有限净值', () => {
    // Given 2026-12-18 上海零点的 x（UTC 2026-12-17 16:00）与一条 y=0 和一条 y 为 null 的脏点
    const xGood = Date.UTC(2026, 11, 17, 16, 0, 0)
    const script = `var f_s = 1; var Data_netWorthTrend = [{"x":${xGood},"y":4.0694},{"x":${xGood + DAY_MS},"y":0},{"x":${xGood + 2 * DAY_MS},"y":null}]; var other = 2;`
    // When 解析
    const dates = parseFundNetWorthTrendJs(script)
    // Then 日期键是上海日历日 2026-12-18（而不是 UTC 日 2026-12-17），净值非正或非数被过滤
    expect(dates).toEqual({ '2026-12-18': 4.0694 })
  })

  it('用户在 createCnChipResolveAux 下请求两条键时，单次取数拆成两键；非两键或非 ready 返回 undefined', async () => {
    // Given 计数假 fetcher，分别返回 ready 有值、backfilling、ready 空 points
    let calls = 0
    const makeHist = (status: 'ready' | 'backfilling', count: number): ChipConcentrationHistory => ({
      symbol: '600519.SH', mode: 'stock', algorithmVersion: 1, source: 'tencent', status,
      points: Array.from({ length: count }, (_, i) => ({ date: tradingDateMs('2026-12-01') + i * DAY_MS, conc90: 10 + i, conc70: 5 + i })),
    })
    const state = { hist: makeHist('ready', 3) }
    const resolveAux = createCnChipResolveAux(async () => { calls += 1; return state.hist })
    // When 分别请求两键、其它键、backfilling 与空 points
    const ok = await resolveAux([CHIP_CONC90_AUX_KEY, CHIP_CONC70_AUX_KEY], 'cn', '600519.SH')
    const otherKey = await resolveAux(['hk-connect-holding'], 'cn', '600519.SH')
    const callsAfterOther = calls
    state.hist = makeHist('backfilling', 0)
    const bf = await resolveAux([CHIP_CONC90_AUX_KEY], 'cn', '600519.SH')
    state.hist = makeHist('ready', 0)
    const empty = await resolveAux([CHIP_CONC90_AUX_KEY], 'cn', '600519.SH')
    // Then 两键只调一次 fetcher 拆成两条序列；其它键零调用直接 undefined；非 ready/空 points 返回 undefined
    expect(calls).toBe(3)
    expect(callsAfterOther).toBe(1)
    expect(otherKey).toBeUndefined()
    expect(bf).toBeUndefined()
    expect(empty).toBeUndefined()
    expect(ok?.[CHIP_CONC90_AUX_KEY]).toHaveLength(3)
    expect(ok?.[CHIP_CONC70_AUX_KEY]?.[0]).toEqual({ date: tradingDateMs('2026-12-01'), value: 5 })
  })

  it('用户通过带 resolveAux 的 cn_get_indicators 请求筹码集中度时，读出 90/70 集中度数值行', async () => {
    // Given 100 根日线与注入 resolveAux 的工具
    const bars = Array.from({ length: 100 }, (_, i) => {
      const openTime = tradingDateMs('2026-01-05') + i * DAY_MS
      return { openTime, closeTime: openTime + DAY_MS - 1, open: 10, high: 11, low: 9, close: 10.5, volume: 1000 }
    })
    const fetcher = async (symbol: string): Promise<ChipConcentrationHistory> => ({
      symbol, mode: 'stock', algorithmVersion: 1, source: 'tencent', status: 'ready',
      points: bars.map((b, i) => ({ date: b.openTime, conc90: 12 + (i % 5), conc70: 6 + (i % 3) })),
    })
    const tool = createGetIndicatorsTool({
      marketData: { getKlines: async () => bars }, market: 'cn',
      resolveAux: createCnChipResolveAux(fetcher),
    })
    // When 请求 chip-concentration
    const text = await tool.execute({ symbol: '600519.SH', interval: '1d', indicators: 'chip-concentration', points: 5 }) as string
    // Then 输出两条读数与数值 latest/tail
    expect(text).toContain('筹码集中度 (smooth=1):')
    expect(text).toContain('90集中度% latest=')
    expect(text).toContain('70集中度% latest=')
    expect(text).toContain('tail=[12,13,14,15,16]')
  })
})

describe('筹码集中度返工回归：纯辅助函数契约', () => {
  it('用户解析同条特别派息加常规派息或任意基准股数的公告时，按 matchAll 累加全部派与送转变比例', () => {
    // Given 含两笔派息、非 10 基准股数与多段送转的真实形态文本
    // When 解析 FHcontent
    const multiDiv = parseTencentFhContent('增加特别派息10派219.1元, 10派308.76元')
    const multiBase = parseTencentFhContent('20派60元, 5转2股, 10送1股')
    const empty = parseTencentFhContent(undefined)
    // Then 两笔红利累加、基准分别取 20/5/10，空文本归零
    expect(multiDiv.divPerShare).toBeCloseTo(21.91 + 30.876, 12)
    expect(multiDiv.bonusPerShare).toBe(0)
    expect(multiBase.divPerShare).toBeCloseTo(3, 12)
    expect(multiBase.bonusPerShare).toBeCloseTo(0.5, 12)
    expect(empty).toEqual({ divPerShare: 0, bonusPerShare: 0 })
  })

  it('用户在合并腾讯小尾页时以缓存锚点因子向后推 scale，与全量结果一致且缺锚点返回 undefined', () => {
    // Given 30 根原始日 K，尾部含分红，缓存为较旧快照（末根旧价）
    const days = weekdaysEnding('2026-12-18', 30)
    const raw = days.map((date, i) => ({
      date, open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i, volumeLots: 10000,
      ...(i === 26 ? { fhContent: '10派10元' } : {}),
    }))
    const earlyRaw = raw.map((b, i) => i === 29 ? { ...b, close: b.close * 1.05 } : b)
    const cached = buildTencentForwardAdjustedBars(earlyRaw)
    const expected = buildTencentForwardAdjustedBars(raw)
    // When 用末 6 根（含除权日下标 26）作为小尾页合并
    const merged = mergeTencentTailKlines(cached, raw.slice(24))
    const noAnchor = mergeTencentTailKlines(cached, raw.slice(0, 5))
    // Then 合并结果与全量前向结果逐字一致（含尾内除权日 scale 推进），全早于缓存时无锚点返回 undefined
    expect(merged).toEqual(expected)
    expect(noAnchor).toBeUndefined()
  })

  it('用户在判断 ETF 完整性时严格区分全齐、纯右端尾缺、超宽限尾缺与中间洞', () => {
    // Given 70 个目标交易日与四种份额/净值齐备组合
    const days = weekdaysEnding('2026-12-18', 70)
    const fullShares = new Map(days.map(d => [d, 1e9]))
    const fullNav = Object.fromEntries(days.map(d => [d, 4.05]))
    // When 分别计算四种情形的完整性摘要
    const all = analyzeEtfCompleteness(days, fullShares, fullNav)
    const last1Nav = { ...fullNav }
    delete last1Nav[days[69] as string]
    const tail1 = analyzeEtfCompleteness(days, fullShares, last1Nav)
    const tail6Nav = { ...fullNav }
    for (const d of days.slice(64)) delete tail6Nav[d]
    const tail6 = analyzeEtfCompleteness(days, fullShares, tail6Nav)
    const holeNav = { ...fullNav }
    delete holeNav[days[66] as string]
    const interiorInLast5 = analyzeEtfCompleteness(days, fullShares, holeNav)
    // Then 全覆盖、右端 1 天宽限、6 天超宽限、最后 5 天内带后继完整日的中间洞严格区分
    expect(ETF_TAIL_PUBLISH_GRACE_DAYS).toBe(5)
    expect(BACKFILL_ERROR_TTL_MS).toBe(300_000)
    expect(CHIP_LIVE_KLINE_TTL_MS).toBe(60_000)
    expect(all).toMatchObject({ total: 70, continuousPrefixLen: 70, completeAll: true, tailGraceOnly: false })
    expect(tail1).toMatchObject({ completeAll: false, tailGraceOnly: true, continuousPrefixLen: 69 })
    expect(tail6).toMatchObject({ completeAll: false, tailGraceOnly: false, continuousPrefixLen: 64 })
    expect(interiorInLast5.tailGraceOnly).toBe(false)
    expect(interiorInLast5.continuousPrefixLen).toBe(66)
  })
})

describe('盘中磁盘 K 线 forming bar 的 SWR 刷新', () => {
  it('用户在腾讯源缓存到期后只拉小尾页更新 forming 底层收盘，60s 内零新请求，失败用旧缓存且下次重试', async () => {
    // Given 80 个交易日（末根 2026-12-21 盘中 forming），东财 502 走腾讯源
    const txDays = weekdaysEnding('2026-12-21', 80)
    await withTempDir(async (dir) => {
      const fx: FakeUpstreamOptions = { emMode: 'fail-both', txDates: txDays }
      const s = makeServiceOptions(dir, fakeChipUpstream(fx).impl, INTRADAY_NOW)
      const fake = fakeChipUpstream(fx)
      const svc = new ChipConcentrationService({ ...s.opts, fetchImpl: fake.impl })
      // When t=10:00 首次拉取，t=10:00:30（30s < 60s TTL）再拉
      const r1 = await svc.getChipConcentration('600519.SH')
      const callsAfter1 = fake.urls.length
      s.clock.current = new Date('2026-12-21T10:00:30+08:00')
      const r2 = await svc.getChipConcentration('600519.SH')
      // Then 未到期磁盘缓存零新增网络，结果一致且首次带 live
      expect(r1.live).toBe(true)
      expect(r1.source).toBe('tencent')
      expect(fake.urls.length).toBe(callsAfter1)
      expect(r2.points).toEqual(r1.points)
      const cachedBefore = await svc.cache.readKlines('600519', 'tencent')
      const formingRawBefore = cachedBefore?.bars.find(b => b.date === '2026-12-21')?.closeRaw ?? 0

      // When t=10:05（>60s TTL）forming 原始收盘价抬升 4 元后拉取
      fx.txBoostByDate = { '2026-12-21': 4.0 }
      s.clock.current = new Date('2026-12-21T10:05:00+08:00')
      const beforeTail = fake.urls.length
      const r3 = await svc.getChipConcentration('600519.SH')
      const tailUrls1 = fake.urls.slice(beforeTail)
      const cachedMid = await svc.cache.readKlines('600519', 'tencent')
      const formingRawMid = cachedMid?.bars.find(b => b.date === '2026-12-21')?.closeRaw ?? 0
      // Then 只发 1 个 count=10 小尾页请求（不发 640 分页），forming 底层价更新、live=true、正式历史逐字不变
      expect(tailUrls1).toHaveLength(1)
      expect(tailUrls1[0]).toContain('param=sh600519,day,,2026-12-21,10,')
      expect(tailUrls1.some(u => u.includes(',640,'))).toBe(false)
      expect(formingRawMid).toBeCloseTo(formingRawBefore + 4.0, 6)
      expect(r3.live).toBe(true)
      expect(r3.points[r3.points.length - 1]?.date).toBe(tradingDateMs('2026-12-21'))
      expect(r3.points.slice(0, -1)).toEqual(r1.points.slice(0, -1))

      // When 尾页请求持续 502 时再调，随后恢复成功且只过 5s 再调
      fx.failTencentTail = true
      fx.txBoostByDate = { '2026-12-21': 9.0 }
      s.clock.current = new Date('2026-12-21T10:06:00+08:00')
      const r4 = await svc.getChipConcentration('600519.SH')
      const tailAttemptCount4 = fake.urls.filter(u => u.endsWith(',10,')).length
      fx.failTencentTail = false
      s.clock.current = new Date('2026-12-21T10:06:05+08:00')
      const r5 = await svc.getChipConcentration('600519.SH')
      const tailAttemptCount5 = fake.urls.filter(u => u.endsWith(',10,')).length
      const cachedFinal = await svc.cache.readKlines('600519', 'tencent')
      const formingRawFinal = cachedFinal?.bars.find(b => b.date === '2026-12-21')?.closeRaw ?? 0
      // Then 失败时返回旧缓存（仍等于 10:05 的 points）且不刷新 fetchedAtMs，故 5s 后下次立即重试成功更新 forming
      expect(tailAttemptCount4).toBeGreaterThan(1)
      expect(r4.status).toBe('ready')
      expect(r4.points).toEqual(r3.points)
      expect(tailAttemptCount5).toBeGreaterThan(tailAttemptCount4)
      expect(formingRawFinal).toBeCloseTo(formingRawMid + 5.0, 6)
      expect(r5.points.slice(0, -1)).toEqual(r3.points.slice(0, -1))
    })
  })

  it('用户在东财源盘中缓存超过 60s 时只发 lmt=10 的 qfq/raw 两请求覆盖合并尾部并刷新 forming', async () => {
    // Given 71 个交易日东财序列（含当日 forming）
    const days = weekdaysEnding('2026-12-21', 71)
    const lines1 = makeEmLines(days, 100)
    await withTempDir(async (dir) => {
      const fx: FakeUpstreamOptions = { emMode: 'ok', emLinesQfq: lines1, emLinesRaw: lines1 }
      const fake = fakeChipUpstream(fx)
      const s = makeServiceOptions(dir, fake.impl, INTRADAY_NOW)
      const svc = new ChipConcentrationService(s.opts)
      // When 首次 10:00 拉取，推进时钟到 10:02 且 forming 收盘价抬高 6 元再拉
      const r1 = await svc.getChipConcentration('600519.SH')
      const k1 = await svc.cache.readKlines('600519', 'eastmoney')
      const c1 = k1?.bars.find(b => b.date === '2026-12-21')?.closeRaw ?? 0
      const before = fake.urls.length
      const lines2 = makeEmLines(days, 100).map((l, i) => i === days.length - 1 ? { ...l, close: l.close + 6, high: l.high + 6 } : l)
      fx.emLinesQfq = lines2
      fx.emLinesRaw = lines2
      s.clock.current = new Date('2026-12-21T10:02:00+08:00')
      const r2 = await svc.getChipConcentration('600519.SH')
      const newUrls = fake.urls.slice(before)
      // Then 只发 2 个 lmt=10 请求（fqt=1 与 fqt=0），formal 正式点不变、forming live 点仍在且值更新
      expect(newUrls).toHaveLength(2)
      expect(newUrls.every(u => u.includes('lmt=10&') || u.includes('lmt=10'))).toBe(true)
      expect(newUrls.some(u => u.includes('lmt=100000'))).toBe(false)
      expect(r1.source).toBe('eastmoney')
      expect(r2.live).toBe(true)
      expect(r2.points.slice(0, -1)).toEqual(r1.points.slice(0, -1))
      expect(r2.points[r2.points.length - 1]?.date).toBe(tradingDateMs('2026-12-21'))
      const k2 = await svc.cache.readKlines('600519', 'eastmoney')
      const c2 = k2?.bars.find(b => b.date === '2026-12-21')?.closeRaw ?? 0
      expect(c2).toBeCloseTo(c1 + 6, 6)
    })
  })
})

describe('ETF 尾部披露宽限、错误 TTL 与严格 forming 邻接', () => {
  const ETF_CODE = '510300'

  it('用户只有最右端 1 天 NAV 未披露时立即出连续前缀 ready 且不跨缺口附 forming，晚间补齐后自动扩展正式序列', async () => {
    await withTempDir(async (dir) => {
      // Given 本地已有全部 70 个已结算日份额，NAV 缺最右端 1 天（SETTLED_DAYS[69]）
      const days = weekdaysEnding('2026-12-21', 71)
      const settledDays = days.filter(d => d <= '2026-12-18')
      const lastComplete = settledDays[settledDays.length - 2] as string
      const lastMissingNav = settledDays[settledDays.length - 1] as string
      const cache = new ChipConcentrationCache({ rootDir: dir })
      await Promise.all(settledDays.map(d => cache.writeSharesMerged('sse', d, { [ETF_CODE]: 2_000_000_000 })))
      const navPartial: Record<string, number> = {}
      for (const d of settledDays.slice(0, -1)) navPartial[d] = 4.05
      await cache.writeNav(ETF_CODE, { dates: navPartial, fetchedThrough: lastComplete })
      const fx: FakeUpstreamOptions = {
        emLinesQfq: makeEmLines(days, 4), emLinesRaw: makeEmLines(days, 4),
        navDates: settledDays, navOmitDates: [lastMissingNav],
      }
      const fake = fakeChipUpstream(fx)
      const s = makeServiceOptions(dir, fake.impl, INTRADAY_NOW)
      const svc = new ChipConcentrationService(s.opts)
      // When 立即请求，然后等尾端补刷，再把 NAV 缺口补上并推进 31s 过尾刷节流后再次拉取
      const r1 = await svc.getChipConcentration(`${ETF_CODE}.SH`)
      await svc.waitForIdle(ETF_CODE)
      const r2 = await svc.getChipConcentration(`${ETF_CODE}.SH`)
      fx.navOmitDates = []
      s.clock.current = new Date(INTRADAY_NOW.getTime() + 31_000)
      const rTrigger = await svc.getChipConcentration(`${ETF_CODE}.SH`)
      await svc.waitForIdle(ETF_CODE)
      const rAfter = await svc.getChipConcentration(`${ETF_CODE}.SH`)
      // Then r1 立即 ready、连续前缀 69 天产 9 个正式点、末点为 lastComplete，不跨缺口附 forming（live:false 且无 2026-12-21 点）
      expect(r1.status).toBe('ready')
      expect(r1.mode).toBe('etf')
      expect(r1.points).toHaveLength(9)
      expect(r1.points[r1.points.length - 1]?.date).toBe(tradingDateMs(lastComplete))
      expect(r1.live).toBe(false)
      expect(r1.pendingTail).toBe(true)
      expect(r1.points.some(p => p.date === tradingDateMs('2026-12-21'))).toBe(false)
      expect(r2.status).toBe('ready')
      // Then 后台补刷落盘新 NAV 后 rAfter 扩展出 2026-12-18 正式点（前 9 个正式点逐字不改），且相邻 forming 恢复
      expect(rTrigger.status).toBe('ready')
      expect(rAfter.status).toBe('ready')
      expect(rAfter.points.slice(0, r1.points.length)).toEqual(r1.points)
      expect(rAfter.points.some(p => p.date === tradingDateMs(lastMissingNav))).toBe(true)
      expect(rAfter.live).toBe(true)
      expect(rAfter.pendingTail).toBeUndefined()
      expect(rAfter.points[rAfter.points.length - 1]?.date).toBe(tradingDateMs('2026-12-21'))
    })
  })

  it('用户遇到最新日 SSE 返回空数组或 null 且邻近日 502 时收集式继续其余补抓、不拒写他人并按尾宽限出 ready', async () => {
    await withTempDir(async (dir) => {
      const days = weekdaysEnding('2026-12-18', 70)
      // days[67] 硬 502 失败，days[68] 返回 result:[]，days[69] 返回 result:null（共右端 3 天未披露，<=5 宽限）
      const fx: FakeUpstreamOptions = {
        emLinesQfq: makeEmLines(days, 4), emLinesRaw: makeEmLines(days, 4),
        sseDates: days.slice(0, 68), sseCodes: [ETF_CODE], sseFailDates: [days[67] as string],
        sseNullResultDates: [days[69] as string], navDates: days,
      }
      const fake = fakeChipUpstream(fx)
      const s = makeServiceOptions(dir, fake.impl, AFTER_CLOSE_NOW)
      const svc = new ChipConcentrationService(s.opts)
      // When 首次触发后台补抓并等其落定后再轮询
      const first = await svc.getChipConcentration(`${ETF_CODE}.SH`)
      await svc.waitForIdle(ETF_CODE)
      const ready = await svc.getChipConcentration(`${ETF_CODE}.SH`)
      await svc.waitForIdle(ETF_CODE)
      // Then 前 67 天（含下标 0 与 66）全部落盘（未被尾部 502/空响应中断），尾部 67/68/69 三天均未写文件
      expect(first.status).toBe('backfilling')
      for (const idx of [0, 10, 65, 66]) {
        expect(existsSync(join(dir, 'etf-shares', 'sse', `${days[idx]}.json`))).toBe(true)
      }
      for (const idx of [67, 68, 69]) {
        expect(existsSync(join(dir, 'etf-shares', 'sse', `${days[idx]}.json`))).toBe(false)
      }
      // Then 补抓任务不把尾宽限当失败，下一次轮询直接拿连续前缀 67 天的 7 个正式点（ready）
      expect(ready.status).toBe('ready')
      expect(ready.points).toHaveLength(67 - 60)
      expect(ready.points[ready.points.length - 1]?.date).toBe(tradingDateMs(days[66] as string))
      expect(ready.live).toBe(false)
    })
  })

  it('用户遇到中间洞自愈后仍缺时先 backfilling 再抛 TRADING_UPSTREAM_ERROR，超过 TTL 后允许重新回填并在补齐后恢复', async () => {
    await withTempDir(async (dir) => {
      const days = weekdaysEnding('2026-12-18', 70)
      const holeDay = days[30] as string
      const fx: FakeUpstreamOptions = {
        emLinesQfq: makeEmLines(days, 4), emLinesRaw: makeEmLines(days, 4),
        sseDates: days, sseCodes: [ETF_CODE, '510500'], sseOmitCodesOnDates: { [holeDay]: [ETF_CODE] },
        navDates: days,
      }
      const fake = fakeChipUpstream(fx)
      const s = makeServiceOptions(dir, fake.impl, AFTER_CLOSE_NOW)
      const svc = new ChipConcentrationService(s.opts)
      // When 首次 backfilling 并等回填失败落定后连续查询两次，随后推进时钟超过 TTL 并修好上游再查
      const first = await svc.getChipConcentration(`${ETF_CODE}.SH`)
      await svc.waitForIdle(ETF_CODE)
      await expect(svc.getChipConcentration(`${ETF_CODE}.SH`)).rejects.toMatchObject({ code: 'TRADING_UPSTREAM_ERROR' })
      const callsBeforeCachedError = fake.urls.length
      await expect(svc.getChipConcentration(`${ETF_CODE}.SH`)).rejects.toMatchObject({ code: 'TRADING_UPSTREAM_ERROR' })
      const callsAfterCachedError = fake.urls.length
      s.clock.current = new Date(AFTER_CLOSE_NOW.getTime() + BACKFILL_ERROR_TTL_MS + 10_000)
      fx.sseOmitCodesOnDates = {}
      const retry = await svc.getChipConcentration(`${ETF_CODE}.SH`)
      await svc.waitForIdle(ETF_CODE)
      const healed = await svc.getChipConcentration(`${ETF_CODE}.SH`)
      // Then TTL 内第二次抛错零新网络请求；TTL 过期后重新进入 backfilling 回填而非抛死；补齐后 ready 全量 10 点
      expect(first.status).toBe('backfilling')
      expect(callsAfterCachedError).toBe(callsBeforeCachedError)
      expect(retry.status).toBe('backfilling')
      expect(healed.status).toBe('ready')
      expect(healed.points).toHaveLength(10)
      expect(healed.live).toBe(false)
    })
  })

  it('用户在个股最后已结算日缺换手率导致正式序列与 forming 不相邻时，不附 forming 点且 live 为 false', async () => {
    // Given 71 根日 K，最后一根已结算日（2026-12-18）有成交量但换手率为 '-'（数据缺口）
    const days = weekdaysEnding('2026-12-21', 71)
    const baseLines = makeEmLines(days, 100)
    const gapLines = baseLines.map(l => l.date === '2026-12-18' ? { ...l, turnover: '-' } : l)
    await withTempDir(async (dir) => {
      const fake = fakeChipUpstream({ emMode: 'ok', emLinesQfq: gapLines, emLinesRaw: gapLines })
      const s = makeServiceOptions(dir, fake.impl, INTRADAY_NOW)
      // When 盘中请求个股
      const r = await fetchCnChipConcentration('600519.SH', s.opts)
      // Then 正式点止于缺口前一天（2026-12-17），forming 2026-12-21 不相邻故不拼接，live=false
      expect(r.status).toBe('ready')
      expect(r.live).toBe(false)
      expect(r.points[r.points.length - 1]?.date).toBe(tradingDateMs('2026-12-17'))
      expect(r.points.some(p => p.date === tradingDateMs('2026-12-21'))).toBe(false)
    })
  })

  it('用户面对 SZSE 已记录窗口内局部缺该标的份额时，仍按 missingShareDays 重下窗口自愈并转 ready', async () => {
    await withTempDir(async (dir) => {
      const code = '159915'
      const days = weekdaysEnding('2026-12-18', 70)
      const holeDay = days[20] as string
      // 预写完整窗口元数据与除 holeDay 外全部日文件、全量 NAV：若按 inWindows 跳过 holeDay 就永远补不齐
      const cache = new ChipConcentrationCache({ rootDir: dir })
      await cache.addSzseWindow({ start: days[0] as string, end: days[69] as string })
      await Promise.all(days.filter(d => d !== holeDay).map(d => cache.writeSharesMerged('szse', d, { [code]: 3_000_000_000 })))
      await cache.writeNav(code, { dates: Object.fromEntries(days.map(d => [d, 4.05])), fetchedThrough: days[69] as string })
      const fake = fakeChipUpstream({
        emLinesQfq: makeEmLines(days, 4), emLinesRaw: makeEmLines(days, 4),
        szseDates: days, szseCodes: [code], navDates: days,
      })
      const s = makeServiceOptions(dir, fake.impl, AFTER_CLOSE_NOW)
      const svc = new ChipConcentrationService(s.opts)
      // When 首次触发回填并等落定后再请求
      const first = await svc.getChipConcentration(`${code}.SZ`)
      await svc.waitForIdle(code)
      const ready = await svc.getChipConcentration(`${code}.SZ`)
      // Then 窗口已记录也针对 holeDay 重下 xlsx（txtStart=holeDay），补齐后 ready 出 10 个正式点
      expect(first.status).toBe('backfilling')
      expect(fake.urls.some(u => u.includes(`txtStart=${holeDay}`))).toBe(true)
      expect(ready.status).toBe('ready')
      expect(ready.points).toHaveLength(10)
    })
  })
})

describe('东财 SWR 因子重锚定保护与配股复权补齐', () => {
  it('用户在判断东财尾页因子一致性时，重叠全等才通过，无重叠、qfq 缩放或 raw 变化都拒绝', () => {
    // Given 缓存与两组尾页序列
    const days = weekdaysEnding('2026-12-18', 200)
    const cached = days.map((d, i) => ({ date: d, openQ: 10 + i, highQ: 11 + i, lowQ: 9 + i, closeQ: 10.5 + i, closeRaw: 20 + i, volumeShares: 1000 }))
    const tailSame = cached.slice(-10).map(b => ({ ...b }))
    const tailScaled = tailSame.map(b => ({ ...b, closeQ: b.closeQ * 0.5 }))
    const tailRawChanged = tailSame.map((b, i) => i === 0 ? { ...b, closeRaw: b.closeRaw * 1.01 } : b)
    const noOverlap = tailSame.map(b => ({ ...b, date: '2020-01-0' + (days.indexOf(b.date) + 1) }))
    // When 分别做一致性判断
    const ok = isEastmoneyTailFactorConsistent(cached, tailSame)
    const scaledBad = isEastmoneyTailFactorConsistent(cached, tailScaled)
    const rawBad = isEastmoneyTailFactorConsistent(cached, tailRawChanged)
    const emptyBad = isEastmoneyTailFactorConsistent(cached, noOverlap)
    // Then 只有同因子同不复权价的重叠序列通过，其余全部拒绝
    expect(ok).toBe(true)
    expect(scaledBad).toBe(false)
    expect(rawBad).toBe(false)
    expect(emptyBad).toBe(false)
  })

  it('用户在东财 10送10 或分红重锚定发生时放弃小尾页改全量重拉替换缓存，结果与全新全量完全一致无接缝假跌', async () => {
    // Given 200 根日线，缓存用旧 qfq 因子，10:05 后上游全量与尾页 qfq 历史整体按 factor（0.5 或 0.8）重锚定
    const days = weekdaysEnding('2026-12-18', 200)
    const rawLines = makeEmLines(days, 100)
    const oldQfq = makeEmLines(days, 100)
    for (const factor of [0.5, 0.8]) {
      const newQfq = oldQfq.map((l, i) => i < 195 ? { ...l, open: l.open * factor, close: l.close * factor, high: l.high * factor, low: l.low * factor } : l)
      await withTempDir(async (dir) => {
        const fx: FakeUpstreamOptions = { emMode: 'ok', emLinesQfq: oldQfq, emLinesRaw: rawLines }
        const fake = fakeChipUpstream(fx)
        const s = makeServiceOptions(dir, fake.impl, INTRADAY_NOW)
        const svc = new ChipConcentrationService(s.opts)
        // When 先缓存旧因子全量，再切到新因子推进时钟过 SWR TTL 后查询
        const rOld = await svc.getChipConcentration('600519.SH')
        const beforeRefresh = fake.urls.length
        fx.emLinesQfq = newQfq
        s.clock.current = new Date(INTRADAY_NOW.getTime() + 5 * 60_000)
        const rRefreshed = await svc.getChipConcentration('600519.SH')
        const newUrls = fake.urls.slice(beforeRefresh)
        // 全新目录用新因子首次全量计算的基准结果
        const freshFake = fakeChipUpstream({ emMode: 'ok', emLinesQfq: newQfq, emLinesRaw: rawLines })
        const sFresh = makeServiceOptions(join(dir, 'fresh'), freshFake.impl, s.clock.current)
        const freshSvc = new ChipConcentrationService(sFresh.opts)
        const rFresh = await freshSvc.getChipConcentration('600519.SH')
        const finalCached = await svc.cache.readKlines('600519', 'eastmoney')
        const freshCached = await freshSvc.cache.readKlines('600519', 'eastmoney')
        // Then 确实先发小尾页探测再触发全量 lmt=100000 重拉，且 bars 与 points 与全新全量逐字一致（无 39.24 假跌）
        expect(newUrls.some(u => u.includes('lmt=10&'))).toBe(true)
        expect(newUrls.filter(u => u.includes('lmt=100000'))).toHaveLength(2)
        expect(rOld.points).not.toEqual(rFresh.points)
        expect(rRefreshed.points).toEqual(rFresh.points)
        expect(rRefreshed.points[rRefreshed.points.length - 1]?.conc90).toBe(rFresh.points[rFresh.points.length - 1]?.conc90)
        expect(finalCached?.bars).toEqual(freshCached?.bars)
        expect(finalCached?.bars).toHaveLength(200)
      })
    }
  })

  it('用户在东财因子未变时只做小尾页合并写盘而不触发全量重拉', async () => {
    // Given 200 根日线缓存与仅盘中 forming 价微动的尾页
    const days = weekdaysEnding('2026-12-21', 201)
    const lines1 = makeEmLines(days, 100)
    await withTempDir(async (dir) => {
      const fx: FakeUpstreamOptions = { emMode: 'ok', emLinesQfq: lines1, emLinesRaw: lines1 }
      const fake = fakeChipUpstream(fx)
      const s = makeServiceOptions(dir, fake.impl, INTRADAY_NOW)
      const svc = new ChipConcentrationService(s.opts)
      await svc.getChipConcentration('600519.SH')
      const before = fake.urls.length
      const lines2 = lines1.map(l => l.date === '2026-12-21' ? { ...l, close: l.close + 0.5, high: l.high + 0.5 } : l)
      fx.emLinesQfq = lines2
      fx.emLinesRaw = lines2
      s.clock.current = new Date(INTRADAY_NOW.getTime() + 2 * 60_000)
      const r2 = await svc.getChipConcentration('600519.SH')
      const newUrls = fake.urls.slice(before)
      // Then 仅发 2 个 lmt=10 请求，不发 lmt=100000 全量请求
      expect(newUrls.filter(u => u.includes('lmt=10&'))).toHaveLength(2)
      expect(newUrls.filter(u => u.includes('lmt=100000'))).toHaveLength(0)
      expect(r2.live).toBe(true)
      expect(r2.points[r2.points.length - 1]?.date).toBe(tradingDateMs('2026-12-21'))
    })
  })

  it('用户解析东财 F10 配股明细时，按 EX_DIVIDEND_DATEE/ISSUE_PRICE/EVENT_EXPLAIN 解析真实配股比例并过滤坏行', () => {
    // Given 000001 与 000002 的真实字段形态片段（含一条 price=0 坏行）
    const payload = {
      pgmx: [
        { EX_DIVIDEND_DATEE: '2000-11-06 00:00:00', ISSUE_PRICE: 8, EVENT_EXPLAIN: '每10股配3股' },
        { EX_DIVIDEND_DATEE: '1997-07-14 00:00:00', ISSUE_PRICE: 4.5, EVENT_EXPLAIN: '每10股配2.37股' },
        { EX_DIVIDEND_DATEE: '2001-01-05 00:00:00', ISSUE_PRICE: 0, EVENT_EXPLAIN: '每10股配3股' },
      ],
    }
    // When 解析配股明细
    const list = parseEastmoneyRightsIssues(payload)
    // Then 两条有效行按日期升序输出 ratio/price 精确
    expect(list).toEqual([
      { date: '1997-07-14', ratio: 0.237, price: 4.5 },
      { date: '2000-11-06', ratio: 0.3, price: 8 },
    ])
    expect(CHIP_RIGHTS_CACHE_TTL_MS).toBe(24 * 3600_000)
  })

  it('用户在腾讯配股除权日 FHcontent 为空时，用 F10 配股参数代入完整除权参考价得到真实正收益（误差 <1e-12）', () => {
    // Given 前一日 close=10，配股日 10配3@8（ratio=0.3, price=8）raw 收盘 exRef*1.0038，FHcontent 为空
    const prevClose = 10
    const exRef = (prevClose + 0.3 * 8) / 1.3
    const closeR = exRef * 1.0038
    const raw = [
      { date: '2000-11-03', open: 10, high: 10.2, low: 9.8, close: prevClose, volumeLots: 10000 },
      { date: '2000-11-06', open: closeR, high: closeR, low: closeR, close: closeR, volumeLots: 12000 },
      { date: '2000-11-07', open: closeR, high: closeR * 1.01, low: closeR * 0.99, close: closeR * 1.01, volumeLots: 11000 },
    ]
    const rights = [{ date: '2000-11-06', ratio: 0.3, price: 8 }]
    // When 分别不传与传配股参数构造复权序列，并检验尾页合并同公式
    const without = buildTencentForwardAdjustedBars(raw)
    const withRights = buildTencentForwardAdjustedBars(raw, rights)
    const cachedAnchor = buildTencentForwardAdjustedBars(raw.slice(0, 1))
    const tailMerged = mergeTencentTailKlines(cachedAnchor, raw.slice(1), rights)
    // Then 不传配股参数时表象跌幅大；传配股后除权日收益率精确为 0.38%（误差 < 1e-12），非除权日保持原始价格比
    expect(without[1]!.closeQ / without[0]!.closeQ - 1).toBeLessThan(-0.03)
    const rWith = withRights[1]!.closeQ / withRights[0]!.closeQ - 1
    expect(Math.abs(rWith - 0.0038)).toBeLessThan(1e-12)
    const rNonEx = withRights[2]!.closeQ / withRights[1]!.closeQ
    expect(rNonEx).toBeCloseTo(raw[2]!.close / raw[1]!.close, 14)
    expect(tailMerged?.[1]?.closeQ).toBeCloseTo(withRights[1]!.closeQ, 12)
  })

  it('用户在首次走腾讯路径时触发一次 PageAjax 配股拉取并原子落盘 rights 缓存，TTL 内零重复请求且接口故障软降级', async () => {
    // Given 腾讯源股票 K 线 + 计数 PageAjax 的 DI 包装 fetch
    const txDays = weekdaysEnding('2026-12-21', 80)
    await withTempDir(async (dir) => {
      const fake = fakeChipUpstream({ emMode: 'fail-both', txDates: txDays })
      let pageAjaxCalls = 0
      let failRights = false
      const rightsJson = { pgmx: [{ EX_DIVIDEND_DATEE: '2026-11-16 00:00:00', ISSUE_PRICE: 8, EVENT_EXPLAIN: '每10股配3股' }] }
      const wrapped = (async (input: unknown, init?: RequestInit) => {
        const u = String(input)
        if (u.includes('PC_HSF10/BonusFinancing/PageAjax')) {
          pageAjaxCalls += 1
          if (failRights) return new Response('boom', { status: 502 })
          return new Response(JSON.stringify(rightsJson), { status: 200 })
        }
        return fake.impl(input as never, init as never)
      }) as typeof fetch
      const s = makeServiceOptions(dir, wrapped, INTRADAY_NOW)
      const svc = new ChipConcentrationService(s.opts)
      // When 首次拉取后再推进 1 小时（<24h TTL）再拉取
      const r1 = await svc.getChipConcentration('000001.SZ')
      const callsAfterFirst = pageAjaxCalls
      s.clock.current = new Date(INTRADAY_NOW.getTime() + 60 * 60_000)
      const r2 = await svc.getChipConcentration('000001.SZ')
      // Then 首次恰好 1 次 PageAjax 且写入 rights/000001.json，TTL 内第二次 0 新增 PageAjax
      expect(r1.status).toBe('ready')
      expect(r1.source).toBe('tencent')
      expect(callsAfterFirst).toBe(1)
      expect(pageAjaxCalls).toBe(1)
      expect(r2.points.length).toBeGreaterThan(0)
      const saved = JSON.parse(await readFile(join(dir, 'rights', '000001.json'), 'utf8'))
      expect(saved.issues).toEqual([{ date: '2026-11-16', ratio: 0.3, price: 8 }])
      expect(saved.fetchedAtMs).toBeGreaterThan(0)

      // When 另一全新空缓存目录下 PageAjax 持续 502 时软降级
      failRights = true
      const svc2 = new ChipConcentrationService({ ...s.opts, rootDir: join(dir, 'soft'), now: () => s.clock.current })
      const rSoft = await svc2.getChipConcentration('000001.SZ')
      // Then 配股接口失败不阻断行情，仍正常返回 ready
      expect(rSoft.status).toBe('ready')
      expect(rSoft.points.length).toBeGreaterThan(0)
    })
  })

  it('用户检查 kit-cn 的 resolveAuxKeys 接线形态时，cn-etf-rescue 输出与未传 resolveAux 基线逐字一致', async () => {
    // Given 日线与带筹码 resolveAuxKeys 的 cn 工具
    const bars = Array.from({ length: 40 }, (_, i) => {
      const openTime = Date.UTC(2026, 0, 5) + i * DAY_MS
      return { openTime, closeTime: openTime + DAY_MS - 1, open: 10, high: 11, low: 9, close: 10.5, volume: 1000 }
    })
    const baseline = createGetIndicatorsTool({ marketData: { getKlines: async () => bars }, market: 'cn' })
    const wired = createGetIndicatorsTool({
      marketData: { getKlines: async () => bars }, market: 'cn',
      resolveAux: createCnChipResolveAux(async (symbol) => ({
        symbol, mode: 'stock', algorithmVersion: 1, source: 'tencent', status: 'ready',
        points: bars.map(b => ({ date: b.openTime, conc90: 12, conc70: 8 })),
      })),
      resolveAuxKeys: CHIP_CONCENTRATION_AUX_KEYS,
    })
    // When 请求 cn-etf-rescue 与 chip-concentration
    const etf1d = await wired.execute({ symbol: '510300.SH', interval: '1d', indicators: 'cn-etf-rescue' }) as string
    const etf15m = await wired.execute({ symbol: '510300.SH', interval: '15m', indicators: 'cn-etf-rescue' }) as string
    const base1d = await baseline.execute({ symbol: '510300.SH', interval: '1d', indicators: 'cn-etf-rescue' }) as string
    const base15m = await baseline.execute({ symbol: '510300.SH', interval: '15m', indicators: 'cn-etf-rescue' }) as string
    const chip = await wired.execute({ symbol: '510300.SH', interval: '1d', indicators: 'chip-concentration' }) as string
    // Then ETF托底 1d/15m 都与基线逐字相等，筹码集中度正常读数
    expect(etf1d).toBe(base1d)
    expect(etf15m).toBe(base15m)
    expect(chip).toContain('90集中度% latest=12')
  })
})

