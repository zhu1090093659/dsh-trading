/**
 * 图表策略信号计算、TradeRecord 索引对齐与文案本地化单测。
 */
import { describe, expect, it } from 'vitest'
import {
  emaCrossoverStrategy,
  momentum12mStrategy,
  run,
  type CustomStrategyRecord,
  type Kline,
  type StrategyDefinition,
} from '@dshtrading/strategies'
import {
  computeChartSignalMarkers,
  localizeSignalReason,
  projectBacktestToSignalMarkers,
} from '../src/client/chart-signal-compute.ts'

function makeWaveBars(count: number): Kline[] {
  const out: Kline[] = []
  for (let i = 0; i < count; i++) {
    const close = 100 + Math.sin(i / 6) * 18 + i * 0.1
    out.push({
      openTime: 1_700_000_000_000 + i * 86_400_000,
      open: close - 0.5,
      high: close + 2,
      low: close - 2,
      close,
      volume: 1000,
    })
  }
  return out
}

describe('chart-signal-compute', () => {
  it('用户投影内置策略回测结果时：状态机滤除重复入场且盈亏挂在 exitIndex-1 出场点', () => {
    // Given 一组先涨后跌再涨的 K 线，运行 emaCrossoverStrategy 得到完整回测结果
    const bars = makeWaveBars(90)
    const bt = run(bars, emaCrossoverStrategy, { fastPeriod: 5, slowPeriod: 12 }, { includeEquity: false })
    expect(bt.trades.length).toBeGreaterThanOrEqual(1)

    // When 投影为图表信号标记
    const markers = projectBacktestToSignalMarkers(bars, bt, 'EMA Cross') ?? []

    // Then 买卖严格交替、入场点不带未来盈亏、平仓交易按 exitIndex - 1 挂在对应出场标记上
    expect(markers.length).toBeGreaterThanOrEqual(2)
    for (let i = 1; i < markers.length; i++) {
      expect(markers[i]?.action).not.toBe(markers[i - 1]?.action)
    }
    for (const marker of markers) {
      expect(marker.strategyName).toBe('EMA Cross')
      if (marker.action === 'entry') expect(marker.trade).toBeUndefined()
    }
    const firstTrade = bt.trades[0]!
    const exitBarTime = bars[firstTrade.exitIndex - 1]!.openTime
    const matched = markers.find(m => m.action === 'exit' && m.time === exitBarTime)
    expect(matched?.trade).toEqual({
      entryPrice: firstTrade.entryPrice,
      exitPrice: firstTrade.exitPrice,
      returnPercent: firstTrade.returnPercent,
      profit: firstTrade.profit,
      holdingBars: firstTrade.holdingBars,
    })
  })

  it('用户使用含末尾未平仓入场的自定义策略时：末尾入场标记保留，非法序列与执行超时 fail-closed', async () => {
    // Given 一组 10 根 K 线与自定义策略元数据
    const bars = makeWaveBars(10)
    const customDef: StrategyDefinition = {
      id: 'custom-open',
      horizon: 'short',
      name: 'Custom Open',
      summary: 'test',
      params: [],
      compute: () => [],
    }
    const record: CustomStrategyRecord = {
      id: 'custom-open',
      title: 'Custom Open',
      horizon: 'short',
      summary: 'test',
      paramsJson: '[]',
      computeSource: '(bars) => []',
      createdAt: 1,
    }

    // When runner 返回含重复 entry 和末尾未平仓 entry 的信号
    const valid = await computeChartSignalMarkers({
      klines: bars,
      strategy: customDef,
      customRecord: record,
      params: {},
      strategyName: 'Custom Open',
      runner: async () => [
        { index: 2, time: bars[2]!.openTime, action: 'entry', direction: 'long', price: bars[2]!.close, reason: 'open 1' },
        { index: 5, time: bars[5]!.openTime, action: 'exit', direction: 'flat', price: bars[5]!.close, reason: 'close 1' },
        { index: 9, time: bars[9]!.openTime, action: 'entry', direction: 'long', price: bars[9]!.close, reason: 'open tail' },
      ],
    })
    // Then 末尾入场保留且无 trade 未来数据
    expect(valid.error).toBeNull()
    expect(valid.markers).toHaveLength(3)
    expect(valid.markers?.[2]).toMatchObject({ action: 'entry', time: bars[9]!.openTime })
    expect(valid.markers?.[2]?.trade).toBeUndefined()

    // When runner 返回非法信号序列或抛超时错误
    const badSeq = await computeChartSignalMarkers({
      klines: bars,
      strategy: customDef,
      customRecord: record,
      params: {},
      strategyName: 'Custom Open',
      runner: async () => [{ index: 99, time: 1, action: 'entry', direction: 'long', price: 10, reason: 'oob' }],
    })
    const timedOut = await computeChartSignalMarkers({
      klines: bars,
      strategy: customDef,
      customRecord: record,
      params: {},
      strategyName: 'Custom Open',
      runner: async () => { throw new Error('compute timed out') },
    })

    // Then 均 fail-closed 返回 undefined markers 和明确错误原因
    expect(badSeq.markers).toBeUndefined()
    expect(badSeq.error).toBeTruthy()
    expect(timedOut.markers).toBeUndefined()
    expect(timedOut.error).toContain('timed out')
  })

  it('用户本地化动量策略出场原因时：替换 cause 子键且缺译文时回退原文', () => {
    // Given momentum-12m 风格带 cause 的信号
    const sig = {
      reason: 'raw fallback',
      reasonKey: 'strat.momentum-12m.reason.exit',
      reasonParams: { cause: 'momentumNegative', pct: '-4.2', sma: '100.00' },
    }
    const dict: Record<string, string> = {
      'strat.momentum-12m.cause.momentumNegative': 'momentum turned negative',
      'strat.momentum-12m.reason.exit': '{cause} ({pct}% / SMA {sma})',
    }
    const tStrategy = (key: string, params?: Record<string, unknown>): string => {
      const tpl = dict[key]
      if (tpl === undefined) return key
      return tpl.replace(/\{(\w+)\}/g, (m, k: string) => (params && k in params ? String(params[k]) : m))
    }

    // When 分别在有译文与无译文函数时格式化
    const localized = localizeSignalReason(sig, tStrategy)
    const fallback = localizeSignalReason(sig, undefined)

    // Then 有译文时输出完整插值，无译文时回退 strategy.reason 原文
    expect(localized).toBe('momentum turned negative (-4.2% / SMA 100.00)')
    expect(fallback).toBe('raw fallback')
    expect(momentum12mStrategy.id).toBe('momentum-12m')
  })
})
