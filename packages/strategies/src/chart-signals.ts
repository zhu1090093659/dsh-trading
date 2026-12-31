/**
 * 图表策略信号绑定模型（Host SSOT，浏览器安全，零 Node.js 运行时依赖）。
 *
 * 与 @dshtrading/indicators 的 chart-activations.ts 同构：
 * host 侧 store 为唯一权威，客户端 localStorage 降级为缓存镜像。
 * 支持全局默认策略绑定（global）与按标的覆盖（symbolBindings[market:symbol]）。
 */
import type { StrategyParamSpec } from './types.ts'

export interface ChartSignalBinding {
  readonly enabled: boolean
  readonly strategyId: string | null
  readonly params: Record<string, number>
}

export interface ChartSignalConfig {
  readonly global: ChartSignalBinding
  readonly symbolBindings?: Record<string, ChartSignalBinding>
}

export interface EffectiveChartSignal extends ChartSignalBinding {
  readonly source: 'symbol' | 'global'
}

export interface ChartSignalStore {
  get(): Promise<ChartSignalConfig>
  set(config: ChartSignalConfig): Promise<void>
  update(mutate: (current: ChartSignalConfig) => ChartSignalConfig): Promise<ChartSignalConfig>
}

export const EMPTY_CHART_SIGNAL_CONFIG: ChartSignalConfig = {
  global: { enabled: false, strategyId: null, params: {} },
}

/** 按标的覆盖的 scope 键：`${market}:${symbol}`。 */
export function signalScopeKey(market: string, symbol: string): string {
  return market + ':' + symbol
}

function isPlainRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
}

function cloneFiniteParams(raw: unknown): Record<string, number> {
  if (!isPlainRecord(raw)) return {}
  const out: Record<string, number> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key.trim() !== '' && typeof value === 'number' && Number.isFinite(value)) out[key] = value
  }
  return out
}

/** 单条绑定清洗：strategyId 为 null/空串时强制 enabled=false 且 params 为空；脱引用深拷贝。 */
export function sanitizeChartSignalBinding(raw: unknown): ChartSignalBinding | undefined {
  if (!isPlainRecord(raw)) return undefined
  const rawId = raw.strategyId
  if (rawId === null || rawId === undefined) {
    return { enabled: false, strategyId: null, params: {} }
  }
  if (typeof rawId !== 'string') return undefined
  const strategyId = rawId.trim()
  if (strategyId === '') {
    return { enabled: false, strategyId: null, params: {} }
  }
  const enabled = raw.enabled === true
  return {
    enabled,
    strategyId,
    params: cloneFiniteParams(raw.params),
  }
}

/** 整份配置清洗：坏形回落 EMPTY；symbolBindings 逐条校验丢弃坏条目，空表省略字段。 */
export function sanitizeChartSignalConfig(raw: unknown): ChartSignalConfig {
  if (!isPlainRecord(raw)) {
    return { global: { enabled: false, strategyId: null, params: {} } }
  }
  const global = sanitizeChartSignalBinding(raw.global) ?? { enabled: false, strategyId: null, params: {} }
  const rawSymbols = raw.symbolBindings
  if (!isPlainRecord(rawSymbols)) return { global }

  const symbolBindings: Record<string, ChartSignalBinding> = {}
  for (const [scope, entry] of Object.entries(rawSymbols)) {
    const cleanScope = scope.trim()
    if (cleanScope === '') continue
    const cleanBinding = sanitizeChartSignalBinding(entry)
    if (cleanBinding !== undefined) symbolBindings[cleanScope] = cleanBinding
  }
  return Object.keys(symbolBindings).length > 0 ? { global, symbolBindings } : { global }
}

/** 解析当前标的实际生效的绑定：按标的覆盖优先于全局默认。 */
export function resolveChartSignal(
  config: ChartSignalConfig,
  market?: string,
  symbol?: string,
): EffectiveChartSignal {
  if (market !== undefined && symbol !== undefined && config.symbolBindings !== undefined) {
    const scoped = config.symbolBindings[signalScopeKey(market, symbol)]
    if (scoped !== undefined) {
      return { enabled: scoped.enabled, strategyId: scoped.strategyId, params: { ...scoped.params }, source: 'symbol' }
    }
  }
  return {
    enabled: config.global.enabled,
    strategyId: config.global.strategyId,
    params: { ...config.global.params },
    source: 'global',
  }
}

/** 生成策略参数规格的默认值映射。 */
export function defaultStrategyParams(specs: readonly StrategyParamSpec[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const spec of specs) out[spec.key] = spec.default
  return out
}

/**
 * 策略参数收敛（不取整！支持 bollinger-reversion 等浮点 step 如 0.5）。
 * specs 存在时：有限数字 clamp 到 [min, max]，缺失/非法回退 default，未声明键丢弃。
 * specs 缺失时：保留全部有限数字条目。
 */
export function clampStrategyParams(
  specs: readonly StrategyParamSpec[] | undefined,
  params: Readonly<Record<string, number>>,
): Record<string, number> {
  if (specs === undefined) {
    return cloneFiniteParams(params)
  }
  const out: Record<string, number> = {}
  for (const spec of specs) {
    const raw = params[spec.key]
    out[spec.key] = typeof raw === 'number' && Number.isFinite(raw)
      ? Math.min(spec.max, Math.max(spec.min, raw))
      : spec.default
  }
  return out
}

/** 更新全局默认绑定，保留既有按标的覆盖。 */
export function withGlobalChartSignal(
  config: ChartSignalConfig,
  binding: ChartSignalBinding,
): ChartSignalConfig {
  const cleanGlobal = sanitizeChartSignalBinding(binding) ?? { enabled: false, strategyId: null, params: {} }
  const clean = sanitizeChartSignalConfig(config)
  return clean.symbolBindings !== undefined ? { global: cleanGlobal, symbolBindings: clean.symbolBindings } : { global: cleanGlobal }
}

/** 更新或清除某个标的的覆盖绑定；undefined 表示删除该覆盖（空表时省略字段）。 */
export function withSymbolChartSignal(
  config: ChartSignalConfig,
  scope: string,
  binding: ChartSignalBinding | undefined,
): ChartSignalConfig {
  const cleanScope = scope.trim()
  const clean = sanitizeChartSignalConfig(config)
  if (cleanScope === '') return clean
  const nextSymbols: Record<string, ChartSignalBinding> = { ...(clean.symbolBindings ?? {}) }
  if (binding === undefined) {
    delete nextSymbols[cleanScope]
  } else {
    const cleanBinding = sanitizeChartSignalBinding(binding)
    if (cleanBinding === undefined) return clean
    nextSymbols[cleanScope] = cleanBinding
  }
  return Object.keys(nextSymbols).length > 0
    ? { global: clean.global, symbolBindings: nextSymbols }
    : { global: clean.global }
}

/** 内存版图表信号绑定存储（浏览器与单测用）。 */
export function createMemoryChartSignalStore(initial?: ChartSignalConfig): ChartSignalStore {
  let state: ChartSignalConfig = sanitizeChartSignalConfig(initial)
  return {
    get: async () => sanitizeChartSignalConfig(state),
    set: async (config) => {
      state = sanitizeChartSignalConfig(config)
    },
    update: async (mutate) => {
      state = sanitizeChartSignalConfig(mutate(sanitizeChartSignalConfig(state)))
      return sanitizeChartSignalConfig(state)
    },
  }
}
