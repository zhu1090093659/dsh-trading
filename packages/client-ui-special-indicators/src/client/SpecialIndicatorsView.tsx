/**
 * 特殊指标主视图：四组指标（恐慌指数 / 基差 / 恒科卖空 / 板块融资），按需加载 + SWR 持久化。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { cx as join } from '../../../dsh-i18n/src/ui/formatters.ts'
import p from '../../../dsh-i18n/src/ui/primitives.module.css'
import {
  fetchBasisHistory, fetchBasisSnapshot, fetchHkShortChart, fetchHkShortSnapshot,
  fetchSectorDetail, fetchSectorsRanking, fetchSectorsSnapshot,
  fetchSentimentHistory, fetchSentimentSnapshot, fetchStatus,
  type BridgePayload, type BridgeStatus,
} from './api.ts'
import { IconArrowDown, IconArrowUp } from './icons.tsx'
import { LineChart, type LineChartSeries } from './LineChart.tsx'
import { nextSortKeys, sanitizeSortKeys, sortRows, type SortKey } from './table-sort.ts'
import type { SpecialIndicatorsLocaleKey } from './contract.ts'
import {
  formatClock, formatNum, formatPct, formatSigned, sectorsDataStale,
  sentimentDataStale, sentimentZone, toChartSeries,
  type BasisHistory, type BasisSnapshot, type HkShortChart, type HkShortSnapshot,
  type SectorDetail, type SectorRankingRow, type SectorsSnapshot,
  type SentimentHistory, type SentimentShadow, type SentimentSnapshot,
} from './wire.ts'
import css from './SpecialIndicatorsView.module.css'

const cx = (name: string): string => css[name] ?? name
type TFunc = (key: SpecialIndicatorsLocaleKey, params?: Record<string, unknown>) => string
export interface SpecialIndicatorsViewProps { t: TFunc; view: string }

interface Panel<T> { data?: T; error?: string; stale?: boolean | undefined }
interface Dashboard {
  basisSnap?: Panel<BasisSnapshot>; basisHist?: Panel<BasisHistory>
  sentimentSnap?: Panel<SentimentSnapshot>; sentimentHist?: Panel<SentimentHistory>
  hkSnap?: Panel<HkShortSnapshot>; hkChart?: Panel<HkShortChart>
  sectorsSnap?: Panel<SectorsSnapshot>; sectorsRanking?: Panel<SectorRankingRow[]>
}

const SENTIMENT_DAYS = 250
const BASIS_DAYS = 250
const SECTOR_WINDOW = 20
const SECTOR_DETAIL_DAYS = 300
const SUBTAB_IDS = ['sentiment', 'basis', 'hkshort', 'sectors'] as const
type SubTabId = (typeof SUBTAB_IDS)[number]
const SUBTAB_KEY = 'dshtrading.special-indicators.tab.v1'
const DASH_KEY = 'dshtrading.special-indicators.dash.v1'
const SORT_KEY = 'dshtrading.special-indicators.sort.v1'
const SECTOR_COLUMNS = ['chg_pct', 'latest_margin', 'daily_change', 'total_5d_flow', 'index_5d_pct'] as const
const HK_COLUMNS = ['weight', 'latest_pct', 'vs_5d_pct'] as const
type SortZone = 'sectors' | 'hkshort'
type SortPrefs = Record<SortZone, SortKey[]>

const DASH_TAB_KEYS: Record<SubTabId, (keyof Dashboard)[]> = {
  sentiment: ['sentimentSnap', 'sentimentHist'],
  basis: ['basisSnap', 'basisHist'],
  hkshort: ['hkSnap', 'hkChart'],
  sectors: ['sectorsSnap', 'sectorsRanking'],
}

const SUBTAB_LABELS: Record<SubTabId, SpecialIndicatorsLocaleKey> = {
  sentiment: 'si.sentiment.title',
  basis: 'si.basis.title',
  hkshort: 'si.hkshort.title',
  sectors: 'si.sectors.title',
}

function readStorage<T>(kind: 'localStorage' | 'sessionStorage', key: string, parse: (raw: unknown) => T, fallback: T): T {
  try {
    const raw = window[kind].getItem(key)
    return raw === null ? fallback : parse(JSON.parse(raw))
  } catch { return fallback }
}
function writeStorage(kind: 'localStorage' | 'sessionStorage', key: string, value: unknown): void {
  try { window[kind].setItem(key, JSON.stringify(value)) } catch {}
}

const readSubTab = (): SubTabId =>
  readStorage('localStorage', SUBTAB_KEY, (v) => ((SUBTAB_IDS as readonly string[]).includes(v as string) ? (v as SubTabId) : 'sentiment'), 'sentiment')

const readStoredDash = (): { dash: Dashboard; at: Date | null } =>
  readStorage('sessionStorage', DASH_KEY, (raw) => {
    const parsed = raw as { v?: number; at?: unknown; dash?: unknown }
    if (parsed?.v !== 1 || !parsed.dash || typeof parsed.dash !== 'object') return { dash: {}, at: null }
    const dash = parsed.dash as Dashboard
    if (!Object.values(dash).every((item) => typeof item === 'object' && item !== null)) return { dash: {}, at: null }
    return { dash, at: typeof parsed.at === 'string' ? new Date(parsed.at) : null }
  }, { dash: {}, at: null })

const readSortPrefs = (): SortPrefs =>
  readStorage('localStorage', SORT_KEY, (raw) => {
    const parsed = raw as { v?: unknown; sectors?: unknown; hkshort?: unknown }
    if (parsed?.v !== 1) return { sectors: [], hkshort: [] }
    return { sectors: sanitizeSortKeys(parsed.sectors, SECTOR_COLUMNS), hkshort: sanitizeSortKeys(parsed.hkshort, HK_COLUMNS) }
  }, { sectors: [], hkshort: [] })

const trendClass = (v: number | null | undefined): string =>
  v === null || v === undefined || !Number.isFinite(v) || v === 0 ? cx('numFlat') : v > 0 ? cx('numUp') : cx('numDown')
const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const panelOf = <T,>(r: PromiseSettledResult<BridgePayload<T>>): Panel<T> =>
  r.status === 'fulfilled' ? { data: r.value.data, stale: r.value.stale || undefined } : { error: errMessage(r.reason) }

const TAB_FETCHERS: Record<SubTabId, () => Promise<Partial<Dashboard>>> = {
  sentiment: async () => { const [s, h] = await Promise.allSettled([fetchSentimentSnapshot(), fetchSentimentHistory(SENTIMENT_DAYS)]); return { sentimentSnap: panelOf(s), sentimentHist: panelOf(h) } },
  basis: async () => { const [s, h] = await Promise.allSettled([fetchBasisSnapshot(), fetchBasisHistory(BASIS_DAYS)]); return { basisSnap: panelOf(s), basisHist: panelOf(h) } },
  hkshort: async () => { const [s, c] = await Promise.allSettled([fetchHkShortSnapshot(), fetchHkShortChart()]); return { hkSnap: panelOf(s), hkChart: panelOf(c) } },
  sectors: async () => { const [s, r] = await Promise.allSettled([fetchSectorsSnapshot(), fetchSectorsRanking(SECTOR_WINDOW)]); return { sectorsSnap: panelOf(s), sectorsRanking: panelOf(r) } },
}

export function SpecialIndicatorsView({ t }: SpecialIndicatorsViewProps) {
  const [restored] = useState(readStoredDash)
  const [tab, setTab] = useState<SubTabId>(readSubTab)
  const [status, setStatus] = useState<Panel<BridgeStatus>>({})
  const [dash, setDash] = useState<Dashboard>(restored.dash)
  const dashRef = useRef<Dashboard>(restored.dash)
  const [pending, setPending] = useState(0)
  const [updatedAt, setUpdatedAt] = useState<Date | null>(restored.at)
  const [sortPrefs, setSortPrefs] = useState<SortPrefs>(readSortPrefs)
  const loadedRef = useRef<Set<SubTabId>>(new Set(SUBTAB_IDS.filter((id) => DASH_TAB_KEYS[id].some((k) => restored.dash[k] !== undefined))))
  const inflightRef = useRef<Map<SubTabId, Promise<void>>>(new Map())
  const statusInflightRef = useRef<Promise<Panel<BridgeStatus>> | null>(null)
  const revalidatedRef = useRef(false)

  const toggleSort = useCallback((zone: SortZone, key: string, additive: boolean) => {
    setSortPrefs((prev) => {
      const next: SortPrefs = { ...prev, [zone]: nextSortKeys(prev[zone], key, additive) }
      writeStorage('localStorage', SORT_KEY, { v: 1, ...next })
      return next
    })
  }, [])

  const applyDash = useCallback((slice: Partial<Dashboard>) => {
    const next: Dashboard = { ...dashRef.current }
    for (const key of Object.keys(slice) as (keyof Dashboard)[]) {
      const incoming = slice[key]
      if (incoming !== undefined && (incoming.data !== undefined || next[key]?.data === undefined)) {
        ;(next as Record<string, Panel<unknown>>)[key] = incoming
      }
    }
    dashRef.current = next
    setDash(next)
    const at = new Date()
    setUpdatedAt(at)
    writeStorage('sessionStorage', DASH_KEY, { v: 1, at: at.toISOString(), dash: next })
  }, [])

  const loadStatus = useCallback((): Promise<Panel<BridgeStatus>> => {
    if (statusInflightRef.current) return statusInflightRef.current
    const run = fetchStatus()
      .then((data): Panel<BridgeStatus> => { const next = { data }; setStatus(next); return next })
      .catch((error: unknown): Panel<BridgeStatus> => { const next = { error: errMessage(error) }; setStatus(next); return next })
      .finally(() => { statusInflightRef.current = null })
    statusInflightRef.current = run
    return run
  }, [])

  const ensureTab = useCallback((id: SubTabId, force = false): Promise<void> => {
    const existing = inflightRef.current.get(id)
    if (existing) return existing
    if (!force && loadedRef.current.has(id)) return Promise.resolve()
    loadedRef.current.add(id)
    setPending((n) => n + 1)
    const run = TAB_FETCHERS[id]()
      .then(applyDash)
      .finally(() => { inflightRef.current.delete(id); setPending((n) => n - 1) })
    inflightRef.current.set(id, run)
    return run
  }, [applyDash])

  useEffect(() => { void loadStatus() }, [loadStatus])
  const configured = status.data?.configured === true
  useEffect(() => { if (configured) void ensureTab(tab) }, [configured, tab, ensureTab])
  useEffect(() => {
    if (!configured || revalidatedRef.current) return
    revalidatedRef.current = true
    for (const id of loadedRef.current) void ensureTab(id, true)
  }, [configured, ensureTab])

  const refresh = useCallback(() => {
    void loadStatus().then((st) => { if (st.data?.configured) for (const id of loadedRef.current) void ensureTab(id, true) })
  }, [loadStatus, ensureTab])

  const loading = pending > 0
  const toolbar = (
    <div className={join(p.toolbar, cx('toolbar'))}>
      {updatedAt && <span>{t('si.updatedAt', { time: formatClock(updatedAt) })}</span>}
      <button type="button" className={join(p.btn, p.btnSm)} onClick={refresh} disabled={loading}>
        {loading ? t('si.refreshing') : t('si.refresh')}
      </button>
    </div>
  )

  if ((status.data && !status.data.configured) || status.error !== undefined) {
    return (
      <div className={join(p.panel, cx('root'))}>
        {toolbar}
        <div className={p.emptyState}>
          <div className={cx('placeholderTitle')}>{status.error !== undefined ? t('si.error.load', { message: status.error }) : t('si.unconfigured.title')}</div>
          {status.error === undefined && <div className={cx('placeholderHint')}>{t('si.unconfigured.hint')}</div>}
        </div>
      </div>
    )
  }

  return (
    <div className={join(p.panel, cx('root'))}>
      <div className={cx('subtabs')} role="tablist" aria-label="special-indicators">
        {SUBTAB_IDS.map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={id === tab}
            className={id === tab ? cx('subtabActive') : cx('subtab')}
            onClick={() => { setTab(id); writeStorage('localStorage', SUBTAB_KEY, id) }}
          >
            {t(SUBTAB_LABELS[id])}
          </button>
        ))}
      </div>
      <div className={cx('panel')}>
        {tab === 'sentiment' && <SentimentCard t={t} snap={dash.sentimentSnap} hist={dash.sentimentHist} loading={loading} onRefresh={refresh} />}
        {tab === 'basis' && <BasisCard t={t} snap={dash.basisSnap} hist={dash.basisHist} loading={loading} onRefresh={refresh} />}
        {tab === 'hkshort' && <HkShortCard t={t} snap={dash.hkSnap} chart={dash.hkChart} loading={loading} onRefresh={refresh} sortKeys={sortPrefs.hkshort} onToggleSort={(k, a) => toggleSort('hkshort', k, a)} />}
        {tab === 'sectors' && <SectorsCard t={t} snap={dash.sectorsSnap} ranking={dash.sectorsRanking} loading={loading} onRefresh={refresh} sortKeys={sortPrefs.sectors} onToggleSort={(k, a) => toggleSort('sectors', k, a)} />}
      </div>
    </div>
  )
}

function CardShell({ title, subtitle, date, stale, error, loading, refreshing, onRefresh, children, t }: {
  t: TFunc; title: string; subtitle: string; date?: string | undefined; stale?: boolean | undefined
  error?: string | undefined; loading: boolean; refreshing?: boolean | undefined; onRefresh: () => void; children?: React.ReactNode
}) {
  return (
    <section className={join(p.surfaceCard, cx('card'), refreshing && cx('cardRefreshing'))}>
      <header className={cx('cardHeader')}>
        <div>
          <div className={cx('cardTitle')}>{title}</div>
          <div className={cx('cardSubtitle')}>{subtitle}</div>
        </div>
        <div className={cx('cardHeaderRight')}>
          {stale === true && <span className={join(p.badge, p.badgeWarn)}>{t('si.stale')}</span>}
          {date && <span className={cx('cardDate')}>{date}</span>}
          <button type="button" className={join(p.btn, p.btnSm)} onClick={onRefresh} disabled={loading}>
            {loading ? t('si.refreshing') : t('si.refresh')}
          </button>
        </div>
      </header>
      {error !== undefined
        ? <div className={cx('errorLine')}>{t('si.error.load', { message: error })}</div>
        : children ?? (loading ? <div className={cx('loadingLine')}>{t('si.loading')}</div> : null)}
    </section>
  )
}

function ariaSortOf(keys: readonly SortKey[], column: string): 'ascending' | 'descending' | 'none' | undefined {
  const primary = keys[0]
  if (!primary) return 'none'
  if (primary.key !== column) return keys.some((k) => k.key === column) ? undefined : 'none'
  return primary.dir === 'desc' ? 'descending' : 'ascending'
}

function SortableTh({ t, label, column, keys, onToggle }: {
  t: TFunc; label: string; column: string; keys: readonly SortKey[]; onToggle: (key: string, additive: boolean) => void
}) {
  const index = keys.findIndex((k) => k.key === column)
  const dir = index >= 0 ? keys[index]?.dir : undefined
  const state = t(dir === 'desc' ? 'si.sort.desc' : dir === 'asc' ? 'si.sort.asc' : 'si.sort.none', { column: label })
    + (index >= 0 && keys.length > 1 ? ' ' + t('si.sort.rank', { rank: index + 1 }) : '')
  return (
    <th className={cx('numCell')} aria-sort={ariaSortOf(keys, column)}>
      <button
        type="button"
        className={join(cx('thSort'), index >= 0 && cx('thSortActive'))}
        data-sort-key={column}
        data-sort-dir={dir ?? 'none'}
        aria-label={state}
        title={state + t('si.sort.shiftHint')}
        onClick={(e) => onToggle(column, e.shiftKey)}
      >
        <span>{label}</span>
        {dir === 'desc' && <IconArrowDown />}
        {dir === 'asc' && <IconArrowUp />}
        {index >= 0 && keys.length > 1 && <span className={cx('thSortRank')} data-sort-rank={index + 1}>{index + 1}</span>}
      </button>
    </th>
  )
}

function SentimentCard({ t, snap, hist, loading, onRefresh }: {
  t: TFunc; snap?: Panel<SentimentSnapshot> | undefined; hist?: Panel<SentimentHistory> | undefined; loading: boolean; onRefresh: () => void
}) {
  const s = snap?.data
  const zone = s ? sentimentZone(s.score) : undefined
  const knownLabel = Boolean(s && ['extreme_fear', 'fear', 'neutral', 'greed', 'extreme_greed'].includes(s.label))
  const badgeTone = zone === 'extreme_fear' || zone === 'fear' ? p.badgeDown : zone === 'greed' || zone === 'extreme_greed' ? p.badgeUp : undefined
  const series = useMemo<LineChartSeries[]>(() => (hist?.data ? [
    { id: 'score', points: toChartSeries(hist.data.series, (r) => r.score), color: '#5b8def', area: true, title: t('si.sentiment.scoreLine') },
    { id: 'overlay', points: toChartSeries(hist.data.overlay, (r) => r.close), color: '#8e95a3', scale: 'left', title: t('si.sentiment.indexOverlay') },
  ] : []), [hist?.data, t])

  return (
    <CardShell
      t={t}
      title={t('si.sentiment.title')}
      subtitle={t('si.sentiment.subtitle') + (typeof s?.methodology_version === 'number' ? t('si.sentiment.methodology', { methodology: s.methodology_version }) : '')}
      date={s?.date}
      stale={sentimentDataStale(s)}
      error={snap?.error ?? hist?.error}
      loading={loading}
      refreshing={loading && s !== undefined}
      onRefresh={onRefresh}
    >
      {!s ? <div className={cx('loadingLine')}>{t('si.loading')}</div> : (
        <>
          <div className={cx('statRow')}>
            <span className={cx('bigNumber')}>{formatNum(s.score, 1)}</span>
            <span className={join(p.badge, badgeTone)}>{knownLabel ? t(('si.sentiment.label.' + s.label) as SpecialIndicatorsLocaleKey) : s.label_text}</span>
            <span className={cx('statItem')}>{t('si.sentiment.avg5d')} {formatNum(s.average_5d, 1)}</span>
            <span className={join(cx('statItem'), trendClass(s.vs_5d))}>{t('si.sentiment.vs5d')} {formatSigned(s.vs_5d, 1)}</span>
          </div>
          <div className={cx('components')}>
            <div className={cx('componentsTitle')}>{t('si.sentiment.components', { valid: s.coverage.valid, total: s.coverage.total })}</div>
            {s.components.map((c) => (
              <div key={c.key} className={cx('componentRow')}>
                <span className={cx('componentName')}>{c.name}</span>
                <span className={cx('componentBarTrack')}><span className={cx('componentBarFill')} style={{ width: `${Math.max(0, Math.min(100, c.score ?? 0))}%` }} /></span>
                <span className={cx('componentScore')}>{formatNum(c.score, 0)}</span>
              </div>
            ))}
          </div>
          <SentimentReadings t={t} shadow={s.shadow} />
          {series.some((x) => x.points.length > 0) && <LineChart series={series} />}
        </>
      )}
    </CardShell>
  )
}

function SentimentReadings({ t, shadow }: { t: TFunc; shadow?: SentimentShadow | undefined }) {
  const rows: Array<{ key: string; label: string; items: string[] }> = []
  if (shadow?.qvix) {
    const q = shadow.qvix
    const parts = [formatNum(q.level, 2), ...(q.band_label ? [q.band_label] : []), `${t('si.readings.percentile')} ${q.percentile == null ? '—' : formatNum(q.percentile, 0)}`]
    rows.push({ key: 'qvix', label: t('si.readings.qvix'), items: [parts.join(' · ')] })
  }
  if (shadow?.cffex_position?.readings.length) {
    rows.push({
      key: 'cffex',
      label: t('si.readings.cffex'),
      items: shadow.cffex_position.readings.map((r) => (r.net_oi_pct == null ? `${r.variety} —` : `${r.variety} ${formatSigned(r.net_oi_pct, 2)}%`)),
    })
  }
  if (shadow?.etf_flow) {
    const groups: ReadonlyArray<readonly [string, SpecialIndicatorsLocaleKey]> = [
      ['broad', 'si.readings.group.broad'], ['sector', 'si.readings.group.sector'],
      ['cross_border', 'si.readings.group.crossBorder'], ['other', 'si.readings.group.other'],
    ]
    const items = groups
      .filter(([k]) => shadow.etf_flow!.groups[k] !== undefined)
      .map(([k, lk]) => {
        const chg = shadow.etf_flow!.groups[k]?.change_yi
        return `${t(lk)} ${chg == null ? '—' : formatSigned(chg, 1) + t('si.readings.unitYi')}`
      })
    if (items.length) rows.push({ key: 'etf', label: t('si.readings.etf'), items })
  }
  if (!rows.length) return null
  return (
    <div className={cx('readings')}>
      <div className={cx('componentsTitle')}>{t('si.sentiment.readings')}</div>
      {rows.map((r) => (
        <div key={r.key} className={cx('readingRow')}>
          <span className={cx('readingName')}>{r.label}</span>
          <span className={cx('readingValue')}>{r.items.map((item) => <span key={item} className={cx('readingItem')}>{item}</span>)}</span>
        </div>
      ))}
    </div>
  )
}

function BasisCard({ t, snap, hist, loading, onRefresh }: {
  t: TFunc; snap?: Panel<BasisSnapshot> | undefined; hist?: Panel<BasisHistory> | undefined; loading: boolean; onRefresh: () => void
}) {
  const s = snap?.data
  const series = useMemo<LineChartSeries[]>(() => (hist?.data ? [
    { id: 'IF', points: toChartSeries(hist.data.basis.IF ?? [], (r) => r.pct), color: '#5b8def', title: 'IF' },
    { id: 'IM', points: toChartSeries(hist.data.basis.IM ?? [], (r) => r.pct), color: '#d4a017', title: 'IM' },
  ] : []), [hist?.data])
  return (
    <CardShell t={t} title={t('si.basis.title')} subtitle={t('si.basis.subtitle')} date={hist?.data?.data_date} error={snap?.error ?? hist?.error} loading={loading} refreshing={loading && s !== undefined} onRefresh={onRefresh}>
      {!s ? <div className={cx('loadingLine')}>{t('si.loading')}</div> : (
        <>
          <div className={cx('basisGrid')}>
            {s.products.map((prod) => {
              const stat = s.stats[prod.key]
              return (
                <div key={prod.key} className={cx('basisProduct')}>
                  <div className={cx('basisProductName')}>{prod.key} {prod.name}</div>
                  <div className={cx('statRow')}><span className={cx('statItem')}>{t('si.basis.last')} <b>{formatNum(stat?.last, 1)}</b></span><span className={cx('statItem')}>{t('si.basis.pct')} <b>{formatPct(stat?.pct)}</b></span></div>
                  <div className={cx('statRow')}><span className={cx('statItem')}>{t('si.basis.mean')} {formatNum(stat?.mean, 1)}</span><span className={cx('statItem')}>{t('si.basis.range')} {formatNum(stat?.min, 1)} ~ {formatNum(stat?.max, 1)}</span></div>
                  <div className={cx('statRow')}><span className={cx('statItem')}>{t('si.basis.spot')} {formatNum(prod.last_spot, 1)}</span><span className={cx('statItem')}>{t('si.basis.fut')} {formatNum(prod.last_fut, 1)}</span></div>
                </div>
              )
            })}
          </div>
          <div className={cx('chartCaption')}>{t('si.basis.historyPct', { days: BASIS_DAYS })}</div>
          {series.some((x) => x.points.length > 0) && <LineChart series={series} />}
        </>
      )}
    </CardShell>
  )
}

function HkShortCard({ t, snap, chart, loading, onRefresh, sortKeys, onToggleSort }: {
  t: TFunc; snap?: Panel<HkShortSnapshot> | undefined; chart?: Panel<HkShortChart> | undefined
  loading: boolean; onRefresh: () => void; sortKeys: readonly SortKey[]; onToggleSort: (key: string, additive: boolean) => void
}) {
  const s = snap?.data
  const c = chart?.data
  const top10 = useMemo(() => sortRows(c?.top10 ?? [], sortKeys, (row, key) => (key === 'weight' ? row.weight : key === 'latest_pct' ? row.latest_pct : row.vs_5d_pct)), [c?.top10, sortKeys])
  const series = useMemo<LineChartSeries[]>(() => (c ? [
    { id: 'ratio', points: toChartSeries(c.short_ratio, (r) => r.pct_turnover), color: '#5b8def', area: true, title: t('si.hkshort.ratioLine') },
    { id: 'index', points: toChartSeries(c.index, (r) => r.close), color: '#8e95a3', scale: 'left', title: t('si.hkshort.indexLine') },
  ] : []), [c, t])
  const cols: ReadonlyArray<readonly [string, SpecialIndicatorsLocaleKey]> = [
    ['weight', 'si.hkshort.col.weight'], ['latest_pct', 'si.hkshort.col.latestPct'], ['vs_5d_pct', 'si.hkshort.col.vs5d'],
  ]
  return (
    <CardShell t={t} title={t('si.hkshort.title')} subtitle={t('si.hkshort.subtitle')} date={s?.data_date} stale={c?.stale === true} error={snap?.error ?? chart?.error} loading={loading} refreshing={loading && s !== undefined} onRefresh={onRefresh}>
      {!s ? <div className={cx('loadingLine')}>{t('si.loading')}</div> : (
        <>
          <div className={cx('statRow')}>
            <span className={cx('bigNumber')}>{formatPct(s.five_day.current_pct)}</span>
            <span className={cx('statItem')}>{t('si.hkshort.avg5d')} {formatPct(s.five_day.average_pct)}</span>
            <span className={join(cx('statItem'), trendClass(s.five_day.pct_difference))}>{t('si.hkshort.diff')} {formatSigned(s.five_day.pct_difference, 2)}</span>
          </div>
          <div className={cx('statRow')}>
            <span className={join(cx('statItem'), trendClass(s.five_day.value_difference))}>{t('si.hkshort.value5d')} {formatSigned(s.five_day.value_difference, 1)}</span>
            <span className={join(cx('statItem'), trendClass(s.five_day.index_5d_pct))}>{t('si.hkshort.index5d')} {formatSigned(s.five_day.index_5d_pct, 2, '%')}</span>
          </div>
          {series.some((x) => x.points.length > 0) && <LineChart series={series} />}
          {c && c.top10.length > 0 && (
            <table className={join(p.table, cx('table'))}>
              <caption className={cx('tableCaption')}>{t('si.hkshort.top10', { count: c.top10.length })}</caption>
              <thead><tr><th>{t('si.hkshort.col.name')}</th>{cols.map(([col, lk]) => <SortableTh key={col} t={t} label={t(lk)} column={col} keys={sortKeys} onToggle={onToggleSort} />)}</tr></thead>
              <tbody>
                {top10.map((row) => (
                  <tr key={row.code}>
                    <td>{row.name}</td>
                    <td className={cx('numCell')}>{formatNum(row.weight, 1)}</td>
                    <td className={cx('numCell')}>{formatPct(row.latest_pct)}</td>
                    <td className={join(cx('numCell'), trendClass(row.vs_5d_pct))}>{formatSigned(row.vs_5d_pct, 2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </CardShell>
  )
}

function SectorsCard({ t, snap, ranking, loading, onRefresh, sortKeys, onToggleSort }: {
  t: TFunc; snap?: Panel<SectorsSnapshot> | undefined; ranking?: Panel<SectorRankingRow[]> | undefined
  loading: boolean; onRefresh: () => void; sortKeys: readonly SortKey[]; onToggleSort: (key: string, additive: boolean) => void
}) {
  const s = snap?.data
  const rows = ranking?.data
  const viewRows = useMemo(() => sortRows(rows ?? [], sortKeys, (row, key) =>
    key === 'chg_pct' ? row.chg_pct : key === 'latest_margin' ? row.latest_margin : key === 'daily_change' ? row.daily_change : key === 'total_5d_flow' ? row.total_5d_flow : row.index_5d_pct),
  [rows, sortKeys])
  const [selected, setSelected] = useState<string | null>(null)
  const [detail, setDetail] = useState<Panel<SectorDetail>>({})
  const [detailLoading, setDetailLoading] = useState(false)
  const requestRef = useRef(0)
  const activeCode = selected ?? rows?.[0]?.code ?? null

  useEffect(() => {
    if (!activeCode) return
    const seq = ++requestRef.current
    setDetailLoading(true)
    fetchSectorDetail(activeCode, SECTOR_DETAIL_DAYS)
      .then((data) => { if (requestRef.current === seq) setDetail({ data }) })
      .catch((error: unknown) => { if (requestRef.current === seq) setDetail({ error: errMessage(error) }) })
      .finally(() => { if (requestRef.current === seq) setDetailLoading(false) })
  }, [activeCode])

  const d = detail.data
  const series = useMemo<LineChartSeries[]>(() => [
    { id: 'margin', points: toChartSeries(d?.margin ?? [], (r) => (r.rzye === null ? null : r.rzye / 1e8)), color: '#5b8def', area: true, title: t('si.sectors.marginLine') },
    { id: 'index', points: toChartSeries(d?.index ?? [], (r) => r.close), color: '#d4a017', scale: 'left', title: t('si.sectors.indexLine') },
  ], [d, t])
  const lastDate = d?.margin[d.margin.length - 1]?.date
  const cols: ReadonlyArray<readonly [string, SpecialIndicatorsLocaleKey]> = [
    ['chg_pct', 'si.sectors.col.chgPct'], ['latest_margin', 'si.sectors.col.margin'],
    ['daily_change', 'si.sectors.col.daily'], ['total_5d_flow', 'si.sectors.col.flow5d'], ['index_5d_pct', 'si.sectors.col.index5d'],
  ]

  return (
    <CardShell t={t} title={t('si.sectors.title')} subtitle={t('si.sectors.subtitle', { window: SECTOR_WINDOW })} date={s?.data_date} stale={sectorsDataStale(s)} error={snap?.error ?? ranking?.error} loading={loading} onRefresh={onRefresh} refreshing={loading && s !== undefined && rows !== undefined}>
      {!s || !rows ? <div className={cx('loadingLine')}>{t('si.loading')}</div> : (
        <>
          <div className={cx('statRow')}>
            <span className={cx('statItem')}>{t('si.sectors.coverage', { ready: s.n_ready, total: s.n_total })}</span>
            {s.five_day && <span className={join(cx('statItem'), trendClass(s.five_day.total_flow))}>{t('si.sectors.flow5d', { value: formatSigned(s.five_day.total_flow, 1) })}</span>}
          </div>
          <div className={cx('sectorLayout')}>
            <div className={cx('sectorTable')}>
              <table className={join(p.table, cx('table'))}>
                <thead><tr><th>{t('si.sectors.col.name')}</th>{cols.map(([col, lk]) => <SortableTh key={col} t={t} label={t(lk)} column={col} keys={sortKeys} onToggle={onToggleSort} />)}</tr></thead>
                <tbody>
                  {viewRows.map((row) => (
                    <tr key={row.code} className={join(cx('rowClickable'), row.code === activeCode && cx('rowSelected'))} aria-selected={row.code === activeCode} onClick={() => setSelected(row.code)}>
                      <td>{row.name}</td>
                      <td className={join(cx('numCell'), trendClass(row.chg_pct))}>{formatSigned(row.chg_pct, 2, '%')}</td>
                      <td className={cx('numCell')}>{formatNum(row.latest_margin, 1)}</td>
                      <td className={join(cx('numCell'), trendClass(row.daily_change))}>{formatSigned(row.daily_change, 2)}</td>
                      <td className={join(cx('numCell'), trendClass(row.total_5d_flow))}>{formatSigned(row.total_5d_flow, 2)}</td>
                      <td className={join(cx('numCell'), trendClass(row.index_5d_pct))}>{formatSigned(row.index_5d_pct, 2, '%')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className={cx('sectorChart')}>
              {detail.error !== undefined ? <div className={cx('errorLine')}>{detail.error}</div> : (
                <>
                  <div className={cx('sectorChartHead')}>
                    <span className={cx('sectorChartName')}>{d?.name ?? rows.find((r) => r.code === activeCode)?.name ?? ''}</span>
                    <span className={cx('cardDate')}>
                      {d?.stale === true && <span className={join(p.badge, p.badgeWarn)}>{t('si.stale')}</span>}
                      {' ' + t('si.sectors.asOf', { date: lastDate ?? '—' })}
                    </span>
                  </div>
                  {detailLoading && !d && <div className={cx('loadingLine')}>{t('si.loading')}</div>}
                  {series.some((x) => x.points.length > 0) && <LineChart series={series} />}
                </>
              )}
            </div>
          </div>
        </>
      )}
    </CardShell>
  )
}
