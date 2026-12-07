/**
 * 短周期 RSI 极值均值回归策略（短线，Connors 式）。
 *
 * 入场：RSI(2) < 10 极端超卖入场。
 * 出场：RSI(2) > 60 快速反弹获利了结。
 *
 * compute 自包含（单遍标量 Wilder RSI，与 @dshtrading/indicators math.ts 同式，含 CE-12 长度/平盘修复）：
 * 策略管理（覆盖内置）可经 compute.toString() 导出完整可编译源码。
 */
import type { StrategyDefinition, StrategySignal } from '../types.ts'

export const rsiReversionStrategy: StrategyDefinition = {
  id: 'rsi-reversion',
  horizon: 'short',
  name: 'RSI 短线极值回归',
  summary: '短周期 RSI(2) 进入极端超卖区抄底，快速反弹后止盈（经典均值回归）',
  params: [
    { key: 'rsiPeriod', label: 'RSI 周期', default: 2, min: 2, max: 14, step: 1 },
    { key: 'entryThreshold', label: '入场超卖阈值', default: 10, min: 1, max: 30, step: 1 },
    { key: 'exitThreshold', label: '出场止盈阈值', default: 60, min: 50, max: 95, step: 1 },
  ],
  compute(bars, params) {
    const period = Math.max(2, Math.round(params.rsiPeriod ?? 2))
    const enterThresh = Number(params.entryThreshold ?? 10)
    const exitThresh = Number(params.exitThreshold ?? 60)
    const n = bars.length
    const signals: StrategySignal[] = []
    if (!Number.isInteger(period) || period < 1 || n <= period) return signals

    let gain = 0
    let loss = 0
    let prevClose = bars[0]!.close
    if (prevClose - prevClose !== 0) return signals
    for (let i = 1; i <= period; i++) {
      const c = bars[i]!.close
      const delta = c - prevClose
      if (delta >= 0) gain += delta
      else loss -= delta
      prevClose = c
    }
    if ((gain + loss) - (gain + loss) !== 0) return signals

    const invP = 1 / period
    const pMinus1 = period - 1
    gain *= invP
    loss *= invP
    let inPosition = false

    for (let i = period; i < n; i++) {
      const bar = bars[i]!
      const c = bar.close
      if (i > period) {
        const delta = c - prevClose
        prevClose = c
        if (delta - delta !== 0) break
        const g = delta > 0 ? delta : 0
        const l = delta < 0 ? -delta : 0
        gain = (gain * pMinus1 + g) * invP
        loss = (loss * pMinus1 + l) * invP
      }
      const val = loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss)

      if (!inPosition && val < enterThresh) {
        const vText = val.toFixed(1)
        signals.push({
          index: i,
          time: bar.openTime,
          action: 'entry',
          direction: 'long',
          price: c,
          reason: `RSI(${period}) 达到极端超卖值 (${vText} < ${enterThresh})，触发反弹买入`,
          reasonKey: 'strat.rsi-reversion.reason.entry',
          reasonParams: { period, val: vText, thresh: enterThresh },
        })
        inPosition = true
      } else if (inPosition && val > exitThresh) {
        const vText = val.toFixed(1)
        signals.push({
          index: i,
          time: bar.openTime,
          action: 'exit',
          direction: 'flat',
          price: c,
          reason: `RSI(${period}) 回升至目标位 (${vText} > ${exitThresh})，止盈离场`,
          reasonKey: 'strat.rsi-reversion.reason.exit',
          reasonParams: { period, val: vText, thresh: exitThresh },
        })
        inPosition = false
      }
    }

    return signals
  },
}
