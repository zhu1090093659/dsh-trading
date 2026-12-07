/**
 * 唐奇安通道突破策略（短线，海龟简化版）。
 *
 * 入场：收盘价突破前 N1 根 K 线的最高价（突破追多）。
 * 出场：收盘价跌破前 N2 根 K 线的最低价（保护性离场）。
 *
 * compute 自包含（严格 O(N) 分块 Van Herk 前后缀无分支滑窗极值，纯数组兼容 vm 沙箱与 compute.toString() 导出）。
 */
import type { StrategyDefinition, StrategySignal } from '../types.ts'

export const donchianBreakoutStrategy: StrategyDefinition = {
  id: 'donchian-breakout',
  horizon: 'short',
  name: '唐奇安通道突破',
  summary: '收盘价突破前 N1 根最高价做多，跌破前 N2 根最低价离场（海龟经典简化版）',
  params: [
    { key: 'lookbackEntry', label: '突破周期 (N1)', default: 20, min: 5, max: 100, step: 1 },
    { key: 'lookbackExit', label: '离场周期 (N2)', default: 10, min: 2, max: 50, step: 1 },
  ],
  compute(bars, params) {
    const n1 = Math.max(2, Math.round(params.lookbackEntry ?? 20))
    const n2 = Math.max(1, Math.round(params.lookbackExit ?? 10))
    const len = bars.length
    const start = n1 > n2 ? n1 : n2
    const signals: StrategySignal[] = []
    if (len <= start) return signals

    // 价格文案小数位自适应（与 ../price-format.ts 同式；compute 需自包含）：
    // ≥1 默认 2 位，2 位舍入丢第 3 位有效小数时升 3 位
    const fmtPrice = (value: number): string => {
      if (!Number.isFinite(value)) return '—'
      const abs = Math.abs(value)
      if (abs < 1) return value.toFixed(abs >= 0.01 ? 4 : 6)
      const scaled = value * 100
      return value.toFixed(Math.abs(Math.round(scaled) - scaled) < 1e-7 ? 2 : 3)
    }

    // 分块 Van Herk 前后缀滑窗：窗口 [p - W + 1 .. p]（p = i - 1）仅用 O(W) 块后缀 + 标量前缀合成，零 while 分支预测失误。
    const sufMax = new Array<number>(n1).fill(-Infinity)
    const sufMin = new Array<number>(n2).fill(Infinity)
    const n1m1 = n1 - 1
    const n2m1 = n2 - 1

    const initP = start - 1
    const b1Start = Math.floor(initP / n1) * n1
    let preMax = -Infinity
    for (let k = b1Start; k < initP; k++) {
      const h = bars[k]!.high
      if (h > preMax) preMax = h
    }
    if (b1Start >= n1) {
      let s = -Infinity
      for (let r = n1m1; r >= 1; r--) {
        const h = bars[b1Start - n1 + r]!.high
        if (h > s) s = h
        sufMax[r] = s
      }
    }
    let r1 = initP - b1Start

    const b2Start = Math.floor(initP / n2) * n2
    let preMin = Infinity
    for (let k = b2Start; k < initP; k++) {
      const l = bars[k]!.low
      if (l < preMin) preMin = l
    }
    if (b2Start >= n2) {
      let s = Infinity
      for (let r = n2m1; r >= 1; r--) {
        const l = bars[b2Start - n2 + r]!.low
        if (l < s) s = l
        sufMin[r] = s
      }
    }
    let r2 = initP - b2Start

    let inPosition = false

    for (let i = start; i < len; i++) {
      const p = i - 1
      const prevBar = bars[p]!
      const ph = prevBar.high
      const pl = prevBar.low

      if (r1 === 0) {
        let s = -Infinity
        const base1 = p - n1
        for (let r = n1m1; r >= 1; r--) {
          const h = bars[base1 + r]!.high
          if (h > s) s = h
          sufMax[r] = s
        }
        preMax = ph > -Infinity ? ph : -Infinity
      } else if (ph > preMax) {
        preMax = ph
      }

      if (n2 === 1) {
        preMin = pl < Infinity ? pl : Infinity
      } else if (r2 === 0) {
        let s = Infinity
        const base2 = p - n2
        for (let r = n2m1; r >= 1; r--) {
          const l = bars[base2 + r]!.low
          if (l < s) s = l
          sufMin[r] = s
        }
        preMin = pl < Infinity ? pl : Infinity
      } else if (pl < preMin) {
        preMin = pl
      }

      const bar = bars[i]!
      const currentClose = bar.close
      if (!inPosition) {
        const highestHigh = r1 === n1m1 ? preMax : (sufMax[r1 + 1]! > preMax ? sufMax[r1 + 1]! : preMax)
        if (currentClose > highestHigh) {
          const cText = fmtPrice(currentClose)
          const hText = fmtPrice(highestHigh)
          signals.push({
            index: i,
            time: bar.openTime,
            action: 'entry',
            direction: 'long',
            price: currentClose,
            reason: `收盘价 (${cText}) 突破前 ${n1} 根最高价 (${hText})`,
            reasonKey: 'strat.donchian-breakout.reason.entry',
            reasonParams: { close: cText, n: n1, high: hText },
          })
          inPosition = true
        }
      } else {
        const lowestLow = r2 === n2m1 ? preMin : (sufMin[r2 + 1]! < preMin ? sufMin[r2 + 1]! : preMin)
        if (currentClose < lowestLow) {
          const cText = fmtPrice(currentClose)
          const lText = fmtPrice(lowestLow)
          signals.push({
            index: i,
            time: bar.openTime,
            action: 'exit',
            direction: 'flat',
            price: currentClose,
            reason: `收盘价 (${cText}) 跌破前 ${n2} 根最低价 (${lText})`,
            reasonKey: 'strat.donchian-breakout.reason.exit',
            reasonParams: { close: cText, n: n2, low: lText },
          })
          inPosition = false
        }
      }

      r1 += 1
      if (r1 === n1) r1 = 0
      r2 += 1
      if (r2 === n2) r2 = 0
    }

    return signals
  },
}
