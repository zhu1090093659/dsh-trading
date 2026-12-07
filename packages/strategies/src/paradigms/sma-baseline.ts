/**
 * 200 日均线择时基线策略（长线，Meb Faber GTAA 经典）。
 *
 * 入场：收盘价站上 SMA200 牛市生命线，全仓持有。
 * 出场：收盘价跌破 SMA200 熊市防线，空仓避险。
 *
 * compute 自包含（单遍标量滚动 SMA，零中间数组分配，与 @dshtrading/indicators math.ts 同式）：
 * 策略管理（覆盖内置）可经 compute.toString() 导出完整可编译源码。
 */
import type { StrategyDefinition, StrategySignal } from '../types.ts'

export const smaBaselineStrategy: StrategyDefinition = {
  id: 'sma-baseline',
  horizon: 'long',
  name: '200 日均线牛熊择时基线',
  summary: '收盘价站上 SMA200 均线做多，跌破均线空仓避险（长线资产配置经典基线）',
  params: [
    { key: 'period', label: '长期均线周期', default: 200, min: 50, max: 300, step: 10 },
  ],
  compute(bars, params) {
    const period = Math.max(10, Math.round(params.period ?? 200))
    const n = bars.length
    const signals: StrategySignal[] = []
    if (n < period) return signals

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
    for (let i = 0; i < period - 1; i++) {
      const c = bars[i]!.close
      if (c - c === 0) sum += c
      else badCount++
    }
    let inPosition = false

    for (let i = period - 1; i < n; i++) {
      const bar = bars[i]!
      const currentClose = bar.close
      if (currentClose - currentClose === 0) sum += currentClose
      else badCount++
      if (i >= period) {
        const old = bars[i - period]!.close
        if (old - old === 0) sum -= old
        else badCount--
      }
      if (badCount > 0) continue

      const currentSma = sum / period
      if (!inPosition && currentClose > currentSma) {
        const cText = fmtPrice(currentClose)
        const sText = fmtPrice(currentSma)
        signals.push({
          index: i,
          time: bar.openTime,
          action: 'entry',
          direction: 'long',
          price: currentClose,
          reason: `收盘价 (${cText}) 站上长期基线 SMA(${period}) (${sText})，确立多头趋势`,
          reasonKey: 'strat.sma-baseline.reason.entry',
          reasonParams: { close: cText, period, sma: sText },
        })
        inPosition = true
      } else if (inPosition && currentClose < currentSma) {
        const cText = fmtPrice(currentClose)
        const sText = fmtPrice(currentSma)
        signals.push({
          index: i,
          time: bar.openTime,
          action: 'exit',
          direction: 'flat',
          price: currentClose,
          reason: `收盘价 (${cText}) 跌破长期基线 SMA(${period}) (${sText})，转入防御避险`,
          reasonKey: 'strat.sma-baseline.reason.exit',
          reasonParams: { close: cText, period, sma: sText },
        })
        inPosition = false
      }
    }

    return signals
  },
}
