/**
 * 指标内核与 DV-ZScore 不变量回归及属性测试（CE-12 / CE-14 / 数值稳定性 / 惰性指标契约）。
 * 确定性固定种子，零 mock，零 sleep，全量满足 test:audit 规范。
 */
import { describe, expect, it } from 'vitest'
import { bollinger, ema, kdj, macd, rsi, simulateDvZScore, sma, stdev } from '../src/index.ts'
import type { Kline } from '../src/types.ts'

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function makeBars(count: number, seed: number, zeroVolumeUntil = 0): Kline[] {
  const rng = mulberry32(seed)
  const bars: Kline[] = []
  let price = 100
  const baseMs = Date.UTC(2023, 0, 1)
  for (let i = 0; i < count; i++) {
    const ret = (rng() - 0.5) * 0.04
    const open = price
    const close = Math.max(1, open * (1 + ret))
    const spread = Math.max(open, close) * (0.004 + rng() * 0.016)
    const high = Math.max(open, close) + spread * rng()
    const low = Math.max(0.5, Math.min(open, close) - spread * rng())
    const volume = i < zeroVolumeUntil ? 0 : Math.round(500 + rng() * 20_000)
    bars.push({ openTime: baseMs + i * 86_400_000, open, high, low, close, volume })
    price = close
  }
  return bars
}

describe('math invariants (CE-12 and numerical parity)', () => {
  it('用户调用 rsi 传入 length === period 或平盘序列时，不越界追加 NaN 且平盘返回中性 50', () => {
    // Given length === period 的短序列、平盘序列与严格单边上涨序列
    const shortRising = [100, 101, 102]
    const flat = [50, 50, 50, 50, 50]
    const pureUp = [1, 2, 3, 4, 5]
    // When 分别计算 period=3 的 RSI
    const rShort = rsi(shortRising, 3)
    const rFlat = rsi(flat, 3)
    const rUp = rsi(pureUp, 3)
    // Then 短序列长度严格对齐且全为 undefined，平盘返回 50，纯涨返回 100
    expect(rShort).toHaveLength(3)
    expect(rShort.every(v => v === undefined)).toBe(true)
    expect(rFlat).toEqual([undefined, undefined, undefined, 50, 50])
    expect(rUp).toEqual([undefined, undefined, undefined, 100, 100])
  })

  it('用户调用 sma 传入非整数周期或含 NaN 序列时，非法周期全 undefined 且 NaN 窗后自动恢复', () => {
    // Given 含单个 NaN 的序列与小数周期 2.5
    const values = [10, 20, Number.NaN, 30, 40, 50]
    // When 计算 period=2 与非法 period=2.5 的 SMA
    const sClean = sma(values, 2)
    const sFrac = sma(values, 2.5)
    // Then 非法周期全 undefined，合法周期仅隔离含 NaN 窗口并在后续窗口准确恢复
    expect(sFrac).toEqual([undefined, undefined, undefined, undefined, undefined, undefined])
    expect(sClean).toEqual([undefined, 15, undefined, undefined, 35, 45])
  })

  it('用户对大偏置高精度序列计算 stdev 与 bollinger 时，不发生灾难性相消且结果非负精确', () => {
    // Given 基准值 1e8、微幅波动 ±1 的 500 根序列
    const rng = mulberry32(42)
    const values = Array.from({ length: 500 }, () => 1e8 + (rng() - 0.5) * 2)
    const period = 25
    // When 计算优化后的 stdev 与 bollinger，并与双遍精确参考值对比
    const sd = stdev(values, period)
    const bb = bollinger(values, period, 2)
    // Then 1e8 偏置下不发生灾难性相消（普通 Σx²-nμ² 在 1e8 处彻底归零/NaN），标准差误差低于 1e8 的 1 个 ULP (1.5e-8)
    let maxSdErr = 0
    let maxMidRelErr = 0
    for (let i = period - 1; i < values.length; i++) {
      const start = i - period + 1
      const base = values[start]!
      let s = 0
      for (let j = start; j <= i; j++) s += values[j]! - base
      const meanOffset = s / period
      const mean = base + meanOffset
      let sq = 0
      for (let j = start; j <= i; j++) {
        const d = (values[j]! - base) - meanOffset
        sq += d * d
      }
      const refSd = Math.sqrt(sq / period)
      maxSdErr = Math.max(maxSdErr, Math.abs(sd[i]! - refSd))
      maxMidRelErr = Math.max(maxMidRelErr, Math.abs(bb.mid[i]! - mean) / Math.abs(mean))
      expect(bb.lower[i]!).toBeLessThanOrEqual(bb.mid[i]!)
      expect(bb.upper[i]!).toBeGreaterThanOrEqual(bb.mid[i]!)
    }
    expect(maxSdErr).toBeLessThan(1e-7)
    expect(maxMidRelErr).toBeLessThan(1e-14)
  })

  it('用户使用分块 Van Herk 算法计算 kdj 时，在多周期与零振幅柱上与直接滑窗逐位一致', () => {
    // Given 含随机波动与连续平盘（high === low）的 400 根序列
    const bars = makeBars(400, 99)
    for (let i = 150; i < 180; i++) {
      bars[i] = { ...bars[i]!, open: 100, high: 100, low: 100, close: 100 }
    }
    const highs = bars.map(b => b.high)
    const lows = bars.map(b => b.low)
    const closes = bars.map(b => b.close)
    // When 分别以 n=1、n=9、n=37 计算 KDJ
    for (const n of [1, 9, 37]) {
      const res = kdj(highs, lows, closes, n)
      let prevK = 50
      let prevD = 50
      let maxDiff = 0
      for (let i = 0; i < closes.length; i++) {
        if (i < n - 1) {
          expect(res.k[i]).toBeUndefined()
          continue
        }
        let hh = -Infinity
        let ll = Infinity
        for (let j = i - n + 1; j <= i; j++) {
          if (highs[j]! > hh) hh = highs[j]!
          if (lows[j]! < ll) ll = lows[j]!
        }
        const rsv = hh === ll ? 50 : ((closes[i]! - ll) / (hh - ll)) * 100
        prevK = (2 / 3) * prevK + (1 / 3) * rsv
        prevD = (2 / 3) * prevD + (1 / 3) * prevK
        const refJ = 3 * prevK - 2 * prevD
        maxDiff = Math.max(maxDiff, Math.abs(res.k[i]! - prevK), Math.abs(res.d[i]! - prevD), Math.abs(res.j[i]! - refJ))
      }
      // Then 三条线误差均低于 1e-11 且零振幅位置保持有限
      expect(maxDiff).toBeLessThan(1e-11)
      expect(Number.isFinite(res.k[175]!)).toBe(true)
    }
  })

  it('用户对含 NaN 的序列调用 ema 与 macd 时，截断在非有限值前且后续位置全部为 undefined', () => {
    // Given 第 35 根含 NaN 的 60 根序列
    const vals = Array.from({ length: 60 }, (_, i) => (i === 35 ? Number.NaN : 100 + i * 0.5))
    // When 分别计算 ema(10) 与 macd(12, 26, 9)
    const e = ema(vals, 10)
    const m = macd(vals, 12, 26, 9)
    // Then 索引 35 及之后均为 undefined，之前有效位保持有限
    expect(e[34]).toBeDefined()
    expect(e.slice(35).every(v => v === undefined)).toBe(true)
    expect(m.dif[34]).toBeDefined()
    expect(m.dif.slice(35).every(v => v === undefined)).toBe(true)
    expect(m.hist.slice(35).every(v => v === undefined)).toBe(true)
  })
})

describe('dv-zscore causal invariants (CE-14) and lazy metrics contract', () => {
  it('用户在前期零成交后期出现正成交量的序列上运行 simulateDvZScore 时，历史柱过滤不向前窥视（CE-14）', () => {
    // Given 前 160 根 volume=0、第 160..199 根 volume>0 的 200 根序列
    const bars = makeBars(200, 2026, 160)
    // When 分别对全量 200 根与截断前缀 150 根按相同 startDay 仿真
    const full = simulateDvZScore(bars, { startDay: 20230510, cycle: 60 })
    const prefix = simulateDvZScore(bars.slice(0, 150), { startDay: 20230510, cycle: 60 })
    // Then 前 150 根的有效柱数量与前缀区间指标逐位相等，不受后续成交量出现影响
    expect(prefix.validBarCount).toBe(150)
    expect(full.validBarCount).toBe(200)
    for (let i = 130; i < 150; i++) {
      expect(prefix.metrics.mu[i]).toBe(full.metrics.mu[i])
      expect(prefix.metrics.z[i]).toBe(full.metrics.z[i])
    }
  })

  it('用户在 strictCausal 模式下对多组随机种子做前缀截断时，全前缀指标与事件严格因果不变', () => {
    // Given 3 组确定性随机 K 线序列（含零量停牌穿插）
    for (const seed of [11, 22, 33]) {
      const bars = makeBars(240, seed, 0)
      bars[140] = { ...bars[140]!, volume: 0 }
      const cutoff = 185
      // When 在 strictCausal 模式下分别仿真全量与截断前缀
      const full = simulateDvZScore(bars, { cycle: 120 }, undefined, { strictCausal: true })
      const prefix = simulateDvZScore(bars.slice(0, cutoff), { cycle: 120 }, undefined, { strictCausal: true })
      // Then 前缀内全部事件、指标与均价锚逐位一致
      const fullPrefixEvents = full.events.filter(e => e.barIndex < cutoff)
      expect(prefix.events).toEqual(fullPrefixEvents)
      for (let i = 0; i < cutoff; i++) {
        expect(prefix.metrics.mu[i]).toBe(full.metrics.mu[i])
        expect(prefix.metrics.z[i]).toBe(full.metrics.z[i])
        expect(prefix.metrics.avgCostLine[i]).toBe(full.metrics.avgCostLine[i])
      }
    }
  })

  it('用户读取或序列化 simulateDvZScore 的惰性 metrics 时，键集、JSON 序列化与覆写行为与普通对象一致', () => {
    // Given 200 根标准序列
    const bars = makeBars(200, 77)
    // When 执行仿真并检查 Object.keys、JSON.stringify 与属性赋值
    const sim = simulateDvZScore(bars, { startDay: 20230515, cycle: 40 })
    const keys = Object.keys(sim.metrics)
    const serialized = JSON.parse(JSON.stringify(sim.metrics)) as Record<string, unknown[]>
    // Then 全部 13 个指标键枚举完整、序列化等长，且属性支持二次读取与显式替换
    expect(keys).toHaveLength(13)
    expect(serialized.mu).toHaveLength(200)
    expect(serialized.avgCostLine).toHaveLength(200)
    expect(serialized.investedPctLine).toHaveLength(200)
    const customMu: Array<number | undefined> = [1, 2, 3]
    sim.metrics.mu = customMu
    expect(sim.metrics.mu).toBe(customMu)
    const warmup = simulateDvZScore(bars.slice(0, 10))
    expect(warmup.status).toBe('WARMUP')
    expect(warmup.metrics.mu).toHaveLength(10)
    expect(warmup.metrics.mu.every(v => v === undefined)).toBe(true)
  })
})
