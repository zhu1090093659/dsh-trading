/**
 * 策略与选股器管理名册合成与内置源码导出（策略管理，2026-09-07）。
 *
 * 覆盖 + 墓碑模型的唯一合成逻辑：内置范式（代码常量）为出厂默认层，
 * 自定义 store 中同 id 的记录是覆盖层，墓碑表是删除层。agent 侧与 GUI 侧共用。
 * 纯函数、零 Node 依赖，浏览器安全。
 */
import { strategyParadigms } from './paradigms/index.ts'
import { screenerParadigms } from './screeners/index.ts'
import type { StrategyDefinition, StrategyParamSpec } from './types.ts'
import type { CustomStrategyRecord } from './custom.ts'
import type { ScreenerColumnSpec, ScreenerDefinition } from './screeners/types.ts'
import type { CustomScreenerRecord } from './custom-screener.ts'

/** 内置范式策略 id 集合（稳定词汇；选股器 id 带 'scr.' 前缀，不在此列）。 */
export const BUILTIN_STRATEGY_IDS: ReadonlySet<string> = new Set(strategyParadigms.map((d) => d.id))

/** 内置选股器 id 集合（'scr.' 前缀词汇）。 */
export const BUILTIN_SCREENER_IDS: ReadonlySet<string> = new Set(screenerParadigms.map((d) => d.id))

export function isBuiltinStrategyId(id: string): boolean {
  return BUILTIN_STRATEGY_IDS.has(id)
}

export function isBuiltinScreenerId(id: string): boolean {
  return BUILTIN_SCREENER_IDS.has(id)
}

function applyRosterManagement<T extends { readonly id: string }>(
  builtins: readonly T[],
  defs: readonly T[],
  deletedIds: readonly string[],
  builtinIds: ReadonlySet<string>,
): T[] {
  const deleted = new Set(deletedIds)
  const overrides = new Map<string, T>()
  const customs: T[] = []
  for (const def of defs) {
    if (builtinIds.has(def.id)) overrides.set(def.id, def)
    else customs.push(def)
  }
  const roster: T[] = []
  for (const builtin of builtins) {
    if (deleted.has(builtin.id)) continue
    roster.push(overrides.get(builtin.id) ?? builtin)
  }
  return [...roster, ...customs]
}

function normalizeMethodSource(fn: (...args: never[]) => unknown, methodName: 'compute' | 'evaluate'): string {
  const raw = fn.toString().trim()
  const pattern = methodName === 'compute'
    ? /^compute\s*\(([^)]*)\)\s*\{([\s\S]*)\}$/
    : /^evaluate\s*\(([^)]*)\)\s*\{([\s\S]*)\}$/
  const method = raw.match(pattern)
  return method !== null ? `(${method[1]}) => {${method[2]}}` : raw
}

function cloneParamSpecs(specs: readonly StrategyParamSpec[]): StrategyParamSpec[] {
  return specs.map((p) => ({
    key: p.key, label: p.label, default: p.default, min: p.min, max: p.max, step: p.step,
  }))
}

/** 名册合成：内置 − 墓碑，覆盖记录原位替换同 id 内置，自定义按传入顺序追加。 */
export function applyStrategyManagement(
  paradigms: readonly StrategyDefinition[],
  defs: readonly StrategyDefinition[],
  deletedIds: readonly string[],
): StrategyDefinition[] {
  return applyRosterManagement(paradigms, defs, deletedIds, BUILTIN_STRATEGY_IDS)
}

/** 内置策略 compute 源码导出（GUI「编辑内置」预填用）。 */
export function builtinStrategySource(def: StrategyDefinition): string {
  return normalizeMethodSource(def.compute as (...args: never[]) => unknown, 'compute')
}

/** 内置策略 → 可编辑记录预填（GUI 编辑器初值，保留 step）。 */
export function builtinStrategyRecord(def: StrategyDefinition): CustomStrategyRecord {
  return {
    id: def.id,
    title: def.name,
    horizon: def.horizon,
    summary: def.summary,
    paramsJson: JSON.stringify(cloneParamSpecs(def.params)),
    computeSource: builtinStrategySource(def),
    createdAt: Date.now(),
  }
}

/** 选股器名册合成（覆盖 + 墓碑，与 applyStrategyManagement 同模型）。 */
export function applyScreenerManagement(
  builtins: readonly ScreenerDefinition[],
  defs: readonly ScreenerDefinition[],
  deletedIds: readonly string[],
): ScreenerDefinition[] {
  return applyRosterManagement(builtins, defs, deletedIds, BUILTIN_SCREENER_IDS)
}

/** 内置选股器 evaluate 源码导出（GUI「编辑内置」预填用）。 */
export function builtinScreenerSource(def: ScreenerDefinition): string {
  return normalizeMethodSource(def.evaluate as (...args: never[]) => unknown, 'evaluate')
}

/** 内置选股器 → 可编辑记录预填（columns 序列化保真）。 */
export function builtinScreenerRecord(def: ScreenerDefinition): CustomScreenerRecord {
  const columns: ScreenerColumnSpec[] = def.columns.map((c) => (
    c.format === undefined ? { key: c.key, label: c.label } : { key: c.key, label: c.label, format: c.format }
  ))
  return {
    id: def.id,
    title: def.name,
    horizon: 'swing',
    summary: def.summary,
    paramsJson: JSON.stringify(cloneParamSpecs(def.params)),
    columnsJson: JSON.stringify(columns),
    evaluateSource: builtinScreenerSource(def),
    createdAt: Date.now(),
  }
}
