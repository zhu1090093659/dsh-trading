/**
 * 图表策略信号绑定的 Agent 工具面：strategy_activate / strategy_deactivate。
 * 与 @dshtrading/indicators 的 chart-tools.ts 同层（host 平面注册）；
 * 写入成功后经 onWritten 回调触发 tradingEvents.emit('chart')，GUI 实时刷新。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { BuiltinTombstonesStore } from './builtin-tombstones.ts'
import type { CustomStrategyStore } from './custom.ts'
import {
  EMPTY_CHART_SIGNAL_CONFIG,
  clampStrategyParams,
  signalScopeKey,
  withGlobalChartSignal,
  withSymbolChartSignal,
  type ChartSignalStore,
} from './chart-signals.ts'
import { strategyParadigms } from './paradigms/index.ts'
import { resolveStrategyDefinition } from './plugin.ts'
import type { StrategyParamSpec } from './types.ts'

export interface StrategyActivateToolOptions {
  store: CustomStrategyStore
  tombstones?: BuiltinTombstonesStore | undefined
  chartSignals: ChartSignalStore
  onWritten?: (strategyId: string) => void
}

export interface StrategyDeactivateToolOptions {
  chartSignals: ChartSignalStore
  onWritten?: () => void
}

async function listAvailableStrategyIds(
  store: CustomStrategyStore,
  tombstones?: BuiltinTombstonesStore,
): Promise<string[]> {
  const deleted = new Set(tombstones !== undefined ? await tombstones.list() : [])
  const custom = (await store.list()).map(r => r.id)
  const ids = new Set<string>()
  for (const d of strategyParadigms) {
    if (!deleted.has(d.id)) ids.add(d.id)
  }
  for (const id of custom) ids.add(id)
  return [...ids]
}

function parseSignalParamsJson(
  paramsJson: string,
  specs: readonly StrategyParamSpec[],
  strategyId: string,
): { ok: true; params: Record<string, number> } | { ok: false; error: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(paramsJson)
  } catch {
    return { ok: false, error: `[strategy_activate] Validation failed: paramsJson is not valid JSON (${paramsJson})` }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '[strategy_activate] paramsJson must be a JSON object of parameter overrides' }
  }
  const specKeys = new Set(specs.map(s => s.key))
  const overrides: Record<string, number> = {}
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!specKeys.has(key)) {
      const valid = specs.length > 0 ? specs.map(s => s.key).join(', ') : '(no params declared)'
      return { ok: false, error: `[strategy_activate] unknown param ${JSON.stringify(key)} for "${strategyId}" — valid keys: ${valid}` }
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { ok: false, error: `[strategy_activate] param ${JSON.stringify(key)} must be a finite number (got ${JSON.stringify(value)})` }
    }
    overrides[key] = value
  }
  return { ok: true, params: clampStrategyParams(specs, overrides) }
}

/** strategy_activate：将策略买卖信号挂载到用户 K 线图（支持全局或按标的覆盖）。 */
export function createStrategyActivateTool(options: StrategyActivateToolOptions) {
  const { store, tombstones, chartSignals, onWritten } = options
  return defineTool({
    name: 'strategy_activate',
    description:
      'Mount a strategy\'s buy/sell signal markers on the user\'s open candlestick chart, rendered live over SSE without a reload. '
      + 'strategyId must be a built-in paradigm (not deleted) or a custom strategy authored via strategy_author. '
      + 'Pass market AND symbol together to bind a per-symbol override; omit both to set the global default strategy. '
      + 'paramsJson overrides declared parameters (fractional steps preserved, clamped to min/max). See strategy_list for ids and schemas.',
    parameters: {
      strategyId: {
        type: 'string',
        required: true,
        description: 'Strategy id to mount (built-in paradigm id or custom strategy id)',
      },
      paramsJson: {
        type: 'string',
        description: 'Optional JSON object of parameter overrides, e.g. {"period":20,"multiplier":2.5}. Missing keys use defaults.',
      },
      market: {
        type: 'string',
        description: 'Optional market vocabulary slug (crypto | us | cn | hk | futures | global). Must be supplied together with symbol.',
      },
      symbol: {
        type: 'string',
        description: 'Optional market-canonical symbol exactly as the chart uses it (e.g. "002714.SZ", "AAPL", "BTCUSDT"). Requires market.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(raw) {
      const args = (raw ?? {}) as { strategyId?: unknown; paramsJson?: unknown; market?: unknown; symbol?: unknown }
      const strategyId = typeof args.strategyId === 'string' ? args.strategyId.trim() : ''
      if (!strategyId) {
        throw new Error('strategy_activate: strategyId is required')
      }
      const market = typeof args.market === 'string' ? args.market.trim() : ''
      const symbol = typeof args.symbol === 'string' ? args.symbol.trim() : ''
      const scope = market !== '' && symbol !== '' ? signalScopeKey(market, symbol) : undefined
      if (scope === undefined && (market !== '' || symbol !== '')) {
        return '[strategy_activate] market and symbol must be supplied together (or neither) — got market='
          + JSON.stringify(market) + ', symbol=' + JSON.stringify(symbol)
      }

      const definition = await resolveStrategyDefinition(store, strategyId, { tombstones })
      if (definition === undefined) {
        const deleted = tombstones !== undefined ? await tombstones.list() : []
        if (deleted.includes(strategyId)) {
          throw new Error(
            `strategy_activate: strategy "${strategyId}" has been deleted by the user — call strategy_reset with this id to restore `
            + 'the factory default, or strategy_author to re-create it.',
          )
        }
        const available = await listAvailableStrategyIds(store, tombstones)
        throw new Error(
          `strategy_activate: unknown strategyId "${strategyId}" — available ids: ${available.join(', ')}. `
          + 'Custom strategies require authoring via strategy_author first.',
        )
      }

      let effectiveParams = clampStrategyParams(definition.params, {})
      if (typeof args.paramsJson === 'string' && args.paramsJson.trim() !== '') {
        const parsed = parseSignalParamsJson(args.paramsJson.trim(), definition.params, definition.id)
        if (!parsed.ok) return parsed.error
        effectiveParams = parsed.params
      }

      const binding = { enabled: true, strategyId: definition.id, params: effectiveParams }
      await chartSignals.update(cur => (
        scope !== undefined
          ? withSymbolChartSignal(cur, scope, binding)
          : withGlobalChartSignal(cur, binding)
      ))
      onWritten?.(definition.id)

      return JSON.stringify({
        ok: true,
        strategyId: definition.id,
        name: definition.name,
        scope: scope ?? 'global',
        params: effectiveParams,
        note: 'Mounted strategy signals on the chart. The GUI chart updates live via the SSE invalidation channel.',
      })
    },
  })
}

/** strategy_deactivate：清除全局与全部按标的策略信号绑定，或仅停用/移除指定标的。 */
export function createStrategyDeactivateTool(options: StrategyDeactivateToolOptions) {
  const { chartSignals, onWritten } = options
  return defineTool({
    name: 'strategy_deactivate',
    description:
      'Disable strategy buy/sell signal markers on the user\'s open chart. Without market/symbol it clears the global default and all '
      + 'per-symbol overrides. With market AND symbol together it disables signals for that instrument (preserving an explicit off '
      + 'override if a global default is enabled).',
    parameters: {
      market: {
        type: 'string',
        description: 'Optional market vocabulary slug (crypto | us | cn | hk | futures | global). Must be supplied together with symbol.',
      },
      symbol: {
        type: 'string',
        description: 'Optional market-canonical symbol (requires market).',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(raw) {
      const args = (raw ?? {}) as { market?: unknown; symbol?: unknown }
      const market = typeof args.market === 'string' ? args.market.trim() : ''
      const symbol = typeof args.symbol === 'string' ? args.symbol.trim() : ''
      const scope = market !== '' && symbol !== '' ? signalScopeKey(market, symbol) : undefined
      if (scope === undefined && (market !== '' || symbol !== '')) {
        return JSON.stringify({
          ok: false,
          error: `market and symbol must be supplied together (or neither) — got market=${JSON.stringify(market)}, symbol=${JSON.stringify(symbol)}`,
        })
      }

      let config
      if (scope !== undefined) {
        config = await chartSignals.update(cur => (
          cur.global.enabled
            ? withSymbolChartSignal(cur, scope, {
              enabled: false,
              strategyId: cur.symbolBindings?.[scope]?.strategyId ?? null,
              params: cur.symbolBindings?.[scope]?.params ?? {},
            })
            : withSymbolChartSignal(cur, scope, undefined)
        ))
      } else {
        await chartSignals.set(EMPTY_CHART_SIGNAL_CONFIG)
        config = await chartSignals.get()
      }
      onWritten?.()
      return JSON.stringify({ ok: true, scope: scope ?? 'global', config })
    },
  })
}

export interface ChartSignalToolDeps {
  store: CustomStrategyStore
  tombstones?: BuiltinTombstonesStore | undefined
  chartSignals: ChartSignalStore
  onWritten?: () => void
}

export function createChartSignalTools(deps: ChartSignalToolDeps) {
  return {
    activate: createStrategyActivateTool(deps),
    deactivate: createStrategyDeactivateTool(deps),
  }
}
