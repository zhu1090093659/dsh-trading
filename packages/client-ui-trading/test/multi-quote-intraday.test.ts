/**
 * 多股同列纯计算单元测试：分时筛选、VWAP 均价、未来时段 whitespace、
 * 对称包络坐标与市场周期选项。
 */
import { describe, expect, it } from 'vitest'
import type { UTCTimestamp } from 'lightweight-charts'
import {
  INTRADAY_VIEW_INTERVAL,
  buildIntradayWhitespace,
  cellIntervalOptions,
  computeIntradayColorTicks,
  computeIntradayVwap,
  computeSymmetricBounds,
  intradaySessionBreaks,
  intradayVisibleLogicalRange,
  intervalToleranceSec,
  matchSyncedBarIndex,
  resolveCellIntervalForMarket,
  selectIntradayKlines,
} from '../src/client/multi-quote-intraday.ts'
import type { Kline } from '../src/client/types.ts'

function barAt(openTime: number, open: number, high: number, low: number, close: number, volume: number): Kline {
  return { openTime, closeTime: openTime + 59_999, open, high, low, close, volume }
}

describe('multi-quote-intraday（分时纯计算与周期选项）', () => {
  it('用户在股票市场读取多日分钟 K 线时只保留最近一个交易日，crypto 保持完整序列', () => {
    // Given A 股连续两日（Asia/Shanghai 2026-12-01 与 2026-12-02）与加密两天分钟 K 线
    const day1 = Date.UTC(2026, 11, 1, 1, 30) // 09:30 CST
    const day2a = Date.UTC(2026, 11, 2, 1, 30) // 09:30 CST
    const day2b = Date.UTC(2026, 11, 2, 1, 31) // 09:31 CST
    const mixed = [
      barAt(day1, 10, 10.2, 9.9, 10.1, 100),
      barAt(day2a, 10.2, 10.4, 10.1, 10.3, 200),
      barAt(day2b, 10.3, 10.5, 10.2, 10.4, 300),
    ]

    // When 分别按 A 股与加密货币筛选分时序列
    const cnOnly = selectIntradayKlines('cn', mixed)
    const cryptoAll = selectIntradayKlines('crypto', mixed)
    const empty = selectIntradayKlines('us', [])

    // Then A 股只剩 12-02 当日 2 根，crypto 保留全部 3 根，空输入返回空
    expect(cnOnly.map(b => b.openTime)).toEqual([day2a, day2b])
    expect(cryptoAll).toHaveLength(3)
    expect(empty).toEqual([])
  })

  it('用户查看分时均价线时按典型价与成交量加权累计，零量起点不造假均价', () => {
    // Given 第 1 根零成交量，第 2、3 根有典型价与成交量
    const b0 = barAt(1_000_000, 10, 10, 10, 10, 0)
    const b1 = barAt(1_060_000, 10, 12, 9, 9, 100) // typical = (12+9+9)/3 = 10, amt = 1000
    const b2 = barAt(1_120_000, 11, 14, 10, 12, 300) // typical = (14+10+12)/3 = 12, amt = 3600

    // When 计算累计 VWAP
    const vwap = computeIntradayVwap([b0, b1, b2])

    // Then 零量首根返回 undefined，随后两根精确等于 10 与 (1000+3600)/400 = 11.5
    expect(vwap[0]).toBeUndefined()
    expect(vwap[1]).toBeCloseTo(10, 6)
    expect(vwap[2]).toBeCloseTo(11.5, 6)
  })

  it('用户在 A 股上午盘中查看分时图时自动生成午后至收盘的严格递增空白时间戳并跳过午休', () => {
    // Given A 股 11:28 CST（03:28 UTC）的一根 1m bar
    const t1128 = Date.UTC(2026, 11, 2, 3, 28)
    const klines = [barAt(t1128, 17.5, 17.6, 17.4, 17.55, 1000)]

    // When 按 1 分钟步长生成未来交易时段空白锚点
    const ws1m = buildIntradayWhitespace('cn', klines, 1)
    const wsCrypto = buildIntradayWhitespace('crypto', klines, 1)

    // Then 上午剩余 11:29..11:30（2 个点）+ 下午 13:00..15:00（121 个点）= 123 个点且严格递增；crypto 无空白点
    expect(ws1m).toHaveLength(123)
    expect(ws1m[0]).toBe(Math.floor(Date.UTC(2026, 11, 2, 3, 29) / 1000))
    expect(ws1m[1]).toBe(Math.floor(Date.UTC(2026, 11, 2, 3, 30) / 1000))
    expect(ws1m[2]).toBe(Math.floor(Date.UTC(2026, 11, 2, 5, 0) / 1000))
    expect(ws1m[ws1m.length - 1]).toBe(Math.floor(Date.UTC(2026, 11, 2, 7, 0) / 1000))
    for (let i = 1; i < ws1m.length; i++) {
      expect(ws1m[i]!).toBeGreaterThan(ws1m[i - 1]!)
    }
    expect(wsCrypto).toEqual([])
  })

  it('用户在分时图围绕昨收基准对称定标时零轴居中，平盘走势仍保留最小对称包络', () => {
    // Given 昨收 100，一根向上偏 +3（high=103, low=99），另一组全部平盘 100
    const bars = [{ open: 100, high: 103, low: 99, close: 102 }]
    const flatBars = [{ open: 100, high: 100, low: 100, close: 100 }]
    const overlays = [{
      outputs: [
        { key: 'VWAP', kind: 'line' as const, color: '#d97706', values: [104] },
        { key: 'IGNORE', kind: 'line' as const, color: '#000', readoutOnly: true, values: [200] },
      ],
    }]

    // When 计算围绕昨收 100 的对称上下界（忽略 readoutOnly）
    const sym = computeSymmetricBounds(bars, overlays, 100)
    const flatSym = computeSymmetricBounds(flatBars, [], 100)
    const invalidSym = computeSymmetricBounds(bars, [], 0)

    // Then 主图最高 104 决定偏离为 ±4（96..104）；平盘保留 ±0.1%（99.9..100.1）；无效昨收为 null
    expect(sym).toEqual({ minValue: 96, maxValue: 104 })
    expect(flatSym).toEqual({ minValue: 99.9, maxValue: 100.1 })
    expect(invalidSym).toBeNull()
  })

  it('用户在不同市场切换多股格周期时只出现该市场诚实支持的周期，不支持时回退分时', () => {
    // Given global 市场与支持 5 日能力的 cn 市场
    // When 查询主胶囊列、更多下拉与跨市场周期校验
    const globalOpts = cellIntervalOptions('global', undefined)
    const cnOpts = cellIntervalOptions('cn', [{ interval: '1m', maxBars: 2500 }])
    const resolvedGlobal = resolveCellIntervalForMarket('1d', 'global', undefined)
    const resolvedCn = resolveCellIntervalForMarket('5d', 'cn', [{ interval: '1m', maxBars: 2500 }])

    // Then global 主栏仅分时/5m/15m 且无更多，1d 在 global 回退分时；cn 支持 5d 放进更多
    expect(globalOpts).toEqual({ primary: [INTRADAY_VIEW_INTERVAL, '5m', '15m'], more: [] })
    expect(cnOpts.primary).toEqual([INTRADAY_VIEW_INTERVAL, '1d', '1w'])
    expect(cnOpts.more).toContain('5d')
    expect(resolvedGlobal).toBe(INTRADAY_VIEW_INTERVAL)
    expect(resolvedCn).toBe('5d')
  })

  it('用户在分时图计算右槽逻辑范围、5 档分色刻度、午休分界线与跨格十字线时间匹配', () => {
    // Given A 股上午盘中序列 + 午后留白、美股连续序列、以及 5 分钟粒度 bars
    const openCn = Date.UTC(2026, 11, 2, 1, 30) // 09:30 CST
    const midCn = Date.UTC(2026, 11, 2, 3, 28) // 11:28 CST
    const cnBars = [barAt(openCn, 10, 10.2, 9.8, 10, 100), barAt(midCn, 10, 10.3, 9.9, 10.1, 200)]
    const cnWs = buildIntradayWhitespace('cn', cnBars, 1)
    const cnBreaks = intradaySessionBreaks('cn', cnBars, cnWs)

    const usOpen = Date.UTC(2026, 11, 2, 14, 30) // 09:30 NY
    const usBars = [barAt(usOpen, 200, 201, 199, 200.5, 500)]
    const usBreaks = intradaySessionBreaks('us', usBars, buildIntradayWhitespace('us', usBars, 1))

    const range = intradayVisibleLogicalRange(242, 360)
    const ticks = computeIntradayColorTicks({ minValue: 96, maxValue: 104 }, 100)

    const seriesBars = [
      { time: 1000 as UTCTimestamp },
      { time: 1300 as UTCTimestamp },
      { time: 1600 as UTCTimestamp },
    ]

    // When 对对齐与超出容差的时间做二分查找
    const matched = matchSyncedBarIndex(seriesBars, 1250 as UTCTimestamp, intervalToleranceSec('5m'))
    const miss = matchSyncedBarIndex(seriesBars, 2400 as UTCTimestamp, intervalToleranceSec('intraday'))

    // Then 右槽留白范围含 +13 根、5 档分色方向对称、A 股午休落在 13:00 CST、美股无午休、跨格二分匹配精确
    expect(range).toEqual({ from: 0, to: 254 })
    expect(ticks.map(t => ({ price: t.price, dir: t.direction }))).toEqual([
      { price: 104, dir: 'up' },
      { price: 102, dir: 'up' },
      { price: 100, dir: 'flat' },
      { price: 98, dir: 'down' },
      { price: 96, dir: 'down' },
    ])
    expect(cnBreaks).toEqual([Math.floor(Date.UTC(2026, 11, 2, 5, 0) / 1000)])
    expect(usBreaks).toEqual([])
    expect(matched).toBe(1)
    expect(miss).toBeNull()
  })
})
