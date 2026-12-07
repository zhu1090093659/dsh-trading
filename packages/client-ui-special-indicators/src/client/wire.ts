/**
 * finance upstream wire types + pure derivation helpers (zero runtime deps).
 */
export interface BasisStat { min: number; max: number; mean: number; last: number; pct: number; p25: number; p75: number; n: number }
export interface BasisSnapshot {
  ready: boolean
  products: Array<{ key: string; name: string; last_spot?: number; last_fut?: number; last_dt?: string }>
  stats: Record<string, BasisStat | undefined>
}
export interface BasisHistoryPoint { date: string; spot: number; fut: number; basis: number; pct: number }
export interface BasisHistory { schema_version: number; data_date?: string; basis: Record<string, BasisHistoryPoint[] | undefined> }

export interface SentimentComponent {
  key: string; name: string; raw?: number | null; score?: number | null; unit?: string
  status?: string; as_of?: string; average_5d?: number | null; vs_5d?: number | null
}
export interface SentimentQvixReading {
  included_in_score: false; source: string; provenance?: string; as_of: string; level: number
  percentile?: number | null; band?: string | null; band_label?: string | null; sample_points?: number
}
export interface SentimentCffexVariety {
  variety: string; name: string; hedging_heavy: boolean; net_oi?: number | null; net_oi_pct?: number | null
  net_chg?: number | null; net_chg_5d?: number | null; percentile?: number | null; sample_points?: number
}
export interface SentimentCffexReading { included_in_score: false; source: string; as_of: string; readings: SentimentCffexVariety[] }
export interface SentimentEtfGroup { latest_date: string; shares_yi: number; change_yi?: number | null; change_5d_yi?: number | null; points: number }
export interface SentimentEtfFlowReading { included_in_score: false; source: string; as_of: string; groups: Record<string, SentimentEtfGroup | undefined>; sample_days?: number }
export interface SentimentShadow { qvix?: SentimentQvixReading; cffex_position?: SentimentCffexReading; etf_flow?: SentimentEtfFlowReading }
export interface SentimentSnapshot {
  market: string; score: number; label: string; label_text: string; date: string; expected_data_date: string
  stale: boolean; missing_components: string[]; average_5d?: number | null; vs_5d?: number | null
  components: SentimentComponent[]; coverage: { valid: number; total: number; partial: boolean }
  methodology_version: number; shadow?: SentimentShadow
}
export interface SentimentHistory {
  series: Array<{ date: string; score: number | null; label?: string; label_text?: string }>
  overlay: Array<{ date: string; close: number }>; overlay_name?: string; expected_data_date?: string
}

export interface HkShortSnapshot {
  ready: boolean; data_date: string; n_days: number; n_stocks: number
  top10: Array<{ code: string; name: string; weight: number }>
  five_day: { current_pct: number; average_pct: number; pct_difference: number; current_value: number; average_value: number; value_difference: number; index_5d_pct: number }
}
export interface HkShortChart {
  short_ratio: Array<{ date: string; pct_turnover: number | null; value_hkd: number | null }>
  index: Array<{ date: string; close: number }>
  ratio_stats: { current_pct: number; avg_5d_pct: number; history_days: number }
  top10: Array<{ code: string; name: string; weight: number; latest_pct: number | null; previous_pct?: number | null; pct_delta?: number | null; latest_value?: number | null; avg_5d_pct?: number | null; vs_5d_pct?: number | null; history_days?: number }>
  stale: boolean
}

export interface SectorsSnapshot {
  sectors: Array<{ code: string; name: string; type: string }>
  data_date: string; expected_data_date: string; n_ready: number; n_total: number
  missing_margin?: string[]; stale_sectors?: string[]
  five_day?: { current_change: number; average_change: number; difference: number; total_flow: number; unit: string }
}
export interface SectorRankingRow {
  code: string; name: string; type: string; chg_pct: number | null; latest_margin: number | null
  latest_close?: number | null; daily_change?: number | null; avg_5d_change?: number | null
  vs_5d_change?: number | null; total_5d_flow?: number | null; index_5d_pct?: number | null
}
export interface SectorDetail {
  code: string; name: string; type: string
  index: Array<{ date: string; close: number | null }>
  margin: Array<{ date: string; rzye: number | null }>
  stale: boolean
}

export type SentimentZone = 'extreme_fear' | 'fear' | 'neutral' | 'greed' | 'extreme_greed'
export interface ChartPoint { time: string; value: number }

export function sentimentZone(score: number): SentimentZone {
  return score < 20 ? 'extreme_fear' : score < 40 ? 'fear' : score < 60 ? 'neutral' : score < 80 ? 'greed' : 'extreme_greed'
}

/** Data staleness strictly from dataDate < expectedDate (BUG-246). */
export function isDataBehind(dataDate: string | null | undefined, expectedDate: string | null | undefined): boolean {
  return typeof dataDate === 'string' && typeof expectedDate === 'string' && dataDate !== '' && expectedDate !== '' && dataDate < expectedDate
}

export const sentimentDataStale = (snapshot: SentimentSnapshot | undefined): boolean =>
  snapshot !== undefined && isDataBehind(snapshot.date, snapshot.expected_data_date)

export const sectorsDataStale = (snapshot: SectorsSnapshot | undefined): boolean =>
  snapshot !== undefined && isDataBehind(snapshot.data_date, snapshot.expected_data_date)

export function toChartSeries<T extends { date: string }>(rows: readonly T[], pick: (row: T) => number | null | undefined): ChartPoint[] {
  const seen = new Set<string>()
  const out: ChartPoint[] = []
  for (const row of rows) {
    if (seen.has(row.date)) continue
    const value = pick(row)
    if (value === null || value === undefined || !Number.isFinite(value)) continue
    seen.add(row.date)
    out.push({ time: row.date, value })
  }
  return out.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0))
}

export const formatPct = (v: number | null | undefined, digits = 2): string =>
  v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v.toFixed(digits)}%`
export const formatSigned = (v: number | null | undefined, digits = 2, suffix = ''): string =>
  v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(digits)}${suffix}`
export const formatNum = (v: number | null | undefined, digits = 2): string =>
  v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(digits)
export const formatClock = (d: Date): string =>
  [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')
