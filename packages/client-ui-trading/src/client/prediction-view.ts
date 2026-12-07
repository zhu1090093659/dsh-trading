/**
 * Pure Polymarket prediction market view math: quality marks, display/comparison probability basis,
 * sum-health checks, session + history sampling timeline, and CPI/PPI event comparisons.
 */
import type { ClientPredictionBucket, ClientPredictionMeeting } from './api.ts'

export const MIN_LIQUIDITY_USD = 100_000
export const MAX_SPREAD = 0.02
export const SUM_MIN = 0.98
export const SUM_MAX = 1.03
export const MAX_SAMPLES = 240
export const HISTORY_WINDOW_MS = 24 * 3600_000
export const HISTORY_FIDELITY_MINUTES = 5
export const HISTORY_MAX_AGE_MS = 30 * 86400_000
export const VISIBLE_MEETINGS = 3

export type QualityMark = 'thin-depth' | 'wide-spread'
export type ProbabilityBasis = 'ask' | 'mid'

export function qualityMarksOf(bucket: Pick<ClientPredictionBucket, 'liquidity' | 'spread'>): readonly QualityMark[] {
  const marks: QualityMark[] = []
  if (bucket.liquidity !== undefined && bucket.liquidity < MIN_LIQUIDITY_USD) marks.push('thin-depth')
  if (bucket.spread !== undefined && bucket.spread > MAX_SPREAD) marks.push('wide-spread')
  return marks
}

export const probabilityBasisOf = (b: Pick<ClientPredictionBucket, 'bestAsk'>): ProbabilityBasis => (b.bestAsk === undefined ? 'mid' : 'ask')
export const displayProbabilityOf = (b: Pick<ClientPredictionBucket, 'bestAsk' | 'probability'>): number => b.bestAsk ?? b.probability
export const sumHealthOf = (sum: number): 'ok' | 'off-band' => (sum < SUM_MIN || sum > SUM_MAX ? 'off-band' : 'ok')
export const formatProbability = (value: number): string => `${(value * 100).toFixed(1)}%`
export function formatDeltaPp(delta: number | undefined): string | undefined {
  if (delta === undefined) return undefined
  const pp = delta * 100
  return `${pp > 0 ? '+' : ''}${pp.toFixed(1)}pp`
}

export interface ProbabilitySample { readonly at: number; readonly values: Readonly<Record<string, number>> }
export interface Movement { readonly before: number; readonly beforeAt: number; readonly after: number; readonly afterAt: number; readonly delta: number }
export interface InflationEvent { readonly at: number; readonly title: string }
export type EventComparison = { readonly state: 'comparable'; readonly key: string; readonly movement: Movement } | { readonly state: 'insufficient' }

export function appendSample(samples: readonly ProbabilitySample[], sample: ProbabilitySample, max: number = MAX_SAMPLES): readonly ProbabilitySample[] {
  const next = [...samples, sample]
  return next.length > max ? next.slice(next.length - max) : next
}

export function movementAround(samples: readonly ProbabilitySample[], at: number, key: string): Movement | undefined {
  let before: { value: number; at: number } | undefined
  let after: { value: number; at: number } | undefined
  for (const sample of samples) {
    const value = sample.values[key]
    if (value === undefined) continue
    if (sample.at <= at) before = { value, at: sample.at }
    else if (after === undefined) after = { value, at: sample.at }
  }
  return before !== undefined && after !== undefined
    ? { before: before.value, beforeAt: before.at, after: after.value, afterAt: after.at, delta: after.value - before.value }
    : undefined
}

export function largestMovementAround(samples: readonly ProbabilitySample[], at: number, keys: readonly string[]): { readonly key: string; readonly movement: Movement } | undefined {
  let best: { key: string; movement: Movement } | undefined
  for (const key of keys) {
    const movement = movementAround(samples, at, key)
    if (movement !== undefined && (best === undefined || Math.abs(movement.delta) > Math.abs(best.movement.delta))) best = { key, movement }
  }
  return best
}

const US_REGION = '美国' // i18n-allow: 上游数据词汇
const INFLATION_TITLE_RE = /CPI|PPI/

export function inflationEventsOf(entries: readonly { readonly publishedAt: string; readonly title: string; readonly region: string }[]): readonly InflationEvent[] {
  const events: InflationEvent[] = []
  for (const e of entries) {
    if (e.region !== US_REGION || !INFLATION_TITLE_RE.test(e.title)) continue
    const at = Date.parse(e.publishedAt)
    if (Number.isFinite(at)) events.push({ at, title: e.title })
  }
  return events.sort((a, b) => a.at - b.at)
}

export const historyWindowOf = (eventAt: number, now: number): { readonly fromMs: number; readonly toMs: number } =>
  ({ fromMs: eventAt - HISTORY_WINDOW_MS, toMs: Math.min(eventAt + HISTORY_WINDOW_MS, now) })

export const candidateEventsOf = (events: readonly InflationEvent[], now: number): readonly InflationEvent[] =>
  events.filter(e => e.at <= now && e.at >= now - HISTORY_MAX_AGE_MS).sort((a, b) => b.at - a.at)

export function samplesFromHistory(history: {
  readonly meetingId: string
  readonly series: readonly { readonly bucketKey: string; readonly points: readonly { readonly t: number; readonly p: number }[] }[]
}): readonly ProbabilitySample[] {
  const byAt = new Map<number, Record<string, number>>()
  for (const series of history.series) {
    const key = `${history.meetingId}:${series.bucketKey}`
    for (const pt of series.points) {
      const at = pt.t * 1000
      const vals = byAt.get(at) ?? {}
      vals[key] = pt.p
      byAt.set(at, vals)
    }
  }
  return [...byAt.entries()].sort((a, b) => a[0] - b[0]).map(([at, values]) => ({ at, values }))
}

export function mergeSamples(a: readonly ProbabilitySample[], b: readonly ProbabilitySample[], max: number = MAX_SAMPLES): readonly ProbabilitySample[] {
  const byAt = new Map<number, ProbabilitySample>()
  for (const s of a) byAt.set(s.at, s)
  for (const s of b) byAt.set(s.at, s)
  const merged = [...byAt.values()].sort((x, y) => x.at - y.at)
  return merged.length > max ? merged.slice(merged.length - max) : merged
}

export function eventComparisonOf(samples: readonly ProbabilitySample[], at: number, keys: readonly string[]): EventComparison {
  const hit = largestMovementAround(samples, at, keys)
  return hit === undefined ? { state: 'insufficient' } : { state: 'comparable', key: hit.key, movement: hit.movement }
}

export interface BucketView {
  readonly key: string; readonly label: string; readonly changeBps: number | undefined
  readonly probability: number; readonly midProbability: number; readonly basis: ProbabilityBasis
  readonly marks: readonly QualityMark[]; readonly delta: number | undefined; readonly closed: boolean
}
export interface MeetingView {
  readonly id: string; readonly title: string; readonly meetingWindow: string | undefined; readonly endDate: string
  readonly closed: boolean; readonly probabilitySum: number; readonly sumHealth: 'ok' | 'off-band'
  readonly degraded: readonly string[]; readonly buckets: readonly BucketView[]
}

export function meetingViewOf(meeting: ClientPredictionMeeting): MeetingView {
  return {
    id: meeting.id, title: meeting.title, meetingWindow: meeting.meetingWindow, endDate: meeting.endDate,
    closed: meeting.closed, probabilitySum: meeting.probabilitySum, sumHealth: sumHealthOf(meeting.probabilitySum),
    degraded: meeting.degraded,
    buckets: meeting.buckets.map(b => ({
      key: b.key, label: b.label, changeBps: b.changeBps, probability: displayProbabilityOf(b),
      midProbability: b.probability, basis: probabilityBasisOf(b), marks: qualityMarksOf(b),
      delta: b.changeSincePrevious, closed: b.closed,
    })),
  }
}

export const nextMeetingOf = (meetings: readonly ClientPredictionMeeting[]): ClientPredictionMeeting | undefined => meetings.find(m => !m.closed)
export const visibleMeetingsOf = (meetings: readonly ClientPredictionMeeting[]): readonly ClientPredictionMeeting[] => meetings.filter(m => !m.closed).slice(0, VISIBLE_MEETINGS)
