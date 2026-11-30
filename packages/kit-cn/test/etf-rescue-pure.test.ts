import { describe, expect, it } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import {
  ETF_RESCUE_BASKETS,
  addDays,
  basketScaleAt,
  computeEtfRescuePoints,
  etfListedSince,
  etfScaleAt,
  expectedExchangeCodesAt,
  findEtfRescueBasket,
  hasCompleteExchangeShares,
  isTradingDate,
  normalizeEtfRescueSymbol,
  parseFundNavPayload,
  parseIndexCalibration,
  parseSseEtfShares,
  parseSzseEtfShares,
  parseTencentIndexCloses,
  resolveEtfRescueTarget,
  tradingDateMs,
  type EtfRescueSeries,
} from '../src/etf-rescue.js'

/** 测试用的整数量级：份额 1e12 份 × 净值 1 元/份 = 规模 1e12 元。 */
const SHARES = 1e12
const NAV = 1
/** 指数收盘 1000 点 × k 1e12 元/点 = 流通市值 1e15 元。 */
const CLOSE = 1000
const K = 1e12

const INDEX_CODES = ['000016', '000300', '000510', '000905', '000852', '000688', '399006'] as const

function codesOf(indexCodes: readonly string[]): string[] {
  return ETF_RESCUE_BASKETS.filter((basket) => indexCodes.includes(basket.indexCode)).flatMap((basket) => [...basket.etfs])
}

function byDate(codes: readonly string[], dates: readonly string[], value: number): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {}
  for (const code of codes) {
    const series: Record<string, number> = {}
    for (const date of dates) series[date] = value
    out[code] = series
  }
  return out
}

function ksFor(indexCodes: readonly string[], value = K): Record<string, number> {
  const out: Record<string, number> = {}
  for (const code of indexCodes) out[code] = value
  return out
}

/** 冻结口径的最小可算样本：两日、七个指数都有收盘、每个 ETF 都有份额与净值。 */
function baseSeries(dates: readonly string[]): EtfRescueSeries {
  const allEtfs = codesOf(INDEX_CODES)
  return {
    targetIndexCode: '000300',
    sharesByCode: byDate(allEtfs, dates, SHARES),
    navByCode: byDate(allEtfs, dates, NAV),
    closeByIndex: byDate(INDEX_CODES, dates, CLOSE),
    kByIndex: ksFor(INDEX_CODES),
    startDate: '2023-01-01',
  }
}

/** 造一个真实的 xlsx（zip）归档：单元格全部 inlineStr，与深交所实测形态一致。 */
function xlsxOf(rows: readonly (readonly string[])[]): Uint8Array {
  const columns = ['A', 'B', 'C', 'D']
  const all: (readonly string[])[] = [['日期', '基金代码', '基金简称', '基金规模(份)'], ...rows]
  let body = ''
  for (let index = 0; index < all.length; index += 1) {
    const row = all[index] as readonly string[]
    const rowNumber = index + 1
    let cells = ''
    for (let cellIndex = 0; cellIndex < row.length; cellIndex += 1) {
      const ref = (columns[cellIndex] as string) + rowNumber
      cells += '<c r="' + ref + '" s="2" t="inlineStr"><is><t>' + (row[cellIndex] as string) + '</t></is></c>'
    }
    body += '<row r="' + rowNumber + '">' + cells + '</row>'
  }
  const sheet =
    '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    body +
    '</sheetData></worksheet>'
  return zipSync({ 'xl/worksheets/sheet1.xml': strToU8(sheet), '[Content_Types].xml': strToU8('<Types/>') })
}

describe('上交所 ETF 份额解析', () => {
  it('用户看到 TOT_VOL 按万份换算成份，非白名单代码与坏行被跳过', () => {
    // Given: 上交所 commonQuery 的真实响应骨架（2024-02-05 实测 519 行，这里取三行）
    const payload = {
      result: [
        { STAT_DATE: '2024-02-05', SEC_CODE: '510300', TOT_VOL: '1970688.77' },
        { STAT_DATE: '2024-02-05', SEC_CODE: '600519', TOT_VOL: '9999' },
        { STAT_DATE: '2024-02-05', SEC_CODE: '510050', TOT_VOL: '-' },
      ],
    }

    // When: 解析成份额表
    const shares = parseSseEtfShares(payload)

    // Then: 万份 ×10000 得份，非白名单与非数字行不出现（不补 0）
    expect(shares).toEqual({ '510300': 19706887700 })
  })

  it('用户看到响应缺 result[] 时解析抛错，而不是静默回空表', () => {
    // Given: 上游形态异常的响应（没有 result 数组）
    const payload = { message: 'error' }

    // When/Then: 解析抛错（由网络层映射成 TRADING_UPSTREAM_ERROR）
    expect(() => parseSseEtfShares(payload)).toThrow(/result/)
  })
})

describe('深交所 xlsx 份额解析', () => {
  it('用户看到 inlineStr 单元格被解析，基金代码尾随空格被 trim', () => {
    // Given: 深交所实测形态的 xlsx（inlineStr，无 sharedStrings），代码列带尾随空格
    const xlsx = xlsxOf([
      ['2024-01-05', '159919 ', '沪深300ETF', '1204997623.00'],
      ['2024-01-05', '159001', '货币ETF', '16214101.00'],
      ['N/A', '159915', '创业板ETF', '100'],
    ])

    // When: 解 zip 并解析 sheet1.xml
    const byDateTable = parseSzseEtfShares(xlsx)

    // Then: 白名单代码被 trim 后留 159919；159001 不在白名单、日期非法的行都跳过
    expect(byDateTable).toEqual({ '2024-01-05': { '159919': 1204997623 } })
  })

  it('用户看到归档里没有 sheet1.xml 时抛错（上游形态变了要响亮）', () => {
    // Given: 一个不含 worksheet 成员的 zip
    const broken = zipSync({ 'xl/workbook.xml': strToU8('<workbook/>') })

    // When/Then: 解析抛错
    expect(() => parseSzseEtfShares(broken)).toThrow(/sheet1\.xml/)
  })
})

describe('规模 = 份额 × 净值', () => {
  it('用户看到单只 ETF 规模按份额乘净值计算，缺一侧即不参与（不补 0）', () => {
    // Given: 同一天里 A 有份额与净值、B 只有份额、C 的净值为 0
    const shares = { A: { '2026-11-20': 2e9 }, B: { '2026-11-20': 3e9 }, C: { '2026-11-20': 4e9 } }
    const navs = { A: { '2026-11-20': 1.5 }, B: { '2026-11-19': 1 }, C: { '2026-11-20': 0 } }
    const basket = findEtfRescueBasket('000016')

    // When: 算单只规模与篮子合计
    const scaleA = etfScaleAt('A', '2026-11-20', shares, navs)
    const scaleB = etfScaleAt('B', '2026-11-20', shares, navs)
    const basketScale = basketScaleAt({ ...(basket as NonNullable<typeof basket>), etfs: ['A', 'B', 'C'] }, '2026-11-20', shares, navs)

    // Then: A = 2e9 × 1.5 = 3e9；B 缺净值、C 净值为 0 都不计入合计
    expect(scaleA).toBe(3e9)
    expect(scaleB).toBeUndefined()
    expect(basketScale).toEqual({ scale: 3e9, contributors: 1 })
  })
})

describe('深度与广度公式', () => {
  it('用户看到深度 = 篮子规模 ÷ 指数流通市值，广度 = 六个篮子规模 ÷ 六个指数流通市值', () => {
    // Given: 两日完整三源数据；沪深300 四只 ETF、非300 十一只 ETF、各指数 close 1000 k 1e12
    const series = baseSeries(['2026-11-19', '2026-11-20'])

    // When: 出点
    const points = computeEtfRescuePoints(series)

    // Then: 深度 = 4e12/1e15×100 = 0.4；广度 = 11e12/6e15×100 = 11/60；日期为 UTC 当日 0 点
    expect(points).toHaveLength(2)
    expect(points[0]?.depthPct).toBeCloseTo(0.4, 12)
    expect(points[0]?.breadthPct).toBeCloseTo(11 / 60, 12)
    expect(points[0]?.date).toBe(tradingDateMs('2026-11-19'))
    expect(points[1]?.date).toBe(tradingDateMs('2026-11-20'))
    expect(points[0]?.date).toBeLessThan(points[1]?.date as number)
  })

  it('用户遇到已上市 ETF 缺净值或篮子缺份额时整日不出点，绝不踢掉成员硬算假断崖', () => {
    // Given: 第二日仅 510310 缺净值（但 510310 在 2023-01-01 已上市）、第三日沪深300 全部 ETF 缺份额
    const series = baseSeries(['2026-11-19', '2026-11-20', '2026-11-21'])
    const navByCode = { ...series.navByCode }
    navByCode['510310'] = { '2026-11-19': NAV }
    const sharesByCode = { ...series.sharesByCode }
    for (const code of ['510300', '510310', '510330', '159919']) {
      sharesByCode[code] = { '2026-11-19': SHARES, '2026-11-20': SHARES }
    }

    // When: 出点
    const points = computeEtfRescuePoints({ ...series, navByCode, sharesByCode })

    // Then: 只有三源成员全齐备的 2026-11-19 出点；11-20（缺一只已上市 ETF）与 11-21 均不出点
    expect(points).toHaveLength(1)
    expect(points[0]?.depthPct).toBeCloseTo(0.4, 12)
    expect(points[0]?.date).toBe(tradingDateMs('2026-11-19'))
  })

  it('用户区分「指数未发布」与「指数已发布但缺收盘」：未发布前按五指数出点，已发布后缺收盘则整日不出点', () => {
    // Given: 第一组跨越 000510 发布日（2024-09-20 未发布 vs 2024-09-23 已发布且 A500 ETF 尚未上市）；
    // 第二组在 2026 年 000510 缺 11-19 收盘
    const preDates = ['2024-09-20', '2024-09-23'] as const
    const preEtfs = codesOf(['000016', '000300', '000905', '000852', '000688', '399006'])
    const preSeries: EtfRescueSeries = {
      targetIndexCode: '000300',
      sharesByCode: byDate(preEtfs, preDates, SHARES),
      navByCode: byDate(preEtfs, preDates, NAV),
      closeByIndex: { ...byDate(INDEX_CODES, preDates, CLOSE), '000510': { '2024-09-23': CLOSE } },
      kByIndex: ksFor(INDEX_CODES),
      startDate: '2023-01-01',
    }
    const postSeries = baseSeries(['2026-11-19', '2026-11-20'])
    const postCloses = { ...postSeries.closeByIndex, '000510': { '2026-11-20': CLOSE } }

    // When: 分别出点
    const prePoints = computeEtfRescuePoints(preSeries)
    const postPoints = computeEtfRescuePoints({ ...postSeries, closeByIndex: postCloses })

    // Then: 2024-09-20 按五指数口径正常出点（8e12/5e15×100 = 0.16）；2024-09-23 纳入 000510 市值（8e12/6e15×100）；
    // 而 2026-11-19 在 000510 已发布后缺收盘时整日不出点，只留 11-20
    expect(prePoints).toHaveLength(2)
    expect(prePoints[0]?.breadthPct).toBeCloseTo(0.16, 12)
    expect(prePoints[1]?.breadthPct).toBeCloseTo(8 / 60, 12)
    expect(postPoints.map((point) => point.date)).toEqual([tradingDateMs('2026-11-20')])
  })

  it('用户看到中证A500 三只 ETF 按真实上市日渐次纳入，未上市阶段不影响历史出点', () => {
    // Given: 覆盖 A500 指数发布及三只 ETF 上市节点的五个交易日，每只 ETF 只从各自上市日起有份额与净值
    const dates = ['2024-09-20', '2024-09-23', '2024-10-14', '2024-10-15', '2024-11-15'] as const
    const allEtfs = codesOf(INDEX_CODES)
    const sharesByCode: Record<string, Record<string, number>> = {}
    const navByCode: Record<string, Record<string, number>> = {}
    for (const code of allEtfs) {
      const since = etfListedSince(code)
      const s: Record<string, number> = {}
      const n: Record<string, number> = {}
      for (const dt of dates) {
        if (dt >= since) {
          s[dt] = SHARES
          n[dt] = NAV
        }
      }
      sharesByCode[code] = s
      navByCode[code] = n
    }
    const closeByIndex = byDate(INDEX_CODES, dates, CLOSE)
    closeByIndex['000510'] = {
      '2024-09-23': CLOSE,
      '2024-10-14': CLOSE,
      '2024-10-15': CLOSE,
      '2024-11-15': CLOSE,
    }

    // When: 计算沪深300 序列
    const points = computeEtfRescuePoints({
      targetIndexCode: '000300',
      sharesByCode,
      navByCode,
      closeByIndex,
      kByIndex: ksFor(INDEX_CODES),
    })

    // Then: 5 天全部出点，广度从 5 指数(8/50) → 6 指数无 A500 ETF(8/60) → 9/60 → 10/60 → 11/60 演进
    expect(points).toHaveLength(5)
    expect(points.map((point) => point.breadthPct)).toEqual([
      (8e12 / 5e15) * 100,
      (8e12 / 6e15) * 100,
      (9e12 / 6e15) * 100,
      (10e12 / 6e15) * 100,
      (11e12 / 6e15) * 100,
    ])
  })

  it('用户校验两所份额齐备度时，按日期核对全部已上市成员，少一只或为 0 即判不齐备', () => {
    // Given: 2024-01-05（A500 未上市）、2024-10-15（159338+563360 已上市）、2026-11-25（全 15 只）
    const makeMap = (codes: readonly string[]) => Object.fromEntries(codes.map((code) => [code, SHARES]))
    const sse8 = expectedExchangeCodesAt('sse', '2024-01-05')
    const sse9 = expectedExchangeCodesAt('sse', '2024-10-15')
    const sse10 = expectedExchangeCodesAt('sse', '2026-11-25')
    const szse4 = expectedExchangeCodesAt('szse', '2024-01-05')
    const szse5 = expectedExchangeCodesAt('szse', '2024-10-15')

    // When/Then: 上市日与齐备判定一一对应；少一只或读数为 0 均返回 false
    expect(sse8).toHaveLength(8)
    expect(sse9).toHaveLength(9)
    expect(sse10).toHaveLength(10)
    expect(szse4).toHaveLength(4)
    expect(szse5).toHaveLength(5)
    expect(hasCompleteExchangeShares('sse', '2024-01-05', makeMap(sse8))).toBe(true)
    expect(hasCompleteExchangeShares('szse', '2024-01-05', makeMap(szse4))).toBe(true)
    expect(hasCompleteExchangeShares('sse', '2024-10-15', makeMap(sse9))).toBe(true)
    expect(hasCompleteExchangeShares('szse', '2024-10-15', makeMap(szse5))).toBe(true)
    expect(hasCompleteExchangeShares('sse', '2026-11-25', makeMap(sse10))).toBe(true)
    expect(hasCompleteExchangeShares('sse', '2026-11-25', makeMap(sse10.slice(0, 9)))).toBe(false)
    expect(hasCompleteExchangeShares('sse', '2026-11-25', { ...makeMap(sse10), '510300': 0 })).toBe(false)
  })

  it('用户看到回溯起点之前的日期与终点之后的日期都不出点', () => {
    // Given: 两日数据，但把起点设在第二日
    const series = baseSeries(['2026-11-19', '2026-11-20'])

    // When: 起点 2026-11-20、终点 2026-11-20
    const points = computeEtfRescuePoints({ ...series, startDate: '2026-11-20', endDate: '2026-11-20' })

    // Then: 只剩第二日一个点
    expect(points).toHaveLength(1)
    expect(points[0]?.date).toBe(tradingDateMs('2026-11-20'))
  })

  it('用户遇到单所整所缺席的交易日时不出点，避免画出跨市场断崖', () => {
    // Given: 四日完整底数，其中 11-25 缺全部上交所 ETF、11-27 缺全部深交所 ETF
    const dates = ['2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27'] as const
    const sseSet = new Set(codesOf(INDEX_CODES).filter((code) => code.startsWith('5')))
    const base = baseSeries(dates)
    const sharesByCode: Record<string, Record<string, number>> = {}
    for (const [code, series] of Object.entries(base.sharesByCode)) {
      const next: Record<string, number> = { ...series }
      if (sseSet.has(code)) delete next['2026-11-25']
      else delete next['2026-11-27']
      sharesByCode[code] = next
    }
    const closeByIndex = byDate([...INDEX_CODES, '000985'], dates, CLOSE)
    const kByIndex = ksFor([...INDEX_CODES, '000985'])

    // When: 分别计算中证全指（000985）与沪深300（000300）
    const onAllShare = computeEtfRescuePoints({
      ...base,
      targetIndexCode: '000985',
      sharesByCode,
      closeByIndex,
      kByIndex,
    })
    const onCsi300 = computeEtfRescuePoints({
      ...base,
      targetIndexCode: '000300',
      sharesByCode,
      closeByIndex,
      kByIndex,
    })

    // Then: 任一所整所缺席的 11-25 与 11-27 均不出点，仅保留两所齐备的两日
    expect(onAllShare.map((point) => point.date)).toEqual([
      tradingDateMs('2026-11-24'),
      tradingDateMs('2026-11-26'),
    ])
    expect(onCsi300.map((point) => point.date)).toEqual([
      tradingDateMs('2026-11-24'),
      tradingDateMs('2026-11-26'),
    ])
  })
})

describe('符号解析', () => {
  it('用户用 000300.SH / 000300 / SH000300 三种形态都能映射到沪深300 篮子', () => {
    // Given/When: 三种入参形态
    const forms = ['000300.SH', '000300', 'SH000300']
    const resolved = forms.map((form) => resolveEtfRescueTarget(form))

    // Then: 规范形一致、篮子名一致
    expect(resolved.map((item) => item.symbol)).toEqual(['000300.SH', '000300.SH', '000300.SH'])
    expect(resolved.map((item) => item.basket?.indexCode)).toEqual(['000300', '000300', '000300'])
    expect(resolved.map((item) => item.basket?.depthLabel)).toEqual(['沪深300ETF', '沪深300ETF', '沪深300ETF'])
  })

  it('用户传 sz399006 时映射到创业板指，传个股 600519.SH 时映射为空但符号规范化', () => {
    // Given/When: 深市指数前缀形与一只普通个股
    const index = resolveEtfRescueTarget('sz399006')
    const stock = resolveEtfRescueTarget('600519.SH')

    // Then: 指数命中白名单、个股符号规范化但篮子为空（调用方据此返回空 points）
    expect(index.basket?.indexCode).toBe('399006')
    expect(index.symbol).toBe('399006.SZ')
    expect(stock.basket).toBeUndefined()
    expect(stock.symbol).toBe('600519.SH')
    expect(normalizeEtfRescueSymbol('???')).toBeUndefined()
  })
})

describe('其余上游响应解析', () => {
  it('用户看到基金净值按 FSRQ/DWJZ 解析，Data 为 null 时按空表处理', () => {
    // Given: 两行真实形态的净值 + 一个 Data:null 的响应
    const payload = {
      Data: {
        LSJZList: [
          { FSRQ: '2026-11-20', DWJZ: '4.0286' },
          { FSRQ: '2026-11-19', DWJZ: '4.0594' },
          { FSRQ: '', DWJZ: '1' },
        ],
      },
      ErrCode: 0,
      TotalCount: 2,
    }

    // When/Then: 净值表只留合法行；null 形态不抛错
    expect(parseFundNavPayload(payload)).toEqual({ '2026-11-20': 4.0286, '2026-11-19': 4.0594 })
    expect(parseFundNavPayload({ Data: null })).toEqual({})
  })

  it('用户看到腾讯 K 线取下标 2 作为收盘，qfqday 形态同样解析', () => {
    // Given: day[] 行序 [日期, 开, 收, 高, 低, 量]
    const day = { data: { sh000300: { day: [['2026-11-20', '3925.740', '3954.570', '3961.070', '3894.470', '210744943.000']] } } }
    const qfq = { data: { sh000300: { qfqday: [['2026-11-19', '3900.000', '3880.000', '3910.000', '3870.000', '1']] } } }

    // When/Then: 收盘取 3954.57（不是开盘 3925.74），qfqday 也认
    expect(parseTencentIndexCloses(day, 'sh000300')).toEqual({ '2026-11-20': 3954.57 })
    expect(parseTencentIndexCloses(qfq, 'sh000300')).toEqual({ '2026-11-19': 3880 })
    expect(parseTencentIndexCloses({ data: {} }, 'sh000300')).toEqual({})
  })

  it('用户看到指数标定同时认 stock/get 的 f117÷f43 与 ulist 的 f21÷f2 两种形态', () => {
    // Given: 两个端点的实测骨架（000300 点位 3954.57、流通市值 4.82367490434e13）
    const stockGet = { data: { f43: 395457, f58: '沪深300', f117: 48236749043399.58 } }
    const ulist = { data: { total: 1, diff: [{ f2: 395457, f12: '000300', f14: '沪深300', f21: 48236749043400 }] } }

    // When: 解析两种形态
    const fromStock = parseIndexCalibration(stockGet)
    const fromList = parseIndexCalibration(ulist)

    // Then: 读数同值（差为上游取整），来源留痕
    expect(fromStock?.source).toBe('push2-stock-get')
    expect(fromStock?.close).toBeCloseTo(3954.57, 6)
    expect(fromList?.source).toBe('push2-ulist')
    expect(fromList?.floatMarketCap).toBe(48236749043400)
    expect(fromList?.close).toBe(3954.57)
    expect(parseIndexCalibration({ data: null })).toBeUndefined()
  })

  it('用户看到非法日期不被归一化成合法日，日期加减按 UTC 日历走', () => {
    // Given: 2 月 30 日这种不存在、闰年 2 月 29 日这种存在
    // When/Then: 只有真日期通过；跨月加减保留日历语义
    expect(isTradingDate('2024-02-30')).toBe(false)
    expect(isTradingDate('2024-02-29')).toBe(true)
    expect(addDays('2024-02-28', 2)).toBe('2024-03-01')
    expect(tradingDateMs('2024-02-29')).toBe(Date.UTC(2024, 1, 29))
  })
})

describe('中证全指（000985）深度口径', () => {
  it('用户打开中证全指时，看到它的篮子取七个宽基篮子的并集', () => {
    // Given 冻结白名单
    const union = new Set(ETF_RESCUE_BASKETS.flatMap((basket) => [...basket.etfs]))

    // When 查 000985 的篮子
    const basket = findEtfRescueBasket('000985')

    // Then 有篮子、图例名为全市场宽基ETF、代码集恰好是并集（不含重复）
    expect(basket).toBeDefined()
    expect(basket?.indexName).toBe('中证全指')
    expect(basket?.depthLabel).toBe('全市场宽基ETF')
    expect(basket?.exchange).toBe('sh')
    expect(new Set(basket?.etfs ?? []).size).toBe(union.size)
    expect(new Set(basket?.etfs ?? [])).toEqual(union)
  })

  it('用户在中证全指上看到全市场深度：并集规模合计 ÷ 中证全指流通市值', () => {
    // Given 八条指数都有收盘与 k、十五只 ETF 都有份额与净值
    const dates = ['2026-11-19', '2026-11-20'] as const
    const allEtfs = codesOf(INDEX_CODES)
    const series: EtfRescueSeries = {
      targetIndexCode: '000985',
      sharesByCode: byDate(allEtfs, dates, SHARES),
      navByCode: byDate(allEtfs, dates, NAV),
      closeByIndex: byDate([...INDEX_CODES, '000985'], dates, CLOSE),
      kByIndex: ksFor([...INDEX_CODES, '000985']),
      startDate: '2023-01-01',
    }
    const unionScale = ETF_RESCUE_BASKETS.reduce((sum, basket) => sum + basket.etfs.length * SHARES * NAV, 0)

    // When
    const points = computeEtfRescuePoints(series)

    // Then 深度 = 并集规模 / (k × close) × 100；两个交易日逐条相同
    expect(points).toHaveLength(2)
    for (const point of points) expect(point.depthPct).toBeCloseTo((unionScale / (K * CLOSE)) * 100, 10)
  })

  it('用户在同一张图上换标的时，广度读数不因中证全指参与取数而改变', () => {
    // Given 同时含 000300 与 000985 的样本
    const dates = ['2026-11-19', '2026-11-20'] as const
    const allEtfs = codesOf(INDEX_CODES)
    const closes = byDate([...INDEX_CODES, '000985'], dates, CLOSE)
    const ks = ksFor([...INDEX_CODES, '000985'])
    const shares = byDate(allEtfs, dates, SHARES)
    const navs = byDate(allEtfs, dates, NAV)

    // When 分别按沪深300 与中证全指出点
    const onCsi300 = computeEtfRescuePoints({
      targetIndexCode: '000300', sharesByCode: shares, navByCode: navs, closeByIndex: closes, kByIndex: ks, startDate: '2023-01-01',
    })
    const onAllShare = computeEtfRescuePoints({
      targetIndexCode: '000985', sharesByCode: shares, navByCode: navs, closeByIndex: closes, kByIndex: ks, startDate: '2023-01-01',
    })

    // Then 广度逐条相等（广度口径冻结在除沪深300 外的六个篮子，中证全指不进分母）
    expect(onAllShare.map((point) => point.breadthPct)).toEqual(onCsi300.map((point) => point.breadthPct))
    // 而深度不同：全市场口径把沪深300、上证50、A500 的规模也算进分子
    expect(onAllShare[0]?.depthPct).toBeGreaterThan(onCsi300[0]?.depthPct ?? 0)
  })
})

