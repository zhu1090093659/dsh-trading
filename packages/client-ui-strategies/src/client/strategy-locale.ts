/**
 * Locale lookup helpers for strategy/screener titles, params, columns, and reasons.
 */
import type { StrategyLocaleKey } from './contract.ts'

type T = (key: StrategyLocaleKey, params?: Record<string, unknown>) => string

const translateOr = (key: StrategyLocaleKey, fallback: string, t: T, params?: Record<string, unknown>): string => {
  const translated = t(key, params)
  return translated !== key ? translated : fallback
}

export const strategyName = (def: { id: string; name: string }, t: T): string =>
  translateOr(`strat.${def.id}` as StrategyLocaleKey, def.name, t)
export const strategySummary = (def: { id: string; summary: string }, t: T): string =>
  translateOr(`strat.${def.id}.summary` as StrategyLocaleKey, def.summary, t)
export const paramLabel = (def: { id: string }, param: { key: string; label: string }, t: T): string =>
  translateOr(`strat.${def.id}.param.${param.key}` as StrategyLocaleKey, param.label, t)
export const screenerName = (def: { id: string; name: string }, t: T): string =>
  translateOr(def.id as StrategyLocaleKey, def.name, t)
export const screenerSummary = (def: { id: string; summary: string }, t: T): string =>
  translateOr(`${def.id}.summary` as StrategyLocaleKey, def.summary, t)
export const screenerParamLabel = (def: { id: string }, param: { key: string; label: string }, t: T): string =>
  translateOr(`${def.id}.param.${param.key}` as StrategyLocaleKey, param.label, t)
export const screenerColumnLabel = (def: { id: string }, col: { key: string; label: string }, t: T): string =>
  translateOr(`${def.id}.col.${col.key}` as StrategyLocaleKey, col.label, t)

export function screenerReason(
  row: { reason: string; reasonKey?: string; reasonParams?: Readonly<Record<string, string | number>> },
  t: T,
): string {
  return row.reasonKey === undefined ? row.reason : translateOr(row.reasonKey as StrategyLocaleKey, row.reason, t, { ...(row.reasonParams ?? {}) })
}

export function exitReasonText(
  tr: { exitReason: string; exitReasonKey?: string; exitReasonParams?: Readonly<Record<string, string | number>> },
  t: T,
): string {
  if (tr.exitReasonKey === undefined) return tr.exitReason
  const params: Record<string, unknown> = { ...(tr.exitReasonParams ?? {}) }
  if (typeof params.cause === 'string' && (params.cause === 'momentumNegative' || params.cause === 'belowBaseline')) {
    const causeKey = `strat.momentum-12m.cause.${params.cause}` as StrategyLocaleKey
    params.cause = t(causeKey) !== causeKey ? t(causeKey) : params.cause
  }
  return translateOr(tr.exitReasonKey as StrategyLocaleKey, tr.exitReason, t, params)
}
