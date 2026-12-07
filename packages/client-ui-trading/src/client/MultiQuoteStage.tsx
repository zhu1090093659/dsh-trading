/**
 * Multi-quote stage view: layout presets (1x2..3x3), batch ticker polling, synced crosshair,
 * watchlist/group loader & pager, drag-to-swap cells, and host layout persistence.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { UTCTimestamp } from 'lightweight-charts'
import { fetchHostMultiQuote, fetchMarkets, fetchTickers, putHostMultiQuote } from './api.ts'
import { colorModeStore } from './color-mode.ts'
import type { MarketLocaleKey } from './contract.ts'
import { TICKERS_CHUNK } from './holdings-store.ts'
import { IconChevronDown, IconChevronLeft, IconChevronRight, IconCrosshair, IconGridPreset, IconMinimize } from './icons.tsx'
import { publishMarketProviders, useMarketCapabilities } from './market-providers.ts'
import { MARKET_TAB_KEY } from './market-vocab.ts'
import { MultiQuoteCell } from './MultiQuoteCell.tsx'
import { INTRADAY_VIEW_INTERVAL } from './multi-quote-intraday.ts'
import {
  MULTI_QUOTE_LAYOUTS, MULTI_QUOTE_STORAGE_KEY, createMultiQuoteStore, toHostMultiQuoteState,
  type MultiQuoteLayout, type MultiQuoteState, type MultiQuoteStore,
} from './multi-quote-store.ts'
import { isResidentPollMarket } from './quote-budget.ts'
import { readJson, rowsFor, type SelectionState, type WatchlistGroupsState, type Watchlists } from './store.ts'
import type { Instrument, MarketId, Ticker } from './types.ts'
import { usePoll } from './usePoll.ts'
import { flattenWatchlists } from './chart-shared.ts'
import { cx, useEscapeKey, useOutsideDismiss } from './ui-kit.tsx'
import css from './multi-quote-stage.module.css'

export type Translate = (key: MarketLocaleKey, params?: Record<string, unknown>) => string
export type UseStoreState<TState> = <TSelected>(selector: (state: TState) => TSelected) => TSelected

const TICKER_POLL_MS = 5000
const INTRADAY_RUNTIME_FALLBACK_TTL_MS = 60_000
const FALLBACK_MARKETS: readonly MarketId[] = ['cn', 'hk', 'us', 'crypto', 'futures', 'global']
const LAYOUT_KEYS: readonly MultiQuoteLayout[] = ['1x2', '2x2', '3x2', '3x3']
const LAYOUT_LABEL_KEY: Record<MultiQuoteLayout, MarketLocaleKey> = {
  '1x2': 'multiQuote.layout.1x2', '2x2': 'multiQuote.layout.2x2', '3x2': 'multiQuote.layout.3x2', '3x3': 'multiQuote.layout.3x3',
}
const SYNC_INTERVALS: ReadonlyArray<{ id: string; key: MarketLocaleKey }> = [
  { id: INTRADAY_VIEW_INTERVAL, key: 'multiQuote.interval.intraday' },
  { id: '1d', key: 'interval.1d' },
  { id: '1w', key: 'interval.1w' },
  { id: '15m', key: 'interval.15m' },
  { id: '1h', key: 'interval.1h' },
]

const EMPTY_WATCHLISTS: Watchlists = {}
const EMPTY_GROUPS_STATE: WatchlistGroupsState = { groups: [], activeGroupId: null, pinned: [] }
const useFallbackWatchlists: UseStoreState<Watchlists> = selector => selector(EMPTY_WATCHLISTS)
const useFallbackGroups: UseStoreState<WatchlistGroupsState> = selector => selector(EMPTY_GROUPS_STATE)
const rowKey = (market: MarketId, symbol: string): string => `${market}:${symbol}`

export interface MultiQuoteStageProps {
  t: Translate
  useSelection: UseStoreState<SelectionState>
  useWatchlists?: UseStoreState<Watchlists> | undefined
  useWatchlistGroups?: UseStoreState<WatchlistGroupsState> | undefined
  onOpenSingleQuote: (instrument: Instrument) => void
  store?: MultiQuoteStore | undefined
}

type PagerSource =
  | { readonly kind: 'all' }
  | { readonly kind: 'pinned' }
  | { readonly kind: 'group'; readonly id: string }
  | { readonly kind: 'market'; readonly market: MarketId }

export function MultiQuoteStage({
  t, useSelection, useWatchlists, useWatchlistGroups, onOpenSingleQuote, store: externalStore,
}: MultiQuoteStageProps) {
  const [internalStore] = useState(() => externalStore ?? createMultiQuoteStore())
  const store = externalStore ?? internalStore
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const colorMode = useSyncExternalStore(colorModeStore.subscribe, colorModeStore.getSnapshot)
  const capabilities = useMarketCapabilities()

  const selectionInstrument = useSelection(s => s.instrument)
  const watchlists = (useWatchlists ?? useFallbackWatchlists)(s => s)
  const groupsState = (useWatchlistGroups ?? useFallbackGroups)(s => s)

  const [markets, setMarkets] = useState<MarketId[]>([...FALLBACK_MARKETS])
  const [tickers, setTickers] = useState<Record<string, Ticker>>({})
  const [openMenu, setOpenMenu] = useState<'sync' | 'load' | null>(null)
  const [syncedHover, setSyncedHover] = useState<{ cellId: string; time: UTCTimestamp } | null>(null)
  const [dragSourceIndex, setDragSourceIndex] = useState<number | null>(null)
  const [dragTargetIndex, setDragTargetIndex] = useState<number | null>(null)
  const [pagerSource, setPagerSource] = useState<PagerSource>({ kind: 'all' })
  const [pagerPage, setPagerPage] = useState(0)
  const [hostHydrated, setHostHydrated] = useState(false)
  const syncMenuRef = useRef<HTMLDivElement | null>(null)
  const loadMenuRef = useRef<HTMLDivElement | null>(null)
  const menuRefs = useMemo(() => [syncMenuRef, loadMenuRef], [])
  const closeMenus = useCallback(() => setOpenMenu(null), [])
  useOutsideDismiss(openMenu !== null, menuRefs, closeMenus)

  const intradayFallbackRef = useRef<Partial<Record<MarketId, { interval: '1m' | '5m'; expiresAt: number }>>>({})
  const pendingHostSaveRef = useRef<MultiQuoteState | null>(null)
  const hostSavingRef = useRef(false)

  const queueHostSave = (next: MultiQuoteState): void => {
    pendingHostSaveRef.current = next
    if (hostSavingRef.current) return
    hostSavingRef.current = true
    void (async () => {
      try {
        while (pendingHostSaveRef.current !== null) {
          const snap = pendingHostSaveRef.current
          pendingHostSaveRef.current = null
          await putHostMultiQuote(toHostMultiQuoteState(snap))
        }
      } finally { hostSavingRef.current = false }
    })()
  }

  useEffect(() => {
    let cancelled = false
    let userMutated = false
    const unsub = store.onPersist(next => { userMutated = true; queueHostSave(next) })
    void fetchHostMultiQuote().then(remote => {
      if (cancelled) return
      if (remote !== null && !userMutated) store.applyHost(remote)
      else if (remote === null && !userMutated && store.getSnapshot().initialized && readJson<unknown>(MULTI_QUOTE_STORAGE_KEY, null) !== null) {
        queueHostSave(store.getSnapshot())
      }
      setHostHydrated(true)
    })
    return () => { cancelled = true; unsub() }
  }, [store])

  const getPreferredIntraday = (market: MarketId): '1m' | '5m' | undefined => {
    const entry = intradayFallbackRef.current[market]
    if (entry === undefined) return undefined
    if (entry.expiresAt <= Date.now()) { delete intradayFallbackRef.current[market]; return undefined }
    return entry.interval
  }

  const handleIntradayGranularity = (market: MarketId, interval: '1m' | '5m', reason: 'primary' | 'unsupported' | 'runtime'): void => {
    if (reason === 'primary') { delete intradayFallbackRef.current[market]; return }
    intradayFallbackRef.current[market] = {
      interval, expiresAt: reason === 'unsupported' ? Number.POSITIVE_INFINITY : Date.now() + INTRADAY_RUNTIME_FALLBACK_TTL_MS,
    }
  }

  useEffect(() => {
    let cancelled = false
    fetchMarkets().then(infos => {
      if (cancelled || infos.length === 0) return
      publishMarketProviders(infos)
      setMarkets(infos.map(i => i.id))
    }).catch(() => {})
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    if (hostHydrated) store.seedIfUninitialized(watchlists, { instrument: selectionInstrument }, markets)
  }, [hostHydrated, store, watchlists, selectionInstrument, markets])

  const selectionKey = selectionInstrument !== null ? rowKey(selectionInstrument.market, selectionInstrument.symbol) : ''
  const lastSelectionKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (lastSelectionKeyRef.current === null) { lastSelectionKeyRef.current = selectionKey; return }
    if (selectionKey === '' || selectionKey === lastSelectionKeyRef.current) return
    lastSelectionKeyRef.current = selectionKey
    if (selectionInstrument !== null) store.setCellInstrument(store.getSnapshot().focusedIndex, selectionInstrument)
  }, [selectionKey, selectionInstrument, store])

  const exitMax = useCallback(() => store.exitMaximized(), [store])
  useEscapeKey(state.maximizedCellId !== null, exitMax)

  const layoutSpec = MULTI_QUOTE_LAYOUTS[state.layout]
  const visibleCells = useMemo(() => state.cells.slice(0, layoutSpec.count), [state.cells, layoutSpec.count])
  const maximizedCell = state.maximizedCellId !== null ? visibleCells.find(c => c.id === state.maximizedCellId) ?? null : null
  const activeCells = maximizedCell !== null ? [maximizedCell] : visibleCells

  useEffect(() => { if (!state.syncCrosshair || maximizedCell !== null) setSyncedHover(null) }, [state.syncCrosshair, maximizedCell])

  const { residentGroups, onDemandGroups, residentKey, onDemandKey } = useMemo(() => {
    const resident = new Map<MarketId, string[]>()
    const onDemand = new Map<MarketId, string[]>()
    const seen = new Set<string>()
    for (const cell of activeCells) {
      if (cell.instrument === null) continue
      const { market, symbol } = cell.instrument
      const k = rowKey(market, symbol)
      if (seen.has(k)) continue
      seen.add(k)
      const target = isResidentPollMarket(market) ? resident : onDemand
      const list = target.get(market) ?? []
      list.push(symbol)
      target.set(market, list)
    }
    const serialize = (m: Map<MarketId, string[]>): string =>
      [...m.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([mk, syms]) => `${mk}:${[...syms].sort().join(',')}`).join(';')
    return { residentGroups: resident, onDemandGroups: onDemand, residentKey: serialize(resident), onDemandKey: serialize(onDemand) }
  }, [activeCells])

  const pollBatchGroups = async (groups: Map<MarketId, string[]>): Promise<void> => {
    if (groups.size === 0) return
    const tasks: Array<Promise<void>> = []
    for (const [market, symbols] of groups.entries()) {
      for (let i = 0; i < symbols.length; i += TICKERS_CHUNK) {
        const chunk = symbols.slice(i, i + TICKERS_CHUNK)
        tasks.push(
          fetchTickers(market, chunk).then(outcome => {
            setTickers(prev => {
              let changed = false
              const next = { ...prev }
              for (const sym of chunk) {
                const res = outcome[sym]
                if (res?.ok) { next[rowKey(market, sym)] = res.ticker; changed = true }
              }
              return changed ? next : prev
            })
          }).catch(() => {}),
        )
      }
    }
    await Promise.all(tasks)
  }

  usePoll(async () => { if (residentKey !== '') await pollBatchGroups(residentGroups) }, residentKey === '' ? null : TICKER_POLL_MS, [residentKey])
  usePoll(async () => { if (onDemandKey !== '') await pollBatchGroups(onDemandGroups) }, null, [onDemandKey])

  const allWatchlistInstruments = useMemo(() => flattenWatchlists(watchlists, markets), [markets, watchlists])
  const pinnedInstruments = useMemo(() => {
    const byKey = new Map(allWatchlistInstruments.map(it => [rowKey(it.market, it.symbol), it]))
    return groupsState.pinned.map(k => byKey.get(k)).filter((x): x is Instrument => x !== undefined)
  }, [allWatchlistInstruments, groupsState.pinned])

  const pagerList = useMemo(() => {
    if (pagerSource.kind === 'pinned') return pinnedInstruments
    if (pagerSource.kind === 'group') return allWatchlistInstruments.filter(it => it.groups?.includes(pagerSource.id))
    if (pagerSource.kind === 'market') return rowsFor(watchlists, pagerSource.market)
    return allWatchlistInstruments
  }, [pagerSource, allWatchlistInstruments, pinnedInstruments, watchlists])

  const pageSize = layoutSpec.count
  const totalPages = Math.max(1, Math.ceil(pagerList.length / pageSize))
  const safePage = Math.min(pagerPage, totalPages - 1)
  const pageStart = safePage * pageSize + 1
  const pageEnd = Math.min(pagerList.length, (safePage + 1) * pageSize)

  const selectPagerAndLoad = (nextSource: PagerSource, list: readonly Instrument[]): void => {
    setPagerSource(nextSource); setPagerPage(0); store.loadInstruments(list.slice(0, pageSize)); setOpenMenu(null)
  }
  const stepPager = (delta: -1 | 1): void => {
    const next = Math.max(0, Math.min(totalPages - 1, safePage + delta))
    if (next === safePage) return
    setPagerPage(next)
    store.loadInstruments(pagerList.slice(next * pageSize, (next + 1) * pageSize))
  }
  const refreshSingleTicker = (inst: Instrument): void => { void pollBatchGroups(new Map([[inst.market, [inst.symbol]]])) }

  return (
    <div className={css.stage} data-dshtrading-multi-quote="">
      <div className={css.controls}>
        <div className={css.controlsLeft}>
          <div className={css.layoutGroup} role="group" aria-label={t('multiQuote.layout.aria')}>
            {LAYOUT_KEYS.map(id => {
              const spec = MULTI_QUOTE_LAYOUTS[id]
              const active = state.layout === id
              return (
                <button key={id} type="button" className={css.layoutBtn} aria-pressed={active} data-active={active ? 'true' : undefined} data-layout-btn={id} onClick={() => store.setLayout(id)}>
                  <IconGridPreset cols={spec.cols} rows={spec.rows} size={12} /><span>{t(LAYOUT_LABEL_KEY[id])}</span>
                </button>
              )
            })}
          </div>
          <div className={css.menuAnchor} ref={syncMenuRef}>
            <button type="button" className={css.toolbarBtn} aria-expanded={openMenu === 'sync'} title={t('multiQuote.syncIntervalTitle')} onClick={() => setOpenMenu(m => (m === 'sync' ? null : 'sync'))}>
              <span>{t('multiQuote.syncInterval')}</span><IconChevronDown size={11} />
            </button>
            {openMenu === 'sync' && (
              <div className={css.menuPanel} role="menu">
                {SYNC_INTERVALS.map(entry => (
                  <button key={entry.id} type="button" role="menuitem" className={css.menuItem} onClick={() => { store.setAllIntervals(entry.id); setOpenMenu(null) }}>
                    {t(entry.key)}
                  </button>
                ))}
              </div>
            )}
          </div>
          <button type="button" className={css.toolbarBtn} aria-pressed={state.syncCrosshair} data-active={state.syncCrosshair ? 'true' : undefined} data-sync-crosshair-btn="" title={t('multiQuote.syncCrosshairTitle')} onClick={() => store.toggleSyncCrosshair()}>
            <IconCrosshair size={12} /><span>{t('multiQuote.syncCrosshair')}</span>
          </button>
        </div>

        <div className={css.controlsRight}>
          {maximizedCell !== null && (
            <button type="button" className={css.toolbarBtn} data-active="true" onClick={() => store.exitMaximized()}>
              <IconMinimize size={12} /><span>{t('multiQuote.exitMaximize')}</span>
            </button>
          )}
          {pagerList.length > pageSize && maximizedCell === null && (
            <div className={css.pagerGroup} data-mq-pager="">
              <button type="button" className={css.pagerBtn} disabled={safePage <= 0} aria-label={t('multiQuote.pager.prev')} title={t('multiQuote.pager.prev')} onClick={() => stepPager(-1)}>
                <IconChevronLeft size={11} />
              </button>
              <span className={css.pagerLabel}>{t('multiQuote.pager.range', { start: pageStart, end: pageEnd, total: pagerList.length })}</span>
              <button type="button" className={css.pagerBtn} disabled={safePage >= totalPages - 1} aria-label={t('multiQuote.pager.next')} title={t('multiQuote.pager.next')} onClick={() => stepPager(1)}>
                <IconChevronRight size={11} />
              </button>
            </div>
          )}
          <div className={css.menuAnchor} ref={loadMenuRef}>
            <button type="button" className={css.toolbarBtn} aria-expanded={openMenu === 'load'} title={t('multiQuote.loadGroupTitle')} onClick={() => setOpenMenu(m => (m === 'load' ? null : 'load'))}>
              <span>{t('multiQuote.loadGroup')}</span><IconChevronDown size={11} />
            </button>
            {openMenu === 'load' && (
              <div className={cx(css.menuPanel, css.menuPanelRight)} role="menu">
                <button type="button" role="menuitem" className={css.menuItem} onClick={() => selectPagerAndLoad({ kind: 'all' }, allWatchlistInstruments)}>{t('multiQuote.loadAllWatchlist')}</button>
                {pinnedInstruments.length > 0 && (
                  <button type="button" role="menuitem" className={css.menuItem} onClick={() => selectPagerAndLoad({ kind: 'pinned' }, pinnedInstruments)}>{t('multiQuote.loadPinned')}</button>
                )}
                {groupsState.groups.length > 0 && (
                  <>
                    <div className={css.menuDivider} />
                    {groupsState.groups.map(group => (
                      <button key={group.id} type="button" role="menuitem" className={css.menuItem} onClick={() => selectPagerAndLoad({ kind: 'group', id: group.id }, allWatchlistInstruments.filter(it => it.groups?.includes(group.id)))}>
                        {group.name}
                      </button>
                    ))}
                  </>
                )}
                <div className={css.menuDivider} />
                {markets.map(market => (
                  <button key={market} type="button" role="menuitem" className={css.menuItem} onClick={() => selectPagerAndLoad({ kind: 'market', market }, rowsFor(watchlists, market))}>
                    {t(MARKET_TAB_KEY[market])}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      <div className={css.gridWrap}>
        <div
          className={css.grid}
          data-layout={state.layout}
          data-maximized={maximizedCell !== null ? 'true' : undefined}
          style={{ ['--mq-cols' as string]: layoutSpec.cols, ['--mq-rows' as string]: layoutSpec.rows }}
        >
          {activeCells.map((cell, visiblePos) => {
            const slotIndex = Number(cell.id.replace('slot-', ''))
            const colIndex = maximizedCell !== null ? 0 : visiblePos % layoutSpec.cols
            const ticker = cell.instrument !== null ? tickers[rowKey(cell.instrument.market, cell.instrument.symbol)] : undefined
            const syncedHoverTime = state.syncCrosshair && maximizedCell === null && syncedHover !== null && syncedHover.cellId !== cell.id ? syncedHover.time : null
            return (
              <MultiQuoteCell
                key={cell.id}
                t={t} cell={cell} index={slotIndex} focused={state.focusedIndex === slotIndex}
                maximized={maximizedCell !== null} colIndex={colIndex} colsCount={layoutSpec.cols}
                ticker={ticker} capabilities={capabilities} watchlists={watchlists} markets={markets} colorMode={colorMode}
                syncedHoverTime={syncedHoverTime}
                dragging={dragSourceIndex === slotIndex}
                dropTarget={dragSourceIndex !== null && dragSourceIndex !== slotIndex && dragTargetIndex === slotIndex}
                onFocus={() => store.setFocusedIndex(slotIndex)}
                onSelectInstrument={inst => store.setCellInstrument(slotIndex, inst)}
                onClearInstrument={() => store.setCellInstrument(slotIndex, null)}
                onChangeInterval={iv => store.setCellInterval(slotIndex, iv)}
                onToggleMainIndicator={id => store.toggleCellMainIndicator(slotIndex, id)}
                onSetSubIndicator={id => store.setCellSubIndicator(slotIndex, id)}
                onToggleMaximize={() => store.toggleMaximized(cell.id)}
                onOpenDetail={onOpenSingleQuote}
                onRefreshTicker={refreshSingleTicker}
                getPreferredIntraday={getPreferredIntraday}
                onIntradayGranularity={handleIntradayGranularity}
                onHoverTimeChange={time => {
                  if (!state.syncCrosshair || maximizedCell !== null) return
                  if (time !== null) setSyncedHover({ cellId: cell.id, time })
                  else setSyncedHover(p => (p?.cellId === cell.id ? null : p))
                }}
                onDragStartCell={idx => { setDragSourceIndex(idx); setDragTargetIndex(null) }}
                onDragOverCell={idx => { if (dragSourceIndex !== null && dragSourceIndex !== idx) setDragTargetIndex(idx) }}
                onDropOnCell={idx => { if (dragSourceIndex !== null && dragSourceIndex !== idx) store.swapCells(dragSourceIndex, idx); setDragSourceIndex(null); setDragTargetIndex(null) }}
                onDragEndCell={() => { setDragSourceIndex(null); setDragTargetIndex(null) }}
              />
            )
          })}
        </div>
      </div>
    </div>
  )
}
