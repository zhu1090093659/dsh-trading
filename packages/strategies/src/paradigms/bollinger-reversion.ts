/**
 * 布林带下轨均值回归策略（波段）。
 * compute 自包含（单遍 O(N) 局部平移重锚 + 平方距预筛免 sqrt，兼容 compute.toString() 源码导出）。
 */
import type { StrategyDefinition, StrategySignal } from '../types.ts'

export const bollingerReversionStrategy: StrategyDefinition = {
  id: 'bollinger-reversion',
  horizon: 'swing',
  name: '布林带下轨均值回归',
  summary: '价格跌破布林线下轨时介入抄底，反弹至中轨（基准均线）时平仓（波段通道回归）',
  params: [
    { key: 'period', label: '布林周期', default: 20, min: 5, max: 50, step: 1 },
    { key: 'multiplier', label: '标准差倍数 (k)', default: 2, min: 1, max: 4, step: 0.5 },
  ],
  compute(bars, params) {
    const period = Math.max(5, Math.round(params.period ?? 20))
    const k = Number(params.multiplier ?? 2)
    const n = bars.length
    const signals: StrategySignal[] = []
    if (!Number.isFinite(period) || period < 1 || n < period) return signals

    const fmtPrice = (value: number): string => {
      if (!Number.isFinite(value)) return '—'
      const abs = Math.abs(value)
      if (abs < 1) return value.toFixed(abs >= 0.01 ? 4 : 6)
      const scaled = value * 100
      return value.toFixed(Math.abs(Math.round(scaled) - scaled) < 1e-7 ? 2 : 3)
    }

    const pushSignal = (i: number, close: number, ref: number, isEntry: boolean): void => {
      const cText = fmtPrice(close)
      const rText = fmtPrice(ref)
      signals.push(isEntry
        ? {
          index: i, time: bars[i]!.openTime, action: 'entry', direction: 'long', price: close,
          reason: `收盘价 (${cText}) 跌破布林下轨 (${rText})，触发波段均值回归`,
          reasonKey: 'strat.bollinger-reversion.reason.entry', reasonParams: { close: cText, band: rText },
        }
        : {
          index: i, time: bars[i]!.openTime, action: 'exit', direction: 'flat', price: close,
          reason: `收盘价 (${cText}) 成功回归至布林中轨 (${rText})，完成目标止盈`,
          reasonKey: 'strat.bollinger-reversion.reason.exit', reasonParams: { close: cText, mid: rText },
        })
    }

    const invP = 1 / period, pMinus1 = period - 1, reanchorEvery = Math.max(512, period * 16), kSq = k * k
    let anchor = bars[0]!.close
    if (anchor - anchor !== 0) anchor = 0
    let sumD = 0, sumD2 = 0, sinceReanchor = 0, inPosition = false, badIndex = -1

    for (let i = 0; i < pMinus1; i++) {
      const d = bars[i]!.close - anchor
      sumD += d; sumD2 += d * d
    }
    if (sumD2 - sumD2 !== 0) badIndex = pMinus1

    if (badIndex < 0) {
      for (let i = pMinus1; i < n; i++) {
        const currentClose = bars[i]!.close
        const d = currentClose - anchor
        sumD += d; sumD2 += d * d
        if (i >= period) { const od = bars[i - period]!.close - anchor; sumD -= od; sumD2 -= od * od }
        if (sumD2 - sumD2 !== 0) { badIndex = i; break }
        sinceReanchor++
        const meanD = sumD * invP
        let currentMid = anchor + meanD
        let variance = (sumD2 - sumD * meanD) * invP
        if (sinceReanchor >= reanchorEvery || variance < 0 || (sumD2 > 0 && variance * period <= sumD2 * 1e-4)) {
          let s = 0, sq = 0
          const start = i - pMinus1
          for (let j = start; j <= i; j++) s += bars[j]!.close
          currentMid = s * invP
          for (let j = start; j <= i; j++) { const delta = bars[j]!.close - currentMid; sq += delta * delta }
          anchor = currentMid; sumD = 0; sumD2 = sq; sinceReanchor = 0; variance = sq * invP
        }
        if (!inPosition) {
          const posVar = variance > 0 ? variance : 0
          if (k > 0) {
            const gap = currentMid - currentClose
            if (gap <= 0 || gap * gap < kSq * posVar * 0.999999) continue
          }
          const currentLower = currentMid - k * Math.sqrt(posVar)
          if (currentClose < currentLower) { pushSignal(i, currentClose, currentLower, true); inPosition = true }
        } else if (currentClose >= currentMid) {
          pushSignal(i, currentClose, currentMid, false); inPosition = false
        }
      }
      if (badIndex < 0) return signals
    }

    for (let i = badIndex; i < n; i++) {
      let s = 0, sq = 0, ok = true
      for (let j = i - pMinus1; j <= i; j++) { const v = bars[j]!.close; if (v - v !== 0) { ok = false; break } s += v }
      if (!ok) continue
      const currentMid = s * invP, currentClose = bars[i]!.close
      for (let j = i - pMinus1; j <= i; j++) { const delta = bars[j]!.close - currentMid; sq += delta * delta }
      const currentLower = currentMid - k * Math.sqrt(sq * invP)
      if (!inPosition && currentClose < currentLower) { pushSignal(i, currentClose, currentLower, true); inPosition = true }
      else if (inPosition && currentClose >= currentMid) { pushSignal(i, currentClose, currentMid, false); inPosition = false }
    }
    return signals
  },
}
