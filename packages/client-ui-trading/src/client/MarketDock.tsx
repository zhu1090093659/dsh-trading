/**
 * Left docked watchlist container (expanded MarketSidebar or 44px folded rail) + update badge sync.
 */
import { useEffect, useState } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { MarketSidebar, type MarketSidebarProps } from './MarketSidebar.tsx'
import type { FoldStore } from './fold-store.ts'
import { IconFoldPanel, IconQuotes, IconSettings, IconUpdate, IconWatchlist } from './icons.tsx'
import { fetchUpdateBadge, type UpdateBadgeState, type UpdateBadgeStatus } from './api.ts'
import type { Observable, SelectionState, WatchlistGroupOpResult, WatchlistGroupsState, Watchlists } from './store.ts'
import type { Instrument, MarketId } from './types.ts'
import { cx } from './ui-kit.tsx'
import css from './market-dock.module.css'

export interface MarketDockInjected {
  hooks: {
    selection: Observable<SelectionState>
    watchlists: Observable<Watchlists>
    marketFolded: FoldStore
    groups: Observable<WatchlistGroupsState>
  }
  addInstrument(market: MarketId, instrument: Instrument): void
  removeInstrument(market: MarketId, symbol: string): void
  selectInstrument(instrument: Instrument): void
  toggleFold(): void
  openSettings(): void
  createGroup(name: string): Promise<WatchlistGroupOpResult>
  renameGroup(id: string, name: string): Promise<WatchlistGroupOpResult>
  deleteGroup(id: string): Promise<boolean>
  assignGroupMember(id: string, market: string, symbol: string, member: boolean, name?: string): Promise<boolean>
  setActiveGroup(id: string | null): void
}

export type MarketDockProps = PropsRuntime<'shell.overlay'> & PropsLocale<'dshtrading.market'> & InjectFace<MarketDockInjected>

const UPDATE_TITLE_KEY = {
  ready: 'entry.updateReadyTitle', updating: 'entry.updating', available: 'entry.updateAvailable', idle: 'entry.update',
} as const

export function MarketDock(props: MarketDockProps) {
  const { t, useMarketFolded, toggleFold, openSettings } = props
  const folded = useMarketFolded(v => v)
  const [left, setLeft] = useState(0)
  const [updateBadge, setUpdateBadge] = useState<UpdateBadgeState>({ status: 'idle', available: false })
  const openUpdater = (): void => { window.dispatchEvent(new CustomEvent('dshtrading-updater-open')) }

  useEffect(() => {
    document.body.dataset.dshtradingMarketFolded = folded ? 'on' : 'off'
    return () => { delete document.body.dataset.dshtradingMarketFolded }
  }, [folded])

  useEffect(() => {
    let disposed = false
    let lastReadAt = 0
    const read = async (): Promise<void> => {
      lastReadAt = Date.now()
      const badge = await fetchUpdateBadge()
      if (!disposed && badge !== null) setUpdateBadge(badge)
    }
    void read()
    const initialFollowup = setTimeout(() => { void read() }, 25_000)
    const onVisibility = (): void => { if (document.visibilityState === 'visible' && Date.now() - lastReadAt >= 30_000) void read() }
    const onUpdateEvent = (event: Event): void => {
      const detail = (event as CustomEvent<{ available?: boolean; status?: UpdateBadgeStatus; version?: string }>).detail
      if (detail === undefined) return
      const status: UpdateBadgeStatus = detail.status ?? (detail.available === true ? 'available' : 'idle')
      setUpdateBadge({ status, available: detail.available ?? (status === 'available' || status === 'ready'), ...(detail.version !== undefined ? { version: detail.version } : {}) })
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('dshtrading-update-available', onUpdateEvent)
    return () => {
      disposed = true; clearTimeout(initialFollowup)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('dshtrading-update-available', onUpdateEvent)
    }
  }, [])

  useEffect(() => {
    let disposed = false
    const timer = setInterval(async () => {
      const badge = await fetchUpdateBadge()
      if (!disposed && badge !== null) setUpdateBadge(badge)
    }, updateBadge.status === 'updating' ? 2_000 : 5 * 60 * 1000)
    return () => { disposed = true; clearInterval(timer) }
  }, [updateBadge.status])

  useEffect(() => {
    let raf = 0
    const measure = (): void => {
      const details = document.querySelector('div:has(> [data-shell-overlay])')?.children[2]
      setLeft(details && !details.hasAttribute('data-rightbar-col') ? Math.max(0, details.getBoundingClientRect().right) : 0)
    }
    measure()
    const observer = new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(measure) })
    const frame = document.querySelector('div:has(> [data-shell-overlay])')
    if (frame !== null) { for (const child of Array.from(frame.children)) observer.observe(child); observer.observe(frame) }
    window.addEventListener('resize', measure)
    return () => { observer.disconnect(); window.removeEventListener('resize', measure); cancelAnimationFrame(raf) }
  }, [])

  const desktopApi = typeof window !== 'undefined' && 'desktop' in window ? (window as { desktop?: { relaunch?: () => void } }).desktop : undefined
  const relaunchFn = typeof desktopApi?.relaunch === 'function' ? () => desktopApi.relaunch?.() : undefined

  return (
    <div className={css.dock} data-dshtrading-market-dock="" data-folded={folded ? 'true' : undefined} style={{ left }}>
      {folded ? (
        <div className={css.rail} role="toolbar" aria-orientation="vertical">
          <button type="button" className={css.railButton} aria-label={t('sidebar.expand')} title={t('sidebar.expand')} onClick={toggleFold}><IconFoldPanel size={16} /></button>
          <button type="button" className={css.railButton} aria-label={t('tab.watch')} title={t('tab.watch')} data-active="true" onClick={toggleFold}><IconWatchlist size={16} /></button>
          <div className={css.railDivider} aria-hidden="true" />
          <button type="button" className={css.railButton} aria-label={t('stage.quote')} title={t('stage.quote')} onClick={toggleFold}><IconQuotes size={16} /></button>
          <button type="button" className={cx(css.railButton, css.railUpdate)} aria-label={t('entry.update')} title={t(UPDATE_TITLE_KEY[updateBadge.status])} onClick={openUpdater}>
            <IconUpdate size={16} />
            {updateBadge.status !== 'idle' && <span className={css.badgeDot} data-status={updateBadge.status} aria-hidden="true" />}
          </button>
          <button type="button" className={cx(css.railButton, css.railSettings)} aria-label={t('entry.settings')} title={t('entry.settings')} onClick={openSettings}><IconSettings size={16} /></button>
        </div>
      ) : (
        <MarketSidebar
          {...(props as unknown as MarketSidebarProps)}
          onFold={toggleFold}
          updateAvailable={updateBadge.available}
          updateBadge={updateBadge}
          onOpenUpdater={openUpdater}
          {...(relaunchFn !== undefined ? { onRestartToUpdate: relaunchFn } : {})}
        />
      )}
    </div>
  )
}
