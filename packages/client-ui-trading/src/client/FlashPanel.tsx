/**
 * Market flash news right-rail panel (heat filter, keyword search, cursor pagination, 60s poll).
 */
import { useEffect, useState } from 'react'
import { fetchFlash } from './api.ts'
import { NewsFeedPane, type ClientNewsItem } from './NewsFeedPane.tsx'
import type { MarketLocaleKey } from './contract.ts'
import css from './flash-panel.module.css'

const POLL_MS = 60_000
const PAGE_LIMIT = 30
const HEAT_LEVELS = ['火', '热', '沸', '爆'] as const // i18n-allow: 上游热度枚举值（数据源词汇，非 UI 文案）
const DEFAULT_HEAT: readonly string[] = ['沸', '爆'] // i18n-allow: 上游热度枚举值（数据源词汇，非 UI 文案）

export type FlashPanelTranslate = (key: MarketLocaleKey) => string
export interface FlashPanelProps { t: FlashPanelTranslate; onClose(): void }

export function FlashPanel({ t, onClose }: FlashPanelProps) {
  const [items, setItems] = useState<readonly ClientNewsItem[]>([])
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined)
  const [hasMore, setHasMore] = useState(false)
  const [keyword, setKeyword] = useState('')
  const [appliedKeyword, setAppliedKeyword] = useState('')
  const [heat, setHeat] = useState<readonly string[]>(DEFAULT_HEAT)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [loadingMore, setLoadingMore] = useState(false)
  const heatKey = heat.join(',')

  useEffect(() => {
    let cancelled = false
    const load = async (): Promise<void> => {
      const page = await fetchFlash({ limit: PAGE_LIMIT, ...(appliedKeyword ? { keyword: appliedKeyword } : {}), ...(heat.length > 0 ? { hot: heat } : {}) })
      if (cancelled) return
      if (page === null) { setStatus('error'); return }
      setItems(page.items); setNextCursor(page.nextCursor); setHasMore(page.hasMore); setStatus('ready')
    }
    setStatus('loading')
    void load()
    const timer = setInterval(() => { void load() }, POLL_MS)
    return () => { cancelled = true; clearInterval(timer) }
  }, [appliedKeyword, heatKey])

  const loadMore = async (): Promise<void> => {
    if (nextCursor === undefined || loadingMore) return
    setLoadingMore(true)
    const page = await fetchFlash({ cursor: nextCursor, limit: PAGE_LIMIT, ...(heat.length > 0 ? { hot: heat } : {}) })
    setLoadingMore(false)
    if (page === null) { setStatus('error'); return }
    setItems(prev => [...prev, ...page.items]); setNextCursor(page.nextCursor); setHasMore(page.hasMore); setStatus('ready')
  }

  return (
    <div className={css.panel} data-dshtrading-flash-panel="" role="panel" aria-label={t('stage.flash')}>
      <header className={css.head}>
        <strong className={css.title}>{t('stage.flash')}</strong>
        <span className={css.spacer} />
        <button type="button" className={css.closeBtn} aria-label={t('flash.close')} title={t('flash.close')} onClick={onClose}>×</button>
      </header>
      <div className={css.body}>
        <div className={css.heatRow}>
          <span className={css.heatTitle}>{t('flash.heatTitle')}<em className={css.heatHint}>{t('flash.heatMulti')}</em></span>
          <span className={css.spacer} />
          <button type="button" className={css.linkBtn} onClick={() => setHeat([...HEAT_LEVELS])}>{t('flash.heatAll')}</button>
          <span className={css.linkDivider} aria-hidden="true">|</span>
          <button type="button" className={css.linkBtn} onClick={() => setHeat([...DEFAULT_HEAT])}>{t('flash.heatReset')}</button>
        </div>
        <div className={css.heatChips} role="group" aria-label={t('flash.heatTitle')}>
          {HEAT_LEVELS.map(level => (
            <button key={level} type="button" className={css.heatChip} data-level={level} aria-pressed={heat.includes(level)} onClick={() => setHeat(p => (p.includes(level) ? p.filter(x => x !== level) : [...p, level]))}>
              {level}
            </button>
          ))}
        </div>
        <div className={css.toolbar}>
          <input className={css.searchInput} value={keyword} placeholder={t('flash.searchPlaceholder')} onChange={e => setKeyword(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') setAppliedKeyword(keyword.trim()) }} />
          <button type="button" className={css.button} onClick={() => setAppliedKeyword(keyword.trim())}>{t('flash.search')}</button>
          {appliedKeyword !== '' && <button type="button" className={css.button} onClick={() => { setKeyword(''); setAppliedKeyword('') }}>{t('flash.clear')}</button>}
          <button type="button" className={css.button} onClick={() => setAppliedKeyword(appliedKeyword)}>{t('flash.refresh')}</button>
        </div>
        {status === 'error' && <p className={css.error}>{t('flash.error')}</p>}
        {status !== 'error' && items.length === 0 && <p className={css.empty}>{t(status === 'loading' ? 'flash.loading' : 'flash.empty')}</p>}
        {items.length > 0 && <NewsFeedPane items={items} filterType="media" fullHeight t={t} />}
        {status !== 'error' && hasMore && (
          <div className={css.moreRow}>
            <button type="button" className={css.button} disabled={loadingMore} onClick={() => { void loadMore() }}>{t('flash.loadMore')}</button>
          </div>
        )}
      </div>
    </div>
  )
}
