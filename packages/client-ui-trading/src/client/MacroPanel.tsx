/**
 * Macro economic calendar (weekly, descending publishedAt) & central bank interest rates panel.
 */
import { useEffect, useState } from 'react'
import { fetchMacroCalendar, fetchMacroRates, type ClientMacroCalendarEntry, type ClientMacroRateEntry } from './api.ts'
import type { MarketLocaleKey } from './contract.ts'
import css from './macro-panel.module.css'

const POLL_MS = 300_000
const CALENDAR_LIMIT = 400
const G3_REGIONS: readonly string[] = ['美国', '日本', '中国'] // i18n-allow: 地区名是上游数据词汇（与条目 region 比对），非 UI 文案

type FeedState = 'loading' | 'ready' | 'error'
export type MacroPanelTranslate = (key: MarketLocaleKey) => string
export interface MacroPanelProps { t: MacroPanelTranslate; onClose(): void }

function affectKind(affect: string | undefined): 'bull' | 'bear' | 'neutral' | undefined {
  if (affect === undefined) return undefined
  if (affect.includes('利多')) return 'bull' // i18n-allow: 上游影响词原文匹配
  if (affect.includes('利空')) return 'bear' // i18n-allow: 上游影响词原文匹配
  return 'neutral'
}

const pad2 = (v: number): string => String(v).padStart(2, '0')
function shortTime(iso: string): string {
  const d = new Date(iso)
  return Number.isFinite(d.getTime()) ? `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}` : iso
}

export function MacroPanel({ t, onClose }: MacroPanelProps) {
  const [tab, setTab] = useState<'calendar' | 'rates'>('calendar')
  const [g3Only, setG3Only] = useState(true)
  const [calendar, setCalendar] = useState<readonly ClientMacroCalendarEntry[] | null>(null)
  const [rates, setRates] = useState<readonly ClientMacroRateEntry[] | null>(null)
  const [calendarState, setCalendarState] = useState<FeedState>('loading')
  const [ratesState, setRatesState] = useState<FeedState>('loading')

  useEffect(() => {
    let cancelled = false
    const load = async (): Promise<void> => {
      const [cal, rt] = await Promise.all([fetchMacroCalendar(CALENDAR_LIMIT), fetchMacroRates()])
      if (cancelled) return
      setCalendar(cal); setRates(rt)
      setCalendarState(cal === null ? 'error' : 'ready')
      setRatesState(rt === null ? 'error' : 'ready')
    }
    void load()
    const timer = setInterval(() => { void load() }, POLL_MS)
    return () => { cancelled = true; clearInterval(timer) }
  }, [])

  const filterRegion = <T extends { region: string }>(items: readonly T[]): readonly T[] =>
    g3Only ? items.filter(i => G3_REGIONS.includes(i.region)) : items
  const calendarRows = calendar === null ? null : [...filterRegion(calendar)].sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
  const rateRows = rates === null ? null : filterRegion(rates)

  return (
    <div className={css.panel} data-dshtrading-macro-panel="" role="panel" aria-label={t('stage.macro')}>
      <header className={css.head}>
        <strong className={css.title}>{t('stage.macro')}</strong>
        <span className={css.spacer} />
        <button type="button" className={css.closeBtn} aria-label={t('flash.close')} title={t('flash.close')} onClick={onClose}>×</button>
      </header>
      <div className={css.body}>
        <div className={css.controls}>
          <div className={css.tabs} role="group" aria-label={t('stage.macro')}>
            <button type="button" className={css.tab} aria-pressed={tab === 'calendar'} onClick={() => setTab('calendar')}>{t('macro.tab.calendar')}</button>
            <button type="button" className={css.tab} aria-pressed={tab === 'rates'} onClick={() => setTab('rates')}>{t('macro.tab.rates')}</button>
          </div>
          <div className={css.regionSeg} role="group" aria-label={t('macro.regionAll')}>
            <button type="button" className={css.seg} aria-pressed={g3Only} onClick={() => setG3Only(true)}>{t('macro.regionG3')}</button>
            <button type="button" className={css.seg} aria-pressed={!g3Only} onClick={() => setG3Only(false)}>{t('macro.regionAll')}</button>
          </div>
        </div>
        {tab === 'calendar' ? (
          <div className={css.list}>
            <p className={css.hint}>{t('macro.weekHint')}</p>
            {calendarState === 'error' && <p className={css.error}>{t('macro.error')}</p>}
            {calendarState === 'loading' && <p className={css.empty}>{t('macro.loading')}</p>}
            {calendarState === 'ready' && calendarRows?.length === 0 && <p className={css.empty}>{t('macro.empty')}</p>}
            {(calendarRows ?? []).map((entry, idx) => (
              <div key={`${entry.publishedAt}-${idx}`} className={css.calItem}>
                <div className={css.calTop}>
                  <span className={css.calTime}>{shortTime(entry.publishedAt)}</span>
                  <span className={css.calStars} title={`${entry.star}`}>{'★'.repeat(Math.max(0, Math.min(entry.star, 5))) || '-'}</span>
                  <span className={css.calTitle}>{entry.title}</span>
                  <span className={css.calRegion}>{entry.region}</span>
                </div>
                <div className={css.calValues}>
                  <span className={css.val}>{t('macro.col.previous')} <b>{entry.previous ?? '--'}</b></span>
                  <span className={css.val}>{t('macro.col.consensus')} <b>{entry.consensus ?? '--'}</b></span>
                  <span className={css.val}>{t('macro.col.actual')} <b className={css.actual} data-pending={entry.actual === undefined ? 'true' : 'false'}>{entry.actual ?? '--'}</b></span>
                  {affectKind(entry.affect) !== undefined && <span className={css.affect} data-kind={affectKind(entry.affect)}>{entry.affect}</span>}
                  {entry.revised !== undefined && <span className={css.val}>{t('macro.col.revised')} <b>{entry.revised}</b></span>}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className={css.list}>
            {ratesState === 'error' && <p className={css.error}>{t('macro.error')}</p>}
            {ratesState === 'loading' && <p className={css.empty}>{t('macro.loading')}</p>}
            {ratesState === 'ready' && rateRows?.length === 0 && <p className={css.empty}>{t('macro.empty')}</p>}
            {(rateRows ?? []).map(rate => (
              <div key={rate.bankName} className={css.rateItem}>
                <div className={css.rateMain}>
                  <span className={css.rateBank}>{rate.bankName}</span>
                  <span className={css.rateValue}>{rate.rate}<span className={css.ratePct}>%</span></span>
                </div>
                <div className={css.rateMeta}>
                  <span className={css.rateRegion}>{rate.region}</span>
                  {rate.indicatorName !== undefined && <span className={css.rateIndicator}>{rate.indicatorName}</span>}
                  <span className={css.rateDate}>{t('macro.col.rateDate')} {rate.publishedAt}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
