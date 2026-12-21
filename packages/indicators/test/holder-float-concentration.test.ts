/**
 * 流通市值筹码集中度（真实股东名册 PIT）预置指标单测：
 * 四桶分类、茅台夹具手算、A+H 分母取整、PIT 次一交易日生效、日/周/月线防未来函数、
 * 多截止日与延迟分母、周末合并、防除零与容差保护、computeAux 契约与工具面读数。
 */
import { describe, expect, it } from 'vitest'
import type { AuxPoint, IndicatorDefinition, Kline } from '../src/index.ts'
import {
  HOLDER_FLOAT_AUX_KEYS,
  HOLDER_MV_BASE_AUX_KEY,
  HOLDER_MV_FREE_INST_AUX_KEY,
  HOLDER_MV_INST_AUX_KEY,
  HOLDER_MV_NORTH_AUX_KEY,
  alignStepValuesToBars,
  buildHolderFloatPitSeries,
  classifyAHolderBucket,
  presetDefinitions,
  type FreeHolderRowInput,
  type HolderFloatPitInput,
  type HolderNumRowInput,
  type HolderFloatPitSeries,
} from '../src/index.ts'
import { createGetIndicatorsTool } from '../src/tool.ts'

const DAY = 86_400_000

const day = (year: number, month: number, date: number): number => Date.UTC(year, month - 1, date)

function holderFloatDefinition(): IndicatorDefinition {
  const definition = presetDefinitions().find(entry => entry.id === 'holder-float-concentration')
  if (definition === undefined) throw new Error('preset holder-float-concentration missing')
  return definition
}

function freeRow(overrides: Partial<FreeHolderRowInput> & { endDate: string; noticeDate: string }): FreeHolderRowInput {
  return {
    rank: 1,
    sharesType: 'A股',
    holderName: '中国贵州茅台酒厂(集团)有限责任公司',
    holderType: '其它',
    holderNewType: '其他',
    holdNum: 1_000,
    ...overrides,
  }
}

function numRow(overrides: Partial<HolderNumRowInput> & { endDate: string; noticeDate: string }): HolderNumRowInput {
  return { holderANum: 1_000, avgFreeAShares: 1_000, ...overrides }
}

function dailyBar(openTime: number): Kline {
  return { openTime, closeTime: openTime + DAY - 1, open: 10, high: 11, low: 9, close: 10.5, volume: 100 }
}

function auxMapFromSeries(series: HolderFloatPitSeries): Record<string, readonly AuxPoint[]> {
  return {
    [HOLDER_MV_INST_AUX_KEY]: series.points.map(p => ({ date: p.date, value: p.instFloatPct })),
    [HOLDER_MV_BASE_AUX_KEY]: series.points.map(p => ({ date: p.date, value: p.baseFloatPct })),
    [HOLDER_MV_FREE_INST_AUX_KEY]: series.points.map(p => ({ date: p.date, value: p.freeInstPct })),
    [HOLDER_MV_NORTH_AUX_KEY]: series.points.map(p => ({ date: p.date, value: p.northFloatPct })),
  }
}

const MAOTAI_TRADING_DAYS = [day(2025, 4, 24), day(2025, 4, 25), day(2025, 4, 28)]
const MAOTAI_SFLOAT = 1_256_700_000
const MAOTAI_NOTICE = '2025-04-25'
const MAOTAI_END = '2025-03-31'

function maotaiRows(): FreeHolderRowInput[] {
  return [
    freeRow({ rank: 1, endDate: MAOTAI_END, noticeDate: MAOTAI_NOTICE, holdNum: 700_000_000 }),
    freeRow({ rank: 2, endDate: MAOTAI_END, noticeDate: MAOTAI_NOTICE, holderName: '香港中央结算有限公司', holdNum: 120_000_000 }),
    freeRow({ rank: 3, endDate: MAOTAI_END, noticeDate: MAOTAI_NOTICE, holderName: '招商中证白酒指数分级证券投资基金', holderType: '证券投资基金', holderNewType: '基金', holdNum: 50_000_000 }),
    freeRow({ rank: 4, endDate: MAOTAI_END, noticeDate: MAOTAI_NOTICE, holderName: '易方达蓝筹精选混合型证券投资基金', holderType: '证券投资基金', holderNewType: '基金', holdNum: 40_000_000 }),
    freeRow({ rank: 5, endDate: MAOTAI_END, noticeDate: MAOTAI_NOTICE, holderName: '中国人寿保险股份有限公司', holderType: '保险公司', holderNewType: '保险', holdNum: 30_000_000 }),
    freeRow({ rank: 6, endDate: MAOTAI_END, noticeDate: MAOTAI_NOTICE, holderName: '全国社保基金一一三组合', holderType: '全国社保基金', holderNewType: '社保', holdNum: 20_000_000 }),
    freeRow({ rank: 7, endDate: MAOTAI_END, noticeDate: MAOTAI_NOTICE, holderName: '中国证券金融股份有限公司', holderType: '券商', holderNewType: '券商', holdNum: 10_000_000 }),
    freeRow({ rank: 8, endDate: MAOTAI_END, noticeDate: MAOTAI_NOTICE, holderName: '贵州省国有资本运营有限责任公司', holderType: '投资公司', holdNum: 15_000_000 }),
    freeRow({ rank: 9, endDate: MAOTAI_END, noticeDate: MAOTAI_NOTICE, holderName: '张三', holderType: '个人', holdNum: 8_000_000 }),
    freeRow({ rank: 10, endDate: MAOTAI_END, noticeDate: MAOTAI_NOTICE, holderName: '员工持股计划', holderType: '员工持股计划', holdNum: 5_000_000 }),
    freeRow({ rank: 11, endDate: MAOTAI_END, noticeDate: MAOTAI_NOTICE, holderName: '第十一名股东', holderType: '个人', holdNum: 4_000_000 }),
    freeRow({ rank: 1, endDate: MAOTAI_END, noticeDate: MAOTAI_NOTICE, sharesType: 'H股', holderName: 'HKSCC NOMINEES LIMITED', holdNum: 999_000_000_000 }),
  ]
}

function maotaiInput(extra: Partial<HolderFloatPitInput> = {}): HolderFloatPitInput {
  return {
    freeHolders: maotaiRows(),
    holderNums: [numRow({ endDate: MAOTAI_END, noticeDate: MAOTAI_NOTICE, holderANum: 1_256_700, avgFreeAShares: 1_000 })],
    tradingDays: MAOTAI_TRADING_DAYS,
    ...extra,
  }
}

describe('股东桶分类 classifyAHolderBucket', () => {
  it('用户看到香港中央结算有限公司时，该行归入北向综合托管桶', () => {
    // Given 北向综合托管户名称（允许名称中带空白）
    const row = { holderName: '香港 中央结算有限公司', holderType: '其它', holderNewType: '其他' }
    // When 调用分类函数
    const bucket = classifyAHolderBucket(row)
    // Then 归入 north
    expect(bucket).toBe('north')
  })

  it('用户看到名称含指数/ETF/交易型开放式/联接基金的基金时，先判为被动盘', () => {
    // Given 茅台前十大里的白酒指数基金与数只被动基金
    const cases = [
      { holderName: '招商中证白酒指数分级证券投资基金', holderType: '证券投资基金', holderNewType: '基金' },
      { holderName: '华夏上证50ETF', holderType: '证券投资基金', holderNewType: '基金' },
      { holderName: '某交易型开放式指数基金', holderType: '证券投资基金', holderNewType: '基金' },
      { holderName: '易方达沪深300联接基金', holderType: '证券投资基金', holderNewType: '基金' },
    ]
    // When 逐条分类
    const buckets = cases.map(entry => classifyAHolderBucket(entry))
    // Then 全部落 passive，不冒充主动机构
    expect(buckets).toEqual(['passive', 'passive', 'passive', 'passive'])
  })

  it('用户看到保险/社保/基金/券商/私募/集合/信托/QFII 时归入主动机构桶', () => {
    // Given 类型白名单与 NEWTYPE 白名单命中行
    const rows = [
      { holderName: '中国人寿保险股份有限公司', holderType: '保险公司', holderNewType: '保险' },
      { holderName: '全国社保基金一一三组合', holderType: '全国社保基金', holderNewType: '社保' },
      { holderName: '某混合型证券投资基金', holderType: '证券投资基金', holderNewType: '基金' },
      { holderName: '某私募基金', holderType: '私募基金', holderNewType: '其他' },
      { holderName: '某集合理财计划', holderType: '集合理财计划', holderNewType: '其他' },
      { holderName: '某信托计划', holderType: '信托计划', holderNewType: '其他' },
      { holderName: '某券商自营', holderType: '其它', holderNewType: '券商' },
      { holderName: '某QFII', holderType: '其它', holderNewType: 'QFII' },
      { holderName: '某保险产品', holderType: '其它', holderNewType: '保险' },
    ]
    // When 逐条分类
    const buckets = rows.map(entry => classifyAHolderBucket(entry))
    // Then 全部归 inst
    expect(buckets).toEqual(new Array(rows.length).fill('inst'))
  })

  it('用户看到投资公司/个人/其它/员工持股计划时归入产业与股东底仓桶', () => {
    // Given 不在主动机构白名单内的 A 股股东
    const rows = [
      { holderName: '厦门瑞庭投资有限公司', holderType: '投资公司', holderNewType: '其他' },
      { holderName: '贵州省国有资本运营有限责任公司', holderType: '投资公司', holderNewType: '其他' },
      { holderName: '张三', holderType: '个人', holderNewType: '个人' },
      { holderName: '某员工持股计划', holderType: '其它', holderNewType: '其他' },
      { holderName: '中国贵州茅台酒厂(集团)有限责任公司', holderType: '其它', holderNewType: '其他' },
    ]
    // When 逐条分类
    const buckets = rows.map(entry => classifyAHolderBucket(entry))
    // Then 全部归 base
    expect(buckets).toEqual(['base', 'base', 'base', 'base', 'base'])
  })

  it('用户看到优先级冲突的名称时，北向优先于被动盘且被动盘优先于主动机构', () => {
    // Given 同时命中多个条件的三行
    const northWins = classifyAHolderBucket({ holderName: '香港中央结算有限公司', holderType: '证券投资基金', holderNewType: '基金' })
    const passiveWins = classifyAHolderBucket({ holderName: '招商中证白酒指数分级证券投资基金', holderType: '保险公司', holderNewType: '保险' })
    const instWins = classifyAHolderBucket({ holderName: '某证券投资基金', holderType: '证券投资基金', holderNewType: '基金' })
    // When/Then 严格按 north > passive > inst > base 判定
    expect(northWins).toBe('north')
    expect(passiveWins).toBe('passive')
    expect(instWins).toBe('inst')
  })
})

describe('PIT 阶梯构建 buildHolderFloatPitSeries', () => {
  it('用户用茅台夹具计算时，四个比例与独立手算一致且被动盘与北向不混入主动机构', () => {
    // Given 包含北向、白酒指数基金、主动机构、产业底仓、H 股托管行与第 11 名股东的十大名册
    const result = buildHolderFloatPitSeries(maotaiInput())
    // When 读取首个生效点
    const point = result.points[0]
    // Then 生效日为公告次一交易日 2025-04-28，四值严格等于手算公式
    expect(result.points).toHaveLength(1)
    expect(point?.date).toBe(day(2025, 4, 28))
    expect(result.latestReportDate).toBe(MAOTAI_END)
    expect(result.latestNoticeDate).toBe(MAOTAI_NOTICE)
    const instSum = 40_000_000 + 30_000_000 + 20_000_000 + 10_000_000
    const baseSum = 700_000_000 + 15_000_000 + 8_000_000 + 5_000_000
    const northSum = 120_000_000
    const freeShares = MAOTAI_SFLOAT - baseSum
    expect(Math.abs((point?.instFloatPct ?? Number.NaN) - (instSum / MAOTAI_SFLOAT) * 100)).toBeLessThan(1e-12)
    expect(Math.abs((point?.baseFloatPct ?? Number.NaN) - (baseSum / MAOTAI_SFLOAT) * 100)).toBeLessThan(1e-12)
    expect(Math.abs((point?.northFloatPct ?? Number.NaN) - (northSum / MAOTAI_SFLOAT) * 100)).toBeLessThan(1e-12)
    expect(Math.abs((point?.freeInstPct ?? Number.NaN) - (instSum / freeShares) * 100)).toBeLessThan(1e-12)
    // Then 若把被动盘或北向混入主动机构，主动机构占比会多出 50m / 120m，实际值不等于错误口径
    expect(Math.abs((point?.instFloatPct ?? Number.NaN) - ((instSum + 50_000_000) / MAOTAI_SFLOAT) * 100)).toBeGreaterThan(1)
    expect(Math.abs((point?.instFloatPct ?? Number.NaN) - ((instSum + northSum) / MAOTAI_SFLOAT) * 100)).toBeGreaterThan(1)
  })

  it('用户看到 H 股行配超大持股数时，它完全不进入任何分子', () => {
    // Given 去掉 H 股行的同源夹具与带 H 股行的夹具
    const withoutH = buildHolderFloatPitSeries(maotaiInput({
      freeHolders: maotaiRows().filter(row => row.sharesType === 'A股'),
    }))
    const withH = buildHolderFloatPitSeries(maotaiInput())
    // When 对比两套输出
    // Then 所有点字段逐位相等，H 股托管行零影响
    expect(withH.points).toEqual(withoutH.points)
    expect(withH.points[0]?.northFloatPct).toBeCloseTo((120_000_000 / MAOTAI_SFLOAT) * 100, 12)
  })

  it('用户用比亚迪式 A+H 分母行时，分母按 A 股户数乘户均取整为 3487068722 股', () => {
    // Given 710967 户 × 4904.68435525137 股的非整数乘积
    const holderANum = 710_967
    const avgFreeAShares = 4904.68435525137
    const rounded = Math.round(holderANum * avgFreeAShares)
    const input: HolderFloatPitInput = {
      freeHolders: [
        freeRow({ endDate: '2026-09-30', noticeDate: '2026-10-24', rank: 1, holderName: '某主动机构', holderType: '证券投资基金', holderNewType: '基金', holdNum: 100_000_000 }),
      ],
      holderNums: [numRow({ endDate: '2026-09-30', noticeDate: '2026-10-24', holderANum, avgFreeAShares })],
      tradingDays: [day(2026, 10, 26)],
    }
    // When 构建序列
    const result = buildHolderFloatPitSeries(input)
    const value = result.points[0]?.instFloatPct ?? Number.NaN
    // Then 分母精确等于 Math.round 后的 3487068722，而非未取整乘积
    expect(rounded).toBe(3_487_068_722)
    expect(Math.abs(value - (100_000_000 / 3_487_068_722) * 100)).toBeLessThan(1e-12)
    // 若误用 A+H 合计分母（比 A 股流通股多 10 亿股），占比会明显偏低
    expect(Math.abs(value - (100_000_000 / (3_487_068_722 + 1_000_000_000)) * 100)).toBeGreaterThan(0.1)
  })

  it('用户看到周六公告时，生效日取严格次一交易日而非公告当日', () => {
    // Given 2026-10-24 周六公告与含 10-23、10-26 的交易日序列
    expect(new Date(day(2026, 10, 24)).getUTCDay()).toBe(6)
    const result = buildHolderFloatPitSeries({
      freeHolders: [
        freeRow({ endDate: '2026-09-30', noticeDate: '2026-10-24', rank: 1, holdNum: 300_000 }),
        freeRow({ endDate: '2026-09-30', noticeDate: '2026-10-24', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 100_000 }),
      ],
      holderNums: [numRow({ endDate: '2026-09-30', noticeDate: '2026-10-24', holderANum: 1_000, avgFreeAShares: 1_000 })],
      tradingDays: [day(2026, 10, 23), day(2026, 10, 26), day(2026, 10, 27)],
    })
    // When 读取唯一生效点
    // Then 日期精确等于 2026-10-26 周一
    expect(result.points).toHaveLength(1)
    expect(result.points[0]?.date).toBe(Date.UTC(2026, 9, 26))
  })

  it('用户看到公告日恰为交易日时，生效日仍取之后的下一个交易日', () => {
    // Given 公告日 2026-10-23 本身也是交易日
    const result = buildHolderFloatPitSeries({
      freeHolders: [freeRow({ endDate: '2026-09-30', noticeDate: '2026-10-23', rank: 1, holdNum: 300_000 })],
      holderNums: [numRow({ endDate: '2026-09-30', noticeDate: '2026-10-23', holderANum: 1_000, avgFreeAShares: 1_000 })],
      tradingDays: [day(2026, 10, 22), day(2026, 10, 23), day(2026, 10, 26)],
    })
    // When 读取生效点
    // Then 生效日不是 10-23 而是 10-26
    expect(result.points[0]?.date).toBe(Date.UTC(2026, 9, 26))
  })

  it('用户看到公告日晚于交易日历最后一天时，本次不提前生效产点', () => {
    // Given 交易日历止于 2026-01-02、公告却在 2026-01-05
    const result = buildHolderFloatPitSeries({
      freeHolders: [freeRow({ endDate: '2025-12-31', noticeDate: '2026-01-05', rank: 1, holdNum: 300_000 })],
      holderNums: [numRow({ endDate: '2025-12-31', noticeDate: '2026-01-05', holderANum: 1_000, avgFreeAShares: 1_000 })],
      tradingDays: [day(2025, 12, 31), day(2026, 1, 2)],
    })
    // When 读取结果
    // Then 无点且不返回 latest 元数据
    expect(result.points).toEqual([])
    expect(result.latestReportDate).toBeUndefined()
    expect(result.latestNoticeDate).toBeUndefined()
  })

  it('用户用真实连接器形态日 K 对齐时，腾讯与东财两种 openTime 都在生效日当天才换阶', () => {
    // Given 上一期公告 2026-10-16 生效 10-19，新公告 2026-10-24 生效 10-26
    const input: HolderFloatPitInput = {
      freeHolders: [
        freeRow({ endDate: '2026-06-30', noticeDate: '2026-10-16', rank: 1, holdNum: 200_000 }),
        freeRow({ endDate: '2026-06-30', noticeDate: '2026-10-16', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 100_000 }),
        freeRow({ endDate: '2026-09-30', noticeDate: '2026-10-24', rank: 1, holdNum: 250_000 }),
        freeRow({ endDate: '2026-09-30', noticeDate: '2026-10-24', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 150_000 }),
        freeRow({ endDate: '2026-09-30', noticeDate: '2026-10-24', rank: 3, holderName: '香港中央结算有限公司', holdNum: 50_000 }),
      ],
      holderNums: [
        numRow({ endDate: '2026-06-30', noticeDate: '2026-10-16', holderANum: 1_000, avgFreeAShares: 1_000 }),
        numRow({ endDate: '2026-09-30', noticeDate: '2026-10-24', holderANum: 1_000, avgFreeAShares: 1_000 }),
      ],
      tradingDays: [day(2026, 10, 16), day(2026, 10, 19), day(2026, 10, 20), day(2026, 10, 23), day(2026, 10, 26)],
    }
    const series = buildHolderFloatPitSeries(input)
    const aux = auxMapFromSeries(series)
    const bars: Kline[] = [
      dailyBar(Date.UTC(2026, 9, 15)),
      dailyBar(Date.UTC(2026, 9, 20)),
      { ...dailyBar(Date.UTC(2026, 9, 22, 16, 0, 0)), closeTime: Date.UTC(2026, 9, 22, 16, 0, 0) + DAY - 1 },
      dailyBar(Date.UTC(2026, 9, 23)),
      { ...dailyBar(Date.UTC(2026, 9, 25, 16, 0, 0)), closeTime: Date.UTC(2026, 9, 25, 16, 0, 0) + DAY - 1 },
    ]
    // When 计算四条输出
    const outputs = holderFloatDefinition().computeAux?.(bars, {}, aux) ?? []
    const inst = outputs[0]?.values ?? []
    // Then 首份披露前 undefined、10-20 与 10-23 用上一期值、10-26 用新值，两种 openTime 一致
    expect(outputs).toHaveLength(4)
    expect(inst).toHaveLength(bars.length)
    expect(inst[0]).toBeUndefined()
    expect(inst[1]).toBeCloseTo(10, 12)
    expect(inst[2]).toBeCloseTo(10, 12)
    expect(inst[3]).toBeCloseTo(10, 12)
    expect(inst[4]).toBeCloseTo(15, 12)
    expect(outputs[1]?.values).toEqual([undefined, 20, 20, 20, 25])
    expect(outputs[2]?.values).toEqual([undefined, 12.5, 12.5, 12.5, 20])
    expect(outputs[3]?.values).toEqual([undefined, 0, 0, 0, 5])
  })

  it('用户看周 K 中间历史柱时，每根取周期末交易日已知的最新阶梯值且长度严格等于 K 线数', () => {
    // Given 两期公告（10-16 生效 10-19、10-30 生效 11-02）与四根真实形态周 K
    const series = buildHolderFloatPitSeries({
      freeHolders: [
        freeRow({ endDate: '2026-06-30', noticeDate: '2026-10-16', rank: 1, holdNum: 200_000 }),
        freeRow({ endDate: '2026-06-30', noticeDate: '2026-10-16', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 100_000 }),
        freeRow({ endDate: '2026-09-30', noticeDate: '2026-10-30', rank: 1, holdNum: 250_000 }),
        freeRow({ endDate: '2026-09-30', noticeDate: '2026-10-30', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 150_000 }),
        freeRow({ endDate: '2026-09-30', noticeDate: '2026-10-30', rank: 3, holderName: '香港中央结算有限公司', holdNum: 50_000 }),
      ],
      holderNums: [
        numRow({ endDate: '2026-06-30', noticeDate: '2026-10-16', holderANum: 1_000, avgFreeAShares: 1_000 }),
        numRow({ endDate: '2026-09-30', noticeDate: '2026-10-30', holderANum: 1_000, avgFreeAShares: 1_000 }),
      ],
      tradingDays: [day(2026, 10, 16), day(2026, 10, 19), day(2026, 10, 23), day(2026, 10, 30), day(2026, 11, 2), day(2026, 11, 6)],
    })
    const weekly = (endFriday: number): Kline => ({
      openTime: endFriday, closeTime: endFriday + 7 * DAY - 1, open: 10, high: 11, low: 9, close: 10.5, volume: 500,
    })
    const bars = [weekly(day(2026, 10, 16)), weekly(day(2026, 10, 23)), weekly(day(2026, 10, 30)), weekly(day(2026, 11, 6))]
    // When 计算周线输出
    const outputs = holderFloatDefinition().computeAux?.(bars, {}, auxMapFromSeries(series)) ?? []
    // Then 中间历史柱（10-23、10-30）取上一期值，11-06 取新值，首根留空，长度等于 4
    expect(outputs[0]?.values).toEqual([undefined, 10, 10, 15])
    expect(outputs[1]?.values).toEqual([undefined, 20, 20, 25])
    expect(outputs[2]?.values).toEqual([undefined, 12.5, 12.5, 20])
    expect(outputs[3]?.values).toEqual([undefined, 0, 0, 5])
    for (const output of outputs) expect(output.values).toHaveLength(bars.length)
  })

  it('用户看月 K 中间历史柱时，按月末交易日取值且不泄露未来值', () => {
    // Given 同一批两期公告与三根真实形态月 K（closeTime 为 +30 天 - 1）
    const series = buildHolderFloatPitSeries({
      freeHolders: [
        freeRow({ endDate: '2026-06-30', noticeDate: '2026-10-16', rank: 1, holdNum: 200_000 }),
        freeRow({ endDate: '2026-06-30', noticeDate: '2026-10-16', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 100_000 }),
        freeRow({ endDate: '2026-09-30', noticeDate: '2026-10-30', rank: 1, holdNum: 250_000 }),
        freeRow({ endDate: '2026-09-30', noticeDate: '2026-10-30', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 150_000 }),
      ],
      holderNums: [
        numRow({ endDate: '2026-06-30', noticeDate: '2026-10-16', holderANum: 1_000, avgFreeAShares: 1_000 }),
        numRow({ endDate: '2026-09-30', noticeDate: '2026-10-30', holderANum: 1_000, avgFreeAShares: 1_000 }),
      ],
      tradingDays: [day(2026, 10, 16), day(2026, 10, 19), day(2026, 10, 30), day(2026, 11, 2), day(2026, 11, 30)],
    })
    const monthly = (endDay: number): Kline => ({
      openTime: endDay, closeTime: endDay + 30 * DAY - 1, open: 10, high: 11, low: 9, close: 10.5, volume: 800,
    })
    const bars = [monthly(day(2026, 9, 30)), monthly(day(2026, 10, 30)), monthly(day(2026, 11, 30))]
    // When 计算月线输出
    const outputs = holderFloatDefinition().computeAux?.(bars, {}, auxMapFromSeries(series)) ?? []
    // Then 9 月留空、10 月中柱取上一期值、11 月取新值，长度等于 3
    expect(outputs[0]?.values).toEqual([undefined, 10, 15])
    expect(outputs[1]?.values).toEqual([undefined, 20, 25])
    expect(outputs[2]?.values).toEqual([undefined, 12.5, 20])
    for (const output of outputs) expect(output.values).toHaveLength(bars.length)
  })

  it('用户看到同一公告披露两个截止日时，取最大报告期且后补更老截止日不倒退也不假跳', () => {
    // Given 2026-03-20 同时公告 2025-12-31 与 2026-02-28 两期，04-10 又补发更老的 2025-12-31 修订
    const input: HolderFloatPitInput = {
      freeHolders: [
        freeRow({ endDate: '2025-12-31', noticeDate: '2026-03-20', rank: 1, holdNum: 100_000 }),
        freeRow({ endDate: '2025-12-31', noticeDate: '2026-03-20', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 100_000 }),
        freeRow({ endDate: '2026-02-28', noticeDate: '2026-03-20', rank: 1, holdNum: 400_000 }),
        freeRow({ endDate: '2026-02-28', noticeDate: '2026-03-20', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 200_000 }),
        freeRow({ endDate: '2026-02-28', noticeDate: '2026-03-20', rank: 3, holderName: '香港中央结算有限公司', holdNum: 100_000 }),
        freeRow({ endDate: '2025-12-31', noticeDate: '2026-04-10', rank: 1, holdNum: 800_000 }),
        freeRow({ endDate: '2025-12-31', noticeDate: '2026-04-10', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 100_000 }),
      ],
      holderNums: [
        numRow({ endDate: '2025-12-31', noticeDate: '2026-03-20', holderANum: 1_000, avgFreeAShares: 1_000 }),
        numRow({ endDate: '2026-02-28', noticeDate: '2026-03-20', holderANum: 2_000, avgFreeAShares: 1_000 }),
      ],
      tradingDays: [day(2026, 3, 20), day(2026, 3, 23), day(2026, 4, 10), day(2026, 4, 13)],
    }
    // When 构建序列
    const result = buildHolderFloatPitSeries(input)
    // Then 只有 03-23 一个点，值来自 2026-02-28 的 sFloatA=200 万，而非旧期 sFloatA=100 万
    expect(result.points).toHaveLength(1)
    expect(result.points[0]?.date).toBe(day(2026, 3, 23))
    expect(result.points[0]?.instFloatPct).toBeCloseTo(10, 12)
    expect(result.points[0]?.baseFloatPct).toBeCloseTo(20, 12)
    expect(result.points[0]?.northFloatPct).toBeCloseTo(5, 12)
    expect(result.points[0]?.freeInstPct).toBeCloseTo(12.5, 12)
    expect(result.latestReportDate).toBe('2026-02-28')
    expect(result.latestNoticeDate).toBe('2026-03-20')
  })

  it('用户看到十大先公告而户数晚公告时，t1 不产点且 t2 用同报告期精确分母补产', () => {
    // Given t1=2026-05-08 只有十大，t2=2026-05-11 才补发同报告期户数行
    const input: HolderFloatPitInput = {
      freeHolders: [
        freeRow({ endDate: '2026-03-31', noticeDate: '2026-05-08', rank: 1, holdNum: 300_000 }),
        freeRow({ endDate: '2026-03-31', noticeDate: '2026-05-08', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 100_000 }),
      ],
      holderNums: [numRow({ endDate: '2026-03-31', noticeDate: '2026-05-11', holderANum: 1_000, avgFreeAShares: 1_000 })],
      tradingDays: [day(2026, 5, 8), day(2026, 5, 11), day(2026, 5, 12)],
    }
    // When 构建序列
    const result = buildHolderFloatPitSeries(input)
    // Then 只在 t2 的次一交易日 05-12 产出一个点，四值用该报告期 sFloatA=100 万
    expect(result.points).toHaveLength(1)
    expect(result.points[0]?.date).toBe(day(2026, 5, 12))
    expect(result.points[0]?.instFloatPct).toBeCloseTo(10, 12)
    expect(result.points[0]?.baseFloatPct).toBeCloseTo(30, 12)
    expect(result.points[0]?.freeInstPct).toBeCloseTo(100_000 / 700_000 * 100, 12)
    expect(result.latestReportDate).toBe('2026-03-31')
    expect(result.latestNoticeDate).toBe('2026-05-11')
  })

  it('用户看到周六与周日两次公告同落周一开盘生效时，合并为单点并取最新值', () => {
    // Given 周六 10-24 与周日 10-25 同报告期不同十大，随后 10-30 再披露新一期
    const input: HolderFloatPitInput = {
      freeHolders: [
        freeRow({ endDate: '2026-09-30', noticeDate: '2026-10-24', rank: 1, holdNum: 200_000 }),
        freeRow({ endDate: '2026-09-30', noticeDate: '2026-10-24', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 100_000 }),
        freeRow({ endDate: '2026-09-30', noticeDate: '2026-10-25', rank: 1, holdNum: 200_000 }),
        freeRow({ endDate: '2026-09-30', noticeDate: '2026-10-25', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 150_000 }),
        freeRow({ endDate: '2026-10-20', noticeDate: '2026-10-30', rank: 1, holdNum: 250_000 }),
        freeRow({ endDate: '2026-10-20', noticeDate: '2026-10-30', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 150_000 }),
      ],
      holderNums: [
        numRow({ endDate: '2026-09-30', noticeDate: '2026-10-24', holderANum: 1_000, avgFreeAShares: 1_000 }),
        numRow({ endDate: '2026-09-30', noticeDate: '2026-10-25', holderANum: 1_000, avgFreeAShares: 1_000 }),
        numRow({ endDate: '2026-10-20', noticeDate: '2026-10-30', holderANum: 1_000, avgFreeAShares: 1_000 }),
      ],
      tradingDays: [day(2026, 10, 23), day(2026, 10, 26), day(2026, 10, 30), day(2026, 11, 2)],
    }
    // When 构建序列
    const result = buildHolderFloatPitSeries(input)
    // Then 合并日只有一个 10-26 点且取周日最新值，随后 11-02 为严格升序第二点
    expect(result.points).toHaveLength(2)
    expect(result.points[0]?.date).toBe(day(2026, 10, 26))
    expect(result.points[0]?.instFloatPct).toBeCloseTo(15, 12)
    expect(result.points[1]?.date).toBe(day(2026, 11, 2))
    expect(result.points[1]?.instFloatPct).toBeCloseTo(15, 12)
    expect(result.points[1]?.date).toBeGreaterThan(result.points[0]?.date ?? 0)
  })

  it('用户看到后续公告比例完全未变时，不产生重复台阶点', () => {
    // Given 06-05 与 06-12 两次公告用同报告期完全相同的十大与户数
    const input: HolderFloatPitInput = {
      freeHolders: [
        freeRow({ endDate: '2026-03-31', noticeDate: '2026-06-05', rank: 1, holdNum: 300_000 }),
        freeRow({ endDate: '2026-03-31', noticeDate: '2026-06-05', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 100_000 }),
        freeRow({ endDate: '2026-03-31', noticeDate: '2026-06-12', rank: 1, holdNum: 300_000 }),
        freeRow({ endDate: '2026-03-31', noticeDate: '2026-06-12', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 100_000 }),
      ],
      holderNums: [
        numRow({ endDate: '2026-03-31', noticeDate: '2026-06-05', holderANum: 1_000, avgFreeAShares: 1_000 }),
        numRow({ endDate: '2026-03-31', noticeDate: '2026-06-12', holderANum: 1_000, avgFreeAShares: 1_000 }),
      ],
      tradingDays: [day(2026, 6, 5), day(2026, 6, 8), day(2026, 6, 12), day(2026, 6, 15)],
    }
    // When 构建序列
    const result = buildHolderFloatPitSeries(input)
    // Then 只有一个点且元数据对应最后产点所属报告期与公告日
    expect(result.points).toHaveLength(1)
    expect(result.points[0]?.date).toBe(day(2026, 6, 8))
    expect(result.latestNoticeDate).toBe('2026-06-05')
  })

  it('用户看到底仓过厚使自由浮筹不足流通股 2% 时，该次不产失真点', () => {
    // Given sFloatA=100 万、baseSum=99 万，freeShares=1 万 < 2 万
    const result = buildHolderFloatPitSeries({
      freeHolders: [freeRow({ endDate: '2026-03-31', noticeDate: '2026-04-10', rank: 1, holdNum: 990_000 })],
      holderNums: [numRow({ endDate: '2026-03-31', noticeDate: '2026-04-10', holderANum: 1_000, avgFreeAShares: 1_000 })],
      tradingDays: [day(2026, 4, 10), day(2026, 4, 13)],
    })
    // When/Then 无点且无 latest 元数据
    expect(result.points).toEqual([])
    expect('latestReportDate' in result).toBe(false)
    expect('latestNoticeDate' in result).toBe(false)
  })

  it('用户看到前十合计超流通股本千分之一以上时，判定分子分母错配并跳过该次', () => {
    // Given sFloatA=100 万、inst+base=110 万 > 100.1 万
    const result = buildHolderFloatPitSeries({
      freeHolders: [
        freeRow({ endDate: '2026-03-31', noticeDate: '2026-04-10', rank: 1, holdNum: 600_000 }),
        freeRow({ endDate: '2026-03-31', noticeDate: '2026-04-10', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 500_000 }),
      ],
      holderNums: [numRow({ endDate: '2026-03-31', noticeDate: '2026-04-10', holderANum: 1_000, avgFreeAShares: 1_000 })],
      tradingDays: [day(2026, 4, 10), day(2026, 4, 13)],
    })
    // When/Then 跳过不产点
    expect(result.points).toEqual([])
    expect(result.latestReportDate).toBeUndefined()
  })

it('用户看到北向持股单独超流通股本上界时不产失真满格点', () => {
    // Given sFloatA=100 万、北向托管行持股 200 万（异常大）
    const result = buildHolderFloatPitSeries({
      freeHolders: [freeRow({ endDate: '2026-03-31', noticeDate: '2026-04-10', rank: 1, holderName: '香港中央结算有限公司', holdNum: 2_000_000 })],
      holderNums: [numRow({ endDate: '2026-03-31', noticeDate: '2026-04-10', holderANum: 1_000, avgFreeAShares: 1_000 })],
      tradingDays: [day(2026, 4, 10), day(2026, 4, 13)],
    })
    // When 计算序列
    // Then 判定分子分母错配跳过本次，不钳成 100% 假读数
    expect(result.points).toEqual([])
    expect(result.latestReportDate).toBeUndefined()
  })

  it('用户看到机构与底仓正常但加北向后三桶总和超上界时同样跳过该次', () => {
    // Given 三桶互斥：机构 40 万、底仓 40 万、北向 40 万合计 120 万 > 100.1 万
    const result = buildHolderFloatPitSeries({
      freeHolders: [
        freeRow({ endDate: '2026-03-31', noticeDate: '2026-04-10', rank: 1, holdNum: 400_000 }),
        freeRow({ endDate: '2026-03-31', noticeDate: '2026-04-10', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 400_000 }),
        freeRow({ endDate: '2026-03-31', noticeDate: '2026-04-10', rank: 3, holderName: '香港中央结算有限公司', holdNum: 400_000 }),
      ],
      holderNums: [numRow({ endDate: '2026-03-31', noticeDate: '2026-04-10', holderANum: 1_000, avgFreeAShares: 1_000 })],
      tradingDays: [day(2026, 4, 10), day(2026, 4, 13)],
    })
    // When/Then 三桶合计超流通股千分之一容差被拦截
    expect(result.points).toEqual([])
  })

  it('用户看到缺失或非法公告日的行时，直接剔除且绝不拿报告期末日兜底', () => {
    // Given 同一报告期的有效户数行，但十大行公告日为空串与非法日期
    const result = buildHolderFloatPitSeries({
      freeHolders: [
        freeRow({ endDate: '2026-03-31', noticeDate: '', rank: 1, holdNum: 300_000 }),
        freeRow({ endDate: '2026-03-31', noticeDate: '2026-02-30', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 100_000 }),
      ],
      holderNums: [numRow({ endDate: '2026-03-31', noticeDate: '2026-04-10', holderANum: 1_000, avgFreeAShares: 1_000 })],
      tradingDays: [day(2026, 3, 31), day(2026, 4, 10), day(2026, 4, 13)],
    })
    // When/Then 没有任何十大可用，序列为空（若用 END_DATE 兜底会误产一个 04-01 点）
    expect(result.points).toEqual([])
    expect(result.latestNoticeDate).toBeUndefined()
  })

  it('用户看到公告日超出报告期末日 10 天以上时剔除，而 10 天内提前披露保留', () => {
    // Given 两套仅公告日与报告期末日间隔不同的行
    const rejected = buildHolderFloatPitSeries({
      freeHolders: [freeRow({ endDate: '2025-03-31', noticeDate: '2025-03-20', rank: 1, holdNum: 300_000 })],
      holderNums: [numRow({ endDate: '2025-03-31', noticeDate: '2025-03-20', holderANum: 1_000, avgFreeAShares: 1_000 })],
      tradingDays: [day(2025, 3, 20), day(2025, 3, 21)],
    })
    const allowed = buildHolderFloatPitSeries({
      freeHolders: [freeRow({ endDate: '2025-03-31', noticeDate: '2025-03-25', rank: 1, holdNum: 300_000 })],
      holderNums: [numRow({ endDate: '2025-03-31', noticeDate: '2025-03-25', holderANum: 1_000, avgFreeAShares: 1_000 })],
      tradingDays: [day(2025, 3, 25), day(2025, 3, 26)],
    })
    // When/Then 间隔 11 天的被剔除，间隔 6 天的保留并在次一交易日 03-26 生效
    expect(rejected.points).toEqual([])
    expect(allowed.points).toHaveLength(1)
    expect(allowed.points[0]?.date).toBe(day(2025, 3, 26))
  })

  it('用户看到非正或非有限的持股数、户数、户均股数时，脏行被剔除不产点', () => {
    // Given 持股数 0/NaN 与户数 0/户均 Infinity 的脏行
    const badHoldRows = buildHolderFloatPitSeries({
      freeHolders: [
        freeRow({ endDate: '2026-03-31', noticeDate: '2026-04-10', rank: 1, holdNum: 0 }),
        freeRow({ endDate: '2026-03-31', noticeDate: '2026-04-10', rank: 2, holdNum: Number.NaN }),
        freeRow({ endDate: '2026-03-31', noticeDate: '2026-04-10', rank: 3, holdNum: Number.POSITIVE_INFINITY }),
      ],
      holderNums: [numRow({ endDate: '2026-03-31', noticeDate: '2026-04-10', holderANum: 1_000, avgFreeAShares: 1_000 })],
      tradingDays: [day(2026, 4, 10), day(2026, 4, 13)],
    })
    const badNumRows = buildHolderFloatPitSeries({
      freeHolders: [freeRow({ endDate: '2026-03-31', noticeDate: '2026-04-10', rank: 1, holdNum: 300_000 })],
      holderNums: [
        numRow({ endDate: '2026-03-31', noticeDate: '2026-04-10', holderANum: 0, avgFreeAShares: 1_000 }),
        numRow({ endDate: '2026-03-31', noticeDate: '2026-04-10', holderANum: 1_000, avgFreeAShares: Number.POSITIVE_INFINITY }),
        numRow({ endDate: '2026-03-31', noticeDate: '2026-04-10', holderANum: Number.NaN, avgFreeAShares: 1_000 }),
      ],
      tradingDays: [day(2026, 4, 10), day(2026, 4, 13)],
    })
    // When/Then 两套都无点
    expect(badHoldRows.points).toEqual([])
    expect(badNumRows.points).toEqual([])
  })
})

describe('computeAux 与 alignStepValuesToBars 契约', () => {
  it('用户拿到四个序列键时，computeAux 按固定顺序返回四条输出且第四条仅读数', () => {
    // Given 四键齐全的日频阶梯点与三根日 K（首根在生效日之前）
    const bars = [dailyBar(day(2026, 10, 23)), dailyBar(day(2026, 10, 26)), dailyBar(day(2026, 10, 27))]
    const aux: Record<string, AuxPoint[]> = {
      [HOLDER_MV_INST_AUX_KEY]: [{ date: day(2026, 10, 26), value: 7.25 }],
      [HOLDER_MV_BASE_AUX_KEY]: [{ date: day(2026, 10, 26), value: 55.5 }],
      [HOLDER_MV_FREE_INST_AUX_KEY]: [{ date: day(2026, 10, 26), value: 16.29 }],
      [HOLDER_MV_NORTH_AUX_KEY]: [{ date: day(2026, 10, 26), value: 9.75 }],
    }
    // When 走 computeAux 入口
    const outputs = holderFloatDefinition().computeAux?.(bars, {}, aux) ?? []
    // Then 四条输出顺序、key、颜色、精度、readoutOnly 与冻结规格一致
    expect(outputs).toHaveLength(4)
    expect(outputs.map(o => o.key)).toEqual(['前十机构流通市值%', '前十底仓流通市值%', '浮筹前十机构占比%', '北向托管流通市值%'])
    expect(outputs.map(o => o.color)).toEqual(['#3b82f6', '#e6a23c', '#8b5cf6', '#14b8a6'])
    expect(outputs.map(o => o.kind)).toEqual(['line', 'line', 'line', 'line'])
    expect(outputs.map(o => o.precision)).toEqual([2, 2, 2, 2])
    expect(outputs[3]?.readoutOnly).toBe(true)
    expect(outputs[0]?.readoutOnly).toBeUndefined()
    // Then 四条 values 长度严格等于 K 线数，首根 undefined，后两根精确对齐且无 NaN/Infinity
    expect(outputs[0]?.values).toEqual([undefined, 7.25, 7.25])
    expect(outputs[1]?.values).toEqual([undefined, 55.5, 55.5])
    expect(outputs[2]?.values).toEqual([undefined, 16.29, 16.29])
    expect(outputs[3]?.values).toEqual([undefined, 9.75, 9.75])
    for (const output of outputs) {
      expect(output.values).toHaveLength(bars.length)
      for (const value of output.values) {
        if (value !== undefined) expect(Number.isFinite(value)).toBe(true)
      }
    }
  })

  it('用户缺任一序列键或该键为空数组时，computeAux 返回空数组而不是半块副图', () => {
    // Given 基准四键序列
    const bars = [dailyBar(day(2026, 10, 26))]
    const full: Record<string, AuxPoint[]> = {
      [HOLDER_MV_INST_AUX_KEY]: [{ date: day(2026, 10, 26), value: 1 }],
      [HOLDER_MV_BASE_AUX_KEY]: [{ date: day(2026, 10, 26), value: 2 }],
      [HOLDER_MV_FREE_INST_AUX_KEY]: [{ date: day(2026, 10, 26), value: 3 }],
      [HOLDER_MV_NORTH_AUX_KEY]: [{ date: day(2026, 10, 26), value: 4 }],
    }
    // When 逐一删除某键或把某键置为空数组
    const results: number[] = []
    for (const key of HOLDER_FLOAT_AUX_KEYS) {
      const missing: Record<string, AuxPoint[]> = {}
      for (const [k, v] of Object.entries(full)) if (k !== key) missing[k] = v
      const empty: Record<string, AuxPoint[]> = { ...full, [key]: [] }
      results.push((holderFloatDefinition().computeAux?.(bars, {}, missing) ?? []).length)
      results.push((holderFloatDefinition().computeAux?.(bars, {}, empty) ?? []).length)
    }
    // Then 八种缺键/空键组合全部返回空输出
    expect(results).toEqual(new Array(8).fill(0))
  })

  it('用户用混合 openTime 形态对齐时，alignStepValuesToBars 取最近历史点并把非有限值落空', () => {
    // Given 腾讯 UTC 00:00 与东财前一日 16:00Z 两种日 K、任意顺序的 bars 与含 NaN 的点
    const points: AuxPoint[] = [
      { date: day(2026, 10, 26), value: 12.5 },
      { date: day(2026, 10, 28), value: Number.NaN },
    ]
    const bars = [
      { openTime: Date.UTC(2026, 9, 25, 16, 0, 0) },
      { openTime: Date.UTC(2026, 9, 26) },
      { openTime: Date.UTC(2026, 9, 26, 16, 0, 0) },
      { openTime: Date.UTC(2026, 9, 28) },
      { openTime: Date.UTC(2026, 9, 23) },
    ]
    // When 调用对齐函数
    const aligned = alignStepValuesToBars(bars, points)
    // Then 长度等于 bars.length，10-26 与 10-27 得 12.5，10-28 的 NaN 点落空，10-23 早于首点落空
    expect(aligned).toHaveLength(bars.length)
    expect(aligned).toEqual([12.5, 12.5, 12.5, undefined, undefined])
  })
})

describe('get_indicators 工具面（cn 市场）', () => {
  const toolBars = [dailyBar(day(2026, 10, 20)), dailyBar(day(2026, 10, 23)), dailyBar(day(2026, 10, 26))]

  function makeTool(options: {
    resolveAux?: ((keys: readonly string[], market: string, symbol: string) => Promise<Record<string, readonly AuxPoint[]> | undefined>) | undefined
    resolveAuxKeys?: readonly string[] | undefined
  } = {}) {
    return createGetIndicatorsTool({
      marketData: { getKlines: async () => toolBars },
      market: 'cn',
      ...(options.resolveAux === undefined ? {} : { resolveAux: options.resolveAux }),
      ...(options.resolveAuxKeys === undefined ? {} : { resolveAuxKeys: options.resolveAuxKeys }),
    })
  }

  function readyAux(): Record<string, readonly AuxPoint[]> {
    return {
      [HOLDER_MV_INST_AUX_KEY]: [{ date: day(2026, 10, 26), value: 7.96 }],
      [HOLDER_MV_BASE_AUX_KEY]: [{ date: day(2026, 10, 26), value: 57.93 }],
      [HOLDER_MV_FREE_INST_AUX_KEY]: [{ date: day(2026, 10, 26), value: 18.91 }],
      [HOLDER_MV_NORTH_AUX_KEY]: [{ date: day(2026, 10, 26), value: 9.55 }],
    }
  }

  it('用户请求日线筹码集中度时，工具输出空参标题、三条实线与北向仅读数行的最新值', async () => {
    // Given 注入 resolveAux 与四个白名单键
    const calls: Array<{ keys: readonly string[]; market: string; symbol: string }> = []
    const tool = makeTool({
      resolveAux: async (keys, market, symbol) => {
        calls.push({ keys, market, symbol })
        return readyAux()
      },
      resolveAuxKeys: [...HOLDER_FLOAT_AUX_KEYS],
    })
    // When 请求 1d 的 holder-float-concentration
    const text = await tool.execute({ symbol: '600519.SH', interval: '1d', indicators: 'holder-float-concentration' }) as string
    // Then 标题无空括号、四条输出均有 latest 读数（含 readoutOnly 的北向线），且白名单键透传
    expect(text).toContain('流通市值筹码集中度:')
    expect(text).not.toContain('流通市值筹码集中度 (')
    expect(text).toContain('前十机构流通市值% latest=7.96')
    expect(text).toContain('前十底仓流通市值% latest=57.93')
    expect(text).toContain('浮筹前十机构占比% latest=18.91')
    expect(text).toContain('北向托管流通市值% latest=9.55')
    expect((text.match(/tail=\[/g) ?? []).length).toBe(4)
    expect(calls).toEqual([{ keys: [...HOLDER_FLOAT_AUX_KEYS], market: 'cn', symbol: '600519.SH' }])
  })

  it('用户请求 15m 级别时，工具给出仅日周月提示且不调用 resolveAux', async () => {
    // Given 记录调用次数的 resolveAux
    let calls = 0
    const tool = makeTool({
      resolveAux: async () => { calls += 1; return readyAux() },
      resolveAuxKeys: [...HOLDER_FLOAT_AUX_KEYS],
    })
    // When 请求 15m 级别
    const text = await tool.execute({ symbol: '600519.SH', interval: '15m', indicators: 'holder-float-concentration' }) as string
    // Then 输出仅日周月提示，resolveAux 零调用
    expect(text).toContain('流通市值筹码集中度: 仅日线/周线/月线（1d/1w/1M）适用，当前级别 15m')
    expect(calls).toBe(0)
  })

  it('用户遇到外部序列未就绪时，工具给出一行如实说明而非零线', async () => {
    // Given resolveAux 返回 undefined
    const tool = makeTool({
      resolveAux: async () => undefined,
      resolveAuxKeys: [...HOLDER_FLOAT_AUX_KEYS],
    })
    // When 请求 1d
    const text = await tool.execute({ symbol: '600519.SH', interval: '1d', indicators: 'holder-float-concentration' }) as string
    // Then 输出未就绪说明，无 latest 行
    expect(text).toContain('流通市值筹码集中度: 外部序列未就绪（仍在回填或未取到数据），本工具面未产出数值')
    expect(text).not.toContain('latest=')
  })

  it('用户请求白名单之外的 cn-etf-rescue 时，注入 resolveAux 与未注入基线的输出逐字相等', async () => {
    // Given 两个工具：一个无 resolveAux，一个带 resolveAux 且白名单只含筹码集中度四键
    const baseline = makeTool()
    const injected = makeTool({
      resolveAux: async () => readyAux(),
      resolveAuxKeys: [...HOLDER_FLOAT_AUX_KEYS],
    })
    // When 分别在 1d 与 15m 请求 cn-etf-rescue
    const baseline1d = await baseline.execute({ symbol: '600519.SH', interval: '1d', indicators: 'cn-etf-rescue' }) as string
    const injected1d = await injected.execute({ symbol: '600519.SH', interval: '1d', indicators: 'cn-etf-rescue' }) as string
    const baseline15m = await baseline.execute({ symbol: '600519.SH', interval: '15m', indicators: 'cn-etf-rescue' }) as string
    const injected15m = await injected.execute({ symbol: '600519.SH', interval: '15m', indicators: 'cn-etf-rescue' }) as string
    // Then 输出逐字相等且保留原 auxUnavailableNote
    expect(injected1d).toBe(baseline1d)
    expect(injected15m).toBe(baseline15m)
    expect(injected1d).toContain('ETF托底: 需要宿主行情副图数据（本工具面不可用）')
  })

  it('用户在没有注入 resolveAux 的工具面请求筹码集中度时，仍给原不可用说明行', async () => {
    // Given 未注入 resolveAux 的 cn 工具
    const tool = makeTool()
    // When 请求 holder-float-concentration
    const text = await tool.execute({ symbol: '600519.SH', interval: '1d', indicators: 'holder-float-concentration' }) as string
    // Then 保留原 auxUnavailableNote 逐字文案
    expect(text).toContain('流通市值筹码集中度: 需要宿主行情副图数据（本工具面不可用）')
    expect(text).not.toContain('latest=')
  })
})

// 保留常量引用，避免未使用导入告警并锚定四键值
describe('预置与 aux 键冻结字面量', () => {
  it('用户读取预置元数据时，id/title/pane/markets/params/defaultApplyScope 与四键字面量一致', () => {
    // Given 预置定义与四键常量
    const definition = holderFloatDefinition()
    // When 读取元数据
    // Then 全部与冻结契约逐字一致
    expect(definition.id).toBe('holder-float-concentration')
    expect(definition.title).toBe('流通市值筹码集中度')
    expect(definition.pane).toBe('sub')
    expect(definition.markets).toEqual(['cn'])
    expect(definition.params).toEqual([])
    expect(definition.defaultApplyScope).toEqual({ cn: { enabled: true, intervals: ['1d', '1w', '1M'] } })
    expect(definition.defaultActive).toBeUndefined()
    expect(definition.aux).toEqual(['holder-mv-inst-pct', 'holder-mv-base-pct', 'holder-mv-free-inst-pct', 'holder-mv-north-pct'])
    expect([...HOLDER_FLOAT_AUX_KEYS]).toEqual(['holder-mv-inst-pct', 'holder-mv-base-pct', 'holder-mv-free-inst-pct', 'holder-mv-north-pct'])
    expect(definition.compute([], {})).toEqual([])
  })
})

describe('PIT 跨期分母回退与阶梯排序复核回归', () => {
  it('用户遇到最新报告期十大先到但户数分母未到时回退用次新已齐备报告期', () => {
    // Given 12-31 十大 01-20 公告而户数未到，09-30 十大 01-10 公告户数 01-20 才公告
    const baseInput: HolderFloatPitInput = {
      freeHolders: [
        freeRow({ endDate: '2024-12-31', noticeDate: '2025-01-20', rank: 1, holdNum: 500_000 }),
        freeRow({ endDate: '2024-12-31', noticeDate: '2025-01-20', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 200_000 }),
        freeRow({ endDate: '2024-09-30', noticeDate: '2025-01-10', rank: 1, holdNum: 300_000 }),
        freeRow({ endDate: '2024-09-30', noticeDate: '2025-01-10', rank: 2, holderName: '某机构', holderType: '券商', holdNum: 100_000 }),
      ],
      holderNums: [numRow({ endDate: '2024-09-30', noticeDate: '2025-01-20', holderANum: 1_000, avgFreeAShares: 1_000 })],
      tradingDays: [day(2025, 1, 10), day(2025, 1, 13), day(2025, 1, 20), day(2025, 1, 21), day(2025, 1, 22)],
    }
    // When 构建序列并补充迟到的 12-31 户数公告
    const fallback = buildHolderFloatPitSeries(baseInput)
    const recovered = buildHolderFloatPitSeries({
      ...baseInput,
      holderNums: [...baseInput.holderNums, numRow({ endDate: '2024-12-31', noticeDate: '2025-01-21', holderANum: 1_000, avgFreeAShares: 1_000 })],
    })
    // Then 01-21 先生效 09-30 的比例（不空窗），12-31 分母公告后 01-22 再跳到 12-31 值
    expect(fallback.points).toHaveLength(1)
    expect(fallback.points[0]?.date).toBe(day(2025, 1, 21))
    expect(fallback.points[0]?.instFloatPct).toBeCloseTo(10, 12)
    expect(fallback.points[0]?.baseFloatPct).toBeCloseTo(30, 12)
    expect(fallback.latestReportDate).toBe('2024-09-30')
    expect(recovered.points).toHaveLength(2)
    expect(recovered.points[1]?.date).toBe(day(2025, 1, 22))
    expect(recovered.points[1]?.instFloatPct).toBeCloseTo(20, 12)
    expect(recovered.latestReportDate).toBe('2024-12-31')
    expect(recovered.latestNoticeDate).toBe('2025-01-21')
  })

  it('用户同公告日披露多期十大而只有较小报告期分母可算时分子分母取同一报告期', () => {
    // Given 同一公告日同时披露 09-30 与 12-31 十大，户数表只有 09-30 行
    const result = buildHolderFloatPitSeries({
      freeHolders: [
        freeRow({ endDate: '2024-09-30', noticeDate: '2025-01-20', rank: 1, holderName: '某机构', holderType: '券商', holdNum: 120_000 }),
        freeRow({ endDate: '2024-12-31', noticeDate: '2025-01-20', rank: 1, holderName: '某机构', holderType: '券商', holdNum: 450_000 }),
      ],
      holderNums: [numRow({ endDate: '2024-09-30', noticeDate: '2025-01-20', holderANum: 1_000, avgFreeAShares: 1_000 })],
      tradingDays: [day(2025, 1, 20), day(2025, 1, 21)],
    })
    // When 取末点
    const last = result.points[0]
    // Then 比例是 12%（09-30 分子除 09-30 分母）而不是跨期混算 45%
    expect(result.points).toHaveLength(1)
    expect(last?.instFloatPct).toBeCloseTo(12, 12)
    expect(last?.instFloatPct).not.toBeCloseTo(45, 6)
    expect(result.latestReportDate).toBe('2024-09-30')
  })

  it('用户传入乱序的阶梯点时先按日期升序再对齐而不返回错点', () => {
    // Given 未排序的三点序列与四根日 K
    const points = [
      { date: day(2026, 10, 28), value: 2 },
      { date: day(2026, 10, 26), value: 1 },
      { date: day(2026, 10, 27), value: 3 },
    ]
    const bars = [25, 26, 27, 28].map(d => dailyBar(day(2026, 10, d)))
    // When 对齐
    const values = alignStepValuesToBars(bars, points)
    // Then 按真实时间顺序取阶梯值且长度等于 bars
    expect(values).toEqual([undefined, 1, 3, 2])
    expect(values).toHaveLength(bars.length)
  })
})

