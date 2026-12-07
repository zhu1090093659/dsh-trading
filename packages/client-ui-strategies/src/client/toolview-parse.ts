/**
 * Defensive parsers for strategy_backtest JSON payloads and strategy_author text outputs.
 */

export interface BacktestMetricsLike {
  totalReturn?: unknown
  cagr?: unknown
  maxDrawdown?: unknown
  sharpe?: unknown
  winRate?: unknown
  profitFactor?: unknown
  tradeCount?: unknown
  exposure?: unknown
}

export interface BacktestPayloadLike {
  ok?: unknown
  strategy?: { id?: unknown; name?: unknown; horizon?: unknown }
  market?: unknown
  symbol?: unknown
  interval?: unknown
  barsTested?: unknown
  metrics?: BacktestMetricsLike
  equity?: Array<{ time?: unknown; equity?: unknown }>
  initialCapital?: unknown
  finalCapital?: unknown
}

export interface ParsedBacktestCard {
  name: string
  symbol: string
  market: string
  interval: string
  barsTested: number | null
  totalReturn: number | null
  cagr: number | null
  maxDrawdown: number | null
  sharpe: number | null
  winRate: number | null
  profitFactor: number | null
  tradeCount: number | null
  exposure: number | null
  equityValues: number[]
  isPositive: boolean
}

const asNumber = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)
const asString = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback)

export function parseStrategyBacktestPayload(raw: unknown): ParsedBacktestCard | null {
  if (typeof raw !== 'string' || raw.length === 0) return null
  let wire: BacktestPayloadLike
  try { wire = JSON.parse(raw) as BacktestPayloadLike } catch { return null }
  if (wire === null || typeof wire !== 'object' || wire.ok !== true) return null
  const metrics = (wire.metrics ?? {}) as BacktestMetricsLike
  const equityValues: number[] = []
  if (Array.isArray(wire.equity)) {
    for (const point of wire.equity) {
      const value = asNumber((point as { equity?: unknown })?.equity)
      if (value !== null) equityValues.push(value)
    }
  }
  const totalReturn = asNumber(metrics.totalReturn)
  return {
    name: asString((wire.strategy as { name?: unknown } | undefined)?.name, '—'),
    symbol: asString(wire.symbol, '—'),
    market: asString(wire.market, '—'),
    interval: asString(wire.interval, '1d'),
    barsTested: asNumber(wire.barsTested),
    totalReturn,
    cagr: asNumber(metrics.cagr),
    maxDrawdown: asNumber(metrics.maxDrawdown),
    sharpe: asNumber(metrics.sharpe),
    winRate: asNumber(metrics.winRate),
    profitFactor: asNumber(metrics.profitFactor),
    tradeCount: asNumber(metrics.tradeCount),
    exposure: asNumber(metrics.exposure),
    equityValues,
    isPositive: totalReturn !== null && totalReturn >= 0,
  }
}

export interface ParsedAuthorCard {
  ok: boolean
  title: string
  id: string
  horizon: string
  params: string
  reason: string
}

export function parseStrategyAuthorText(raw: unknown): ParsedAuthorCard | null {
  if (typeof raw !== 'string' || raw.length === 0) return null
  const okMatch = /^\[strategy_author\] Successfully authored strategy "([^"]*)" \(id:\s*([^,]+),\s*horizon:\s*([^,)]+)(?:,\s*params:\s*([^)]*))?\)/.exec(raw)
  if (okMatch !== null) {
    return {
      ok: true,
      title: okMatch[1] ?? '—',
      id: (okMatch[2] ?? '').trim(),
      horizon: (okMatch[3] ?? '').trim(),
      params: (okMatch[4] ?? '').trim(),
      reason: '',
    }
  }
  const failMatch = /^\[strategy_author\] Validation failed:\s*([\s\S]+)$/.exec(raw)
  if (failMatch !== null) {
    return { ok: false, title: '—', id: '', horizon: '', params: '', reason: (failMatch[1] ?? '').trim() }
  }
  return null
}
