/**
 * Chart strategy signal computation & TradeRecord pairing.
 * Built-in paradigms run directly via @dshtrading/strategies engine;
 * custom/overridden records execute inside workerComputeRunner with timeout protection.
 */
import {
  clampStrategyParams,
  run,
  validateSignalSequence,
  workerComputeRunner,
  type BacktestResult,
  type CustomStrategyRecord,
  type Kline,
  type StrategyDefinition,
  type StrategyParamSpec,
  type StrategySignal,
  type TradeRecord,
} from '@dshtrading/strategies'
import type { ChartSignalMarkerInput } from './TvChart.tsx'

export type StrategyTranslate = (key: string, params?: Record<string, unknown>) => string
export type StrategyComputeRunner = (
  source: string,
  bars: readonly Kline[],
  params: Record<string, number>,
  timeoutMs: number,
) => Promise<unknown>

const CUSTOM_STRATEGY_TIMEOUT_MS = 2000

function translateOr(
  key: string,
  fallback: string,
  tStrategy: StrategyTranslate | undefined,
  params?: Record<string, unknown>,
): string {
  if (tStrategy === undefined) return fallback
  const translated = tStrategy(key, params)
  return translated !== key ? translated : fallback
}

export function localizeStrategyName(
  def: Pick<StrategyDefinition, 'id' | 'name'>,
  tStrategy?: StrategyTranslate,
): string {
  return translateOr(`strat.${def.id}`, def.name, tStrategy)
}

export function localizeStrategyParam(
  def: Pick<StrategyDefinition, 'id'>,
  param: Pick<StrategyParamSpec, 'key' | 'label'>,
  tStrategy?: StrategyTranslate,
): string {
  return translateOr(`strat.${def.id}.param.${param.key}`, param.label, tStrategy)
}

export function localizeSignalReason(
  sig: Pick<StrategySignal, 'reason' | 'reasonKey' | 'reasonParams'>,
  tStrategy?: StrategyTranslate,
): string {
  if (sig.reasonKey === undefined) return sig.reason
  const params: Record<string, unknown> = { ...(sig.reasonParams ?? {}) }
  if (typeof params.cause === 'string' && (params.cause === 'momentumNegative' || params.cause === 'belowBaseline')) {
    const causeKey = `strat.momentum-12m.cause.${params.cause}`
    params.cause = translateOr(causeKey, params.cause, tStrategy)
  }
  return translateOr(sig.reasonKey, sig.reason, tStrategy, params)
}

function sortedInRangeSignals(signals: readonly StrategySignal[], barCount: number): StrategySignal[] {
  const valid: StrategySignal[] = []
  let sorted = true
  let prevIndex = -1
  for (const sig of signals) {
    if (sig.index < 0 || sig.index >= barCount) continue
    if (sig.index < prevIndex) sorted = false
    prevIndex = sig.index
    valid.push(sig)
  }
  if (!sorted) valid.sort((a, b) => a.index - b.index)
  return valid
}

/**
 * Project BacktestResult onto chart markers following the engine's exact long/flat machine.
 * Note: engine.run() confirms signals at bars[i] close and fills at bars[i + 1] open,
 * so each TradeRecord attaches to the exit signal at index (trade.exitIndex - 1).
 */
export function projectBacktestToSignalMarkers(
  bars: readonly Kline[],
  backtestResult: BacktestResult,
  strategyName: string,
  tStrategy?: StrategyTranslate,
): readonly ChartSignalMarkerInput[] | undefined {
  if (bars.length === 0 || backtestResult.signals.length === 0) return undefined

  const tradeByExitSignalIndex = new Map<number, TradeRecord>()
  for (const trade of backtestResult.trades) {
    tradeByExitSignalIndex.set(trade.exitIndex - 1, trade)
  }

  const ordered = sortedInRangeSignals(backtestResult.signals, bars.length)
  const out: ChartSignalMarkerInput[] = []
  let isLong = false

  for (const sig of ordered) {
    if (sig.action === 'entry' && !isLong) {
      out.push({
        time: sig.time,
        action: 'entry',
        price: sig.price,
        reason: localizeSignalReason(sig, tStrategy),
        strategyName,
      })
      isLong = true
    } else if (sig.action === 'exit' && isLong) {
      const trade = tradeByExitSignalIndex.get(sig.index)
      out.push({
        time: sig.time,
        action: 'exit',
        price: sig.price,
        reason: localizeSignalReason(sig, tStrategy),
        strategyName,
        ...(trade !== undefined
          ? {
            trade: {
              entryPrice: trade.entryPrice,
              exitPrice: trade.exitPrice,
              returnPercent: trade.returnPercent,
              profit: trade.profit,
              holdingBars: trade.holdingBars,
            },
          }
          : {}),
      })
      isLong = false
    }
  }

  return out.length > 0 ? out : undefined
}

export interface ComputeChartSignalMarkersInput {
  readonly klines: readonly Kline[]
  readonly strategy: StrategyDefinition
  readonly customRecord?: CustomStrategyRecord | undefined
  readonly params: Readonly<Record<string, number>>
  readonly strategyName: string
  readonly tStrategy?: StrategyTranslate | undefined
  readonly runner?: StrategyComputeRunner | undefined
}

export interface ComputeChartSignalMarkersResult {
  readonly markers: readonly ChartSignalMarkerInput[] | undefined
  readonly error: string | null
}

export async function computeChartSignalMarkers(
  input: ComputeChartSignalMarkersInput,
): Promise<ComputeChartSignalMarkersResult> {
  const { klines, strategy, customRecord, params, strategyName, tStrategy, runner } = input
  if (klines.length === 0) return { markers: undefined, error: null }

  const clampedParams = clampStrategyParams(strategy.params, params)
  try {
    let result: BacktestResult
    if (customRecord !== undefined) {
      const exec = runner ?? workerComputeRunner
      const rawSignals = await exec(customRecord.computeSource, klines, clampedParams, CUSTOM_STRATEGY_TIMEOUT_MS)
      if (!Array.isArray(rawSignals)) {
        return { markers: undefined, error: `compute returned ${typeof rawSignals} instead of array` }
      }
      const seqError = validateSignalSequence(rawSignals, klines)
      if (seqError !== undefined) {
        return { markers: undefined, error: seqError }
      }
      const validSignals = rawSignals as StrategySignal[]
      result = run(klines, { ...strategy, compute: () => validSignals }, clampedParams, { includeEquity: false })
    } else {
      result = run(klines, strategy, clampedParams, { includeEquity: false })
    }
    return {
      markers: projectBacktestToSignalMarkers(klines, result, strategyName, tStrategy),
      error: null,
    }
  } catch (err) {
    return {
      markers: undefined,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}
