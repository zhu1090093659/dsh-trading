/**
 * Read-only Polymarket FOMC prediction market panel + CPI/PPI event-comparison timeline.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  fetchMacroCalendar, fetchPredictionFomc, fetchPredictionHistory,
  type ClientMacroCalendarEntry, type ClientPredictionHistory, type ClientPredictionHistoryRequest,
  type ClientPredictionHistoryResult, type ClientPredictionResult,
} from './api.ts'
import type { MarketLocaleKey } from './contract.ts'
import {
  HISTORY_FIDELITY_MINUTES, MAX_SAMPLES, VISIBLE_MEETINGS, appendSample, candidateEventsOf,
  eventComparisonOf, formatDeltaPp, formatProbability, historyWindowOf, inflationEventsOf,
  meetingViewOf, mergeSamples, samplesFromHistory, visibleMeetingsOf,
  type EventComparison, type InflationEvent, type MeetingView, type ProbabilitySample,
} from './prediction-view.ts'
import css from './polymarket-panel.module.css'

const POLL_MS = 60_000
const CALENDAR_LIMIT = 400
const EVENT_ROWS = 6

type FeedState = 'loading' | 'ready' | 'error'
type HistoryEntry = { readonly status: 'ok'; readonly history: ClientPredictionHistory } | { readonly status: 'error'; readonly code: string }
type EventRowState = 'pending' | 'comparable' | 'insufficient' | 'uncovered' | 'history-error'
interface EventRow { readonly state: EventRowState; readonly comparison?: Extract<EventComparison, { readonly state: 'comparable' }>; readonly code?: string }

export interface PolymarketPanelDeps {
  fetchPrediction?: ((signal?: AbortSignal) => Promise<ClientPredictionResult>) | undefined
  fetchCalendar?: ((limit: number, signal?: AbortSignal) => Promise<ClientMacroCalendarEntry[] | null>) | undefined
  fetchHistory?: ((request: ClientPredictionHistoryRequest, signal?: AbortSignal) => Promise<ClientPredictionHistoryResult>) | undefined
  now?: (() => number) | undefined
}
export type PolymarketPanelTranslate = (key: MarketLocaleKey) => string
export interface PolymarketPanelProps { t: PolymarketPanelTranslate; onClose(): void; deps?: PolymarketPanelDeps | undefined }

const directionKeyOf = (bps: number | undefined): MarketLocaleKey =>
  bps === undefined ? 'prediction.dir.unknown' : bps < 0 ? 'prediction.dir.cut' : bps > 0 ? 'prediction.dir.hike' : 'prediction.dir.hold'

const pad2 = (v: number): string => String(v).padStart(2, '0')
const shortTime = (ms: number): string => { const d = new Date(ms); return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}` }

export function PolymarketPanel({ t, onClose, deps }: PolymarketPanelProps) {
  const fetchPrediction = deps?.fetchPrediction ?? fetchPredictionFomc
  const fetchCalendar = deps?.fetchCalendar ?? fetchMacroCalendar
  const fetchHistory = deps?.fetchHistory ?? fetchPredictionHistory
  const now = deps?.now ?? Date.now

  const [meetings, setMeetings] = useState<readonly MeetingView[]>([])
  const [predictionState, setPredictionState] = useState<FeedState>('loading')
  const [predictionCode, setPredictionCode] = useState('')
  const [fetchedAt, setFetchedAt] = useState('')
  const [events, setEvents] = useState<readonly InflationEvent[]>([])
  const [calendarState, setCalendarState] = useState<FeedState>('loading')
  const [samples, setSamples] = useState<readonly ProbabilitySample[]>([])
  const samplesRef = useRef<readonly ProbabilitySample[]>([])
  const historyRef = useRef<Readonly<Record<number, HistoryEntry>>>({})
  const historyInflightRef = useRef<Set<number>>(new Set())
  const [history, setHistory] = useState<Readonly<Record<number, HistoryEntry>>>({})

  useEffect(() => {
    let cancelled = false
    const load = async (): Promise<void> => {
      const [prediction, calendar] = await Promise.all([
        fetchPrediction().catch((): ClientPredictionResult => ({ status: 'error', code: 'TRADING_UNEXPECTED', message: 'fetcher threw' })),
        fetchCalendar(CALENDAR_LIMIT).catch(() => null),
      ])
      if (cancelled) return
      if (prediction.status === 'error') { setPredictionState('error'); setPredictionCode(prediction.code) }
      else {
        setMeetings(prediction.meetings.map(meetingViewOf))
        setFetchedAt(prediction.fetchedAt)
        setPredictionState('ready')
        for (const m of visibleMeetingsOf(prediction.meetings)) {
          const values: Record<string, number> = {}
          for (const b of meetingViewOf(m).buckets) values[`${m.id}:${b.key}`] = b.midProbability
          samplesRef.current = appendSample(samplesRef.current, { at: now(), values })
        }
        setSamples(samplesRef.current)
      }
      if (calendar === null) setCalendarState('error')
      else { setEvents(inflationEventsOf(calendar)); setCalendarState('ready') }
    }
    void load()
    const timer = setInterval(() => { void load() }, POLL_MS)
    return () => { cancelled = true; clearInterval(timer) }
  }, [fetchPrediction, fetchCalendar, now])

  const shown = meetings.filter(m => !m.closed).slice(0, VISIBLE_MEETINGS)
  const next = shown[0]
  const keys = next === undefined ? [] : next.buckets.map(b => `${next.id}:${b.key}`)
  const candidates = useMemo(() => candidateEventsOf(events, now()).slice(0, EVENT_ROWS), [events, now])
  const observerId = next?.id

  useEffect(() => {
    if (observerId === undefined) return
    for (const event of candidates) {
      if (historyRef.current[event.at] !== undefined || historyInflightRef.current.has(event.at)) continue
      historyInflightRef.current.add(event.at)
      const win = historyWindowOf(event.at, now())
      const record = (entry: HistoryEntry): void => { historyRef.current = { ...historyRef.current, [event.at]: entry }; setHistory(historyRef.current) }
      void fetchHistory({ meetingId: observerId, fromMs: win.fromMs, toMs: win.toMs, fidelityMinutes: HISTORY_FIDELITY_MINUTES })
        .then(r => record(r.status === 'ok' ? { status: 'ok', history: r.history } : { status: 'error', code: r.code }))
        .catch(() => record({ status: 'error', code: 'TRADING_UNEXPECTED' }))
        .finally(() => historyInflightRef.current.delete(event.at))
    }
  }, [candidates, observerId, fetchHistory, now])

  const rowOf = (event: InflationEvent): EventRow => {
    if (next === undefined) return { state: 'insufficient' }
    const entry = history[event.at]
    if (entry === undefined) return { state: 'pending' }
    if (entry.status === 'error') return { state: 'history-error', code: entry.code }
    const hSamples = samplesFromHistory(entry.history)
    const cmp = eventComparisonOf(mergeSamples(hSamples, samples, hSamples.length + MAX_SAMPLES), event.at, keys)
    if (cmp.state === 'comparable') return { state: 'comparable', comparison: cmp }
    return hSamples.length === 0 ? { state: 'uncovered' } : { state: 'insufficient' }
  }

  return (
    <div className={css.panel} data-dshtrading-polymarket-panel="" role="panel" aria-label={t('stage.prediction')}>
      <header className={css.head}>
        <strong className={css.title}>{t('stage.prediction')}</strong>
        <span className={css.spacer} />
        <button type="button" className={css.closeBtn} aria-label={t('flash.close')} title={t('flash.close')} onClick={onClose}>×</button>
      </header>
      <div className={css.body}>
        {predictionState === 'error' && <p className={css.error} data-dshtrading-prediction-error={predictionCode}>{t(predictionCode === 'TRADING_NOT_IMPLEMENTED' ? 'prediction.errorNotInstalled' : 'prediction.error')}</p>}
        {predictionState === 'loading' && <p className={css.empty}>{t('prediction.loading')}</p>}
        {predictionState === 'ready' && next === undefined && <p className={css.empty}>{t('prediction.noMeeting')}</p>}
        {predictionState === 'ready' && shown.map((meeting, idx) => (
          <div className={css.meeting} key={meeting.id} data-dshtrading-prediction-meeting={meeting.id}>
            <div className={css.meetingTitle}>{meeting.title}</div>
            <div className={css.meetingMeta}>
              {meeting.meetingWindow !== undefined && <span>{meeting.meetingWindow}</span>}
              <span>{t('prediction.ends')} {shortTime(Date.parse(meeting.endDate))}</span>
              {idx === 0 && <span>{t('prediction.basisAsk')}</span>}
            </div>
            {meeting.sumHealth === 'off-band' && (
              <p className={css.warn} data-dshtrading-prediction-sum={meeting.probabilitySum.toFixed(3)}>{t('prediction.sumOffBand')} {meeting.probabilitySum.toFixed(3)}</p>
            )}
            {meeting.degraded.length > 0 && (
              <p className={css.warn} data-dshtrading-prediction-degraded={meeting.degraded.join(',')}>{t('prediction.degraded')} {meeting.degraded.join(', ')}</p>
            )}
            <div className={css.buckets}>
              {meeting.buckets.map(b => {
                const delta = formatDeltaPp(b.delta)
                return (
                  <div className={css.bucket} key={b.key} data-dshtrading-bucket={`${meeting.id}:${b.key}`}>
                    <div className={css.bucketTop}>
                      <span className={css.bucketLabel}>{b.label}</span>
                      <span className={css.bucketProb}>{formatProbability(b.probability)}</span>
                      {delta !== undefined && <span className={css.delta} data-sign={!b.delta ? 'flat' : b.delta > 0 ? 'up' : 'down'}>{delta}</span>}
                    </div>
                    <div className={css.bar}><span className={css.barFill} style={{ width: `${Math.max(0, Math.min(1, b.probability)) * 100}%` }} /></div>
                    <div className={css.bucketMeta}>
                      <span className={css.bucketDir}>{t(directionKeyOf(b.changeBps))}</span>
                      {b.marks.includes('thin-depth') && <span className={css.mark} data-mark="thin-depth">{t('prediction.thinDepth')}</span>}
                      {b.marks.includes('wide-spread') && <span className={css.mark} data-mark="wide-spread">{t('prediction.wideSpread')}</span>}
                      {b.closed && <span className={css.mark}>{t('prediction.closed')}</span>}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        ))}

        <div className={css.events}>
          <div className={css.sectionTitle}>{t('prediction.eventsTitle')}</div>
          <p className={css.basis} data-dshtrading-event-basis="">{t('prediction.basisComparison')}</p>
          {calendarState === 'error' && <p className={css.error}>{t('prediction.calendarError')}</p>}
          {calendarState === 'loading' && <p className={css.empty}>{t('macro.loading')}</p>}
          {calendarState === 'ready' && candidates.length === 0 && <p className={css.empty}>{t('prediction.noComparable')}</p>}
          {calendarState === 'ready' && candidates.map(event => {
            const row = rowOf(event)
            return (
              <div className={css.eventRow} key={`${event.at}-${event.title}`} data-dshtrading-event={event.at} data-dshtrading-event-state={row.state === 'pending' ? undefined : row.state}>
                <span className={css.eventTime}>{shortTime(event.at)}</span>
                <span className={css.eventTitle}>{event.title}</span>
                {row.state === 'comparable' && row.comparison !== undefined && (
                  <span className={css.eventDelta} data-dshtrading-event-delta={row.comparison.key}>
                    {formatProbability(row.comparison.movement.before)} → {formatProbability(row.comparison.movement.after)} {formatDeltaPp(row.comparison.movement.delta)}
                  </span>
                )}
                {row.state === 'insufficient' && <span className={css.eventPending} data-dshtrading-event-insufficient="">{t('prediction.eventInsufficient')}</span>}
                {row.state === 'uncovered' && <span className={css.eventPending} data-dshtrading-event-uncovered="">{t('prediction.eventUncovered')}</span>}
                {row.state === 'history-error' && <span className={css.error} data-dshtrading-event-error={row.code ?? ''}>{t('prediction.eventHistoryError')}</span>}
                {row.state === 'pending' && <span className={css.eventPending}>{t('prediction.eventHistoryLoading')}</span>}
              </div>
            )
          })}
        </div>
        {fetchedAt !== '' && <div className={css.fetchedAt}>{t('prediction.fetchedAt')} {shortTime(Date.parse(fetchedAt))}</div>}
      </div>
    </div>
  )
}
