/**
 * 双均线趋势跟踪策略（波段）。
 *
 * 入场：EMA(fast) 上穿 EMA(slow) 金叉做多。
 * 出场：EMA(fast) 下穿 EMA(slow) 死叉离场。
 *
 * compute 自包含（单遍标量双 EMA 融合，零中间数组分配，与 @dshtrading/indicators math.ts 同式）：
 * 策略管理（覆盖内置）可经 compute.toString() 导出完整可编译源码。
 */
import type { StrategyDefinition, StrategySignal } from '../types.ts'

export const emaCrossoverStrategy: StrategyDefinition = {
  id: 'ema-crossover',
  horizon: 'swing',
  name: 'EMA 双均线趋势跟踪',
  summary: '快线 EMA 上穿慢线 EMA 金叉做多，死叉平仓（经典中线波段趋势策略）',
  params: [
    { key: 'fastPeriod', label: '快线周期 (Fast)', default: 20, min: 5, max: 50, step: 1 },
    { key: 'slowPeriod', label: '慢线周期 (Slow)', default: 60, min: 20, max: 200, step: 1 },
  ],
  compute(bars, params) {
    const fastP = Math.max(2, Math.round(params.fastPeriod ?? 20))
    const slowP = Math.max(fastP + 1, Math.round(params.slowPeriod ?? 60))
    const n = bars.length
    const signals: StrategySignal[] = []
    if (n <= slowP) return signals

    // 价格文案小数位自适应（与 ../price-format.ts 同式；compute 需自包含）：
    // ≥1 默认 2 位，2 位舍入丢第 3 位有效小数时升 3 位
    const fmtPrice = (value: number): string => {
      if (!Number.isFinite(value)) return '—'
      const abs = Math.abs(value)
      if (abs < 1) return value.toFixed(abs >= 0.01 ? 4 : 6)
      const scaled = value * 100
      return value.toFixed(Math.abs(Math.round(scaled) - scaled) < 1e-7 ? 2 : 3)
    }

    const kFast = 2 / (fastP + 1)
    const oneMinusKFast = 1 - kFast
    const kSlow = 2 / (slowP + 1)
    const oneMinusKSlow = 1 - kSlow

    let fastSeed = 0
    let slowSeed = 0
    for (let i = 0; i < fastP; i++) {
      const c = bars[i]!.close
      fastSeed += c
      slowSeed += c
    }
    let currFast = fastSeed / fastP
    for (let i = fastP; i < slowP; i++) {
      const c = bars[i]!.close
      currFast = c * kFast + currFast * oneMinusKFast
      slowSeed += c
    }
    let currSlow = slowSeed / slowP
    let prevFast = currFast
    let prevSlow = currSlow
    let inPosition = false

    for (let i = slowP; i < n; i++) {
      const bar = bars[i]!
      const c = bar.close
      currFast = c * kFast + currFast * oneMinusKFast
      currSlow = c * kSlow + currSlow * oneMinusKSlow

      // 金叉判断
      if (!inPosition && prevFast <= prevSlow && currFast > currSlow) {
        const fText = fmtPrice(currFast)
        const sText = fmtPrice(currSlow)
        signals.push({
          index: i,
          time: bar.openTime,
          action: 'entry',
          direction: 'long',
          price: c,
          reason: `EMA(${fastP}) (${fText}) 上穿 EMA(${slowP}) (${sText}) 形成金叉`,
          reasonKey: 'strat.ema-crossover.reason.entry',
          reasonParams: { fastP, fast: fText, slowP, slow: sText },
        })
        inPosition = true
      }
      // 死叉判断
      else if (inPosition && prevFast >= prevSlow && currFast < currSlow) {
        const fText = fmtPrice(currFast)
        const sText = fmtPrice(currSlow)
        signals.push({
          index: i,
          time: bar.openTime,
          action: 'exit',
          direction: 'flat',
          price: c,
          reason: `EMA(${fastP}) (${fText}) 下穿 EMA(${slowP}) (${sText}) 形成死叉`,
          reasonKey: 'strat.ema-crossover.reason.exit',
          reasonParams: { fastP, fast: fText, slowP, slow: sText },
        })
        inPosition = false
      }

      prevFast = currFast
      prevSlow = currSlow
    }

    return signals
  },
}
