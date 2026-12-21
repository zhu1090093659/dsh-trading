import { defineTool } from '@deepseek-ai/dsh-tools'
import { presetDefinitions, type IndicatorDefinition } from './presets.ts'
import type { IndicatorInstance, IndicatorOutput, IndicatorParamSpec, Kline } from './types.ts'
import type { CustomIndicatorStore } from './custom.ts'
import type { ChartActivationStore } from './chart-activations.ts'
import type { AuxSeriesKey, AuxSeriesMap } from './aux-series.ts'
import {
  carryInstanceExtras, clampActivationParams, defaultActivationInstance, isDefinitionAvailableOn,
} from './chart-activations.ts'
import { validateCustomIndicatorNode } from './validate-node.ts'

export { createFileCustomIndicatorStore } from './custom-fs.ts'
export { validateCustomIndicatorNode, nodeVmComputeRunner, runSourceInVmSandbox } from './validate-node.ts'
export { DEFAULT_TRIAL_TIMEOUT_MS } from './validate.ts'

/** 最小行情服务面（结构类型——与 @dshtrading/api 的 MarketDataService 兼容）。 */
export interface IndicatorsMarketDataLike {
  getKlines(symbol: string, interval: string, limit?: number): Promise<Kline[]>
}

export interface GetIndicatorsToolOptions {
  marketData: IndicatorsMarketDataLike
  /** 市场前缀（工具名 <market>_get_indicators），默认 crypto。 */
  market?: string
  /** 数据源标签（进输出，供 Agent 溯源），如 'okx'。 */
  providerLabel?: string
  /** 取 K 线根数：需覆盖最长 warm-up（MACD 12/26/9），默认 300。 */
  klineLimit?: number
  /** 可选：自定义指标 store（issue #33）——请求 id 非预置时从此解析（校验+编译后计算）。 */
  customStore?: CustomIndicatorStore
  /**
   * 可选：自定义指标重校验的 vm 试算超时（毫秒，issue #88）。
   * 缺省 100ms（DEFAULT_TRIAL_TIMEOUT_MS）——仅作死循环熔断；CI/高负载环境下
   * 墙钟抖动会让合法指标被误判超时，需要时由此注入放宽。
   */
  trialTimeoutMs?: number | undefined
  /**
   * 可选：外部日频序列解析缝（由宿主按市场注入，如 kit-cn 注入筹码集中度序列）。
   * 未传时声明 aux 的指标保持原 auxUnavailableNote 文案逐字不变；传入时按 1d/1w/1M 级别
   * 解析序列并走 definition.computeAux 输出 latest/tail，未就绪或抛错只给一行如实说明。
   */
  resolveAux?: ((keys: readonly AuxSeriesKey[], market: string, symbol: string) => Promise<AuxSeriesMap | undefined>) | undefined
  /**
   * 可选：resolveAux 接管的 aux 键白名单（仅当指标声明的全部 aux 键都在此名单内才走 resolveAux）；
   * 未在名单内的其它 aux 指标在任意 interval 下保持原 auxUnavailableNote 文案逐字不变。缺省不过滤。
   */
  resolveAuxKeys?: readonly AuxSeriesKey[] | undefined
}

const DEFAULT_POINTS = 30
const MAX_POINTS = 100
const AUX_TOOL_INTERVALS: readonly string[] = ['1d', '1w', '1M']

/**
 * 声明了 aux 的指标由宿主走 computeAux 入口（契约 §3 二选一）。未注入 resolveAux 时
 * 工具面没有外部序列数据源，给一行说明，不能落成 "title ():" 空段落。
 */
function needsHostAux(definition: IndicatorDefinition): boolean {
  return definition.aux !== undefined && definition.aux.length > 0
}

/** 工具面对需要宿主副图数据的指标给出的可读说明（不假装算出了输出）。 */
function auxUnavailableNote(definition: IndicatorDefinition): string {
  return definition.title + ': 需要宿主行情副图数据（本工具面不可用）'
}

/** 按 schema 生成默认参数。 */
function defaultParams(definition: IndicatorDefinition): Record<string, number> {
  return Object.fromEntries(definition.params.map((p) => [p.key, p.default]))
}

/** 指标标题行：无参数时省略空括号，保持 `title:` 形态。 */
function indicatorTitleLine(definition: IndicatorDefinition, params: Readonly<Record<string, number>>): string {
  const paramText = definition.params.map((p: IndicatorParamSpec) => (p.key + '=' + params[p.key])).join(' ')
  return paramText === '' ? definition.title + ':' : definition.title + ' (' + paramText + '):'
}

/** Series 取尾 n 点；JSON 化时 undefined → null（JSON.stringify 已处理）。 */
function tail(values: ReadonlyArray<number | undefined>, n: number): Array<number | null> {
  return values.slice(-n).map((v) => (v === undefined ? null : v))
}

function safeComputeAux(
  definition: IndicatorDefinition,
  bars: readonly Kline[],
  params: Record<string, number>,
  aux: AuxSeriesMap,
): IndicatorOutput[] {
  if (definition.computeAux === undefined) return []
  try {
    return definition.computeAux(bars, params, aux)
  } catch {
    return []
  }
}

export function createGetIndicatorsTool(options: GetIndicatorsToolOptions) {
  const { marketData, market = 'crypto', providerLabel, klineLimit = 300, customStore, trialTimeoutMs, resolveAux, resolveAuxKeys } = options
  // 空市场 slug 按「未指定市场」处理——与 isDefinitionAvailableOn 的兜底同款：不过滤。
  const marketFilter = market.trim() === '' ? undefined : market
  const definitions = presetDefinitions()
  const availableIds = definitions.filter((d) => isDefinitionAvailableOn(d, marketFilter)).map((d) => d.id)
  // 默认集与错误信息里的清单都按市场过滤：不向 agent 宣称一个在该市场不可用的 id。
  // 某市场一个预置都没有时**不**退回全量列表——那正是本过滤要修的跨市场泄漏；
  // 改为显式文案，且默认调用直接报错（显式传入自定义 id 的路径不受影响）。
  const presetVocabulary = availableIds.length > 0
    ? 'available presets: ' + availableIds.join(', ')
    : 'available presets: none on market ' + market
  const defaultSetText = availableIds.length > 0
    ? 'default: all presets available on this market: ' + availableIds.join(',')
    : 'no presets are available on this market; pass explicit ids'
  return defineTool({
    name: market + '_get_indicators',
    description:
      'Compute technical indicators (MA/EMA/BOLL/MACD/RSI/KDJ) for a symbol over recent klines from the routed market data provider. '
      + 'symbol uses market-canonical vocabulary (e.g. BTCUSDT). '
      + 'Returns per-indicator latest value plus the trailing point series (warm-up leading values are null).',
    parameters: {
      symbol: {
        type: 'string',
        required: true,
        description: 'Instrument symbol in market-canonical vocabulary, e.g. BTCUSDT (crypto) / AAPL (us) / 600519.SH (cn) / 00700.HK (hk)',
      },
      interval: {
        type: 'string',
        required: true,
        description: "Kline interval, e.g. '15m' | '1h' | '4h' | '1d' | '1w' (provider-supported set may vary; unsupported ones are rejected with TRADING_UNSUPPORTED_INTERVAL)",
      },
      indicators: {
        type: 'string',
        description: 'Comma-separated indicator ids to compute (' + defaultSetText + '); ids unavailable on this market are rejected',
      },
      points: {
        type: 'number',
        description: 'Trailing points to include per indicator series (1-' + MAX_POINTS + ', default ' + DEFAULT_POINTS + ')',
        default: DEFAULT_POINTS,
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(raw) {
      const args = (raw ?? {}) as { symbol?: unknown; interval?: unknown; indicators?: unknown; points?: unknown }
      const symbol = typeof args.symbol === 'string' ? args.symbol.trim() : ''
      if (!symbol) {
        throw new Error((market + '_get_indicators: invalid symbol ') + JSON.stringify(args.symbol) + ' — expected a market-canonical symbol like BTCUSDT')
      }
      const interval = typeof args.interval === 'string' ? args.interval.trim() : ''
      if (!interval) {
        throw new Error((market + '_get_indicators: invalid interval ') + JSON.stringify(args.interval))
      }
      const requestedIds = typeof args.indicators === 'string' && args.indicators.trim()
        ? args.indicators.split(',').map((s) => s.trim()).filter(Boolean)
        : availableIds
      if (requestedIds.length === 0) {
        throw new Error((market + '_get_indicators: no preset indicators are available for market ') + market
          + '; pass explicit indicator ids (custom ids are resolved via indicator_author first)')
      }
      // 自定义指标解析（issue #33）：非预置 id → custom store 查记录 → 校验+编译落定。
      const customDefinitions: IndicatorDefinition[] = []
      for (const id of requestedIds) {
        const preset = definitions.find((d) => d.id === id)
        if (preset !== undefined) {
          // 该市场不可用的预置 id（如 crypto 下请求 hk-connect-holding）：明确报错，
          // 既不静默返回空，也不落到 custom store 里去当自定义 id 查。
          if (!isDefinitionAvailableOn(preset, marketFilter)) {
            throw new Error((market + '_get_indicators: indicator id ') + JSON.stringify(id)
              + ' is not available on market ' + market + ' — ' + presetVocabulary)
          }
          continue
        }
        if (customStore === undefined) {
          throw new Error((market + '_get_indicators: unknown indicator id ') + JSON.stringify(id)
            + ' — ' + presetVocabulary)
        }
        const record = await customStore.get(id)
        if (record === undefined) {
          throw new Error((market + '_get_indicators: unknown indicator id ') + JSON.stringify(id)
            + ' — ' + presetVocabulary
            + '; custom ids require authoring via indicator_author first')
        }
        const result = validateCustomIndicatorNode(record, { trialTimeoutMs })
        if (!result.ok) {
          throw new Error((market + '_get_indicators: custom indicator ') + JSON.stringify(id) + ' failed validation: ' + result.reason)
        }
        customDefinitions.push(result.definition)
      }
      const requestedPoints = typeof args.points === 'number' && Number.isFinite(args.points) ? Math.trunc(args.points) : DEFAULT_POINTS
      const points = Math.min(Math.max(requestedPoints, 1), MAX_POINTS)

      const bars = await marketData.getKlines(symbol, interval, klineLimit)
      if (bars.length === 0) {
        throw new Error((market + '_get_indicators: no klines returned for ') + symbol + ' @ ' + interval)
      }
      const lines: string[] = [
        (market + '_get_indicators ') + symbol + ' @ ' + interval
        + ' — ' + requestedIds.length + ' indicator(s), tail ' + points + ' point(s) of ' + bars.length + ' bar(s)'
        + (providerLabel ? '  provider=' + providerLabel : ''),
      ]
      for (const id of requestedIds) {
        const definition = definitions.find((d) => d.id === id) ?? customDefinitions.find((d) => d.id === id)!
        if (needsHostAux(definition)) {
          const auxKeys: readonly AuxSeriesKey[] = (definition.aux as readonly AuxSeriesKey[] | undefined) ?? []
          const handled = resolveAux !== undefined
            && (resolveAuxKeys === undefined || (auxKeys.length > 0 && auxKeys.every((k: AuxSeriesKey) => resolveAuxKeys.includes(k))))
          if (!handled || resolveAux === undefined) {
            lines.push(auxUnavailableNote(definition))
            continue
          }
          if (!AUX_TOOL_INTERVALS.includes(interval)) {
            lines.push(definition.title + ': 仅日线/周线/月线（1d/1w/1M）适用，当前级别 ' + interval)
            continue
          }
          const params = defaultParams(definition)
          let auxMap: AuxSeriesMap | undefined
          try {
            auxMap = await resolveAux(auxKeys, market, symbol)
          } catch {
            auxMap = undefined
          }
          const allPresent = auxMap !== undefined && auxKeys.length > 0
            && auxKeys.every((key) => (auxMap?.[key]?.length ?? 0) > 0)
          const outputs = allPresent && auxMap !== undefined ? safeComputeAux(definition, bars, params, auxMap) : []
          if (outputs.length === 0) {
            lines.push(definition.title + ': 外部序列未就绪（仍在回填或未取到数据），本工具面未产出数值')
            continue
          }
          lines.push(indicatorTitleLine(definition, params))
          for (const output of outputs) {
            const last = output.values[output.values.length - 1]
            lines.push('  ' + output.key + ' latest=' + (last === undefined ? 'null' : String(last))
              + ' tail=' + JSON.stringify(tail(output.values, points)))
          }
          continue
        }
        const params = defaultParams(definition)
        lines.push(indicatorTitleLine(definition, params))
        for (const output of definition.compute(bars, params)) {
          const last = output.values[output.values.length - 1]
          lines.push('  ' + output.key + ' latest=' + (last === undefined ? 'null' : String(last))
            + ' tail=' + JSON.stringify(tail(output.values, points)))
        }
      }
      return lines.join('\n')
    },
  })
}

export interface AuthorIndicatorToolOptions {
  store: CustomIndicatorStore
  /** 可选：指标成功落盘后的回调（issue #30：事件总线 emit('indicators') 的接线点）。 */
  onWritten?: (record: CustomIndicatorRecord) => void
  /** 可选：图表激活名册 store（issue #63「创作即上图」路径；缺席时 activate 请求降级说明）。 */
  chartStore?: ChartActivationStore | undefined
  /** 可选：创作即上图成功后的回调（plugin 接线 emit('chart')，GUI 实时同步）。 */
  onActivated?: (id: string) => void
  /**
   * 可选：vm 试算超时（毫秒，issue #88）。缺省 100ms（DEFAULT_TRIAL_TIMEOUT_MS）——
   * 仅作死循环熔断，不是性能阈值；CI/高负载环境下墙钟抖动会让合法指标被误判超时。
   */
  trialTimeoutMs?: number | undefined
}

export function createAuthorIndicatorTool(options: AuthorIndicatorToolOptions) {
  const { store, onWritten, chartStore, onActivated, trialTimeoutMs } = options

  return defineTool({
    name: 'indicator_author',
    description:
      'Author, validate, and persist a custom technical indicator from JavaScript compute source. '
      + 'Executes full sandbox test calculations across multiple kline scenarios (uptrend, downtrend, flat, gaps, short series). '
      + 'If valid, the indicator is immediately persisted and available for charting; if invalid, detailed diagnostic reasons are returned.',
    parameters: {
      id: {
        type: 'string',
        required: true,
        description: 'Unique indicator id (2-32 lowercase alphanumeric or underscore, e.g. "td9", "supertrend", "obv_ma34")',
      },
      title: {
        type: 'string',
        required: true,
        description: 'Display title for the indicator (1-32 chars, e.g. "TD9", "SuperTrend", "OBV+MA34")',
      },
      pane: {
        type: 'string',
        required: true,
        description: 'Indicator pane placement: "main" (overlay on main price chart, e.g. TD9, SuperTrend) or "sub" (separate sub-chart pane, e.g. OBV, MACD)',
      },
      computeSource: {
        type: 'string',
        required: true,
        description:
          'JavaScript pure compute function source, signature (bars, params) => IndicatorOutput[]. '
          + 'bars has { openTime, open, high, low, close, volume }; '
          + 'output values must be strictly aligned with bars.length using undefined for initial warm-up period (no NaN/Infinity allowed).',
      },
      paramsJson: {
        type: 'string',
        description:
          'Optional JSON array of parameter specifications, e.g. [{"key":"period","label":"周期","default":14,"min":2,"max":100}]. Up to 8 parameters.',
      },
      description: {
        type: 'string',
        description: 'Optional human-readable description or usage guidance for the indicator.',
      },
      activate: {
        type: 'boolean',
        default: false,
        description:
          'Optionally mount the indicator onto the user\'s open chart right after successful authoring '
          + '(issue #63 "author-and-mount" path; default false). Requires the chart activation store to be available.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(raw) {
      const args = (raw ?? {}) as {
        id?: unknown
        title?: unknown
        pane?: unknown
        computeSource?: unknown
        paramsJson?: unknown
        description?: unknown
        activate?: unknown
      }

      let parsedParams: IndicatorParamSpec[] = []
      if (typeof args.paramsJson === 'string' && args.paramsJson.trim()) {
        try {
          const parsed = JSON.parse(args.paramsJson)
          if (Array.isArray(parsed)) parsedParams = parsed
        } catch {
          return `[indicator_author] Validation failed: paramsJson is not valid JSON (${args.paramsJson})`
        }
      }

      const candidate = {
        id: typeof args.id === 'string' ? args.id.trim() : '',
        title: typeof args.title === 'string' ? args.title.trim() : '',
        pane: args.pane,
        params: parsedParams,
        computeSource: typeof args.computeSource === 'string' ? args.computeSource : '',
        description: typeof args.description === 'string' ? args.description.trim() : undefined,
      }

      const result = validateCustomIndicatorNode(candidate, { trialTimeoutMs })
      if (!result.ok) {
        return (
          `[indicator_author] Validation failed: ${result.reason}\n`
          + 'Please review the indicator requirements: values array length must match bars.length, use undefined for warm-up, avoid NaN, and ensure all math is finite.'
        )
      }

      await store.save(result.record)
      onWritten?.(result.record)

      // 创作即上图（issue #63）：activate 显式请求且激活名册可用时，按 schema 默认
      // 参数挂载；store 缺席（老部署/headless）→ 降级说明，不失败（指标已落盘）。
      let activatedNote = ''
      if (args.activate === true) {
        if (chartStore !== undefined) {
          const defaults = defaultActivationInstance({
            id: result.record.id,
            title: result.record.title,
            pane: result.record.pane,
            params: result.record.params,
          })
          // issue #72：re-author 重挂与 indicator_activate 全局写同语义——保留已有按标的
          // 覆盖（否则 author 一次就静默清掉覆盖）；改 schema 后按新 schema 重 clamp
          // （旧键丢弃、缺键补默认、越界收敛），stale 覆盖不直通 compute。
          // 适用范围（applyScope）与隐藏表同样随重挂保留：重创作指标不该重置这两个
          // 与参数正交的用户设置。
          const existing = (await chartStore.list()).find(candidate => candidate.id === result.record.id)
          let instance: IndicatorInstance = carryInstanceExtras(existing, defaults)
          if (existing?.symbolParams !== undefined) {
            const symbolParams: Record<string, Record<string, number>> = {}
            for (const [scope, scoped] of Object.entries(existing.symbolParams)) {
              symbolParams[scope] = clampActivationParams(result.record.params, scoped)
            }
            instance = { ...instance, symbolParams }
          }
          await chartStore.activate(instance)
          onActivated?.(result.record.id)
          activatedNote = ' The indicator has also been mounted on the chart with its default parameters (see indicator_deactivate to unmount).'
        } else {
          activatedNote = ' Note: activate was requested but no chart activation store is available in this deployment — mount it later via indicator_activate.'
        }
      }

      const paramSummary = result.record.params.map(p => `${p.key}=${p.default}`).join(', ')
      return (
        `[indicator_author] Successfully authored indicator "${result.record.title}" (id: ${result.record.id}, pane: ${result.record.pane}${paramSummary ? `, params: ${paramSummary}` : ''}). `
        + 'The indicator has passed 5 sandbox verification scenarios and is now persisted and available in the chart quick indicator bar.'
        + activatedNote
      )
    },
  })
}
