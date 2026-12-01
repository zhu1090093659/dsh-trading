/**
 * DV-ZScore 动态波动率感知分批建仓主图指标单元测试（BDD 规范）：
 * - 预置元数据与默认不激活约定
 * - 模块一/二/三手算精校（ER/N/VWAP/SMA 降级/样本标准差下限/HV/Wilder ATR/VSI/theta）
 * - 冷启动预热（<125 根不出值不买）与停牌零成交剔除（不前向填充）
 * - 第 4 节全部风控门控（预算硬顶、冷却期 2/3 日、ATR 台阶、跳空 3ATR 熔断 3 日、一字跌停、极端波动减速）
 * - 自定义总建仓金额、建仓周期、起始日与连续加码模式
 * - 无未来函数不变量（截断等价）与第 8 节三类行情（震荡/单边阴跌/急跌 V 反）压力测试
 */
import { describe, expect, it } from 'vitest'
import type { Kline } from '../src/index.ts'
import {
  DV_ZSCORE_DEFAULTS,
  DV_ZSCORE_ID,
  DV_ZSCORE_WARMUP_BARS,
  presetDefinitions,
  resolveDvZScoreBaseUnits,
  resolveDvZScoreLotRule,
  simulateDvZScore,
} from '../src/index.ts'

const DAY = 86_400_000
const START_MS = Date.UTC(2025, 0, 2)

function dvDef() {
  const def = presetDefinitions().find(d => d.id === DV_ZSCORE_ID)
  if (def === undefined) throw new Error('dv-zscore preset missing')
  return def
}

function makeBar(index: number, opts: {
  open: number
  high: number
  low: number
  close: number
  volume?: number
}): Kline {
  const openTime = START_MS + index * DAY
  return {
    openTime,
    closeTime: openTime + DAY - 1,
    open: opts.open,
    high: opts.high,
    low: opts.low,
    close: opts.close,
    volume: opts.volume ?? 10_000,
  }
}

function makeRangeBars(
  count: number,
  priceAt: (index: number) => number,
  options: { spread?: number; volumeAt?: (index: number) => number } = {},
): Kline[] {
  const spread = options.spread ?? 0.8
  return Array.from({ length: count }, (_, i) => {
    const close = priceAt(i)
    const prev = i === 0 ? close : priceAt(i - 1)
    const open = (prev + close) / 2
    const high = Math.max(open, close) + spread
    const low = Math.max(0.01, Math.min(open, close) - spread)
    return makeBar(i, {
      open,
      high,
      low,
      close,
      volume: options.volumeAt ? options.volumeAt(i) : 10_000 + (i % 7) * 500,
    })
  })
}

function yyyymmdd(openTime: number): number {
  const d = new Date(openTime)
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate()
}

describe('DV-ZScore 预置定义与默认状态', () => {
  it('用户在指标库查看 DV-ZScore 时，它是主图指标、默认不激活、支持金额与周期等自定义参数', () => {
    // Given: 全量预置指标列表
    const def = dvDef()

    // When: 读取元数据与默认计算输出结构
    const keys = def.params.map(p => p.key)

    // Then: 主图归属、默认不激活、默认按标的独立调参、参数齐全、7 条输出契约正确
    expect(def.id).toBe('dv-zscore')
    expect(def.title).toBe('DV-ZScore')
    expect(def.pane).toBe('main')
    expect(def.defaultActive).toBeUndefined()
    expect(def.symbolScopedParams).toBe(true)
    expect(keys).toEqual(['side', 'triggerMode', 'budget', 'cycle', 'baseUnits', 'startDay', 'continuous'])
    expect(def.params.find(p => p.key === 'side')?.default).toBe(0)
    expect(def.params.find(p => p.key === 'side')?.optionsSource).toBe('long-short')
    expect(def.params.find(p => p.key === 'triggerMode')?.label).toBe('触发时机')
    expect(def.params.find(p => p.key === 'triggerMode')?.default).toBe(1)
    expect(def.params.find(p => p.key === 'triggerMode')?.optionsSource).toBe('trigger-mode')
    expect(def.params.find(p => p.key === 'budget')?.default).toBe(100_000)
    expect(def.params.find(p => p.key === 'budget')?.min).toBe(1)
    expect(def.params.find(p => p.key === 'cycle')?.default).toBe(120)
    expect(def.params.find(p => p.key === 'baseUnits')?.label).toBe('基准份数(0自动)')
    expect(def.params.find(p => p.key === 'baseUnits')?.default).toBe(0)
    expect(def.params.find(p => p.key === 'baseUnits')?.min).toBe(0)
    expect(def.params.find(p => p.key === 'baseUnits')?.max).toBe(50)
    expect(def.params.find(p => p.key === 'continuous')?.optionsSource).toBe('on-off')

    const sample = makeRangeBars(30, i => 100 + i * 0.2)
    const outputs = def.compute(sample, { side: 0, budget: 100_000, cycle: 120, baseUnits: 20, startDay: 0, continuous: 0 })
    expect(outputs).toHaveLength(7)
    expect(outputs.map(o => o.key)).toEqual(['均价锚', '低吸线', '深跌线', '建仓均价', 'Z', 'VSI', '已投%'])
    expect(outputs[1]?.lineStyle).toBe('dashed')
    expect(outputs[1]?.showLastValue).toBe(true)
    expect(outputs[2]?.lineStyle).toBe('dotted')
    expect(outputs[2]?.hideReadout).toBe(true)
    expect(outputs[3]?.showLastValue).toBe(true)
    expect(outputs[4]?.readoutOnly).toBe(true)
    expect(outputs[5]?.readoutOnly).toBe(true)
    expect(outputs[6]?.readoutOnly).toBe(true)
    for (const output of outputs) {
      expect(output.values).toHaveLength(sample.length)
      expect(output.values.every(v => v === undefined)).toBe(true)
    }
  })
})

describe('DV-ZScore 核心数学模型与预处理', () => {
  it('用户遇到不足 125 个有效交易日或混入停牌零成交日时，严格处于 WARMUP 且停牌日不前向填充', () => {
    // Given: 124 根正常日线（少于 125）+ 5 根停牌零成交日线
    const bars124 = makeRangeBars(124, i => 50 + Math.sin(i / 4) * 2)
    bars124.splice(30, 0, makeBar(30, { open: 50, high: 50, low: 50, close: 50, volume: 0 }))
    bars124.splice(80, 0, makeBar(80, { open: 51, high: 51, low: 51, close: 51, volume: 0 }))

    // When: 运行模拟（总长度 126，但有效样本只有 124）
    const warmup = simulateDvZScore(bars124, { budget: 100_000, cycle: 60 })

    // Then: 仍处于 WARMUP，零输出、零买入
    expect(warmup.validBarCount).toBe(124)
    expect(warmup.status).toBe('WARMUP')
    expect(warmup.events).toHaveLength(0)
    expect(warmup.metrics.mu.every(v => v === undefined)).toBe(true)

    // Given: 再追加 1 根有效日线达到 125 根，且保留停牌零成交日
    const bars125 = [...bars124, makeBar(bars124.length, { open: 48, high: 49, low: 47, close: 47.5, volume: 12_000 })]

    // When: 再次模拟
    const active = simulateDvZScore(bars125, { budget: 100_000, cycle: 60 })

    // Then: 第 125 根有效日线退出 WARMUP；两个停牌零成交下标依然是 undefined（不前向填充）
    expect(active.validBarCount).toBe(125)
    expect(active.status).toBe('ACTIVE')
    expect(active.metrics.mu[30]).toBeUndefined()
    expect(active.metrics.mu[80]).toBeUndefined()
    expect(active.metrics.mu[bars125.length - 1]).toBeTypeOf('number')
  })

  it('用户在单边强趋势与平盘震荡间切换时，动态窗口 N 在 10 与 60 间正确伸缩且无量标的退化为 SMA', () => {
    // Given: 140 根先严格横向交替震荡、末段连续单边上涨的无成交量序列（volume = 0）
    const prices: number[] = []
    for (let i = 0; i < 120; i += 1) {
      prices.push(i % 2 === 0 ? 100 : 102)
    }
    for (let i = 120; i < 145; i += 1) {
      prices.push(102 + (i - 120) * 1.5)
    }
    const indexBars = prices.map((c, i) => makeBar(i, { open: c, high: c + 0.5, low: c - 0.5, close: c, volume: 0 }))

    // When: 运行 DV-ZScore（所有 bar volume=0 触发无量指数 SMA 退化分支）
    const res = simulateDvZScore(indexBars, { budget: 100_000, cycle: 30 })

    // Then: 震荡末期（idx=124 仅含 4 根单边）ER 较低、窗口更大；单边 25 日后（idx=144）ER=1 -> N=10 且 mu=近10日SMA
    const nOsc = res.metrics.windowN[124]!
    const nTrend = res.metrics.windowN[144]!
    expect(nOsc).toBeGreaterThan(20)
    expect(nTrend).toBe(DV_ZSCORE_DEFAULTS.nMin)
    const last10Sma = prices.slice(-10).reduce((a, b) => a + b, 0) / 10
    expect(res.metrics.mu[144]).toBeCloseTo(last10Sma, 8)
  })

  it('用户在极低波动横盘标的运行模型时，标准差受 0.005*mu 下限保护且无除零或 NaN', () => {
    // Given: 140 根几近完全平坦的序列（波动 < 0.001），且带有限成交量
    const flatBars = makeRangeBars(140, () => 100, { spread: 0.001 })

    // When: 模拟并检查最后 15 根
    const res = simulateDvZScore(flatBars, { budget: 50_000, cycle: 20 })

    // Then: sigma 被钳在 0.005 * mu 附近，theta 被钳在下限 0.75，全部数字有限
    const lastMu = res.metrics.mu[139]!
    const lastSigma = res.metrics.sigma[139]!
    expect(lastSigma).toBeCloseTo(0.005 * lastMu, 6)
    expect(res.metrics.theta[139]).toBe(DV_ZSCORE_DEFAULTS.thetaMin)
    expect(res.metrics.z[139]).toBeCloseTo((100 - lastMu) / lastSigma, 8)
    for (const val of Object.values(res.metrics).flat()) {
      if (val !== undefined) expect(Number.isFinite(val)).toBe(true)
    }
  })

  it('用户核对手算 Rolling VWAP 与标准差时，N_t-1 自由度、VSI 与 theta 上下界与公式严格吻合', () => {
    // Given: 135 根平滑上涨、第 136 根起稳步波动的序列，核对第 129 根手算值
    const bars = makeRangeBars(136, i => 100 + Math.sin(i / 6) * 3 + i * 0.1)

    // When: 模拟计算
    const res = simulateDvZScore(bars, { budget: 100_000, cycle: 20 })
    const t = 130
    const nT = res.metrics.windowN[t]!

    // Hand-calculate Rolling VWAP & sample stdev (ddof = 1) over [t - nT + 1 .. t]
    let pv = 0
    let vv = 0
    for (let j = t - nT + 1; j <= t; j += 1) {
      const b = bars[j]!
      const tp = (b.high + b.low + b.close) / 3
      pv += tp * b.volume
      vv += b.volume
    }
    const expectedMu = pv / vv
    let sq = 0
    for (let j = t - nT + 1; j <= t; j += 1) {
      const d = bars[j]!.close - expectedMu
      sq += d * d
    }
    const expectedSigma = Math.max(Math.sqrt(sq / (nT - 1)), 0.005 * expectedMu)
    const expectedZ = (bars[t]!.close - expectedMu) / expectedSigma

    // Then: 均价锚、标准差、Z 与 theta 区间完全匹配
    expect(res.metrics.mu[t]).toBeCloseTo(expectedMu, 10)
    expect(res.metrics.sigma[t]).toBeCloseTo(expectedSigma, 10)
    expect(res.metrics.z[t]).toBeCloseTo(expectedZ, 10)
    expect(res.metrics.theta[t]).toBeGreaterThanOrEqual(DV_ZSCORE_DEFAULTS.thetaMin)
    expect(res.metrics.theta[t]).toBeLessThanOrEqual(DV_ZSCORE_DEFAULTS.thetaMax)
  })
})

describe('DV-ZScore 风控门控、自定义参数与因果不变量', () => {
  it('用户自定义总建仓金额与周期时，单笔金额随预算等比例缩放且严格限制在周期内交易', () => {
    // Given: 前 140 根震荡，第 140..155 根温和下跌触发买点，之后 20 根在另一个窗口外下跌
    const bars = makeRangeBars(190, (i) => {
      if (i < 135) return 100 + Math.sin(i / 5) * 2
      if (i < 160) return 100 - (i - 135) * 0.6
      return 85 + Math.sin(i / 4) * 1.5
    })
    const startDay = yyyymmdd(bars[135]!.openTime)

    // When: 固定起始日，分别以 100k 和 300k 预算、以及 25 日周期运行
    const res100 = simulateDvZScore(bars, { budget: 100_000, cycle: 25, baseUnits: 20, startDay, continuous: 0 })
    const res300 = simulateDvZScore(bars, { budget: 300_000, cycle: 25, baseUnits: 20, startDay, continuous: 0 })

    // Then: 买点日期与次数一致，投入金额严格按 3 倍缩放，所有买点均落在 [135, 159] 周期内
    expect(res100.events.length).toBeGreaterThanOrEqual(2)
    expect(res300.events.map(e => e.barIndex)).toEqual(res100.events.map(e => e.barIndex))
    expect(res300.totalInvested).toBeCloseTo(res100.totalInvested * 3, 6)
    for (const ev of res100.events) {
      expect(ev.barIndex).toBeGreaterThanOrEqual(135)
      expect(ev.barIndex).toBeLessThanOrEqual(159)
      expect(ev.orderValue).toBeLessThanOrEqual(0.15 * 100_000 + 1e-9)
    }
  })

  it('用户遇到跳空低开超过 3*ATR 或一字跌停时，触发左尾熔断冻结 3 日并拦截跌停板买入', () => {
    // Given: 135 根正常振幅震荡（ATR ≈ 1.4），第 136 根在较小开盘下封死一字跌停（未触发 3 ATR 跳空），第 141 根大幅跳空低开 (> 3 ATR)
    const bars = makeRangeBars(155, i => 100 + (i % 4 - 1.5) * 0.8, { spread: 0.7 })
    // 第 136 根：前收 101.2，一字跌停开盘/最高/最低/收盘 = 97.5（H === L 且跌于前收，跳空 3.7 < 3 * ATR≈4.8，由一字跌停规则拦截）
    for (let i = 134; i <= 135; i += 1) {
      bars[i] = makeBar(i, { open: 100, high: 102, low: 98.5, close: 100.5, volume: 10_000 })
    }
    bars[136] = makeBar(136, { open: 97.5, high: 97.5, low: 97.5, close: 97.5, volume: 100 })
    // 第 137~140 根回到常态
    for (let i = 137; i <= 140; i += 1) {
      bars[i] = makeBar(i, { open: 100, high: 100.6, low: 99.4, close: 100, volume: 10_000 })
    }
    // 第 141 根：跳空低开 > 3 ATR（前收 100，open=89，3*ATR≈5）并延续低位至 146
    for (let i = 141; i <= 146; i += 1) {
      bars[i] = makeBar(i, { open: 89, high: 89.6, low: 88.4, close: 89, volume: 12_000 })
    }

    // When: 从第 135 根启动建仓
    const res = simulateDvZScore(bars, { budget: 100_000, cycle: 20, startDay: yyyymmdd(bars[135]!.openTime) })

    // Then: 第 136 根被一字跌停拦截；第 141..143 连续 3 日被冻结拦截，解冻后（>=144）才恢复低吸
    expect(res.rejects.limitDown).toBeGreaterThanOrEqual(1)
    expect(res.rejects.frozen).toBeGreaterThanOrEqual(2)
    expect(res.events.some(e => e.barIndex === 136)).toBe(false)
    expect(res.events.some(e => e.barIndex >= 141 && e.barIndex <= 143)).toBe(false)
    expect(res.events.some(e => e.barIndex >= 144)).toBe(true)
  })

  it('用户遇到连续超跌买点时，受冷却期（2/3 日）与 ATR 价格台阶约束拦截扎堆加仓', () => {
    // Given: 130 根震荡后连续下跌，期间穿插横盘小幅反弹测试台阶与冷却期拦截
    const bars = makeRangeBars(160, (i) => {
      if (i < 130) return 100 + Math.sin(i / 5) * 1.2
      if (i === 132 || i === 133) return 95.0 // 连续两天在极接近价位
      if (i >= 134 && i < 142) return 95.0 - (i - 134) * 0.1 // 跌幅不足 0.5 ATR
      return 92 - (i - 142) * 0.8
    }, { spread: 1.0 })

    // When: 从第 130 根起建仓
    const res = simulateDvZScore(bars, { budget: 100_000, cycle: 30, startDay: yyyymmdd(bars[130]!.openTime) })

    // Then: 发生过冷却期和/或价格台阶拦截，任意相邻两次成交间隔 >= 2 个交易日
    expect(res.rejects.cooldown + res.rejects.priceStep).toBeGreaterThan(0)
    for (let k = 1; k < res.events.length; k += 1) {
      const prev = res.events[k - 1]!
      const curr = res.events[k]!
      const minGap = curr.vsi > 1.25 ? 3 : 2
      expect(curr.validIndex - prev.validIndex).toBeGreaterThanOrEqual(minGap)
    }
  })

  it('用户在极端恐慌态（VSI > 2.0）下，未出现下跌减速时拦截，出现振幅收窄或收盘承接时放行', () => {
    // Given: 140 根极窄幅波动（spread 0.2），随后第 141..143 根突现剧烈恐慌大跌（VSI >> 2.0）
    // 第 141..142 根振幅放大且收在最低点附近（既未收窄也无承接 -> 拦截）；第 143 根深跌后 TR 收窄且收盘承接 >= 0.30 -> 放行
    const bars = makeRangeBars(150, i => (i < 140 ? 100 + (i % 2) * 0.15 : 100), { spread: 0.2 })
    bars[141] = makeBar(141, { open: 99.5, high: 99.8, low: 92.0, close: 92.1, volume: 30_000 })
    bars[142] = makeBar(142, { open: 92.0, high: 95.0, low: 85.0, close: 85.2, volume: 40_000 })
    bars[143] = makeBar(143, { open: 84.0, high: 84.2, low: 75.5, close: 78.8, volume: 12_000 })

    // When: 从第 140 根运行收盘确认模式（当日 141..142 才进入恐慌放大态，143 收窄减速）
    const res = simulateDvZScore(bars, { triggerMode: 0, budget: 100_000, cycle: 15, startDay: yyyymmdd(bars[140]!.openTime) })

    // Then: 第 141/142 根均处于恐慌且未减速而被拦截，第 143 根因 TR 收窄且收盘位置 >= 0.30 放行
    expect(res.rejects.panicDecel).toBeGreaterThanOrEqual(1)
    expect(res.events.some(e => e.barIndex === 141 || e.barIndex === 142)).toBe(false)
    expect(res.events.some(e => e.barIndex === 143 && e.regime === '极端恐慌')).toBe(true)
  })

  it('用户将连续加码模式设为开或打满总预算时，倍率按幂函数计算且满仓后切换为 ACCUMULATION_COMPLETE', () => {
    // Given: 连续深跌场景，设总预算 50000、基准份数 5（单份 10000，单笔上限 7500），快速打满预算
    const bars = makeRangeBars(180, (i) => {
      if (i < 130) return 100 + Math.sin(i / 4) * 1.5
      return 100 - (i - 130) * 1.4
    }, { spread: 0.7 })
    const startDay = yyyymmdd(bars[130]!.openTime)

    // When: 开启连续模式且小份数打满预算
    const res = simulateDvZScore(bars, { budget: 30_000, cycle: 50, baseUnits: 5, startDay, continuous: 1 })

    // Then: 倍率包含非整数阶梯小数且 <= 3.0，资金打满后停止下单并标为 ACCUMULATION_COMPLETE
    expect(res.continuous).toBe(true)
    expect(res.status).toBe('ACCUMULATION_COMPLETE')
    expect(res.cashRemaining).toBe(0)
    expect(res.totalInvested).toBeCloseTo(30_000, 6)
    for (const ev of res.events) {
      expect(ev.multiplier).toBeGreaterThanOrEqual(1.0)
      expect(ev.multiplier).toBeLessThanOrEqual(3.0)
    }
  })

  it('用户核验无未来函数不变量时，截断历史到 t 日与全量运行在 t 日的输出与已发生买点完全一致', () => {
    // Given: 220 根真实感合成日线，固定第 130 根为起始日
    const bars = makeRangeBars(220, (i) => {
      if (i < 130) return 100 + Math.sin(i / 6) * 4
      return 100 + Math.sin(i / 7) * 8 - (i - 130) * 0.05
    })
    const startDay = yyyymmdd(bars[130]!.openTime)
    const params = { triggerMode: 0, budget: 100_000, cycle: 90, baseUnits: 20, startDay, continuous: 0 }

    // When: 全量计算 vs 截断至第 180 根（含第 180 根）
    const full = simulateDvZScore(bars, params)
    const cutT = 180
    const prefix = simulateDvZScore(bars.slice(0, cutT + 1), params)

    // Then: 截至 cutT 日的每条指标值与全部成交事件逐位相等
    expect(prefix.metrics.mu[cutT]).toBe(full.metrics.mu[cutT])
    expect(prefix.metrics.sigma[cutT]).toBe(full.metrics.sigma[cutT])
    expect(prefix.metrics.z[cutT]).toBe(full.metrics.z[cutT])
    expect(prefix.metrics.vsi[cutT]).toBe(full.metrics.vsi[cutT])
    expect(prefix.metrics.theta[cutT]).toBe(full.metrics.theta[cutT])
    expect(prefix.metrics.windowN[cutT]).toBe(full.metrics.windowN[cutT])
    expect(prefix.metrics.avgCostLine[cutT]).toBe(full.metrics.avgCostLine[cutT])
    const fullUpToT = full.events.filter(e => e.barIndex <= cutT).map(e => ({ barIndex: e.barIndex, orderValue: e.orderValue, price: e.price }))
    const prefixEvents = prefix.events.map(e => ({ barIndex: e.barIndex, orderValue: e.orderValue, price: e.price }))
    expect(prefixEvents).toEqual(fullUpToT)
  })

  it('用户指定起始日或近N日周期并输入小额预算时，起始日前主图输出全为 undefined 且小预算不被强行钳回 1000', () => {
    // Given: 200 根日线（前 150 根震荡预热，后 50 根回落低吸）
    const bars = makeRangeBars(200, (i) => {
      if (i < 150) return 100 + Math.sin(i / 5) * 2.5
      return 100 - (i - 150) * 0.7
    })
    const startDay = yyyymmdd(bars[150]!.openTime)
    const def = dvDef()

    // When: 分别以显式起始日(第150根)+预算300、startDay=0(cycle=30)、未来起始日运行
    const explicitOutputs = def.compute(bars, { budget: 300, cycle: 40, baseUnits: 20, startDay, continuous: 0 })
    const recentOutputs = def.compute(bars, { budget: 300, cycle: 30, baseUnits: 20, startDay: 0, continuous: 0 })
    const futureSim = simulateDvZScore(bars, { budget: 300, cycle: 30, baseUnits: 20, startDay: 20_990_101, continuous: 0 })
    const smallSim = simulateDvZScore(bars, { budget: 300, cycle: 40, baseUnits: 20, startDay, continuous: 0 })

    // Then: 显式起始日前（0..149）全部 7 条输出均为空，第 150 根起立即渲染且总预算保留为 300
    for (const out of explicitOutputs) {
      expect(out.values.slice(0, 150).every(v => v === undefined)).toBe(true)
    }
    expect(explicitOutputs[0]?.values[150]).toBeTypeOf('number')
    expect(explicitOutputs[1]?.values[150]).toBeTypeOf('number')
    expect(explicitOutputs[4]?.values[150]).toBeTypeOf('number')
    expect(smallSim.budget).toBe(300)
    expect(smallSim.totalInvested).toBeGreaterThan(0)
    expect(smallSim.totalInvested).toBeLessThanOrEqual(300)
    expect(smallSim.events.every(e => e.orderValue <= 45 + 1e-9)).toBe(true)

    // Then: startDay=0 时仅近 cycle=30 根（170..199）渲染，之前（0..169）全部为 undefined
    for (const out of recentOutputs) {
      expect(out.values.slice(0, 170).every(v => v === undefined)).toBe(true)
    }
    expect(recentOutputs[0]?.values[170]).toBeTypeOf('number')

    // Then: 起始日位于最新 K 线之后时全序列无渲染、零买点
    expect(futureSim.windowStartBarIndex).toBeNull()
    expect(futureSim.events).toHaveLength(0)
    expect(futureSim.metrics.mu.every(v => v === undefined)).toBe(true)
  })
})

describe('DV-ZScore 第 8 节三类行情压力测试', () => {
  it('用户在（A）横盘宽幅震荡市回测时，建仓均价显著优于同期等额周定投（CostAdv > +100 bps）', () => {
    // Given: 125 根预热期 + 120 根含多轮渐深回撤的宽幅震荡箱体
    const bars = makeRangeBars(DV_ZSCORE_WARMUP_BARS + 120, (i) => {
      if (i < DV_ZSCORE_WARMUP_BARS) return 100 + Math.sin(i / 7) * 4
      const k = i - DV_ZSCORE_WARMUP_BARS
      if (k < 30) return 100 - Math.sin((k / 30) * Math.PI) * 10
      if (k < 60) return 100 - Math.sin(((k - 30) / 30) * Math.PI) * 14
      if (k < 90) return 100 - Math.sin(((k - 60) / 30) * Math.PI) * 18
      return 100 - Math.sin(((k - 90) / 30) * Math.PI) * 22
    }, { spread: 0.9 })

    // When: 运行默认 120 日建仓周期
    const res = simulateDvZScore(bars, { budget: 100_000, cycle: 120, baseUnits: 20, startDay: 0, continuous: 0 })

    // Then: 建仓利用率 60%~100% 且成本优势显著高于 +100 bps
    expect(res.utilizationPct).toBeGreaterThanOrEqual(60)
    expect(res.utilizationPct).toBeLessThanOrEqual(100)
    expect(res.costAdvBps).not.toBeNull()
    expect(res.costAdvBps!).toBeGreaterThan(100)
  })

  it('用户在（B）单边阴跌市回测时，建仓期最大浮亏同时优于等额周定投与静态 -1σ 基线', () => {
    // Given: 125 根震荡预热 + 120 根波动逐渐放大的单边阴跌与筑底（100 -> 58）
    const bars = Array.from({ length: DV_ZSCORE_WARMUP_BARS + 120 }, (_, i) => {
      let c: number
      if (i < DV_ZSCORE_WARMUP_BARS) {
        c = 100 + Math.sin(i / 6) * 2.2
      } else {
        const k = i - DV_ZSCORE_WARMUP_BARS
        c = k < 80
          ? 100 - k * 0.52 + Math.sin(k * 0.7) * (1.2 + k * 0.04)
          : 58 + Math.sin(k * 0.5) * 3.0
      }
      const prev = i === 0 ? c : c + 0.3
      const amp = i < DV_ZSCORE_WARMUP_BARS ? 0.6 : 0.8 + ((i - DV_ZSCORE_WARMUP_BARS) % 5) * 0.5
      return makeBar(i, {
        open: prev,
        high: Math.max(prev, c) + amp,
        low: Math.max(0.1, Math.min(prev, c) - amp),
        close: c,
        volume: 10_000 + (i % 6) * 1200,
      })
    })

    // When: 分别运行 DV-ZScore（第 8 节收盘确认基线）与无动态阈值的静态 -1σ 买入基线
    const res = simulateDvZScore(bars, { triggerMode: 0, budget: 100_000, cycle: 120, baseUnits: 20, startDay: 0, continuous: 0 })
    let sCash = 100_000
    let sShares = 0
    let staticMaxDd = 0
    for (let i = DV_ZSCORE_WARMUP_BARS; i < bars.length; i += 1) {
      const win = bars.slice(i - 19, i + 1).map(b => b.close)
      const mu = win.reduce((a, b) => a + b, 0) / 20
      const sd = Math.sqrt(win.reduce((a, b) => a + (b - mu) ** 2, 0) / 19)
      const c = bars[i]!.close
      if (sCash > 0 && (c - mu) / sd <= -1.0) {
        const v = Math.min(5000, sCash)
        sCash -= v
        sShares += v / c
      }
      if (sShares > 0) {
        const avg = (100_000 - sCash) / sShares
        staticMaxDd = Math.max(staticMaxDd, ((avg - c) / avg) * 100)
      }
    }
    const staticAvgCost = (100_000 - sCash) / sShares

    // Then: 高波下跌期浮亏控制同时优于周定投与静态 -1σ，建仓均价显著优于静态 -1σ
    expect(res.events.length).toBeGreaterThanOrEqual(3)
    expect(res.avgCost!).toBeLessThan(staticAvgCost)
    expect(res.modelMaxDrawdownPct).toBeLessThan(res.dcaMaxDrawdownPct)
    expect(res.modelMaxDrawdownPct).toBeLessThan(staticMaxDd)
  })

  it('用户在（C）急跌 V 型反转市回测时，在低位放大建仓且成本显著优于周定投（CostAdv > +100 bps）', () => {
    // Given: 125 根预热 + 100 根高位平台后急跌砸坑再 V 型反转（100 -> 70 -> 100）
    const bars = makeRangeBars(DV_ZSCORE_WARMUP_BARS + 100, (i) => {
      if (i < DV_ZSCORE_WARMUP_BARS) return 100 + Math.sin(i / 6) * 3
      const k = i - DV_ZSCORE_WARMUP_BARS
      if (k < 25) return 100 + Math.sin(k / 3) * 2
      if (k < 45) return 100 - (((k - 25) / 20) ** 1.5) * 30
      if (k < 70) return 70 + ((k - 45) / 25) * 30
      return 100 + Math.sin((k - 70) / 4) * 2
    }, { spread: 0.7 })

    // When: 运行 100 日建仓周期
    const res = simulateDvZScore(bars, { budget: 100_000, cycle: 100, baseUnits: 20, startDay: 0, continuous: 0 })

    // Then: 在 V 坑底部分级低吸成功，平均成本远低于周定投（CostAdv > +100 bps）
    expect(res.events.length).toBeGreaterThanOrEqual(3)
    expect(res.costAdvBps!).toBeGreaterThan(100)
    expect(res.avgCost!).toBeLessThan(res.dcaAvgCost!)
  })
})

describe('DV-ZScore 做空建仓镜像模式', () => {
  it('用户将建仓方向切换为做空并设置起始日时，输出高空线/极涨线/做空均价与上沿向下空点标记且起始日前为空', () => {
    // Given: 200 根日线，前 150 根围绕 100 震荡预热，第 150 根起脉冲冲高触发做空分批建仓
    const bars = makeRangeBars(200, (i) => {
      if (i < 150) return 100 + Math.sin(i / 5) * 2.5
      return 100 + (i - 150) * 0.75
    })
    const startDay = yyyymmdd(bars[150]!.openTime)
    const def = dvDef()
    const params = { side: 1, budget: 100_000, cycle: 45, baseUnits: 20, startDay, continuous: 0 }

    // When: 调用指标 compute 与仿真
    const outputs = def.compute(bars, params)
    const sim = simulateDvZScore(bars, params)

    // Then: 输出键切换为做空序列名、高空线高于均价锚、起始日前全为 undefined、标记为 K 线上方朝下空箭头
    expect(sim.side).toBe('short')
    expect(outputs.map(o => o.key)).toEqual(['均价锚', '高空线', '极涨线', '做空均价', 'Z', 'VSI', '已投%'])
    for (const output of outputs) {
      expect(output.values.slice(0, 150).every(v => v === undefined)).toBe(true)
    }
    expect(outputs[0]?.values[150]).toBeTypeOf('number')
    expect(outputs[1]?.values[150]!).toBeGreaterThan(outputs[0]?.values[150]!)
    expect(outputs[2]?.values[150]!).toBeGreaterThan(outputs[1]?.values[150]!)

    expect(sim.events.length).toBeGreaterThanOrEqual(2)
    expect(sim.markers.length).toBe(sim.events.length)
    for (const marker of sim.markers) {
      expect(marker.position).toBe('aboveBar')
      expect(marker.shape).toBe('arrowDown')
      expect(marker.text).toMatch(/^S[1-4] /)
      expect(marker.rows?.some(r => r.label === '做空均价')).toBe(true)
      expect(marker.rows?.some(r => r.label === '对比周定空')).toBe(true)
    }
  })

  it('用户在做空模式下遇到一字涨停、向上跳空 >3ATR 或极端冲高未减速时，严格触发镜像风控拦截，且遵循向上价格台阶', () => {
    // Given 1: 第 136 根封死一字涨停（H===L 且高于前收），第 141 根大幅跳空高开 >3*ATR 并维持高位至 146
    const gapBars = makeRangeBars(155, i => 100 + (i % 4 - 1.5) * 0.8, { spread: 0.7 })
    for (let i = 134; i <= 135; i += 1) {
      gapBars[i] = makeBar(i, { open: 100, high: 101.5, low: 98.5, close: 99.5, volume: 10_000 })
    }
    gapBars[136] = makeBar(136, { open: 103.5, high: 103.5, low: 103.5, close: 103.5, volume: 100 })
    for (let i = 137; i <= 140; i += 1) {
      gapBars[i] = makeBar(i, { open: 100, high: 100.6, low: 99.4, close: 100, volume: 10_000 })
    }
    for (let i = 141; i <= 146; i += 1) {
      gapBars[i] = makeBar(i, { open: 111, high: 111.6, low: 110.4, close: 111, volume: 12_000 })
    }

    // When: 运行做空模拟
    const gapRes = simulateDvZScore(gapBars, { side: 1, budget: 100_000, cycle: 20, startDay: yyyymmdd(gapBars[135]!.openTime) })

    // Then: 一字涨停 136 拦截、跳空高开 141..143 连续 3 日冻结、解冻后（>=144）才恢复做空
    expect(gapRes.rejects.limitDown).toBeGreaterThanOrEqual(1)
    expect(gapRes.rejects.frozen).toBeGreaterThanOrEqual(2)
    expect(gapRes.events.some(e => e.barIndex === 136)).toBe(false)
    expect(gapRes.events.some(e => e.barIndex >= 141 && e.barIndex <= 143)).toBe(false)
    expect(gapRes.events.some(e => e.barIndex >= 144)).toBe(true)

    // Given 2: 极端冲高未见上影线回落（>=0.30）或振幅收窄（141/142 光头大阳持续放大，143 收窄且回落收上影）
    const spikeBars = makeRangeBars(150, i => (i < 140 ? 100 + (i % 2) * 0.15 : 100), { spread: 0.2 })
    spikeBars[141] = makeBar(141, { open: 100.5, high: 108.0, low: 100.2, close: 107.9, volume: 30_000 })
    spikeBars[142] = makeBar(142, { open: 108.0, high: 115.0, low: 105.0, close: 114.8, volume: 40_000 })
    spikeBars[143] = makeBar(143, { open: 116.0, high: 124.5, low: 115.8, close: 121.2, volume: 12_000 })

    // When: 从第 140 根运行做空收盘确认模拟
    const panicRes = simulateDvZScore(spikeBars, { side: 1, triggerMode: 0, budget: 100_000, cycle: 15, startDay: yyyymmdd(spikeBars[140]!.openTime) })

    // Then: 141/142 恐慌加速上涨未收窄且无上影承压被拦截，143 TR 收窄且上影线 >= 0.30 放行做空
    expect(panicRes.rejects.panicDecel).toBeGreaterThanOrEqual(1)
    expect(panicRes.events.some(e => e.barIndex === 141 || e.barIndex === 142)).toBe(false)
    expect(panicRes.events.some(e => e.barIndex === 143 && e.regime === '极端恐慌')).toBe(true)
  })

  it('用户在倒 V 冲高回落与单边逼空上涨行运行做空模式时，做空均价显著高于周定空、浮亏控制优于静态 +1σ 且保持严格因果', () => {
    // Given 1: 125 根预热 + 100 根先急涨冲顶再回落（100 -> 130 -> 100 倒 V）
    const spikeFadeBars = makeRangeBars(DV_ZSCORE_WARMUP_BARS + 100, (i) => {
      if (i < DV_ZSCORE_WARMUP_BARS) return 100 + Math.sin(i / 6) * 3
      const k = i - DV_ZSCORE_WARMUP_BARS
      if (k < 25) return 100 + Math.sin(k / 3) * 2
      if (k < 45) return 100 + (((k - 25) / 20) ** 1.5) * 30
      if (k < 70) return 130 - ((k - 45) / 25) * 30
      return 100 + Math.sin((k - 70) / 4) * 2
    }, { spread: 0.7 })

    // When: 运行 100 日做空周期，同时检查无未来函数截断等价
    const spikeParams = { side: 1, budget: 100_000, cycle: 100, baseUnits: 20, startDay: 0, continuous: 0 }
    const spikeRes = simulateDvZScore(spikeFadeBars, spikeParams)
    const cutStart = yyyymmdd(spikeFadeBars[DV_ZSCORE_WARMUP_BARS]!.openTime)
    const fixedParams = { side: 1, budget: 100_000, cycle: 100, baseUnits: 20, startDay: cutStart, continuous: 0 }
    const cutT = DV_ZSCORE_WARMUP_BARS + 55
    const full = simulateDvZScore(spikeFadeBars, fixedParams)
    const prefix = simulateDvZScore(spikeFadeBars.slice(0, cutT + 1), fixedParams)

    // Then: 倒 V 顶部高空均价明显高于同期周定空（CostAdv > +100 bps），且截断前缀逐位相等
    expect(spikeRes.events.length).toBeGreaterThanOrEqual(3)
    expect(spikeRes.costAdvBps!).toBeGreaterThan(100)
    expect(spikeRes.avgCost!).toBeGreaterThan(spikeRes.dcaAvgCost!)
    expect(prefix.metrics.avgCostLine[cutT]).toBe(full.metrics.avgCostLine[cutT])
    expect(prefix.events.map(e => ({ barIndex: e.barIndex, orderValue: e.orderValue }))).toEqual(
      full.events.filter(e => e.barIndex <= cutT).map(e => ({ barIndex: e.barIndex, orderValue: e.orderValue })),
    )

    // Given 2: 单边高波逼空上涨（100 -> 142）
    const squeezeBars = Array.from({ length: DV_ZSCORE_WARMUP_BARS + 120 }, (_, i) => {
      let c: number
      if (i < DV_ZSCORE_WARMUP_BARS) {
        c = 100 + Math.sin(i / 6) * 2.2
      } else {
        const k = i - DV_ZSCORE_WARMUP_BARS
        c = k < 80
          ? 100 + k * 0.52 + Math.sin(k * 0.7) * (1.2 + k * 0.04)
          : 142 + Math.sin(k * 0.5) * 3.0
      }
      const prev = i === 0 ? c : c - 0.3
      const amp = i < DV_ZSCORE_WARMUP_BARS ? 0.6 : 0.8 + ((i - DV_ZSCORE_WARMUP_BARS) % 5) * 0.5
      return makeBar(i, {
        open: prev,
        high: Math.max(prev, c) + amp,
        low: Math.max(0.1, Math.min(prev, c) - amp),
        close: c,
        volume: 10_000 + (i % 6) * 1200,
      })
    })

    // When: 运行 DV-ZScore 做空（收盘确认基线）vs 静态 +1σ 做空基线
    const squeezeRes = simulateDvZScore(squeezeBars, { side: 1, triggerMode: 0, budget: 100_000, cycle: 120, baseUnits: 20, startDay: 0, continuous: 0 })
    let sCash = 100_000
    let sShares = 0
    let staticMaxDd = 0
    for (let i = DV_ZSCORE_WARMUP_BARS; i < squeezeBars.length; i += 1) {
      const win = squeezeBars.slice(i - 19, i + 1).map(b => b.close)
      const mu = win.reduce((a, b) => a + b, 0) / 20
      const sd = Math.sqrt(win.reduce((a, b) => a + (b - mu) ** 2, 0) / 19)
      const c = squeezeBars[i]!.close
      if (sCash > 0 && (c - mu) / sd >= 1.0) {
        const v = Math.min(5000, sCash)
        sCash -= v
        sShares += v / c
      }
      if (sShares > 0) {
        const avg = (100_000 - sCash) / sShares
        staticMaxDd = Math.max(staticMaxDd, ((c - avg) / avg) * 100)
      }
    }
    const staticAvgCost = (100_000 - sCash) / sShares

    // Then: 逼空期最大浮亏同时优于周定空与静态 +1σ，且做空均价显著高于静态 +1σ
    expect(squeezeRes.events.length).toBeGreaterThanOrEqual(3)
    expect(squeezeRes.avgCost!).toBeGreaterThan(staticAvgCost)
    expect(squeezeRes.modelMaxDrawdownPct).toBeLessThan(squeezeRes.dcaMaxDrawdownPct)
    expect(squeezeRes.modelMaxDrawdownPct).toBeLessThan(staticMaxDd)
  })
})

describe('DV-ZScore 动态基准份数与股票整手约束', () => {
  it('用户在 A 股运行预算偏小标的时，自动把基准份数缩为可买手数并按 100 股整数手成交且尾仓不足一手即停', () => {
    // Given: 50 元 A 股（1 手 = 5,000 元），预算 30,000 元、周期 120 日（若按 20 份则每份仅 1,500 不够一手）
    const bars = makeRangeBars(DV_ZSCORE_WARMUP_BARS + 120, (i) => {
      if (i < DV_ZSCORE_WARMUP_BARS) return 50 + Math.sin(i / 5) * 1.1
      const k = i - DV_ZSCORE_WARMUP_BARS
      return 50 - k * 0.28 + Math.sin(k * 0.8) * 1.4
    }, { spread: 0.45 })
    const startDay = yyyymmdd(bars[DV_ZSCORE_WARMUP_BARS]!.openTime)

    // When: 以 baseUnits=0（自动）在 cn:600519.SH 上下文模拟
    const res = simulateDvZScore(
      bars,
      { side: 0, budget: 30_000, cycle: 120, baseUnits: 0, startDay, continuous: 0 },
      { market: 'cn', symbol: '600519.SH' },
    )

    // Then: 自动算出 K=6（每份 5,000 元刚好够 1 手），每笔成交股数均为 100 整数倍，卡片含股数与 K=6(自动)，且剩余不足 1 手停手时不篡改真实已投金额
    expect(res.autoBaseUnits).toBe(true)
    expect(res.baseUnits).toBe(6)
    expect(res.lotRule).toEqual({ minOrderQty: 100, qtyStep: 100, label: '100股/手' })
    expect(res.events.length).toBeGreaterThanOrEqual(2)
    for (const ev of res.events) {
      expect(ev.sharesDelta).toBeGreaterThanOrEqual(100)
      expect(ev.sharesDelta % 100).toBe(0)
      expect(ev.orderValue).toBeCloseTo(ev.sharesDelta * ev.price, 6)
    }
    const lastMarkerText = res.markers[0]?.rows?.map(r => `${r.label}:${r.value}`).join('|') ?? ''
    expect(lastMarkerText).toContain('股')
    expect(lastMarkerText).toContain('K=6(自动)')
    expect(res.totalInvested + res.cashRemaining).toBeCloseTo(30_000, 6)
    if (res.status === 'ACCUMULATION_COMPLETE' && res.cashRemaining > 0) {
      expect(res.totalInvested).toBeLessThan(30_000)
    }
  })

  it('用户在不同市场与代码上下文启用自动份数时，各自按科创板 200 股起/美股 1 股/港股 100 股/加密小数正确适配', () => {
    // Given: 不同市场的交易单位规则 + 60 美元美股在 300 美元预算下运行
    const starRule = resolveDvZScoreLotRule({ market: 'cn', symbol: '688981.SH' })
    const cnRule = resolveDvZScoreLotRule({ market: 'cn', symbol: '000001.SZ' })
    const hkRule = resolveDvZScoreLotRule({ market: 'hk', symbol: '00700.HK' })
    const usRule = resolveDvZScoreLotRule({ market: 'us', symbol: 'AAPL' })
    const cryptoRule = resolveDvZScoreLotRule({ market: 'crypto', symbol: 'BTCUSDT' })
    const usBars = makeRangeBars(DV_ZSCORE_WARMUP_BARS + 80, (i) => {
      if (i < DV_ZSCORE_WARMUP_BARS) return 59.5 + Math.sin(i / 5) * 0.4
      return 59.5 - (i - DV_ZSCORE_WARMUP_BARS) * 0.25 + Math.sin(i) * 1.0
    }, { spread: 0.4 })

    // When: 在 us:AAPL 上以 $300 预算、120 日周期、baseUnits=0（自动）运行
    const usRes = simulateDvZScore(
      usBars,
      { side: 0, budget: 300, cycle: 120, baseUnits: 0, startDay: 0, continuous: 0 },
      { market: 'us', symbol: 'AAPL' },
    )

    // Then: 市场规则精确区分，且美股 $300 / $60 自动缩成 K=5 份、每笔成交均为整股 (>=1)
    expect(starRule).toEqual({ minOrderQty: 200, qtyStep: 1, label: '200股起' })
    expect(cnRule).toEqual({ minOrderQty: 100, qtyStep: 100, label: '100股/手' })
    expect(hkRule).toEqual({ minOrderQty: 100, qtyStep: 100, label: '100股/手(默认)' })
    expect(usRule).toEqual({ minOrderQty: 1, qtyStep: 1, label: '1股' })
    expect(cryptoRule).toEqual({ minOrderQty: 0, qtyStep: 0, label: '小数' })
    expect(usRes.autoBaseUnits).toBe(true)
    expect(usRes.baseUnits).toBe(5)
    expect(usRes.events.length).toBeGreaterThanOrEqual(2)
    for (const ev of usRes.events) {
      expect(ev.sharesDelta).toBeGreaterThanOrEqual(1)
      expect(Number.isInteger(ev.sharesDelta)).toBe(true)
    }
  })

  it('用户在预算充裕时调整建仓周期，自动基准份数随 cycle/6 缩放并钳在 [4, 30] 区间', () => {
    // Given: 充裕预算（可买远超 30 份）与不同建仓周期
    const usRule = resolveDvZScoreLotRule({ market: 'us', symbol: 'MSFT' })

    // When: 计算 12 / 30 / 60 / 120 / 240 日对应的动态份数，并在加密长短周期实跑
    const k12 = resolveDvZScoreBaseUnits({ requestedBaseUnits: 0, budget: 100_000, cycle: 12, refPrice: 100, lotRule: usRule })
    const k30 = resolveDvZScoreBaseUnits({ requestedBaseUnits: 0, budget: 100_000, cycle: 30, refPrice: 100, lotRule: usRule })
    const k60 = resolveDvZScoreBaseUnits({ requestedBaseUnits: 0, budget: 100_000, cycle: 60, refPrice: 100, lotRule: usRule })
    const k120 = resolveDvZScoreBaseUnits({ requestedBaseUnits: 0, budget: 100_000, cycle: 120, refPrice: 100, lotRule: usRule })
    const k240 = resolveDvZScoreBaseUnits({ requestedBaseUnits: 0, budget: 100_000, cycle: 240, refPrice: 100, lotRule: usRule })

    const cryptoBars = makeRangeBars(DV_ZSCORE_WARMUP_BARS + 60, i => (i < DV_ZSCORE_WARMUP_BARS ? 100 + Math.sin(i / 4) * 2 : 100 - (i - DV_ZSCORE_WARMUP_BARS) * 0.5))
    const cryptoRes = simulateDvZScore(
      cryptoBars,
      { budget: 100_000, cycle: 30, baseUnits: 0, startDay: 0 },
      { market: 'crypto', symbol: 'BTCUSDT' },
    )

    // Then: 严格按 cycle/6 钳在 [4, 30] 且加密市场保留小数份额成交
    expect(k12.effectiveBaseUnits).toBe(4)
    expect(k30.effectiveBaseUnits).toBe(5)
    expect(k60.effectiveBaseUnits).toBe(10)
    expect(k120.effectiveBaseUnits).toBe(20)
    expect(k240.effectiveBaseUnits).toBe(30)
    expect(cryptoRes.baseUnits).toBe(5)
    expect(cryptoRes.events.some(e => !Number.isInteger(e.sharesDelta))).toBe(true)
  })

  it('用户在 A 股总预算不足一手或手填过大份数导致买不起一手时，只计数拦截而不制造虚假零碎成交', () => {
    // Given: 股价 100 元的 A 股（1 手 = 10,000 元）连续回落触发超跌区间
    const bars = makeRangeBars(DV_ZSCORE_WARMUP_BARS + 50, (i) => {
      if (i < DV_ZSCORE_WARMUP_BARS) return 100 + Math.sin(i / 5) * 1.5
      return 100 - (i - DV_ZSCORE_WARMUP_BARS) * 0.5
    }, { spread: 0.6 })
    const startDay = yyyymmdd(bars[DV_ZSCORE_WARMUP_BARS]!.openTime)

    // When: ① 预算仅 300 元（不足 1 手）；② 预算 30,000 但强行手填 20 份（最大单笔 4,500 < 1 手）
    const tinyBudget = simulateDvZScore(
      bars,
      { budget: 300, cycle: 45, baseUnits: 0, startDay },
      { market: 'cn', symbol: '600519.SH' },
    )
    const manualOverSplit = simulateDvZScore(
      bars,
      { budget: 30_000, cycle: 45, baseUnits: 20, startDay },
      { market: 'cn', symbol: '600519.SH' },
    )

    // Then: 两者均拦截并统计 insufficientLot，绝不成交不足 1 手的假单
    expect(tinyBudget.events).toHaveLength(0)
    expect(tinyBudget.utilizationPct).toBe(0)
    expect(tinyBudget.rejects.insufficientLot).toBeGreaterThan(0)
    expect(manualOverSplit.autoBaseUnits).toBe(false)
    expect(manualOverSplit.events).toHaveLength(0)
    expect(manualOverSplit.rejects.insufficientLot).toBeGreaterThan(0)
  })

  it('用户在做空模式与 A 股自动份数下遇到冲高单价略高于起点均价时，仍能按 1 手整数股建仓且保持严格因果', () => {
    // Given: 起点均价约 100 元（1 手 = 10,000），预算 100,000 -> K=10（单份 10,000），随后冲高至 103~118 触发做空
    const bars = makeRangeBars(DV_ZSCORE_WARMUP_BARS + 80, (i) => {
      if (i < DV_ZSCORE_WARMUP_BARS) return 100 + Math.sin(i / 5) * 2.0
      return 100 + (i - DV_ZSCORE_WARMUP_BARS) * 0.55
    }, { spread: 0.8 })
    const startDay = yyyymmdd(bars[DV_ZSCORE_WARMUP_BARS]!.openTime)
    const params = { side: 1, budget: 100_000, cycle: 60, baseUnits: 0, startDay, continuous: 0 }
    const ctx = { market: 'cn', symbol: '600519.SH' }

    // When: 全量做空运行 vs 截断前缀对比
    const cutT = DV_ZSCORE_WARMUP_BARS + 40
    const full = simulateDvZScore(bars, params, ctx)
    const prefix = simulateDvZScore(bars.slice(0, cutT + 1), params, ctx)

    // Then: 做空自动升格 100 股/手开出有效空单，且截断前后事件逐位一致
    expect(full.side).toBe('short')
    expect(full.autoBaseUnits).toBe(true)
    expect(full.baseUnits).toBe(10)
    expect(full.events.length).toBeGreaterThanOrEqual(2)
    for (const ev of full.events) {
      expect(ev.sharesDelta % 100).toBe(0)
      expect(ev.sharesDelta).toBeGreaterThanOrEqual(100)
    }
    expect(prefix.events.map(e => ({ barIndex: e.barIndex, sharesDelta: e.sharesDelta, orderValue: e.orderValue }))).toEqual(
      full.events.filter(e => e.barIndex <= cutT).map(e => ({ barIndex: e.barIndex, sharesDelta: e.sharesDelta, orderValue: e.orderValue })),
    )
  })
})

describe('DV-ZScore 盘中触价模式与未收盘实时 K 线修复', () => {
  it('用户在盘中发生急杀下影线或冲高上影线针刺且收盘拉回时，默认盘中触价按限价捕获而收盘确认错过', () => {
    // Given: 前 135 根平稳震荡，获取 134 收盘已锁定的第 135 日做多/做空挂单线；
    // 第 135 根构造盘中下探打穿做多低吸线 0.5 后收盘拉回高于均价锚的针刺阳线
    const longBars = makeRangeBars(136, i => (i < 135 ? 100 + Math.sin(i / 5) * 2 : 101), { spread: 0.6 })
    const startDay = yyyymmdd(longBars[135]!.openTime)
    const probeLong = simulateDvZScore(longBars.slice(0, 136), { side: 0, triggerMode: 1, budget: 100_000, cycle: 20, startDay })
    const trigLong = probeLong.metrics.buyTriggerLine[135]!
    longBars[135] = makeBar(135, {
      open: trigLong + 1.5,
      high: 102.5,
      low: trigLong - 0.5,
      close: 101.5,
      volume: 15_000,
    })

    // Given 镜像做空针刺：开在挂空线下方，盘中冲高穿破做空高空线 0.5 后回落收于下方
    const shortBars = makeRangeBars(136, i => (i < 135 ? 100 + Math.sin(i / 5) * 2 : 99), { spread: 0.6 })
    const probeShort = simulateDvZScore(shortBars.slice(0, 136), { side: 1, triggerMode: 1, budget: 100_000, cycle: 20, startDay })
    const trigShort = probeShort.metrics.buyTriggerLine[135]!
    shortBars[135] = makeBar(135, {
      open: trigShort - 1.5,
      high: trigShort + 0.5,
      low: 97.5,
      close: 98.5,
      volume: 15_000,
    })

    // When: 对比默认盘中触价(triggerMode=1) 与 收盘确认(triggerMode=0)
    const longIntraday = simulateDvZScore(longBars, { side: 0, budget: 100_000, cycle: 20, baseUnits: 10, startDay })
    const longClose = simulateDvZScore(longBars, { side: 0, triggerMode: 0, budget: 100_000, cycle: 20, baseUnits: 10, startDay })
    const shortIntraday = simulateDvZScore(shortBars, { side: 1, budget: 100_000, cycle: 20, baseUnits: 10, startDay })
    const shortClose = simulateDvZScore(shortBars, { side: 1, triggerMode: 0, budget: 100_000, cycle: 20, baseUnits: 10, startDay })

    // Then: 盘中模式精准在当根按静态挂单价触发并标 (盘中)，收盘确认因收盘拉回而错过
    expect(longIntraday.triggerMode).toBe('intraday')
    expect(longIntraday.events).toHaveLength(1)
    expect(longIntraday.events[0]?.fillBasis).toBe('intraday')
    expect(longIntraday.events[0]?.price).toBeCloseTo(trigLong, 6)
    expect(longIntraday.markers[0]?.rows?.[0]?.value).toContain('(盘中)')
    expect(longClose.events).toHaveLength(0)

    expect(shortIntraday.events).toHaveLength(1)
    expect(shortIntraday.events[0]?.fillBasis).toBe('intraday')
    expect(shortIntraday.events[0]?.price).toBeCloseTo(trigShort, 6)
    expect(shortClose.events).toHaveLength(0)
  })

  it('用户在盘中模式遇到未触发熔断的跳空穿线低开时，按更优开盘价成交且不透支事后最低价', () => {
    // Given: 前 135 根平稳震荡，第 135 日跳空低开落在低吸线下方（跳空 < 3*ATR，不触发熔断），盘中继续下探更低
    const bars = makeRangeBars(136, i => (i < 135 ? 100 + Math.sin(i / 4) * 2.5 : 100), { spread: 1.5 })
    const startDay = yyyymmdd(bars[135]!.openTime)
    const probe = simulateDvZScore(bars, { side: 0, triggerMode: 1, budget: 100_000, cycle: 20, startDay })
    const trig = probe.metrics.buyTriggerLine[135]!
    const openGapFill = Math.max(1, trig - 1.2)
    bars[135] = makeBar(135, {
      open: openGapFill,
      high: openGapFill + 0.5,
      low: openGapFill - 2.0,
      close: openGapFill + 0.2,
      volume: 18_000,
    })

    // When: 运行默认盘中触价模式
    const res = simulateDvZScore(bars, { side: 0, budget: 100_000, cycle: 20, baseUnits: 20, startDay })

    // Then: 严格按开盘价 min(open, trig) = openGapFill 成交，不按盘中最低价 low 事后撮合
    expect(res.events).toHaveLength(1)
    expect(res.events[0]?.price).toBeCloseTo(openGapFill, 6)
    expect(res.events[0]?.fillBasis).toBe('intraday')
  })

  it('用户在盘中模式实时刷新当日现价时，今日触发线锁定前日值纹丝不动且截断前缀保持严格因果', () => {
    // Given: 两份完全相同历史、仅最后一根当日盘中行情大幅下杀的 K 线序列；以及一段 220 根长序列做前缀截断
    const baseBars = makeRangeBars(140, i => 100 + Math.sin(i / 5) * 2.5)
    const startDay = yyyymmdd(baseBars[130]!.openTime)
    const calmLast = makeRangeBars(140, i => 100 + Math.sin(i / 5) * 2.5)
    calmLast[139] = makeBar(139, { open: 101, high: 102, low: 100.5, close: 101.2, volume: 12_000 })
    const plungedLast = [...baseBars.slice(0, 139), makeBar(139, { open: 101, high: 101.2, low: 91.0, close: 92.0, volume: 35_000 })]

    // When: 计算两者的当日触发线，并对比 220 根长序列在盘中模式下的截断前缀
    const resCalm = simulateDvZScore(calmLast, { side: 0, triggerMode: 1, budget: 100_000, cycle: 20, startDay })
    const resPlunged = simulateDvZScore(plungedLast, { side: 0, triggerMode: 1, budget: 100_000, cycle: 20, startDay })
    const longBars = makeRangeBars(220, i => (i < 130 ? 100 + Math.sin(i / 6) * 4 : 100 + Math.sin(i / 7) * 8 - (i - 130) * 0.05))
    const cutT = 180
    const longStart = yyyymmdd(longBars[130]!.openTime)
    const full = simulateDvZScore(longBars, { triggerMode: 1, budget: 100_000, cycle: 90, baseUnits: 10, startDay: longStart })
    const prefix = simulateDvZScore(longBars.slice(0, cutT + 1), { triggerMode: 1, budget: 100_000, cycle: 90, baseUnits: 10, startDay: longStart })

    // Then: 无论当日现价怎么波动，今日低吸线/深跌线完全不变；且盘中模式前缀截断与全量逐位一致
    expect(resPlunged.metrics.buyTriggerLine[139]).toBe(resCalm.metrics.buyTriggerLine[139])
    expect(resPlunged.metrics.deepTriggerLine[139]).toBe(resCalm.metrics.deepTriggerLine[139])
    expect(prefix.events.map(e => ({ barIndex: e.barIndex, price: e.price, fillBasis: e.fillBasis }))).toEqual(
      full.events.filter(e => e.barIndex <= cutT).map(e => ({ barIndex: e.barIndex, price: e.price, fillBasis: e.fillBasis })),
    )
  })

  it('用户遇到前一日已进入极端恐慌态时，盘中模式自动退回收盘减速确认，未见减速拦截、减速后标为恐慌收盘', () => {
    // Given: 前 140 根极窄振幅（spread=0.2），第 141 根大跌使 vsi[141] >> 2.0（不设起始日在 141 之前让 142 才开仓，从 142 起始观察）
    // 第 142 根：前日已极端恐慌，今天继续放宽 TR 且无下影承接 -> 虽盘中打穿挂单价仍拦截在 panicDecel
    // 第 143 根：TR 收窄且收盘位置 >= 0.30 -> 走恐慌收盘减速路径成交（fillBasis = 'panic-close'）
    const bars = makeRangeBars(144, i => (i < 141 ? 100 + (i % 2) * 0.15 : 100), { spread: 0.2 })
    bars[141] = makeBar(141, { open: 99.6, high: 99.8, low: 93.0, close: 93.2, volume: 30_000 })
    bars[142] = makeBar(142, { open: 93.0, high: 95.5, low: 85.0, close: 85.2, volume: 40_000 })
    bars[143] = makeBar(143, { open: 84.5, high: 84.8, low: 79.0, close: 81.5, volume: 15_000 })
    const startDay = yyyymmdd(bars[142]!.openTime)

    // When: 以默认盘中模式从第 142 根启动
    const res = simulateDvZScore(bars, { side: 0, triggerMode: 1, budget: 100_000, cycle: 15, startDay })

    // Then: 142 被 panicDecel 拦截（未在盘中盲目接飞刀），143 减速确认成交且 fillBasis='panic-close'、卡片含 (恐慌收盘)
    expect(res.rejects.panicDecel).toBeGreaterThanOrEqual(1)
    expect(res.events.some(e => e.barIndex === 142)).toBe(false)
    expect(res.events.some(e => e.barIndex === 143 && e.fillBasis === 'panic-close')).toBe(true)
    expect(res.markers.find(m => m.barIndex === 143)?.rows?.[0]?.value).toContain('(恐慌收盘)')
  })

  it('用户在盘中遇到未带成交量或单拍平价的实时日 K 时，不误删实时柱也不把 -2% 判作一字跌停，真跌停照常拦截', () => {
    // Given: 135 根正常有成交量 K 线；第 136 根构造末根未收盘合成 bar（volume=0、仅单拍价格）
    const base = makeRangeBars(135, i => 100 + Math.sin(i / 5) * 2, { spread: 0.7 })
    const probe = simulateDvZScore(
      [...base, makeBar(135, { open: 97, high: 97, low: 97, close: 97, volume: 1000 })],
      { side: 0, triggerMode: 1, budget: 100_000, cycle: 20, startDay: yyyymmdd(base[134]!.openTime) },
    )
    const trig = probe.metrics.buyTriggerLine[135]!
    const prevClose = base[134]!.close
    // 场景 A：末根 volume=0、价格下探穿线但仅跌约 2.5%（单拍高开低平，不是一字跌停）
    const smallDrop = Math.min(trig - 0.1, prevClose * 0.975)
    const liveZeroVolBars = [
      ...base,
      makeBar(135, { open: smallDrop, high: smallDrop, low: smallDrop, close: smallDrop, volume: 0 }),
    ]
    // 场景 B：末根价格与前收完全相同且 volume=0（真停牌）
    const suspendedBars = [
      ...base,
      makeBar(135, { open: prevClose, high: prevClose, low: prevClose, close: prevClose, volume: 0 }),
    ]
    // 场景 C：末根高开低平封死 -9.9% 一字跌停（非 >3*ATR 跳空，spread=2.2 下 ATR≈3.8，9.9 < 11.4）
    const wideAtrBase = makeRangeBars(135, i => 100 + Math.sin(i / 5) * 2, { spread: 2.2 })
    const widePrev = wideAtrBase[134]!.close
    const limitDownPrice = Number((widePrev * 0.901).toFixed(2))
    const realLimitDownBars = [
      ...wideAtrBase,
      makeBar(135, { open: limitDownPrice, high: limitDownPrice, low: limitDownPrice, close: limitDownPrice, volume: 100 }),
    ]

    // When: 运行仿真
    const liveRes = simulateDvZScore(liveZeroVolBars, { budget: 100_000, cycle: 20, startDay: yyyymmdd(liveZeroVolBars[135]!.openTime) })
    const suspRes = simulateDvZScore(suspendedBars, { budget: 100_000, cycle: 20, startDay: yyyymmdd(base[134]!.openTime) })
    const limitRes = simulateDvZScore(realLimitDownBars, { budget: 100_000, cycle: 20, startDay: yyyymmdd(realLimitDownBars[135]!.openTime) })

    // Then: 末根带价格变动的 0 量实时柱被保留并触发；真停牌 0 量被剔除；真一字跌停 (-9.9%) 仍被拦截
    expect(liveRes.validBarCount).toBe(136)
    expect(liveRes.events).toHaveLength(1)
    expect(suspRes.validBarCount).toBe(135)
    expect(limitRes.events).toHaveLength(0)
    expect(limitRes.rejects.limitDown).toBe(1)
  })
})
