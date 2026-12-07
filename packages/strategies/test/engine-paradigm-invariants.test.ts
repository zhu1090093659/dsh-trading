/**
 * 回测引擎与六大范式策略不变量及回归测试（CE-12 / 惰性净值契约 / 因果前缀不变性 / 资金与回撤守恒）。
 * 确定性固定种子，零 mock，零 sleep，全量满足 test:audit 规范。
 */
import { describe, expect, it } from 'vitest'
import {
  bollingerReversionStrategy,
  donchianBreakoutStrategy,
  emaCrossoverStrategy,
  momentum12mStrategy,
  rsiReversionStrategy,
  run,
  smaBaselineStrategy,
  strategyParadigms,
} from '../src/index.ts'
import type { Kline, StrategyDefinition } from '../src/types.ts'

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function makeBars(count: number, seed: number): Kline[] {
  const rng = mulberry32(seed)
  const bars: Kline[] = []
  let price = 100
  const baseMs = Date.UTC(2022, 0, 1)
  for (let i = 0; i < count; i++) {
    const ret = (rng() - 0.498) * 0.04
    const open = price
    const close = Math.max(1, open * (1 + ret))
    const spread = Math.max(open, close) * (0.005 + rng() * 0.02)
    const high = Math.max(open, close) + spread * rng()
    const low = Math.max(0.5, Math.min(open, close) - spread * rng())
    bars.push({ openTime: baseMs + i * 86_400_000, open, high, low, close, volume: Math.round(1000 + rng() * 20_000) })
    price = close
  }
  return bars
}

describe('strategy paradigm invariants and CE-12 regression', () => {
  it('用户对 rsiReversion 传入 length === period 或全平盘序列时，不越界且不误触发超卖入场（CE-12）', () => {
    // Given 长度恰好等于 period 的短序列与全平盘序列
    const shortBars = makeBars(4, 10)
    const flatBars: Kline[] = Array.from({ length: 12 }, (_, i) => ({
      openTime: Date.UTC(2024, 0, 1) + i * 86_400_000,
      open: 100, high: 100, low: 100, close: 100, volume: 100,
    }))
    // When 执行 rsiReversionStrategy.compute
    const sShort = rsiReversionStrategy.compute(shortBars, { rsiPeriod: 4, entryThreshold: 30, exitThreshold: 60 })
    const sFlat = rsiReversionStrategy.compute(flatBars, { rsiPeriod: 4, entryThreshold: 30, exitThreshold: 60 })
    // Then 两者均产出空信号且不出现越界 NaN
    expect(sShort).toEqual([])
    expect(sFlat).toEqual([])
  })

  it('用户使用非整除窗口或 n2=1 运行 donchianBreakout 时，输出与直接滑窗扫描逐条一致', () => {
    // Given 300 根随机 K 线与多组非整除 (N1, N2) 参数组合
    const bars = makeBars(300, 314)
    // When 分别运行优化版与直接参考扫描
    for (const [n1, n2] of [[13, 7], [20, 1], [10, 21]] as const) {
      const got = donchianBreakoutStrategy.compute(bars, { lookbackEntry: n1, lookbackExit: n2 })
      const refIdxActions: string[] = []
      let inPos = false
      for (let i = Math.max(n1, n2); i < bars.length; i++) {
        let hh = -Infinity
        for (let j = i - n1; j < i; j++) if (bars[j]!.high > hh) hh = bars[j]!.high
        let ll = Infinity
        for (let j = i - n2; j < i; j++) if (bars[j]!.low < ll) ll = bars[j]!.low
        if (!inPos && bars[i]!.close > hh) { refIdxActions.push(`${i}:entry`); inPos = true }
        else if (inPos && bars[i]!.close < ll) { refIdxActions.push(`${i}:exit`); inPos = false }
      }
      // Then 信号下标与动作逐位一致
      expect(got.map(s => `${s.index}:${s.action}`)).toEqual(refIdxActions)
    }
  })

  it('用户对含 NaN 收盘价的序列运行 bollingerReversion、smaBaseline 与 momentum12m 时，自动隔离坏窗并恢复', () => {
    // Given 中段注入 NaN 的 120 根序列
    const bars = makeBars(120, 271)
    bars[30] = { ...bars[30]!, close: Number.NaN }
    // When 运行三种基于滑窗均值的范式策略
    const bSigs = bollingerReversionStrategy.compute(bars, { period: 10, multiplier: 2 })
    const sSigs = smaBaselineStrategy.compute(bars, { period: 10 })
    const mSigs = momentum12mStrategy.compute(bars, { lookbackBars: 10 })
    // Then 坏窗区间 [30..39] 内不产出任何 NaN 信号，且所有信号价格均为有限数
    for (const sigs of [bSigs, sSigs, mSigs]) {
      expect(sigs.every(s => Number.isFinite(s.price) && (s.index < 30 || s.index >= 40))).toBe(true)
    }
  })

  it('用户对全部六大内置范式做前缀截断时，信号满足严格因果前缀不变性', () => {
    // Given 420 根确定性 K 线与截断点 280
    const bars = makeBars(420, 9001)
    const cutoff = 280
    // When 对每个内置范式分别在全量与截断前缀上计算信号
    for (const strat of strategyParadigms) {
      const defaults: Record<string, number> = {}
      for (const p of strat.params) defaults[p.key] = p.default
      const fullSigs = strat.compute(bars, defaults).filter(s => s.index < cutoff)
      const prefSigs = strat.compute(bars.slice(0, cutoff), defaults)
      // Then 前缀内信号完全一致（无未来函数窥视）
      expect(prefSigs).toEqual(fullSigs)
    }
  })
})

describe('backtest engine lazy equity and accounting invariants', () => {
  it('用户读取、序列化或关闭 backtest 净值曲线时，惰性物化结果与交易指标完全守恒', () => {
    // Given 500 根随机 K 线与布林均值回归策略
    const bars = makeBars(500, 4242)
    // When 分别以默认（惰性 equity）与 includeEquity: false 执行回测
    const res = run(bars, bollingerReversionStrategy, { period: 20, multiplier: 2 })
    const noEq = run(bars, bollingerReversionStrategy, { period: 20, multiplier: 2 }, { includeEquity: false })
    const parsed = JSON.parse(JSON.stringify(res)) as { equity: Array<{ equity: number; drawdownPercent: number }> }
    // Then 指标与末期资金完全一致、惰性净值首尾对齐、全部回撤落在 [-100, 0]
    expect(noEq.metrics).toEqual(res.metrics)
    expect(noEq.finalCapital).toBe(res.finalCapital)
    expect(noEq.equity).toEqual([])
    expect(Object.keys(res)).toEqual(['signals', 'trades', 'equity', 'metrics', 'initialCapital', 'finalCapital'])
    expect(parsed.equity).toHaveLength(bars.length)
    expect(res.equity[res.equity.length - 1]!.equity).toBeCloseTo(res.finalCapital, 10)
    expect(res.equity.every(pt => pt.drawdownPercent <= 0 && pt.drawdownPercent >= -100 && pt.equity > 0)).toBe(true)
    expect(res.metrics.maxDrawdown).toBeCloseTo(Math.min(...res.equity.map(pt => pt.drawdownPercent)), 10)
    const customEq = [{ time: 0, equity: 100, drawdownPercent: 0 }]
    ;(res as { equity: typeof customEq }).equity = customEq
    expect(res.equity).toBe(customEq)
  })

  it('用户传入乱序/重复信号的自定义策略时，引擎自动回退 Map 路径且不破坏资金守恒', () => {
    // Given 故意输出乱序重复下标信号的自定义策略
    const bars = makeBars(40, 1234)
    const custom: StrategyDefinition = {
      id: 'unsorted-test',
      horizon: 'short',
      name: 'unsorted',
      summary: 'unsorted',
      params: [],
      compute(b) {
        return [
          { index: 20, time: b[20]!.openTime, action: 'exit', direction: 'flat', price: b[20]!.close, reason: 'exit' },
          { index: 5, time: b[5]!.openTime, action: 'entry', direction: 'long', price: b[5]!.close, reason: 'entry' },
        ]
      },
    }
    // When 运行回测并触发净值曲线物化
    const res = run(bars, custom)
    // Then 成功撮合 1 笔完整交易（6 进 21 出）且最终资金等于初始资金加该笔盈亏
    expect(res.trades).toHaveLength(1)
    expect(res.trades[0]!.entryIndex).toBe(6)
    expect(res.trades[0]!.exitIndex).toBe(21)
    expect(res.finalCapital).toBeCloseTo(res.initialCapital + res.trades[0]!.profit, 8)
    expect(res.equity[res.equity.length - 1]!.equity).toBeCloseTo(res.finalCapital, 8)
  })

  it('用户在全部六大内置范式上运行回测时，持仓暴露与最大回撤均满足边界不变量', () => {
    // Given 600 根多状态波动 K 线
    const bars = makeBars(600, 6060)
    // When 对 6 个范式逐一运行回测
    for (const strat of [
      donchianBreakoutStrategy,
      bollingerReversionStrategy,
      rsiReversionStrategy,
      emaCrossoverStrategy,
      smaBaselineStrategy,
      momentum12mStrategy,
    ]) {
      const res = run(bars, strat)
      // Then 暴露度 ∈ [0, 100]、胜率 ∈ [0, 100]、最大回撤 ∈ [-100, 0]、资金有限正数
      expect(res.metrics.exposure).toBeGreaterThanOrEqual(0)
      expect(res.metrics.exposure).toBeLessThanOrEqual(100)
      expect(res.metrics.winRate).toBeGreaterThanOrEqual(0)
      expect(res.metrics.winRate).toBeLessThanOrEqual(100)
      expect(res.metrics.maxDrawdown).toBeLessThanOrEqual(0)
      expect(res.metrics.maxDrawdown).toBeGreaterThanOrEqual(-100)
      expect(Number.isFinite(res.finalCapital) && res.finalCapital > 0).toBe(true)
    }
  })
})
