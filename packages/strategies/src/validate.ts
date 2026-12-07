/**
 * 自定义策略与选股器安全校验器（issue #31 / P2）。浏览器端与宿主两侧共用（纯库，零 Node 依赖）：
 *
 * 1. 结构校验：id / title / summary / paramsJson / 源码体（策略加 horizon，选股器加 columnsJson）
 * 2. 源码体积与编译检查（16KB 上限，语法必须可编译）
 * 3. 多场景样例试算（复用 indicators 的特征 K 线：上涨/下跌/平盘/缺口/极短；选股器加 300 根长序列）
 * 4. 策略信号序列校验（严格单调、收确认价对齐、entry/exit 交替）与选股器截面命中校验
 */
import {
  compileComputeSource,
  createSampleBars,
  workerComputeRunner,
  type AsyncComputeRunner,
  type Kline,
} from '@dshtrading/indicators'
import type {
  StrategyDefinition,
  StrategyHorizon,
  StrategyParamSpec,
  StrategySignal,
} from './types.ts'
import type { CustomStrategyRecord } from './custom.ts'
import type { ScreenerColumnSpec, ScreenerDefinition } from './screeners/types.ts'
import type { CustomScreenerRecord } from './custom-screener.ts'

const ID_PATTERN = /^[a-z0-9_][a-z0-9_-]{1,31}$/
const SCREENER_ID_PATTERN = /^scr\.[a-z0-9_][a-z0-9_-]{1,31}$/
const PARAM_KEY_PATTERN = /^[a-zA-Z0-9_]{1,16}$/
const MAX_SOURCE_LENGTH = 16 * 1024
const MAX_PARAMS_COUNT = 8
const MAX_COLUMNS_COUNT = 8
const MAX_SUMMARY_LENGTH = 120
const MAX_REASON_LENGTH = 200
const HORIZONS: readonly StrategyHorizon[] = ['short', 'swing', 'long']
const DEFAULT_TIMEOUT_MS = 100
const STANDARD_SCENARIOS = ['uptrend', 'downtrend', 'flat', 'gap', 'short'] as const

export type StrategyValidationResult =
  | { ok: true; definition: StrategyDefinition; record: CustomStrategyRecord }
  | { ok: false; reason: string }

export type ScreenerValidationResult =
  | { ok: true; definition: ScreenerDefinition; record: CustomScreenerRecord }
  | { ok: false; reason: string }

export const compileStrategySource = compileComputeSource as unknown as (
  source: string,
) => (bars: readonly Kline[], params: Readonly<Record<string, number>>) => StrategySignal[]

const errMsg = (error: unknown): string => String((error as { message?: string })?.message ?? error)

/** 信号序列专用校验（引擎语义对齐：i 收盘确认、i+1 开盘成交可复算）。 */
export function validateSignalSequence(
  signals: readonly unknown[],
  bars: readonly Kline[],
): string | undefined {
  let position: 'flat' | 'long' = 'flat'
  let prevIndex = -1
  for (let i = 0; i < signals.length; i++) {
    const s = signals[i]
    if (typeof s !== 'object' || s === null) return `signals[${i}] 必须是非空对象`
    const signal = s as Partial<StrategySignal>

    if (typeof signal.index !== 'number' || !Number.isInteger(signal.index)
      || signal.index < 0 || signal.index >= bars.length) {
      return `signals[${i}].index 必须是落在 [0, ${bars.length - 1}] 的整数（bar 下标），收到: ${String(signal.index)}`
    }
    if (signal.index <= prevIndex) {
      return `signals[${i}].index (${signal.index}) 必须严格大于前一个信号的 index (${prevIndex})——信号按 bar 下标单调递增`
    }
    prevIndex = signal.index

    if (signal.time !== bars[signal.index]!.openTime) {
      return `signals[${i}].time (${String(signal.time)}) 与 bars[${signal.index}].openTime (${String(bars[signal.index]!.openTime)}) 不一致——信号 time 必须等于确认 bar 的 openTime`
    }
    if (signal.action !== 'entry' && signal.action !== 'exit') {
      return `signals[${i}].action 必须是 "entry" 或 "exit"，收到: ${JSON.stringify(signal.action)}`
    }
    if (signal.direction !== 'long' && signal.direction !== 'flat') {
      return `signals[${i}].direction 必须是 "long" 或 "flat"，收到: ${JSON.stringify(signal.direction)}`
    }
    const expectedDirection = signal.action === 'entry' ? 'long' : 'flat'
    if (signal.direction !== expectedDirection) {
      return `signals[${i}].direction (${signal.direction}) 与 action (${signal.action}) 不配对——entry 对应 long，exit 对应 flat`
    }
    if (typeof signal.price !== 'number' || !Number.isFinite(signal.price)) {
      return `signals[${i}].price 必须是有限数字（确认时收盘价），收到: ${String(signal.price)}`
    }
    const close = bars[signal.index]!.close
    if (Math.abs(signal.price - close) > Math.max(1e-9, Math.abs(close) * 1e-6)) {
      return `signals[${i}].price (${signal.price}) 与确认 bar 收盘价 (${close}) 不一致——信号在 i 收盘确认，price 必须等于 bars[i].close`
    }
    if (typeof signal.reason !== 'string' || !signal.reason.trim()) {
      return `signals[${i}].reason 必须是非空字符串（人话解释）`
    }
    if (signal.reason.length > MAX_REASON_LENGTH) {
      return `signals[${i}].reason 超长（${signal.reason.length} > ${MAX_REASON_LENGTH}）`
    }
    if (signal.action === 'entry' && position === 'long') {
      return `signals[${i}] 在已持仓（前一个 entry 尚未 exit）时再次 entry——引擎不会重复开仓，序列不可复算`
    }
    if (signal.action === 'exit' && position === 'flat') {
      return `signals[${i}] 在空仓时 exit——没有可平的头寸，序列不可复算（首信号必须是 entry）`
    }
    position = signal.action === 'entry' ? 'long' : 'flat'
  }
  return undefined
}

/** 参数规格数组解析（策略/选股器校验共用）。 */
function parseParamSpecs(paramsJson: unknown): { ok: true; params: StrategyParamSpec[] } | { ok: false; reason: string } {
  if (paramsJson === undefined) return { ok: true, params: [] }
  if (typeof paramsJson !== 'string') {
    return { ok: false, reason: 'paramsJson 必须是字符串（StrategyParamSpec[] 的 JSON）' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(paramsJson)
  } catch (error) {
    return { ok: false, reason: `paramsJson 不是合法 JSON: ${errMsg(error)}` }
  }
  if (!Array.isArray(parsed)) return { ok: false, reason: 'paramsJson 解析结果必须是数组（StrategyParamSpec[]）' }
  if (parsed.length > MAX_PARAMS_COUNT) return { ok: false, reason: `策略参数数量超出上限（至多 ${MAX_PARAMS_COUNT} 个）` }

  const params: StrategyParamSpec[] = []
  for (let index = 0; index < parsed.length; index++) {
    const p = parsed[index]
    if (typeof p !== 'object' || p === null) return { ok: false, reason: `paramsJson[${index}] 必须是一个对象` }
    const spec = p as Partial<StrategyParamSpec>
    const key = typeof spec.key === 'string' ? spec.key.trim() : ''
    if (!PARAM_KEY_PATTERN.test(key)) {
      return { ok: false, reason: `paramsJson[${index}].key "${key}" 不合法：必须是 1-16 位字母数字或下划线` }
    }
    const label = typeof spec.label === 'string' ? spec.label.trim() : key
    const defVal = Number(spec.default)
    const minVal = Number(spec.min)
    const maxVal = Number(spec.max)
    if (!Number.isFinite(defVal) || !Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
      return { ok: false, reason: `paramsJson[${index}] (${key}) 的 default、min、max 必须是有限数字` }
    }
    if (minVal >= maxVal) {
      return { ok: false, reason: `paramsJson[${index}] (${key}) 的 min (${minVal}) 必须严格小于 max (${maxVal})` }
    }
    if (defVal < minVal || defVal > maxVal) {
      return { ok: false, reason: `paramsJson[${index}] (${key}) 的 default (${defVal}) 必须在 [min, max] (${minVal}..${maxVal}) 范围内` }
    }
    const stepVal = Number(spec.step)
    const step = Number.isFinite(stepVal) && stepVal > 0 ? stepVal : 1
    params.push({ key, label, default: defVal, min: minVal, max: maxVal, step })
  }
  return { ok: true, params }
}

function parseColumnSpecs(columnsJson: unknown): { ok: true; columns: ScreenerColumnSpec[] } | { ok: false; reason: string } {
  if (typeof columnsJson !== 'string' || !columnsJson.trim()) {
    return { ok: false, reason: '缺少 columnsJson（ScreenerColumnSpec[] 的 JSON，至少 1 列）' }
  }
  let parsedColumns: unknown
  try {
    parsedColumns = JSON.parse(columnsJson)
  } catch (error) {
    return { ok: false, reason: `columnsJson 不是合法 JSON: ${errMsg(error)}` }
  }
  if (!Array.isArray(parsedColumns) || parsedColumns.length === 0) {
    return { ok: false, reason: 'columnsJson 解析结果必须是非空数组（ScreenerColumnSpec[]）' }
  }
  if (parsedColumns.length > MAX_COLUMNS_COUNT) {
    return { ok: false, reason: `结果列数量超出上限（至多 ${MAX_COLUMNS_COUNT} 列）` }
  }
  const columns: ScreenerColumnSpec[] = []
  const seen = new Set<string>()
  for (let index = 0; index < parsedColumns.length; index++) {
    const c = parsedColumns[index]
    if (typeof c !== 'object' || c === null) return { ok: false, reason: `columnsJson[${index}] 必须是一个对象` }
    const spec = c as Partial<ScreenerColumnSpec>
    const key = typeof spec.key === 'string' ? spec.key.trim() : ''
    if (!PARAM_KEY_PATTERN.test(key)) {
      return { ok: false, reason: `columnsJson[${index}].key "${key}" 不合法：必须是 1-16 位字母数字或下划线` }
    }
    const label = typeof spec.label === 'string' ? spec.label.trim() : key
    const format = spec.format === 'percent' || spec.format === 'number' ? spec.format : undefined
    columns.push(format === undefined ? { key, label } : { key, label, format })
    seen.add(key)
  }
  if (seen.size !== columns.length) return { ok: false, reason: 'columnsJson 存在重复的列 key' }
  return { ok: true, columns }
}

interface CommonItemMeta {
  readonly id: string
  readonly title: string
  readonly summary: string
  readonly params: StrategyParamSpec[]
  readonly source: string
  readonly createdAt: number
}

function checkCommonStructure(
  raw: unknown,
  opts: {
    readonly kindLabel: '策略' | '选股器'
    readonly idPattern: RegExp
    readonly idHint: string
    readonly sourceField: 'computeSource' | 'evaluateSource'
    readonly checkAfterTitle?: (input: Record<string, unknown>) => string | undefined
    readonly checkAfterParams?: (input: Record<string, unknown>) => string | undefined
  },
): { ok: true; meta: CommonItemMeta; input: Record<string, unknown> } | { ok: false; reason: string } {
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, reason: `${opts.kindLabel}配置必须是一个非空对象` }
  }
  const input = raw as Record<string, unknown>
  const id = typeof input.id === 'string' ? input.id.trim().toLowerCase() : ''
  if (!id) return { ok: false, reason: `缺少${opts.kindLabel} id` }
  if (!opts.idPattern.test(id)) return { ok: false, reason: `${opts.kindLabel} id "${id}" 不合法：${opts.idHint}` }

  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (!title || title.length > 32) {
    return { ok: false, reason: `${opts.kindLabel} title 必须是 1-32 字符的非空字符串` }
  }
  if (opts.checkAfterTitle !== undefined) {
    const extraErr = opts.checkAfterTitle(input)
    if (extraErr !== undefined) return { ok: false, reason: extraErr }
  }
  const summary = typeof input.summary === 'string' ? input.summary.trim() : ''
  if (!summary || summary.length > MAX_SUMMARY_LENGTH) {
    return { ok: false, reason: `${opts.kindLabel} summary 必须是 1-${MAX_SUMMARY_LENGTH} 字符的非空字符串` }
  }
  const params = parseParamSpecs(input.paramsJson)
  if (!params.ok) return params
  if (opts.checkAfterParams !== undefined) {
    const extraErr = opts.checkAfterParams(input)
    if (extraErr !== undefined) return { ok: false, reason: extraErr }
  }

  const source = typeof input[opts.sourceField] === 'string' ? (input[opts.sourceField] as string).trim() : ''
  if (!source) return { ok: false, reason: `缺少 ${opts.sourceField} 源码` }
  if (source.length > MAX_SOURCE_LENGTH) {
    return { ok: false, reason: `${opts.sourceField} 源码长度 (${source.length} B) 超出限制 (${MAX_SOURCE_LENGTH} B / 16KB)` }
  }
  try {
    compileStrategySource(source)
  } catch (error) {
    return { ok: false, reason: `源码语法错误或无法编译: ${errMsg(error)}` }
  }
  const createdAt = typeof input.createdAt === 'number' ? input.createdAt : Date.now()
  return { ok: true, meta: { id, title, summary, params: params.params, source, createdAt }, input }
}

function buildDefaultParamsMap(params: readonly StrategyParamSpec[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const p of params) out[p.key] = p.default
  return out
}

function buildLongScenario(): Kline[] {
  const bars: Kline[] = []
  let price = 100
  for (let i = 0; i < 300; i++) {
    const drift = i < 100 ? 0.6 : i < 200 ? -0.5 : 0.55
    price = Math.max(1, price + drift)
    bars.push({
      openTime: 1700000000000 + i * 86_400_000,
      open: price - drift / 2,
      high: price + 0.4,
      low: price - 0.4,
      close: price,
      volume: i % 7 === 5 ? 5000 : 800,
    })
  }
  return bars
}

/** 自定义策略校验（异步——试算走可等待 runner，默认浏览器 Worker 超时熔断）。 */
export async function validateCustomStrategy(
  raw: unknown,
  options?: { runner?: AsyncComputeRunner },
): Promise<StrategyValidationResult> {
  const checked = checkCommonStructure(raw, {
    kindLabel: '策略',
    idPattern: ID_PATTERN,
    idHint: '必须由 2-32 位小写字母、数字、下划线或连字符组成',
    sourceField: 'computeSource',
    checkAfterTitle: (input) => (
      HORIZONS.includes(input.horizon as StrategyHorizon)
        ? undefined
        : `策略 horizon 必须是 "short"、"swing" 或 "long"，收到: ${JSON.stringify(input.horizon)}`
    ),
  })
  if (!checked.ok) return checked
  const { id, title, summary, params, source: computeSource, createdAt } = checked.meta
  const horizon = checked.input.horizon as StrategyHorizon

  const sampleScenarios = createSampleBars()
  const runner = options?.runner ?? workerComputeRunner
  const defaultParamsMap = buildDefaultParamsMap(params)

  for (const scenario of STANDARD_SCENARIOS) {
    const bars = sampleScenarios[scenario]
    let signals: unknown
    try {
      signals = await runner(computeSource, bars, { ...defaultParamsMap }, DEFAULT_TIMEOUT_MS)
    } catch (error) {
      return { ok: false, reason: `在 ${scenario} 样例数据上试算执行报错: ${errMsg(error)}` }
    }
    if (!Array.isArray(signals)) {
      return { ok: false, reason: `compute 返回值必须是 StrategySignal[] 数组，${scenario} 场景实际返回类型为: ${typeof signals}` }
    }
    const sequenceReason = validateSignalSequence(signals, bars)
    if (sequenceReason !== undefined) {
      return { ok: false, reason: `信号序列校验失败（${scenario} 场景）: ${sequenceReason}` }
    }
  }

  const compute = compileStrategySource(computeSource)
  const definition: StrategyDefinition = { id, horizon, name: title, summary, params, compute }
  const record: CustomStrategyRecord = {
    id, title, horizon, summary, paramsJson: JSON.stringify(params), computeSource, createdAt,
  }
  return { ok: true, definition, record }
}

/** 单个命中结果校验（null = 未命中合法；其余必须符合 ScreenerMatch 形状）。 */
function checkScreenerMatch(value: unknown, columnKeys: ReadonlySet<string>, scenario: string): string | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    return `evaluate 返回值必须是 ScreenerMatch 对象或 null，${scenario} 场景实际为: ${typeof value}`
  }
  const match = value as { metrics?: unknown; reason?: unknown }
  if (typeof match.metrics !== 'object' || match.metrics === null || Array.isArray(match.metrics)) {
    return `ScreenerMatch.metrics 必须是 Record<string, number>（${scenario} 场景）`
  }
  for (const [key, val] of Object.entries(match.metrics as Record<string, unknown>)) {
    if (!columnKeys.has(key)) {
      return `metrics 键 "${key}" 未在 columns 中声明（${scenario} 场景）——动态列必须先声明再产出`
    }
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      return `metrics["${key}"] 必须是有限数字（${scenario} 场景），收到: ${String(val)}`
    }
  }
  if (typeof match.reason !== 'string' || !match.reason.trim()) {
    return `ScreenerMatch.reason 必须是非空字符串（${scenario} 场景）`
  }
  if (match.reason.length > MAX_REASON_LENGTH) {
    return `reason 超长（${match.reason.length} > ${MAX_REASON_LENGTH}，${scenario} 场景）`
  }
  return undefined
}

/** 自定义选股器校验（异步——试算走可等待 runner，含 300 根长序列场景）。 */
export async function validateCustomScreener(
  raw: unknown,
  options?: { runner?: AsyncComputeRunner },
): Promise<ScreenerValidationResult> {
  let columns: ScreenerColumnSpec[] = []
  const checked = checkCommonStructure(raw, {
    kindLabel: '选股器',
    idPattern: SCREENER_ID_PATTERN,
    idHint: '必须以 "scr." 开头，后接 2-32 位小写字母、数字、下划线或连字符',
    sourceField: 'evaluateSource',
    checkAfterParams: (input) => {
      const parsed = parseColumnSpecs(input.columnsJson)
      if (!parsed.ok) return parsed.reason
      columns = parsed.columns
      return undefined
    },
  })
  if (!checked.ok) return checked
  const { id, title, summary, params, source: evaluateSource, createdAt } = checked.meta

  const sampleScenarios = createSampleBars()
  const runner = options?.runner ?? workerComputeRunner
  const defaultParamsMap = buildDefaultParamsMap(params)
  const columnKeys = new Set(columns.map((c) => c.key))
  const scenarios: Array<{ name: string; bars: Kline[] }> = [
    ...STANDARD_SCENARIOS.map((name) => ({ name, bars: sampleScenarios[name] })),
    { name: 'long', bars: buildLongScenario() },
  ]

  let matchedScenario = false
  for (const { name: scenario, bars } of scenarios) {
    let match: unknown
    try {
      match = await runner(evaluateSource, bars, { ...defaultParamsMap }, DEFAULT_TIMEOUT_MS)
    } catch (error) {
      return { ok: false, reason: `在 ${scenario} 样例数据上试算执行报错: ${errMsg(error)}` }
    }
    const matchReason = checkScreenerMatch(match, columnKeys, scenario)
    if (matchReason !== undefined) return { ok: false, reason: matchReason }
    if (match !== null && match !== undefined) matchedScenario = true
  }

  if (!matchedScenario) {
    return { ok: false, reason: '选股器在全部样例场景（上涨/下跌/震荡/跳空/短序列/300根长序列）上都返回 null——请检查入场条件（阈值方向、数据长度 guard），至少一个场景应命中' }
  }

  const evaluate = compileStrategySource(evaluateSource) as unknown as ScreenerDefinition['evaluate']
  const definition: ScreenerDefinition = { id, name: title, summary, params, columns, evaluate }
  const record: CustomScreenerRecord = {
    id,
    title,
    horizon: 'swing',
    summary,
    paramsJson: JSON.stringify(params),
    columnsJson: JSON.stringify(columns),
    evaluateSource,
    createdAt,
  }
  return { ok: true, definition, record }
}
