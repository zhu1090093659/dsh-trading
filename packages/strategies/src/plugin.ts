/**
 * @dshtrading/strategies/plugin —— 策略与选股器 Agent 产出管线 host 半插件
 * （issue #31 / P2，dataplane 行同款先例：subpath 插件模块）。
 *
 * patch 行：id `dsh-trading-strategies` / name `@dshtrading/strategies/plugin`
 * （base 拥有该共享行——策略引擎市场无关，铁律 #4）。
 *
 * 红线（铁律 #3）：策略层永不触发 place_order——本插件只读行情 + 本地回测/扫描。
 */
import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import path from 'node:path'
import { dshHomeDir } from '@dshtrading/dsh-home'
import { registerToolIfAbsent, type MarketDataService } from '@dshtrading/api'
import { getStrategyById, getScreenerById, run, screenerParadigms, strategyParadigms } from './index.ts'
import { createFileCustomStrategyStore } from './custom-fs.ts'
import type { CustomStrategyRecord, CustomStrategyStore } from './custom.ts'
import { createFileBuiltinTombstonesStore } from './builtin-tombstones-fs.ts'
import type { BuiltinTombstonesStore } from './builtin-tombstones.ts'
import { isBuiltinStrategyId, isBuiltinScreenerId } from './management.ts'
import { createFileCustomScreenerStore } from './custom-screener-fs.ts'
import type { CustomScreenerRecord, CustomScreenerStore } from './custom-screener.ts'
import { createFileChartSignalStore } from './chart-signals-fs.ts'
import type { ChartSignalStore } from './chart-signals.ts'
import { createChartSignalTools, createStrategyActivateTool, createStrategyDeactivateTool } from './chart-signal-tools.ts'
import { compileStrategySource } from './validate.ts'
import { nodeScreenerEvaluateRunner, validateCustomStrategyNode, validateCustomScreenerNode } from './validate-node.ts'
import type { BacktestResult, Kline, StrategyDefinition, StrategyHorizon, StrategyParamSpec } from './types.ts'
import type { ScreenerColumnSpec, ScreenerDefinition } from './screeners/types.ts'

export { createFileCustomStrategyStore }
export { createFileBuiltinTombstonesStore }
export { createFileCustomScreenerStore }
export { createFileChartSignalStore }
export { createChartSignalTools, createStrategyActivateTool, createStrategyDeactivateTool }
export { isBuiltinStrategyId, isBuiltinScreenerId } from './management.ts'
export { validateCustomStrategyNode, validateCustomScreenerNode } from './validate-node.ts'

export const name = 'dsh-trading-strategies'
export const inject: string[] = []

const MARKET_SERVICE_KEYS: Record<string, string> = {
  crypto: 'tradingCryptoMarketData',
  us: 'tradingUsMarketData',
  cn: 'tradingCnMarketData',
  hk: 'tradingHkMarketData',
}

export function defaultStorePath(): string {
  return path.join(dshHomeDir(), 'strategies', 'custom.json')
}

export function defaultTombstonesStorePath(): string {
  return path.join(dshHomeDir(), 'strategies', 'builtin-tombstones.json')
}

export function defaultScreenerStorePath(): string {
  return path.join(dshHomeDir(), 'strategies', 'custom-screeners.json')
}

export function defaultChartSignalsStorePath(): string {
  return path.join(dshHomeDir(), 'strategies', 'chart-signals.json')
}

export const TRADING_STRATEGIES_KEY = 'tradingStrategies'

export interface TradingEventsPublisher {
  emit(store: 'strategies' | 'chart'): void
}

function eventsOf(ctx: Context): TradingEventsPublisher | undefined {
  return (ctx as unknown as { get?: (key: string, strict?: boolean) => unknown }).get?.('tradingEvents', false) as TradingEventsPublisher | undefined
}

export interface StrategyMarketDataResolver {
  (market: string): MarketDataService | undefined
}

export function createMarketDataResolver(ctx: Context): StrategyMarketDataResolver {
  return (market: string) => {
    const registry = (ctx as unknown as { get?: (key: string, strict?: boolean) => unknown }).get?.('tradingMarketDataRegistry', false) as
      | { active(m: string): { service: MarketDataService } | undefined }
      | undefined
    if (registry !== undefined) return registry.active(market)?.service
    const key = MARKET_SERVICE_KEYS[market]
    return key === undefined ? undefined : (ctx as unknown as { get?: (k: string) => unknown }).get?.(key) as MarketDataService | undefined
  }
}

/* ------------------------------------------------------------------ */
/* 策略 / 选股器工具共享执行骨架（保留下方 10 个字面 defineTool 声明）      */
/* ------------------------------------------------------------------ */

interface RosterMutableStore<T extends { id: string }> {
  get(id: string): Promise<T | undefined>
  save(record: T): Promise<void>
  remove(id: string, archive?: boolean): Promise<boolean>
}

function parseJsonArraySafe<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

function formatParamSpecs(specs: readonly StrategyParamSpec[]) {
  return specs.map(spec => ({ key: spec.key, label: spec.label, default: spec.default, min: spec.min, max: spec.max }))
}

function formatColumnSpecs(columns: readonly ScreenerColumnSpec[]) {
  return columns.map(column => ({
    key: column.key,
    label: column.label,
    ...(column.format !== undefined ? { format: column.format } : {}),
  }))
}

async function isTombstoned(tombstones: BuiltinTombstonesStore | undefined, id: string): Promise<boolean> {
  if (tombstones === undefined) return false
  return (await tombstones.list()).includes(id)
}

async function persistAuthoredRecord<T extends { id: string }>(
  store: RosterMutableStore<T>,
  tombstones: BuiltinTombstonesStore | undefined,
  record: T,
  overridesBuiltin: boolean,
  onWritten?: (record: T) => void,
): Promise<void> {
  if (overridesBuiltin) {
    const previousOverride = await store.get(record.id)
    if (previousOverride !== undefined) await store.remove(record.id, true)
    await tombstones?.remove(record.id)
  }
  await store.save(record)
  onWritten?.(record)
}

async function executeRosterDelete<T extends { id: string }>(
  raw: unknown,
  cfg: {
    toolName: string
    noun: 'strategy' | 'screener'
    builtinHiddenText: string
    resetTool: string
    isBuiltin: (id: string) => boolean
    store: RosterMutableStore<T>
    tombstones?: BuiltinTombstonesStore
    onDeleted?: (id: string, scope: 'custom' | 'builtin', removed: boolean) => void
  },
): Promise<string> {
  const args = (raw ?? {}) as { id?: unknown }
  const id = typeof args.id === 'string' ? args.id.trim() : ''
  if (!id) throw new Error(`${cfg.toolName}: id is required`)
  if (cfg.isBuiltin(id)) {
    await cfg.tombstones?.add(id)
    const discardedOverride = await cfg.store.remove(id, true)
    cfg.onDeleted?.(id, 'builtin', true)
    return JSON.stringify({
      ok: true,
      scope: 'builtin',
      deleted: true,
      discardedOverride,
      note: `Built-in ${cfg.noun} "${id}" is now tombstoned — ${cfg.builtinHiddenText}. Call ${cfg.resetTool} to restore the factory default.`,
    })
  }
  const removed = await cfg.store.remove(id)
  cfg.onDeleted?.(id, 'custom', removed)
  return JSON.stringify({
    ok: true,
    scope: 'custom',
    deleted: removed,
    note: removed
      ? `Deleted custom ${cfg.noun} "${id}".`
      : `"${id}" was not found in the custom ${cfg.noun} library (built-in ids are handled by tombstone — double-check the id).`,
  })
}

async function executeRosterReset<T extends { id: string }>(
  raw: unknown,
  cfg: {
    toolName: string
    noun: 'strategy' | 'screener'
    notBuiltinDesc: string
    customPlural: string
    deleteTool: string
    isBuiltin: (id: string) => boolean
    store: RosterMutableStore<T>
    tombstones?: BuiltinTombstonesStore
    onReset?: (id: string, changed: boolean) => void
  },
): Promise<string> {
  const args = (raw ?? {}) as { id?: unknown }
  const id = typeof args.id === 'string' ? args.id.trim() : ''
  if (!id) throw new Error(`${cfg.toolName}: id is required`)
  if (!cfg.isBuiltin(id)) {
    throw new Error(
      `${cfg.toolName}: "${id}" is not a ${cfg.notBuiltinDesc} id — custom ${cfg.customPlural} have no factory default; use ${cfg.deleteTool} to remove them`,
    )
  }
  const removedOverride = await cfg.store.remove(id, true)
  const liftedTombstone = await cfg.tombstones?.remove(id) ?? false
  const changed = removedOverride || liftedTombstone
  cfg.onReset?.(id, changed)
  return JSON.stringify({
    ok: true,
    reset: true,
    changed,
    removedOverride,
    liftedTombstone,
    note: changed
      ? `Built-in ${cfg.noun} "${id}" restored to factory default (override/tombstone cleared).`
      : `"${id}" was already at factory default — nothing to restore.`,
  })
}

function parseScreenerSpecs(record: CustomScreenerRecord): { params: StrategyParamSpec[]; columns: ScreenerColumnSpec[] } {
  return {
    params: parseJsonArraySafe<StrategyParamSpec>(record.paramsJson),
    columns: parseJsonArraySafe<ScreenerColumnSpec>(record.columnsJson),
  }
}

function screenerRecordEntry(record: CustomScreenerRecord) {
  const { params, columns } = parseScreenerSpecs(record)
  return {
    id: record.id,
    title: record.title,
    summary: record.summary,
    params: formatParamSpecs(params),
    columns: formatColumnSpecs(columns),
    createdAt: record.createdAt,
  }
}

/* ------------------------------------------------------------------ */
/* 策略工具族（5 个字面 defineTool 声明）                                 */
/* ------------------------------------------------------------------ */

export interface StrategyAuthorToolOptions {
  store: CustomStrategyStore
  tombstones?: BuiltinTombstonesStore
  onWritten?: (record: CustomStrategyRecord) => void
}

export function createStrategyAuthorTool(options: StrategyAuthorToolOptions) {
  const { store, tombstones, onWritten } = options
  return defineTool({
    name: 'strategy_author',
    description:
      'Author, validate and persist a custom trading strategy from JavaScript compute source. compute(bars, params) must return '
      + 'StrategySignal[] (entry/exit at bar close, filled at the next bar open). The validator runs sandbox trials over kline scenarios '
      + 'and replays the sequence for engine replayability; a valid strategy is persisted and immediately backtestable. A built-in paradigm '
      + 'id overrides that built-in; strategy_reset restores the factory default.',
    parameters: {
      id: {
        type: 'string',
        required: true,
        description: 'Unique strategy id (2-32 chars: lowercase letters/digits/underscore/hyphen, e.g. "ema-stop-takeprofit"); a built-in paradigm id means overriding that built-in strategy',
      },
      title: {
        type: 'string',
        required: true,
        description: 'Display name (1-32 chars), e.g. "double-MA stop loss and take profit".',
      },
      horizon: {
        type: 'string',
        required: true,
        description: 'Strategy horizon: "short" (intraday), "swing" (days to weeks) or "long" (months or more).',
      },
      summary: {
        type: 'string',
        required: true,
        description: 'One-sentence idea summary (≤120 chars), shown in the roster and chat card',
      },
      paramsJson: {
        type: 'string',
        description:
          'JSON string of StrategyParamSpec[] (optional, default []). Each spec: { key, label, default, min, max } with numeric default/min/max and min < max. JSON example: [{"key":"fast","label":"fast EMA","default":20,"min":2,"max":120}]',
      },
      computeSource: {
        type: 'string',
        required: true,
        description:
          'JavaScript pure function source, signature (bars, params) => StrategySignal[]. '
          + 'bars has { openTime, open, high, low, close, volume }. Each signal: { index, time, action: "entry"|"exit", direction: "long"|"flat", price: bars[index].close, reason }. '
          + 'Signals must be strictly index-increasing, start with entry, and alternate entry/exit.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(raw) {
      const args = (raw ?? {}) as Record<string, unknown>
      const candidate: CustomStrategyRecord = {
        id: typeof args.id === 'string' ? args.id : '',
        title: typeof args.title === 'string' ? args.title : '',
        horizon: (typeof args.horizon === 'string' ? args.horizon : '') as StrategyHorizon,
        summary: typeof args.summary === 'string' ? args.summary : '',
        paramsJson: typeof args.paramsJson === 'string' && args.paramsJson.trim() ? args.paramsJson.trim() : '[]',
        computeSource: typeof args.computeSource === 'string' ? args.computeSource : '',
        createdAt: Date.now(),
      }

      const result = await validateCustomStrategyNode(candidate)
      if (!result.ok) {
        return (
          `[strategy_author] Validation failed: ${result.reason}\n`
          + 'Review the requirements: compute(bars, params) returns StrategySignal[]; each signal confirms at bar close '
          + '(price === bars[index].close, time === bars[index].openTime), indices strictly increase, the sequence starts with entry '
          + 'and strictly alternates entry/exit (the engine fills at the next bar\'s open).'
        )
      }

      const overridesBuiltin = isBuiltinStrategyId(result.record.id)
      await persistAuthoredRecord(store, tombstones, result.record, overridesBuiltin, onWritten)

      const specSummary = result.definition.params.map(p => `${p.key}=${p.default}`).join(', ')
      const scopeNote = overridesBuiltin
        ? 'This id is a built-in paradigm — the factory default remains recoverable via strategy_reset.'
        : 'Call strategy_backtest with this id to backtest it.'
      return (
        `[strategy_author] Successfully authored strategy "${result.record.title}" (id: ${result.record.id}, horizon: ${result.record.horizon}${specSummary ? `, params: ${specSummary}` : ''}). `
        + 'The strategy passed sandbox trials across 5 kline scenarios with engine-replayable signal sequences and is now persisted — '
        + scopeNote
      )
    },
  })
}

export interface StrategyListToolOptions {
  store: CustomStrategyStore
  tombstones?: BuiltinTombstonesStore
  chartSignals?: ChartSignalStore | undefined
}

export function createStrategyListTool(options: StrategyListToolOptions) {
  return defineTool({
    name: 'strategy_list',
    description:
      'List the strategy roster: built-in paradigms with their parameter keys/defaults, custom strategies authored via strategy_author, and '
      + 'tombstoned built-in ids. Read-only. Call it before strategy_backtest / strategy_delete / strategy_reset when you have no id from '
      + 'this session, and before passing paramsJson so you know the parameter keys. overridden=true means a built-in currently replaced by '
      + 'a user record; deleted=true means it is tombstoned until strategy_reset restores it.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute() {
      const deleted = options.tombstones === undefined ? [] : await options.tombstones.list()
      const records = await options.store.list()
      const overridden = new Set(records.filter(record => isBuiltinStrategyId(record.id)).map(record => record.id))
      const paradigms = strategyParadigms.map(definition => ({
        id: definition.id,
        name: definition.name,
        horizon: definition.horizon,
        summary: definition.summary,
        params: formatParamSpecs(definition.params),
        overridden: overridden.has(definition.id),
        deleted: deleted.includes(definition.id),
      }))
      const custom = records
        .filter(record => !isBuiltinStrategyId(record.id))
        .map(record => ({
          id: record.id,
          title: record.title,
          horizon: record.horizon,
          summary: record.summary,
          createdAt: record.createdAt,
        }))
      const chartSignals = options.chartSignals !== undefined ? await options.chartSignals.get() : undefined
      return JSON.stringify({
        ok: true,
        paradigms,
        custom,
        deleted: deleted.filter(id => isBuiltinStrategyId(id)),
        ...(chartSignals !== undefined ? { chartSignals } : {}),
      })
    },
  })
}

export interface ScreenerListToolOptions {
  store: CustomScreenerStore
  tombstones?: BuiltinTombstonesStore
}

export function createScreenerListTool(options: ScreenerListToolOptions) {
  return defineTool({
    name: 'screener_list',
    description:
      'List the screener roster: built-in screeners with their parameter and result-column keys, custom screeners authored via '
      + 'screener_author, and tombstoned built-in ids. Read-only. Call it before screener_run / screener_delete / screener_reset when you '
      + 'have no id from this session. overridden=true means a built-in currently replaced by a user record; deleted=true means the '
      + 'built-in is tombstoned until screener_reset restores it.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute() {
      const deleted = options.tombstones === undefined ? [] : await options.tombstones.list()
      const records = await options.store.list()
      const overridden = new Set(records.filter(record => isBuiltinScreenerId(record.id)).map(record => record.id))
      const paradigms = screenerParadigms.map(definition => ({
        id: definition.id,
        name: definition.name,
        summary: definition.summary,
        params: formatParamSpecs(definition.params),
        columns: formatColumnSpecs(definition.columns),
        overridden: overridden.has(definition.id),
        deleted: deleted.includes(definition.id),
      }))
      const custom = records.filter(record => !isBuiltinScreenerId(record.id)).map(screenerRecordEntry)
      return JSON.stringify({ ok: true, paradigms, custom, deleted: deleted.filter(id => isBuiltinScreenerId(id)) })
    },
  })
}

export interface StrategyBacktestToolOptions {
  store: CustomStrategyStore
  tombstones?: BuiltinTombstonesStore
  marketData: StrategyMarketDataResolver
}

export async function resolveStrategyDefinition(
  store: CustomStrategyStore,
  strategyId: string,
  options?: { tombstones?: BuiltinTombstonesStore | undefined },
): Promise<StrategyDefinition | undefined> {
  if (await isTombstoned(options?.tombstones, strategyId)) return undefined
  const record = await store.get(strategyId)
  if (record !== undefined) {
    try {
      return {
        id: record.id,
        horizon: record.horizon,
        name: record.title,
        summary: record.summary,
        params: parseJsonArraySafe<StrategyParamSpec>(record.paramsJson),
        compute: compileStrategySource(record.computeSource),
      }
    } catch {
      return isBuiltinStrategyId(record.id) ? getStrategyById(record.id) : undefined
    }
  }
  return getStrategyById(strategyId)
}

export interface StrategyBacktestToolDeps {
  store: CustomStrategyStore
  tombstones?: BuiltinTombstonesStore
  marketData: StrategyMarketDataResolver
}

export function createStrategyBacktestTool(deps: StrategyBacktestToolDeps) {
  return defineTool({
    name: 'strategy_backtest',
    description:
      'Backtest a strategy (custom from strategy_author, or a built-in paradigm) on a symbol and interval with the pure-function engine. '
      + 'Returns 8 metrics (totalReturn, cagr, maxDrawdown, sharpe, winRate, profitFactor, tradeCount, exposure), the trade list and the '
      + 'equity curve. Signals confirm at bar close and fill at the next bar open with fee/slippage modeling; simulation only, never places '
      + 'orders. paramsJson overrides declared parameters and is echoed in params.effective.',
    parameters: {
      strategyId: {
        type: 'string',
        required: true,
        description: 'Strategy id — a custom id from strategy_author or a built-in paradigm id',
      },
      market: {
        type: 'string',
        required: true,
        description: 'Market vocabulary: crypto | us | cn | hk',
      },
      symbol: {
        type: 'string',
        required: true,
        description: 'Market-canonical symbol, e.g. BTCUSDT (crypto), AAPL (us), 600519.SH (cn), 00700.HK (hk)',
      },
      interval: {
        type: 'string',
        description: 'Kline interval (default "1d"), e.g. 1m/5m/15m/1h/4h/1d/1w/1M — subject to the market data provider vocabulary',
      },
      limit: {
        type: 'number',
        description: 'Kline count to backtest (default 200, capped by the provider)',
      },
      paramsJson: {
        type: 'string',
        description:
          'Optional JSON object string overriding strategy parameters for this run, e.g. {"fast":10,"slow":30}. '
          + 'Keys must be declared by the strategy (see strategy_list); values are clamped to each param min/max and the effective '
          + 'values are echoed back in the result. Use this to reproduce a parameter set the user tuned in the GUI.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(raw) {
      const args = (raw ?? {}) as Record<string, unknown>
      const strategyId = typeof args.strategyId === 'string' ? args.strategyId.trim() : ''
      const market = typeof args.market === 'string' ? args.market.trim() : ''
      const symbol = typeof args.symbol === 'string' ? args.symbol.trim() : ''
      const interval = typeof args.interval === 'string' && args.interval.trim() ? args.interval.trim() : '1d'
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) && args.limit > 0
        ? Math.min(Math.floor(args.limit), 1000)
        : 200

      if (!strategyId || !market || !symbol) {
        throw new Error('strategy_backtest: strategyId, market and symbol are required')
      }

      const definition = await resolveStrategyDefinition(deps.store, strategyId, { tombstones: deps.tombstones })
      if (definition === undefined) {
        if (await isTombstoned(deps.tombstones, strategyId)) {
          throw new Error(
            `strategy_backtest: strategy "${strategyId}" has been deleted by the user — call strategy_reset with this id to restore `
            + 'the factory default, or strategy_author to re-create it.',
          )
        }
        throw new Error(
          `strategy_backtest: unknown strategyId "${strategyId}" — author one with strategy_author first, or use a built-in paradigm id `
          + '(donchian-breakout, rsi-reversion, ema-crossover, bollinger-reversion, sma-baseline, momentum-12m)',
        )
      }

      const service = deps.marketData(market)
      if (service === undefined) {
        throw new Error(`strategy_backtest: no market data service for market "${market}" — install/activate a market connector first`)
      }
      const bars = await service.getKlines(symbol, interval, limit)
      if (!Array.isArray(bars) || bars.length === 0) {
        throw new Error(`strategy_backtest: no klines returned for ${symbol} (${market}, ${interval}) — check the symbol/interval vocabulary`)
      }

      const paramsJson = typeof args.paramsJson === 'string' && args.paramsJson.trim() ? args.paramsJson.trim() : undefined
      const { requested, effective: effectiveParams, override: paramsOverride } = parseParamsOverride(
        paramsJson,
        definition.params,
        'strategy_backtest',
        definition.id,
      )

      const result: BacktestResult = run(bars, definition, paramsOverride)
      return JSON.stringify({
        ok: true,
        strategy: { id: definition.id, name: definition.name, horizon: definition.horizon },
        market,
        symbol,
        interval,
        barsTested: bars.length,
        params: { requested, effective: effectiveParams },
        metrics: result.metrics,
        trades: result.trades,
        equity: result.equity,
        initialCapital: result.initialCapital,
        finalCapital: result.finalCapital,
      })
    },
  })
}

export interface StrategyDeleteToolOptions {
  store: CustomStrategyStore
  tombstones?: BuiltinTombstonesStore
  onDeleted?: (id: string, scope: 'custom' | 'builtin', removed: boolean) => void
}

export function createStrategyDeleteTool(options: StrategyDeleteToolOptions) {
  return defineTool({
    name: 'strategy_delete',
    description:
      'Delete a strategy by id. Custom strategies (authored via strategy_author) are removed from the library; '
      + 'built-in paradigm ids (donchian-breakout / rsi-reversion / ema-crossover / bollinger-reversion / sma-baseline / momentum-12m) '
      + 'are tombstoned instead — the built-in disappears from the roster and backtest but stays recoverable via strategy_reset. '
      + 'Deleting a built-in also discards any user override of it. The GUI strategy roster refreshes live over the SSE channel.',
    parameters: {
      id: {
        type: 'string',
        required: true,
        description: 'Strategy id to delete (a custom id or a built-in paradigm id)',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    execute: (raw) => executeRosterDelete(raw, {
      toolName: 'strategy_delete',
      noun: 'strategy',
      builtinHiddenText: 'hidden from the roster and backtest',
      resetTool: 'strategy_reset',
      isBuiltin: isBuiltinStrategyId,
      store: options.store,
      tombstones: options.tombstones,
      onDeleted: options.onDeleted,
    }),
  })
}

export interface StrategyResetToolOptions {
  store: CustomStrategyStore
  tombstones?: BuiltinTombstonesStore
  onReset?: (id: string, changed: boolean) => void
}

export function createStrategyResetTool(options: StrategyResetToolOptions) {
  return defineTool({
    name: 'strategy_reset',
    description:
      'Restore a built-in paradigm strategy (donchian-breakout / rsi-reversion / ema-crossover / bollinger-reversion / sma-baseline / momentum-12m) '
      + 'to its factory default: any user override is discarded and a deletion tombstone is lifted. Custom strategy ids have no factory '
      + 'default — use strategy_delete for those.',
    parameters: {
      id: {
        type: 'string',
        required: true,
        description: 'Built-in paradigm strategy id to restore',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    execute: (raw) => executeRosterReset(raw, {
      toolName: 'strategy_reset',
      noun: 'strategy',
      notBuiltinDesc: 'built-in paradigm strategy',
      customPlural: 'strategies',
      deleteTool: 'strategy_delete',
      isBuiltin: isBuiltinStrategyId,
      store: options.store,
      tombstones: options.tombstones,
      onReset: options.onReset,
    }),
  })
}

/* ------------------------------------------------------------------ */
/* 选股器工具族（5 个字面 defineTool 声明）                               */
/* ------------------------------------------------------------------ */

export interface ScreenerAuthorToolOptions {
  store: CustomScreenerStore
  tombstones?: BuiltinTombstonesStore
  onWritten?: (record: CustomScreenerRecord) => void
}

export function createScreenerAuthorTool(options: ScreenerAuthorToolOptions) {
  const { store, tombstones, onWritten } = options
  return defineTool({
    name: 'screener_author',
    description:
      'Author, validate and persist a custom stock screener from JavaScript evaluate source. evaluate(bars, params) is a single-point '
      + 'cross-section predicate returning a ScreenerMatch ({ metrics with keys declared in columns, reason }) or null when the symbol does '
      + 'not match or lacks data. A valid screener is persisted into the GUI roster. An id equal to a built-in screener id overrides that '
      + 'built-in; screener_reset restores the factory default.',
    parameters: {
      id: {
        type: 'string',
        required: true,
        description: 'Unique screener id with "scr." prefix (e.g. "scr.custom-momentum"); a built-in screener id means overriding that built-in',
      },
      title: {
        type: 'string',
        required: true,
        description: 'Display name (1-32 chars), e.g. "price-volume double confirmation".',
      },
      summary: {
        type: 'string',
        required: true,
        description: 'One-sentence idea summary (≤120 chars), shown in the screener roster',
      },
      paramsJson: {
        type: 'string',
        description:
          'JSON string of StrategyParamSpec[] (optional, default []). Each spec: { key, label, default, min, max } with numeric default/min/max and min < max.',
      },
      columnsJson: {
        type: 'string',
        required: true,
        description:
          'JSON string of ScreenerColumnSpec[] (1-8 columns). Each spec: { key, label, format?: "percent" | "number" }. '
          + 'Match metrics keys must be declared here. JSON example: [{"key":"volRatio","label":"量比(倍)"}]',
      },
      evaluateSource: {
        type: 'string',
        required: true,
        description:
          'JavaScript pure function source, signature (bars, params) => ScreenerMatch | null. '
          + 'bars has { openTime, open, high, low, close, volume }. Return null to skip the symbol (no match or insufficient data). '
          + 'metrics values must be finite numbers with keys declared in columnsJson; reason is a non-empty human-readable string.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(raw) {
      const args = (raw ?? {}) as Record<string, unknown>
      const candidate: CustomScreenerRecord = {
        id: typeof args.id === 'string' ? args.id : '',
        title: typeof args.title === 'string' ? args.title : '',
        horizon: 'swing',
        summary: typeof args.summary === 'string' ? args.summary : '',
        paramsJson: typeof args.paramsJson === 'string' && args.paramsJson.trim() ? args.paramsJson.trim() : '[]',
        columnsJson: typeof args.columnsJson === 'string' ? args.columnsJson : '',
        evaluateSource: typeof args.evaluateSource === 'string' ? args.evaluateSource : '',
        createdAt: Date.now(),
      }

      const result = await validateCustomScreenerNode(candidate)
      if (!result.ok) {
        return (
          `[screener_author] Validation failed: ${result.reason}\n`
          + 'Review the requirements: evaluate(bars, params) returns ScreenerMatch | null; metrics keys must be declared '
          + 'in columnsJson with finite number values; reason must be a non-empty string; return null to skip a symbol.'
        )
      }

      const overridesBuiltin = isBuiltinScreenerId(result.record.id)
      await persistAuthoredRecord(store, tombstones, result.record, overridesBuiltin, onWritten)

      const columnKeys = result.definition.columns.map((c) => c.key).join(', ')
      return (
        `[screener_author] Successfully authored screener "${result.record.title}" (id: ${result.record.id}`
        + (columnKeys ? `, columns: ${columnKeys}` : '') + '). '
        + 'The screener passed sandbox trials across 5 kline scenarios and is now persisted to the GUI screener roster. '
        + (overridesBuiltin
          ? 'This id is a built-in screener — the factory default remains recoverable via screener_reset.'
          : 'Run scans from the GUI screener pane.')
      )
    },
  })
}

export interface ScreenerDeleteToolOptions {
  store: CustomScreenerStore
  tombstones?: BuiltinTombstonesStore
  onDeleted?: (id: string, scope: 'custom' | 'builtin', removed: boolean) => void
}

export function createScreenerDeleteTool(options: ScreenerDeleteToolOptions) {
  return defineTool({
    name: 'screener_delete',
    description:
      'Delete a screener by id. Custom screeners (authored via screener_author) are removed from the library; '
      + 'built-in screener ids (scr.ma-bull-align / scr.volume-breakout / scr.rsi-oversold / scr.near-high / scr.above-ma) '
      + 'are tombstoned instead — the built-in disappears from the GUI screener roster but stays recoverable via screener_reset. '
      + 'Deleting a built-in also discards any user override of it.',
    parameters: {
      id: {
        type: 'string',
        required: true,
        description: 'Screener id to delete (a custom id or a built-in screener id)',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    execute: (raw) => executeRosterDelete(raw, {
      toolName: 'screener_delete',
      noun: 'screener',
      builtinHiddenText: 'hidden from the GUI screener roster',
      resetTool: 'screener_reset',
      isBuiltin: isBuiltinScreenerId,
      store: options.store,
      tombstones: options.tombstones,
      onDeleted: options.onDeleted,
    }),
  })
}

export interface ScreenerResetToolOptions {
  store: CustomScreenerStore
  tombstones?: BuiltinTombstonesStore
  onReset?: (id: string, changed: boolean) => void
}

export function createScreenerResetTool(options: ScreenerResetToolOptions) {
  return defineTool({
    name: 'screener_reset',
    description:
      'Restore a built-in screener (scr.ma-bull-align / scr.volume-breakout / scr.rsi-oversold / scr.near-high / scr.above-ma) '
      + 'to its factory default: any user override is discarded and a deletion tombstone is lifted. Custom screener ids '
      + 'have no factory default — use screener_delete for those.',
    parameters: {
      id: {
        type: 'string',
        required: true,
        description: 'Built-in screener id to restore',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    execute: (raw) => executeRosterReset(raw, {
      toolName: 'screener_reset',
      noun: 'screener',
      notBuiltinDesc: 'built-in screener',
      customPlural: 'screeners',
      deleteTool: 'screener_delete',
      isBuiltin: isBuiltinScreenerId,
      store: options.store,
      tombstones: options.tombstones,
      onReset: options.onReset,
    }),
  })
}

export function apply(ctx: Context): void {
  const store = createFileCustomStrategyStore(defaultStorePath())
  const tombstones = createFileBuiltinTombstonesStore(defaultTombstonesStorePath())
  const screenerStore = createFileCustomScreenerStore(defaultScreenerStorePath())
  const chartSignals = createFileChartSignalStore(defaultChartSignalsStorePath())
  new StrategiesStoreService(ctx, { store, tombstones, screenerStore, chartSignals })

  ctx.inject(['tools'] as never, (toolCtx) => {
    const tools = (toolCtx as unknown as { tools?: { register(t: unknown): void; get(name: string): unknown } }).tools
    if (!tools || typeof tools.register !== 'function') return

    const events = () => eventsOf(ctx)?.emit('strategies')
    const chartEvents = () => eventsOf(ctx)?.emit('chart')
    const register = (tool: ReturnType<typeof defineTool>) => {
      registerToolIfAbsent(tools, tool)
    }

    register(createStrategyAuthorTool({ store, tombstones, onWritten: () => events() }))
    register(createStrategyListTool({ store, tombstones, chartSignals }))
    register(createStrategyBacktestTool({ store, tombstones, marketData: createMarketDataResolver(ctx) }))
    register(createStrategyDeleteTool({ store, tombstones, onDeleted: () => events() }))
    register(createStrategyResetTool({ store, tombstones, onReset: () => events() }))
    register(createStrategyActivateTool({ store, tombstones, chartSignals, onWritten: () => chartEvents() }))
    register(createStrategyDeactivateTool({ chartSignals, onWritten: () => chartEvents() }))
    register(createScreenerAuthorTool({ store: screenerStore, tombstones, onWritten: () => events() }))
    register(createScreenerDeleteTool({ store: screenerStore, tombstones, onDeleted: () => events() }))
    register(createScreenerResetTool({ store: screenerStore, tombstones, onReset: () => events() }))
    register(createScreenerListTool({ store: screenerStore, tombstones }))
    const marketDataFallback = createMarketDataResolver(ctx)
    register(createScreenerRunTool({
      store: screenerStore,
      tombstones,
      active: (market) => {
        const registry = (ctx as unknown as { get?: (key: string, strict?: boolean) => unknown })
          .get?.('tradingMarketDataRegistry', false) as { active(m: string): { provider: string; service: MarketDataService } | undefined } | undefined
        return registry?.active(market)
      },
      fallback: marketDataFallback,
    }))
  })
}

/* ------------------------------------------------------------------ */
/* screener_run（issue #86 / G4）：host 侧扫描调度                       */
/* ------------------------------------------------------------------ */

const SCREENER_SCAN_CONCURRENCY = 5
const SCREENER_KLINE_WINDOW = 500
const SCREENER_DEFAULT_POOL = 100
const SCREENER_MAX_POOL = 500
const SCREENER_RESULT_LIMIT = 50
const SCREENER_EVAL_TIMEOUT_MS = 1000
const SCREENER_FETCH_TIMEOUT_MS = 8000
const SCREENER_TOTAL_BUDGET_MS = 90_000

export type ResolvedScreener =
  | { kind: 'builtin'; definition: ScreenerDefinition }
  | {
    kind: 'custom'
    id: string
    name: string
    summary: string
    params: StrategyParamSpec[]
    columns: ScreenerColumnSpec[]
    evaluateSource: string
  }

export async function resolveScreener(
  store: CustomScreenerStore,
  screenerId: string,
  options?: { tombstones?: BuiltinTombstonesStore | undefined },
): Promise<ResolvedScreener | undefined> {
  if (await isTombstoned(options?.tombstones, screenerId)) return undefined
  const record = await store.get(screenerId)
  if (record !== undefined) {
    try {
      compileStrategySource(record.evaluateSource)
      const { params, columns } = parseScreenerSpecs(record)
      return {
        kind: 'custom',
        id: record.id,
        name: record.title,
        summary: record.summary,
        params,
        columns,
        evaluateSource: record.evaluateSource,
      }
    } catch {
      if (isBuiltinScreenerId(record.id)) {
        const builtin = getScreenerById(record.id)
        return builtin === undefined ? undefined : { kind: 'builtin', definition: builtin }
      }
      return undefined
    }
  }
  const builtin = getScreenerById(screenerId)
  return builtin === undefined ? undefined : { kind: 'builtin', definition: builtin }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function parseParamsOverride(
  paramsJson: string | undefined,
  specs: readonly StrategyParamSpec[],
  tool: string,
  ownerId: string,
): { requested: Record<string, number>; effective: Record<string, number>; override: Record<string, number> } {
  const requested: Record<string, number> = {}
  const override: Record<string, number> = {}
  if (paramsJson !== undefined) {
    let parsed: unknown
    try {
      parsed = JSON.parse(paramsJson)
    } catch {
      throw new Error(`${tool}: paramsJson must be a JSON object string like {"window":120}`)
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${tool}: paramsJson must be a JSON object string like {"window":120}`)
    }
    const byKey = new Map(specs.map(spec => [spec.key, spec]))
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const spec = byKey.get(key)
      if (spec === undefined) {
        throw new Error(
          `${tool}: unknown param ${JSON.stringify(key)} for "${ownerId}" — valid keys: `
          + (specs.length > 0 ? specs.map(item => item.key).join(', ') : '(no params declared)'),
        )
      }
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`${tool}: param ${JSON.stringify(key)} must be a finite number (got ${JSON.stringify(value)})`)
      }
      requested[key] = value
      override[key] = Math.min(spec.max, Math.max(spec.min, value))
    }
  }
  const effective: Record<string, number> = {}
  for (const spec of specs) effective[spec.key] = override[spec.key] ?? spec.default
  return { requested, effective, override }
}

export interface ScreenerRunToolDeps {
  store: CustomScreenerStore
  tombstones?: BuiltinTombstonesStore
  active: (market: string) => { provider: string; service: MarketDataService } | undefined
  fallback?: (market: string) => MarketDataService | undefined
  budgetMs?: number
  now?: () => number
}

export function createScreenerRunTool(deps: ScreenerRunToolDeps) {
  return defineTool({
    name: 'screener_run',
    description:
      'Run one screener (id from screener_list) over a market and return matched instruments with their metric columns and a one-line '
      + 'reason. Read-only cross-sectional scan: daily candles come from the routed market-data provider, a pure function runs per '
      + 'instrument, and no order is ever placed. Instruments with too short a window are skipped silently; per-instrument failures are '
      + 'counted, never fatal. The result carries the cost guards (scanned, failed, truncated, deadlineExceeded).',
    parameters: {
      screenerId: {
        type: 'string',
        required: true,
        description: 'Screener id from screener_list (built-in like scr.ma-bull-align, or a custom id)',
      },
      market: {
        type: 'string',
        required: true,
        description: 'Market vocabulary: crypto | us | cn | hk',
      },
      limit: {
        type: 'number',
        description: `Scan pool cap: how many instruments of the market roster to scan (default ${SCREENER_DEFAULT_POOL}, max ${SCREENER_MAX_POOL})`,
      },
      paramsJson: {
        type: 'string',
        description: 'Optional JSON object string overriding screener parameters, e.g. {"window":120}; clamped to each param min/max and echoed in params.effective',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(raw) {
      const args = (raw ?? {}) as Record<string, unknown>
      const screenerId = typeof args.screenerId === 'string' ? args.screenerId.trim() : ''
      const market = typeof args.market === 'string' ? args.market.trim() : ''
      if (!screenerId || !market) throw new Error('screener_run: screenerId and market are required')
      const poolCap = typeof args.limit === 'number' && Number.isFinite(args.limit) && args.limit > 0
        ? Math.min(SCREENER_MAX_POOL, Math.max(1, Math.floor(args.limit)))
        : SCREENER_DEFAULT_POOL

      const resolved = await resolveScreener(deps.store, screenerId, { tombstones: deps.tombstones })
      if (resolved === undefined) {
        if (await isTombstoned(deps.tombstones, screenerId)) {
          throw new Error(
            `screener_run: screener "${screenerId}" has been deleted by the user — call screener_reset with this id to restore the `
            + 'built-in, or screener_author to re-create it.',
          )
        }
        throw new Error(
          `screener_run: unknown screenerId "${screenerId}" — call screener_list for the current ids, or author one with screener_author.`,
        )
      }

      const active = deps.active(market)
      const service = active?.service ?? deps.fallback?.(market)
      if (service === undefined) {
        throw new Error(
          `screener_run: no market data service for market "${market}" — market keys are lowercase slugs (crypto | us | cn | hk); `
          + 'if the key is right, install/activate a market connector for it first.',
        )
      }
      const provider = active?.provider ?? 'unknown'
      if (typeof service.listInstruments !== 'function') {
        return JSON.stringify({
          ok: false,
          code: 'TRADING_NO_UNIVERSE',
          market,
          provider,
          note: `market "${market}" provider "${provider}" exposes no instrument roster (listInstruments) — screener_run cannot build a scan pool. `
            + 'Scan a specific symbol instead with strategy_backtest, or pick a provider that lists instruments.',
        })
      }
      const universe = await service.listInstruments()
      if (!Array.isArray(universe) || universe.length === 0) {
        return JSON.stringify({
          ok: false,
          code: 'TRADING_NO_UNIVERSE',
          market,
          provider,
          note: `market "${market}" provider "${provider}" returned an empty instrument roster — nothing to scan.`,
        })
      }

      const specs = resolved.kind === 'builtin' ? resolved.definition.params : resolved.params
      const paramsJson = typeof args.paramsJson === 'string' && args.paramsJson.trim() ? args.paramsJson.trim() : undefined
      const { requested, effective } = parseParamsOverride(paramsJson, specs, 'screener_run', resolved.kind === 'builtin' ? resolved.definition.id : resolved.id)

      const pool = universe.slice(0, poolCap)
      const matched: Array<Record<string, unknown>> = []
      const budgetMs = deps.budgetMs ?? SCREENER_TOTAL_BUDGET_MS
      const now = deps.now ?? (() => Date.now())
      const deadline = now() + budgetMs
      let scanned = 0
      let failed = 0
      let insufficient = 0
      let cursor = 0
      let deadlineExceeded = false

      const evaluate = async (bars: Kline[]): Promise<unknown> => {
        if (resolved.kind === 'builtin') return resolved.definition.evaluate(bars, effective)
        return withTimeout(
          nodeScreenerEvaluateRunner(resolved.evaluateSource, bars, effective, SCREENER_EVAL_TIMEOUT_MS),
          SCREENER_EVAL_TIMEOUT_MS + 500,
          `screener_run evaluate(${resolved.id})`,
        )
      }

      const worker = async (): Promise<void> => {
        while (cursor < pool.length) {
          if (now() > deadline) {
            deadlineExceeded = true
            return
          }
          const instrument = pool[cursor]
          cursor += 1
          if (instrument === undefined) return
          try {
            const bars = await withTimeout(
              service.getKlines(instrument.symbol, '1d', SCREENER_KLINE_WINDOW),
              SCREENER_FETCH_TIMEOUT_MS,
              `screener_run getKlines(${instrument.symbol})`,
            )
            if (!Array.isArray(bars) || bars.length === 0) {
              failed += 1
              continue
            }
            const match = await evaluate(bars)
            if (match === null || match === undefined) {
              insufficient += 1
              continue
            }
            if (typeof match !== 'object' || typeof (match as { reason?: unknown }).reason !== 'string') {
              failed += 1
              continue
            }
            const hit = match as { metrics?: Record<string, number>; reason: string; reasonKey?: string; reasonParams?: Record<string, string | number> }
            matched.push({
              symbol: instrument.symbol,
              ...(instrument.name !== undefined ? { name: instrument.name } : {}),
              price: bars[bars.length - 1]?.close ?? null,
              metrics: hit.metrics ?? {},
              reason: hit.reason,
              ...(hit.reasonKey !== undefined ? { reasonKey: hit.reasonKey } : {}),
              ...(hit.reasonParams !== undefined ? { reasonParams: hit.reasonParams } : {}),
            })
          } catch {
            failed += 1
          } finally {
            scanned += 1
          }
        }
      }

      await Promise.all(Array.from({ length: Math.min(SCREENER_SCAN_CONCURRENCY, pool.length) }, () => worker()))

      const results = matched.slice(0, SCREENER_RESULT_LIMIT)
      return JSON.stringify({
        ok: true,
        screenerId: resolved.kind === 'builtin' ? resolved.definition.id : resolved.id,
        screenerName: resolved.kind === 'builtin' ? resolved.definition.name : resolved.name,
        market,
        provider,
        interval: '1d',
        klineWindow: SCREENER_KLINE_WINDOW,
        universeSize: universe.length,
        scanPool: pool.length,
        scanned,
        failed,
        insufficient,
        matched: matched.length,
        returned: results.length,
        resultLimit: SCREENER_RESULT_LIMIT,
        truncated: matched.length > SCREENER_RESULT_LIMIT,
        budgetMs,
        deadlineExceeded,
        params: { requested, effective },
        results,
        note: 'Read-only cross-sectional scan (no trading signals). failed = fetch/evaluate errors; insufficient = window too short for the '
          + 'screener (contract: skipped silently). Raise limit to widen the pool (max ' + SCREENER_MAX_POOL + '). '
          + `The scan stops taking new instruments after budgetMs (${budgetMs}ms); deadlineExceeded=true means the pool was not fully scanned.`,
      })
    },
  })
}

export class StrategiesStoreService extends Service {
  readonly store: CustomStrategyStore
  readonly tombstones: BuiltinTombstonesStore
  readonly screenerStore: CustomScreenerStore
  readonly chartSignals: ChartSignalStore
  constructor(
    ctx: Context,
    deps: {
      store: CustomStrategyStore
      tombstones: BuiltinTombstonesStore
      screenerStore: CustomScreenerStore
      chartSignals: ChartSignalStore
    },
    serviceName: string = TRADING_STRATEGIES_KEY,
  ) {
    super(ctx, serviceName)
    this.store = deps.store
    this.tombstones = deps.tombstones
    this.screenerStore = deps.screenerStore
    this.chartSignals = deps.chartSignals
  }
}
