/**
 * Unified holdings aggregation engine (pure): detail rows, per-symbol summaries,
 * origin/currency subtotals, FX conversion, and par valuation for cash rows.
 */
import type { FxSnapshot, HoldingsBaseCurrency, HoldingCurrency, PositionOrigin, TaggedPosition } from './holdings-types.ts'
import { DEFAULT_HOLDINGS_BASE_CURRENCY, MARKET_DEFAULT_CURRENCY, holdingsPriceKey } from './holdings-types.ts'
import type { MarketId } from './types.ts'

export interface HoldingDetailRow {
  readonly position: TaggedPosition
  readonly currency: HoldingCurrency | undefined
  readonly markPrice: number | undefined
  readonly marketValue: number | undefined
  readonly marketValueBase: number | undefined
  readonly unrealizedPnl: number | undefined
  readonly unrealizedPnlBase: number | undefined
  readonly costBase: number | undefined
  readonly converted: boolean
}

export interface HoldingSummaryRow {
  readonly key: string
  readonly market: MarketId | undefined
  readonly symbol: string
  readonly totalSize: number
  readonly currency: HoldingCurrency | undefined
  readonly weightedCost: number | undefined
  readonly markPrice: number | undefined
  readonly marketValue: number | undefined
  readonly marketValueBase: number | undefined
  readonly unrealizedPnl: number | undefined
  readonly unrealizedPnlBase: number | undefined
  readonly origins: readonly PositionOrigin[]
  readonly accounts: readonly string[]
  readonly members: readonly HoldingDetailRow[]
}

export interface CurrencySubtotal { readonly currency: string; readonly amount: number; readonly amountBase?: number }
export interface OriginSubtotal { readonly origin: PositionOrigin; readonly count: number; readonly totalBase: number; readonly unconverted: readonly CurrencySubtotal[] }
export interface HoldingsAggregation {
  readonly base: HoldingsBaseCurrency
  readonly fxStale: boolean
  readonly rows: readonly HoldingDetailRow[]
  readonly summaries: readonly HoldingSummaryRow[]
  readonly totalBase: number
  readonly approximate: boolean
  readonly unconverted: readonly CurrencySubtotal[]
  readonly byOrigin: readonly OriginSubtotal[]
  readonly byCurrency: readonly CurrencySubtotal[]
  readonly totalPnlBase: number | undefined
  readonly totalCostBase: number | undefined
  readonly pnlRatio: number | undefined
}

export const UNKNOWN_CURRENCY_BUCKET = 'UNKNOWN'
const ORIGIN_ORDER: readonly PositionOrigin[] = ['paper', 'live', 'imported']

function convert(value: number | undefined, currency: string | undefined, fx: FxSnapshot | undefined): number | undefined {
  if (value === undefined || currency === undefined || fx === undefined) return undefined
  if (currency === fx.base) return value
  const rate = fx.rates[currency]
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0 ? value * rate : undefined
}

const resolveCurrency = (p: Pick<TaggedPosition, 'market' | 'currency'>): HoldingCurrency | undefined =>
  p.currency ?? (p.market === undefined ? undefined : MARKET_DEFAULT_CURRENCY[p.market])

export function isCashPosition(position: Pick<TaggedPosition, 'symbol' | 'market' | 'currency'>): boolean {
  const currency = resolveCurrency(position)
  return currency !== undefined && position.symbol.trim().toUpperCase() === currency
}

export function detailRowOf(position: TaggedPosition, prices: Readonly<Record<string, number>>, fx: FxSnapshot | undefined): HoldingDetailRow {
  const cash = isCashPosition(position)
  const batch = cash || position.market === undefined ? undefined : prices[holdingsPriceKey(position.market, position.symbol)]
  const markPrice = cash ? 1 : batch !== undefined && batch > 0 ? batch : position.markPrice
  const marketValue = markPrice !== undefined ? markPrice * position.size : undefined
  const unrealizedPnl = cash ? undefined : (position.entryPrice !== undefined && markPrice !== undefined ? (markPrice - position.entryPrice) * position.size : position.unrealizedPnl)
  const currency = resolveCurrency(position)
  const marketValueBase = convert(marketValue, currency, fx)
  const costBase = cash ? undefined : convert(position.entryPrice !== undefined ? position.entryPrice * position.size : undefined, currency, fx)
  return {
    position, currency, markPrice, marketValue, marketValueBase, unrealizedPnl,
    unrealizedPnlBase: convert(unrealizedPnl, currency, fx), costBase, converted: marketValueBase !== undefined,
  }
}

const pushAmount = (map: Map<string, number>, currency: string, amount: number): void => { map.set(currency, (map.get(currency) ?? 0) + amount) }
const sortedEntries = (map: Map<string, number>): Array<[string, number]> => [...map.entries()].sort(([a], [b]) => a.localeCompare(b))
const subtotalsOf = (map: Map<string, number>, fx?: FxSnapshot): CurrencySubtotal[] =>
  sortedEntries(map).map(([currency, amount]) => {
    const amountBase = convert(amount, currency, fx)
    return amountBase === undefined ? { currency, amount } : { currency, amount, amountBase }
  })

export function aggregateHoldings(
  positions: readonly TaggedPosition[],
  prices: Readonly<Record<string, number>> = {},
  fx: FxSnapshot | undefined = undefined,
): HoldingsAggregation {
  const base: HoldingsBaseCurrency = fx?.base ?? DEFAULT_HOLDINGS_BASE_CURRENCY
  const rows = positions.map(p => detailRowOf(p, prices, fx))

  const groups = new Map<string, HoldingDetailRow[]>()
  for (const row of rows) {
    const key = `${row.position.market ?? 'unknown'}:${row.position.symbol}`
    const bucket = groups.get(key)
    if (bucket === undefined) groups.set(key, [row])
    else bucket.push(row)
  }

  const summaries: HoldingSummaryRow[] = []
  for (const [key, members] of groups) {
    const first = members[0]!
    const homogeneous = new Set(members.map(m => m.currency)).size === 1
    const totalSize = members.reduce((s, m) => s + m.position.size, 0)
    let costSum = 0
    let costSize = 0
    if (homogeneous) {
      for (const m of members) if (m.position.entryPrice !== undefined) { costSum += m.position.entryPrice * m.position.size; costSize += m.position.size }
    }
    const valued = members.filter(m => m.marketValue !== undefined)
    const pnlValued = members.filter(m => m.unrealizedPnl !== undefined)
    summaries.push({
      key,
      market: first.position.market,
      symbol: first.position.symbol,
      totalSize,
      currency: homogeneous ? first.currency : undefined,
      weightedCost: costSize > 0 ? costSum / costSize : undefined,
      markPrice: first.markPrice,
      marketValue: homogeneous && valued.length > 0 ? valued.reduce((s, m) => s + m.marketValue!, 0) : undefined,
      marketValueBase: valued.length > 0 && valued.every(m => m.marketValueBase !== undefined) ? valued.reduce((s, m) => s + m.marketValueBase!, 0) : undefined,
      unrealizedPnl: homogeneous && pnlValued.length > 0 ? pnlValued.reduce((s, m) => s + m.unrealizedPnl!, 0) : undefined,
      unrealizedPnlBase: pnlValued.length > 0 && pnlValued.every(m => m.unrealizedPnlBase !== undefined) ? pnlValued.reduce((s, m) => s + m.unrealizedPnlBase!, 0) : undefined,
      origins: [...new Set(members.map(m => m.position.origin))],
      accounts: [...new Set(members.map(m => m.position.account))],
      members,
    })
  }
  summaries.sort((a, b) => {
    const av = a.marketValueBase ?? a.marketValue
    const bv = b.marketValueBase ?? b.marketValue
    return av === undefined && bv === undefined ? a.key.localeCompare(b.key) : av === undefined ? 1 : bv === undefined ? -1 : bv - av
  })

  let totalBase = 0
  let pnlBaseSum: number | undefined
  let costBaseSum: number | undefined
  let pnlCostMismatch = false
  const unconvertedMap = new Map<string, number>()
  const byCurrencyMap = new Map<string, number>()
  const originBuckets = new Map<PositionOrigin, { count: number; totalBase: number; unconverted: Map<string, number> }>()
  for (const row of rows) {
    const bucketKey = row.currency ?? UNKNOWN_CURRENCY_BUCKET
    if (row.marketValue !== undefined) pushAmount(byCurrencyMap, bucketKey, row.marketValue)
    const hasPnl = row.unrealizedPnlBase !== undefined
    const hasCost = row.costBase !== undefined
    if (hasPnl !== hasCost) pnlCostMismatch = true
    if (hasPnl) pnlBaseSum = (pnlBaseSum ?? 0) + row.unrealizedPnlBase!
    if (hasCost) costBaseSum = (costBaseSum ?? 0) + row.costBase!
    let ob = originBuckets.get(row.position.origin)
    if (ob === undefined) { ob = { count: 0, totalBase: 0, unconverted: new Map() }; originBuckets.set(row.position.origin, ob) }
    ob.count += 1
    if (row.marketValueBase !== undefined) { totalBase += row.marketValueBase; ob.totalBase += row.marketValueBase }
    else if (row.marketValue !== undefined) { pushAmount(unconvertedMap, bucketKey, row.marketValue); pushAmount(ob.unconverted, bucketKey, row.marketValue) }
  }

  const fxStale = fx?.stale === true
  const unconverted = sortedEntries(unconvertedMap).map(([currency, amount]) => ({ currency, amount }))
  const byOrigin = ORIGIN_ORDER.flatMap(origin => {
    const b = originBuckets.get(origin)
    return b === undefined ? [] : [{ origin, count: b.count, totalBase: b.totalBase, unconverted: sortedEntries(b.unconverted).map(([currency, amount]) => ({ currency, amount })) }]
  })

  return {
    base, fxStale, rows, summaries, totalBase, approximate: fxStale || unconverted.length > 0,
    unconverted, byOrigin, byCurrency: subtotalsOf(byCurrencyMap, fx),
    totalPnlBase: pnlBaseSum, totalCostBase: costBaseSum,
    pnlRatio: !pnlCostMismatch && pnlBaseSum !== undefined && costBaseSum !== undefined && costBaseSum > 0 ? pnlBaseSum / costBaseSum : undefined,
  }
}
