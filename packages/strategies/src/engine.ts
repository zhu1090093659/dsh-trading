/**
 * 纯函数回测执行器（对齐 docs/design/strategy-tab.md §3.2）。
 *
 * 有序信号 O(1) 游标直推、空仓段 O(1) 闭式 Welford 夏普跳跃、
 * 零逐根净值数组分配（仅记极小成交状态跃迁表，首次读取 .equity 时精确回放并原地固化）。
 */
import type { Kline } from '@dshtrading/indicators'
import type {
  BacktestMetrics,
  BacktestOptions,
  BacktestResult,
  EquityPoint,
  StrategyDefinition,
  StrategySignal,
  TradeRecord,
} from './types.ts'

const DEFAULT_INITIAL_CAPITAL = 100_000
const DEFAULT_FEE_RATE = 0.001
const MS_PER_YEAR = 365.25 * 86_400_000

function estimateBarsPerYear(bars: readonly Kline[]): number {
  const n = bars.length
  if (n < 2) return 250
  const totalSpan = bars[n - 1]!.openTime - bars[0]!.openTime
  if (totalSpan <= 0) return 250
  const avgInterval = totalSpan / (n - 1)
  return avgInterval > 0 ? Math.max(1, Math.min(MS_PER_YEAR / avgInterval, 365 * 1440)) : 250
}

function replayEquityCurve(
  bars: readonly Kline[], initialCapital: number, sellFee: number,
  evIndices: readonly number[], evShares: readonly number[], evCash: readonly number[],
): EquityPoint[] {
  const n = bars.length, out = new Array<EquityPoint>(n), evLen = evIndices.length
  let evCursor = 0, shares = 0, cash = initialCapital, isLong = false, peakEquity = initialCapital
  for (let i = 0; i < n; i++) {
    if (evCursor < evLen && evIndices[evCursor] === i) {
      shares = evShares[evCursor]!; cash = evCash[evCursor]!; isLong = shares > 0; evCursor += 1
    }
    const bar = bars[i]!
    const currentEquity = isLong ? shares * bar.close * sellFee : cash
    if (currentEquity > peakEquity) peakEquity = currentEquity
    const drawdownPercent = peakEquity > 0 ? ((currentEquity - peakEquity) / peakEquity) * 100 : 0
    out[i] = { time: bar.openTime, equity: currentEquity, drawdownPercent }
  }
  return out
}

export function run(
  bars: readonly Kline[],
  strategy: StrategyDefinition,
  paramsOverride: Record<string, number> = {},
  options: BacktestOptions = {},
): BacktestResult {
  const initialCapital = options.initialCapital ?? DEFAULT_INITIAL_CAPITAL
  const feeRate = options.feeRate ?? DEFAULT_FEE_RATE
  const slippage = options.slippage ?? 0
  const includeEquity = options.includeEquity !== false

  if (!bars || bars.length === 0) {
    return {
      signals: [], trades: [], equity: [], initialCapital, finalCapital: initialCapital,
      metrics: { totalReturn: 0, cagr: 0, maxDrawdown: 0, sharpe: 0, winRate: 0, profitFactor: 0, tradeCount: 0, exposure: 0 },
    }
  }

  const n = bars.length
  const resolvedParams: Record<string, number> = {}
  for (const p of strategy.params) resolvedParams[p.key] = paramsOverride[p.key] ?? p.default
  const signals = strategy.compute(bars, resolvedParams)

  let signalsSorted = true, prevSigIdx = -1
  const sigLen = signals.length
  for (let s = 0; s < sigLen; s++) {
    const idx = signals[s]!.index
    if (idx <= prevSigIdx || idx < 0 || idx >= n) { signalsSorted = false; break }
    prevSigIdx = idx
  }
  let signalMap: Map<number, StrategySignal> | null = null
  if (!signalsSorted) {
    signalMap = new Map<number, StrategySignal>()
    for (let s = 0; s < sigLen; s++) {
      const sig = signals[s]!
      if (sig.index >= 0 && sig.index < n) signalMap.set(sig.index, sig)
    }
  }

  let cash = initialCapital, shares = 0, isLong = false
  let entryIndex = -1, entryTime = 0, entryPrice = 0, entryCashCost = 0, totalHoldingBars = 0
  let winCount = 0, totalWinAmount = 0, totalLossAmount = 0
  const trades: TradeRecord[] = [], evIndices: number[] = [], evShares: number[] = [], evCash: number[] = []
  const buySlip = 1 + slippage, sellSlip = 1 - slippage, buyFee = 1 + feeRate, sellFee = 1 - feeRate, feeRatio = sellFee / buyFee
  let peakEquity = initialCapital, maxDrawdown = 0, ddThresh = 1 + 1e-12, prevEquity = 0, lastEquity = initialCapital
  let retCount = 0, retMean = 0, retM2 = 0, sigCursor = 0
  let nextSigIdx = signalsSorted && sigLen > 0 ? signals[0]!.index : -1

  for (let i = 0; i < n; i++) {
    const currentBar = bars[i]!
    if (i > 0) {
      let prevSignal: StrategySignal | undefined
      if (signalsSorted) {
        if (i - 1 === nextSigIdx) {
          prevSignal = signals[sigCursor++]
          nextSigIdx = sigCursor < sigLen ? signals[sigCursor]!.index : -1
        }
      } else {
        prevSignal = signalMap!.get(i - 1)
      }
      if (prevSignal !== undefined) {
        if (prevSignal.action === 'entry' && !isLong) {
          const executedBuyPrice = currentBar.open * buySlip
          if (executedBuyPrice > 0) {
            shares = cash / (executedBuyPrice * buyFee)
            entryCashCost = cash; cash = 0; isLong = true
            entryIndex = i; entryTime = currentBar.openTime; entryPrice = executedBuyPrice
            if (includeEquity) { evIndices.push(i); evShares.push(shares); evCash.push(0) }
          }
        } else if (prevSignal.action === 'exit' && isLong) {
          const executedSellPrice = currentBar.open * sellSlip
          const netCash = shares * executedSellPrice * sellFee
          const profit = netCash - entryCashCost
          const returnPercent = ((executedSellPrice / entryPrice) * feeRatio - 1) * 100
          const holdingBars = i - entryIndex
          const record: TradeRecord = prevSignal.reasonKey !== undefined && prevSignal.reasonParams !== undefined
            ? {
              entryIndex, entryTime, entryPrice, exitIndex: i, exitTime: currentBar.openTime,
              exitPrice: executedSellPrice, returnPercent, profit, holdingBars,
              exitReason: prevSignal.reason, exitReasonKey: prevSignal.reasonKey, exitReasonParams: prevSignal.reasonParams,
            }
            : {
              entryIndex, entryTime, entryPrice, exitIndex: i, exitTime: currentBar.openTime,
              exitPrice: executedSellPrice, returnPercent, profit, holdingBars, exitReason: prevSignal.reason,
              ...(prevSignal.reasonKey !== undefined ? { exitReasonKey: prevSignal.reasonKey } : {}),
              ...(prevSignal.reasonParams !== undefined ? { exitReasonParams: prevSignal.reasonParams } : {}),
            }
          trades.push(record)
          if (profit > 0) { winCount += 1; totalWinAmount += profit } else if (profit < 0) totalLossAmount += -profit
          cash = netCash; shares = 0; isLong = false; entryIndex = -1
          if (includeEquity) { evIndices.push(i); evShares.push(0); evCash.push(netCash) }
        }
      }
    }

    if (isLong && signalsSorted) {
      while (sigCursor < sigLen && signals[sigCursor]!.action !== 'exit') sigCursor += 1
      nextSigIdx = sigCursor < sigLen ? signals[sigCursor]!.index : -1
      const holdEnd = nextSigIdx >= 0 ? nextSigIdx : n - 1
      const scale = shares * sellFee
      totalHoldingBars += holdEnd - i + 1
      for (let j = i; j <= holdEnd; j++) {
        const eq = bars[j]!.close * scale
        if (eq > peakEquity) peakEquity = eq
        else if (peakEquity > 0 && eq <= peakEquity * ddThresh) {
          const dd = ((eq - peakEquity) / peakEquity) * 100
          if (dd < maxDrawdown) { maxDrawdown = dd; ddThresh = 1 + maxDrawdown * 0.01 + 1e-12 }
        }
        const ret = prevEquity > 0 ? (eq - prevEquity) / prevEquity : 0
        retCount += 1
        const delta = ret - retMean
        retMean += delta / retCount
        retM2 += delta * (ret - retMean)
        prevEquity = eq
      }
      lastEquity = prevEquity
      i = holdEnd
      continue
    }

    if (isLong) totalHoldingBars += 1
    const currentEquity = isLong ? shares * currentBar.close * sellFee : cash
    if (currentEquity > peakEquity) peakEquity = currentEquity
    else if (peakEquity > 0 && currentEquity <= peakEquity * ddThresh) {
      const currentDrawdown = ((currentEquity - peakEquity) / peakEquity) * 100
      if (currentDrawdown < maxDrawdown) { maxDrawdown = currentDrawdown; ddThresh = 1 + maxDrawdown * 0.01 + 1e-12 }
    }

    if (i > 0) {
      const ret = prevEquity > 0 ? (currentEquity - prevEquity) / prevEquity : 0
      retCount += 1
      const delta = ret - retMean
      retMean += delta / retCount
      retM2 += delta * (ret - retMean)
    }
    prevEquity = currentEquity
    lastEquity = currentEquity

    if (!isLong && signalsSorted) {
      while (sigCursor < sigLen && signals[sigCursor]!.action !== 'entry') sigCursor += 1
      nextSigIdx = sigCursor < sigLen ? signals[sigCursor]!.index : -1
      const nextExec = nextSigIdx >= 0 ? nextSigIdx + 1 : n
      const flatSpan = (nextExec < n ? nextExec : n) - (i + 1)
      if (flatSpan > 0) {
        const newCount = retCount + flatSpan
        if (retMean !== 0) {
          retM2 += (retCount * flatSpan * retMean * retMean) / newCount
          retMean = (retMean * retCount) / newCount
        }
        retCount = newCount
        i += flatSpan
      }
    }
  }

  const finalCapital = lastEquity
  const totalReturn = ((finalCapital - initialCapital) / initialCapital) * 100
  const tradeCount = trades.length
  const winRate = tradeCount > 0 ? (winCount / tradeCount) * 100 : 0
  const profitFactor = totalLossAmount === 0 ? (totalWinAmount > 0 ? Infinity : 0) : totalWinAmount / totalLossAmount
  const exposure = (totalHoldingBars / n) * 100

  let cagr = 0
  if (n > 1) {
    const years = (bars[n - 1]!.openTime - bars[0]!.openTime) / MS_PER_YEAR
    if (years > 0.01 && finalCapital > 0) cagr = (Math.pow(finalCapital / initialCapital, 1 / years) - 1) * 100
    else if (finalCapital <= 0) cagr = -100
  }

  let sharpe = 0
  if (retCount > 1) {
    const variance = retM2 / (retCount - 1)
    const stdev = Math.sqrt(variance > 0 ? variance : 0)
    if (stdev > 0) sharpe = (retMean / stdev) * Math.sqrt(estimateBarsPerYear(bars))
  }

  const metrics: BacktestMetrics = { totalReturn, cagr, maxDrawdown, sharpe, winRate, profitFactor, tradeCount, exposure }
  if (!includeEquity) return { signals, trades, equity: [], metrics, initialCapital, finalCapital }

  const result = { signals, trades, equity: [] as readonly EquityPoint[], metrics, initialCapital, finalCapital }
  Object.defineProperty(result, 'equity', {
    enumerable: true,
    configurable: true,
    get() {
      const arr = replayEquityCurve(bars, initialCapital, sellFee, evIndices, evShares, evCash)
      Object.defineProperty(result, 'equity', { value: arr, writable: true, enumerable: true, configurable: true })
      return arr
    },
    set(val: readonly EquityPoint[]) {
      Object.defineProperty(result, 'equity', { value: val, writable: true, enumerable: true, configurable: true })
    },
  })
  return result
}
