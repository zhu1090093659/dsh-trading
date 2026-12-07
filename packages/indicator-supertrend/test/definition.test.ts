/**
 * 超级趋势 definition 契约单测：输出与 K 线对齐、warm-up undefined、
 * 趋势翻转行为与 CE-13（tr[period] 不得丢弃）回归。
 */
import { describe, expect, it } from 'vitest'
import { supertrendDefinition } from '../src/client/index.ts'

describe('supertrend definition', () => {
  it('用户计算超级趋势时，输出与 K 线逐条对齐且前 period-1 根为 undefined', () => {
    // Given 40 根平稳上行 K 线与 period=10
    const definition = supertrendDefinition()
    const bars = Array.from({ length: 40 }, (_, index) => ({
      openTime: index * 86400000,
      open: 100,
      high: 101,
      low: 99,
      close: 100 + index * 0.1,
      volume: 1,
    }))
    // When 执行超级趋势计算
    const [upOutput, dnOutput] = definition.compute(bars, { period: 10, mult: 3 })
    // Then 长度逐条对齐，[0..8] 为 undefined，[9] 与 [10] 有值
    expect(upOutput).toBeDefined()
    expect(dnOutput).toBeDefined()
    expect(upOutput!.kind).toBe('area')
    expect(dnOutput!.kind).toBe('area')
    expect(upOutput!.values).toHaveLength(bars.length)
    expect(dnOutput!.values).toHaveLength(bars.length)
    expect(upOutput!.values.slice(0, 9).every(value => value === undefined)).toBe(true)
    expect(upOutput!.values[9]).toBeDefined()
    expect(upOutput!.values[10]).toBeDefined()
  })

  it('用户在上涨转急跌行情中，UP 趋势线低于收盘且跌破后翻转为高于收盘的 DN 阻力线', () => {
    // Given 先涨 30 根后急跌 10 根的 K 线序列
    const definition = supertrendDefinition()
    const bars = Array.from({ length: 40 }, (_, index) => {
      const close = index < 30 ? 100 + index : 130 - (index - 29) * 3
      return { openTime: index, open: close, high: close + 0.5, low: close - 0.5, close, volume: 1 }
    })
    // When 执行超级趋势计算（period=5, mult=2）
    const [upOutput, dnOutput] = definition.compute(bars, { period: 5, mult: 2 })
    // Then 上涨段仅 UP 有值且低于收盘，急跌段翻转为 DN 且高于收盘
    const upValue = upOutput!.values[25]!
    expect(upValue).toBeLessThan(bars[25]!.close)
    expect(dnOutput!.values[25]).toBeUndefined()

    const downValue = dnOutput!.values[39]!
    expect(downValue).toBeGreaterThan(bars[39]!.close)
    expect(upOutput!.values[39]).toBeUndefined()
  })

  it('用户遇到第 period 根巨幅波幅时，Wilder ATR 必须计入 tr[period] 且不得静默丢弃（CE-13）', () => {
    // Given 两组仅第 period=10 根高低波幅不同的下跌序列（hl2 与 close 保持一致）
    const definition = supertrendDefinition()
    const makeBars = (spikeAt10: boolean) => Array.from({ length: 25 }, (_, i) => {
      const close = i < 10 ? 100 : 90 - (i - 10) * 0.5
      if (i === 10 && spikeAt10) {
        return { openTime: i * 86400000, open: 90, high: 150, low: 30, close: 90, volume: 100 }
      }
      return { openTime: i * 86400000, open: close, high: close + 1, low: close - 1, close, volume: 100 }
    })
    // When 分别计算无尖刺与有尖刺序列
    const [upNormal, dnNormal] = definition.compute(makeBars(false), { period: 10, mult: 3 })
    const [upSpike, dnSpike] = definition.compute(makeBars(true), { period: 10, mult: 3 })
    // Then bar 10 的巨大 TR 必须进入 ATR 并影响后续超级趋势轨道
    const valNormal15 = dnNormal!.values[15] ?? upNormal!.values[15]
    const valSpike15 = dnSpike!.values[15] ?? upSpike!.values[15]
    expect(valNormal15).toBeDefined()
    expect(valSpike15).toBeDefined()
    expect(valSpike15).not.toBe(valNormal15)
    expect(Math.abs(valSpike15! - valNormal15!)).toBeGreaterThan(1)
  })

  it('用户传入非法周期或样本不足时，超级趋势全部返回 undefined 且不抛错', () => {
    // Given 5 根 K 线，测试非整数周期与样本不足
    const definition = supertrendDefinition()
    const bars = Array.from({ length: 5 }, (_, i) => ({
      openTime: i * 86400000, open: 100, high: 101, low: 99, close: 100, volume: 1,
    }))
    // When 分别传入 period=2.5 与 period=10
    const [uFrac, dFrac] = definition.compute(bars, { period: 2.5, mult: 3 })
    const [uShort, dShort] = definition.compute(bars, { period: 10, mult: 3 })
    // Then 两组输出全部为 undefined
    expect(uFrac!.values.every(v => v === undefined)).toBe(true)
    expect(dFrac!.values.every(v => v === undefined)).toBe(true)
    expect(uShort!.values.every(v => v === undefined)).toBe(true)
    expect(dShort!.values.every(v => v === undefined)).toBe(true)
  })
})
