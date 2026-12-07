/**
 * 12 个月动量择时策略（长线，Fama-French 动量单标的经典化）。
 *
 * 入场：近 12 个月（约 250 根日 K）累计收益 > 0 且价格高于年线，强动量做多。
 * 出场：动量转负或价格跌破年线，动量衰竭离场。
 *
 * compute 自包含（单遍标量滚动 SMA，零中间数组分配，与 @dshtrading/indicators math.ts 同式）：
 * 策略管理（覆盖内置）可经 compute.toString() 导出完整可编译源码。
 */
import type { StrategyDefinition, StrategySignal } from '../types.ts'

export const momentum12mStrategy: StrategyDefinition = {
  id: 'momentum-12m',
  horizon: 'long',
  name: '12 个月动量择时',
  summary: '近 12 个月动量为正且站上年线做多，动量转负或破位离场（低换手长线动量）',
  params: [
    { key: 'lookbackBars', label: '动量回溯周期 (K线)', default: 250, min: 50, max: 500, step: 10 },
  ],
  compute(bars, params) {
    const lookback = Math.max(10, Math.round(params.lookbackBars ?? 250))
    const n = bars.length
    const signals: StrategySignal[] = []
    if (n <= lookback) return signals

    // 价格文案小数位自适应（与 ../price-format.ts 同式；compute 需自包含）：
    // ≥1 默认 2 位，2 位舍入丢第 3 位有效小数时升 3 位
    const fmtPrice = (value: number): string => {
      if (!Number.isFinite(value)) return '—'
      const abs = Math.abs(value)
      if (abs < 1) return value.toFixed(abs >= 0.01 ? 4 : 6)
      const scaled = value * 100
      return value.toFixed(Math.abs(Math.round(scaled) - scaled) < 1e-7 ? 2 : 3)
    }

    let sum = 0
    let badCount = 0
    for (let i = 0; i < lookback; i++) {
      const c = bars[i]!.close
      if (c - c === 0) sum += c
      else badCount++
    }
    let inPosition = false

    for (let i = lookback; i < n; i++) {
      const bar = bars[i]!
      const currentClose = bar.close
      const pastClose = bars[i - lookback]!.close
      if (currentClose - currentClose === 0) sum += currentClose
      else badCount++
      if (pastClose - pastClose === 0) sum -= pastClose
      else badCount--
      if (badCount > 0 || pastClose <= 0) continue

      const currentSma = sum / lookback
      const momentumReturn = (currentClose - pastClose) / pastClose

      if (!inPosition && momentumReturn > 0 && currentClose > currentSma) {
        const pct = (momentumReturn * 100).toFixed(1)
        const sText = fmtPrice(currentSma)
        signals.push({
          index: i,
          time: bar.openTime,
          action: 'entry',
          direction: 'long',
          price: currentClose,
          reason: `近 ${lookback} 周期动量为正 (+${pct}%) 且位于均线 (${sText}) 之上，确认强动量`,
          reasonKey: 'strat.momentum-12m.reason.entry',
          reasonParams: { n: lookback, pct, sma: sText },
        })
        inPosition = true
      } else if (inPosition && (momentumReturn <= 0 || currentClose < currentSma)) {
        const exitCause = momentumReturn <= 0 ? '动量转为负值' : '跌破基准均线'
        const pct = (momentumReturn * 100).toFixed(1)
        const sText = fmtPrice(currentSma)
        signals.push({
          index: i,
          time: bar.openTime,
          action: 'exit',
          direction: 'flat',
          price: currentClose,
          reason: `${exitCause} (${pct}% / SMA ${sText})，动量衰减平仓`,
          reasonKey: 'strat.momentum-12m.reason.exit',
          reasonParams: { cause: momentumReturn <= 0 ? 'momentumNegative' : 'belowBaseline', pct, sma: sText },
        })
        inPosition = false
      }
    }

    return signals
  },
}
