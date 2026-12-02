/**
 * 多股同列舞台视图：
 * - 顶部控制栏：布局切换（1×2 / 2×2 / 3×2 / 3×3）+ 统一周期同步 + 载入自选（分组/市场/置顶）+ 还原网格
 * - 集中批量行情轮询（按市场分组批量 fetchTickers；global 遵守 0 常驻预算）
 * - 左侧自选列表点击联动当前聚焦槽位；单格「详情」或双击格头跳回单股行情
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { UTCTimestamp } from 'lightweight-charts'
import { fetchHostMultiQuote, fetchMarkets, fetchTickers, putHostMultiQuote } from './api.ts'
import { colorModeStore } from './color-mode.ts'
import type { MarketLocaleKey } from './contract.ts'
import { TICKERS_CHUNK } from './holdings-store.ts'
import {
  IconChevronDown, IconChevronLeft, IconChevronRight, IconCrosshair, IconGridPreset, IconMinimize,
} from './icons.tsx'
import { publishMarketProviders, useMarketCapabilities } from './market-providers.ts'
import { MARKET_TAB_KEY } from './market-vocab.ts'
import { MultiQuoteCell } from './MultiQuoteCell.tsx'
import { INTRADAY_VIEW_INTERVAL } from './multi-quote-intraday.ts'
import {
  MULTI_QUOTE_LAYOUTS, MULTI_QUOTE_STORAGE_KEY, createMultiQuoteStore, toHostMultiQuoteState,
  type MultiQuoteLayout, type MultiQuoteState, type MultiQuoteStore,
} from './multi-quote-store.ts'
import { isResidentPollMarket } from './quote-budget.ts'
import {
  readJson, rowsFor, type SelectionState, type WatchlistGroupsState, type Watchlists,
} from './store.ts'
import type { Instrument, MarketId, Ticker } from './types.ts'
import { usePoll } from './usePoll.ts'
import css from './multi-quote-stage.module.css'

export type Translate = (key: MarketLocaleKey, params?: Record<string, unknown>) => string
export type UseStoreState<TState> = <TSelected>(selector: (state: TState) => TSelected) => TSelected

const TICKER_POLL_MS = 5000
const INTRADAY_RUNTIME_FALLBACK_TTL_MS = 60_000
const FALLBACK_MARKETS: readonly MarketId[] = ['cn', 'hk', 'us', 'crypto', 'futures', 'global']
const LAYOUT_KEYS: readonly MultiQuoteLayout[] = ['1x2', '2x2', '3x2', '3x3']
const LAYOUT_LABEL_KEY: Record<MultiQuoteLayout, MarketLocaleKey> = {
  '1x2': 'multiQuote.layout.1x2',
  '2x2': 'multiQuote.layout.2x2',
  '3x2': 'multiQuote.layout.3x2',
  '3x3': 'multiQuote.layout.3x3',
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

export interface MultiQuoteStageProps {
  t: Translate
  useSelection: UseStoreState<SelectionState>
  useWatchlists?: UseStoreState<Watchlists> | undefined
  useWatchlistGroups?: UseStoreState<WatchlistGroupsState> | undefined
  onOpenSingleQuote: (instrument: Instrument) => void
  store?: MultiQuoteStore | undefined
}

function rowKey(market: MarketId, symbol: string): string {
  return `${market}:${symbol}`
}

type PagerSource =
  | { readonly kind: 'all' }
  | { readonly kind: 'pinned' }
  | { readonly kind: 'group'; readonly id: string }
  | { readonly kind: 'market'; readonly market: MarketId }

export function MultiQuoteStage({
  t,
  useSelection,
  useWatchlists,
  useWatchlistGroups,
  onOpenSingleQuote,
  store: externalStore,
}: MultiQuoteStageProps) {
  const [internalStore] = useState(() => externalStore ?? createMultiQuoteStore())
  const store = externalStore ?? internalStore
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const colorMode = useSyncExternalStore(colorModeStore.subscribe, colorModeStore.getSnapshot)
  const capabilities = useMarketCapabilities()

  const selectionInstrument = useSelection(s => s.instrument)
  const useWl = useWatchlists ?? useFallbackWatchlists
  const useWg = useWatchlistGroups ?? useFallbackGroups
  const watchlists = useWl(s => s)
  const groupsState = useWg(s => s)

  const [markets, setMarkets] = useState<MarketId[]>([...FALLBACK_MARKETS])
  const [tickers, setTickers] = useState<Record<string, Ticker>>({})
  const [syncMenuOpen, setSyncMenuOpen] = useState(false)
  const [loadMenuOpen, setLoadMenuOpen] = useState(false)
  const [syncedHover, setSyncedHover] = useState<{ cellId: string; time: UTCTimestamp } | null>(null)
  const [dragSourceIndex, setDragSourceIndex] = useState<number | null>(null)
  const [dragTargetIndex, setDragTargetIndex] = useState<number | null>(null)
  const [pagerSource, setPagerSource] = useState<PagerSource>({ kind: 'all' })
  const [pagerPage, setPagerPage] = useState(0)
  const [hostHydrated, setHostHydrated] = useState(false)
  const syncMenuRef = useRef<HTMLDivElement | null>(null)
  const loadMenuRef = useRef<HTMLDivElement | null>(null)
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
      } finally {
        hostSavingRef.current = false
      }
    })()
  }

  // 启动从宿主恢复多股同列布局与槽位；若宿主为空而本地已有持久化缓存，则执行一次性迁移
  useEffect(() => {
    let cancelled = false
    let userMutated = false
    const unsubPersist = store.onPersist((next) => {
      userMutated = true
      queueHostSave(next)
    })
    void fetchHostMultiQuote().then((remote) => {
      if (cancelled) return
      if (remote !== null && !userMutated) {
        store.applyHost(remote)
      } else if (
        remote === null
        && !userMutated
        && store.getSnapshot().initialized
        && readJson<unknown>(MULTI_QUOTE_STORAGE_KEY, null) !== null
      ) {
        queueHostSave(store.getSnapshot())
      }
      setHostHydrated(true)
    })
    return () => {
      cancelled = true
      unsubPersist()
    }
  }, [store])

  const getPreferredIntraday = (market: MarketId): '1m' | '5m' | undefined => {
    const entry = intradayFallbackRef.current[market]
    if (entry === undefined) return undefined
    if (entry.expiresAt <= Date.now()) {
      delete intradayFallbackRef.current[market]
      return undefined
    }
    return entry.interval
  }

  const handleIntradayGranularity = (market: MarketId, interval: '1m' | '5m', reason: 'primary' | 'unsupported' | 'runtime'): void => {
    if (reason === 'primary') {
      delete intradayFallbackRef.current[market]
      return
    }
    intradayFallbackRef.current[market] = {
      interval,
      expiresAt: reason === 'unsupported' ? Number.POSITIVE_INFINITY : Date.now() + INTRADAY_RUNTIME_FALLBACK_TTL_MS,
    }
  }

  // 拉取已安装市场列表与能力并集
  useEffect(() => {
    let cancelled = false
    fetchMarkets()
      .then((infos) => {
        if (cancelled || infos.length === 0) return
        publishMarketProviders(infos)
        setMarkets(infos.map(info => info.id))
      })
      .catch(() => { /* 桥缺席时回退全市场列表 */ })
    return () => { cancelled = true }
  }, [])

  // 首次初始化自动填充自选标的（等待宿主水合完成后再按需播种，防止覆盖宿主持久态）
  useEffect(() => {
    if (!hostHydrated) return
    store.seedIfUninitialized(watchlists, { instrument: selectionInstrument }, markets)
  }, [hostHydrated, store, watchlists, selectionInstrument, markets])

  // 左侧自选点选联动当前聚焦槽位（跳过挂载时的初始快照，避免打开页面即覆盖第 0 格）
  const selectionKey = selectionInstrument !== null ? rowKey(selectionInstrument.market, selectionInstrument.symbol) : ''
  const lastSelectionKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (lastSelectionKeyRef.current === null) {
      lastSelectionKeyRef.current = selectionKey
      return
    }
    if (selectionKey === '' || selectionKey === lastSelectionKeyRef.current) return
    lastSelectionKeyRef.current = selectionKey
    if (selectionInstrument !== null) {
      store.setCellInstrument(store.getSnapshot().focusedIndex, selectionInstrument)
    }
  }, [selectionKey, selectionInstrument, store])

  // Esc 退出单格放大态
  useEffect(() => {
    if (state.maximizedCellId === null) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        store.exitMaximized()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [state.maximizedCellId, store])

  // 顶部下拉菜单外点关闭
  useEffect(() => {
    if (!syncMenuOpen && !loadMenuOpen) return
    const onDown = (event: MouseEvent): void => {
      const target = event.target as Node
      if (syncMenuOpen && syncMenuRef.current !== null && !syncMenuRef.current.contains(target)) {
        setSyncMenuOpen(false)
      }
      if (loadMenuOpen && loadMenuRef.current !== null && !loadMenuRef.current.contains(target)) {
        setLoadMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    return () => { document.removeEventListener('mousedown', onDown) }
  }, [syncMenuOpen, loadMenuOpen])

  const layoutSpec = MULTI_QUOTE_LAYOUTS[state.layout]
  const visibleCells = useMemo(
    () => state.cells.slice(0, layoutSpec.count),
    [state.cells, layoutSpec.count],
  )
  const maximizedCell = state.maximizedCellId !== null
    ? visibleCells.find(c => c.id === state.maximizedCellId) ?? null
    : null
  const activeCells = maximizedCell !== null ? [maximizedCell] : visibleCells

  useEffect(() => {
    if (!state.syncCrosshair || maximizedCell !== null) {
      setSyncedHover(null)
    }
  }, [state.syncCrosshair, maximizedCell])

  // 将可视格按市场分组为「常驻轮询组」与「按需组（global）」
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
      [...m.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([mk, syms]) => `${mk}:${[...syms].sort().join(',')}`)
        .join(';')
    return {
      residentGroups: resident,
      onDemandGroups: onDemand,
      residentKey: serialize(resident),
      onDemandKey: serialize(onDemand),
    }
  }, [activeCells])

  const pollBatchGroups = async (groups: Map<MarketId, string[]>): Promise<void> => {
    if (groups.size === 0) return
    const tasks: Array<Promise<void>> = []
    for (const [market, symbols] of groups.entries()) {
      for (let i = 0; i < symbols.length; i += TICKERS_CHUNK) {
        const chunk = symbols.slice(i, i + TICKERS_CHUNK)
        tasks.push(
          fetchTickers(market, chunk)
            .then((outcome) => {
              setTickers((prev) => {
                let changed = false
                const next = { ...prev }
                for (const sym of chunk) {
                  const res = outcome[sym]
                  if (res?.ok) {
                    next[rowKey(market, sym)] = res.ticker
                    changed = true
                  }
                }
                return changed ? next : prev
              })
            })
            .catch(() => { /* 下轮重试 */ }),
        )
      }
    }
    await Promise.all(tasks)
  }

  // 常驻市场每 5s 批量轮询一次
  usePoll(async () => {
    if (residentKey === '') return
    await pollBatchGroups(residentGroups)
  }, residentKey === '' ? null : TICKER_POLL_MS, [residentKey])

  // 非常驻市场（global）：仅按需取一次，不挂定时轮询（intervalMs 恒 null）
  usePoll(async () => {
    if (onDemandKey === '') return
    await pollBatchGroups(onDemandGroups)
  }, null, [onDemandKey])

  const allWatchlistInstruments = useMemo(() => {
    const out: Instrument[] = []
    const seen = new Set<string>()
    for (const market of markets) {
      for (const row of rowsFor(watchlists, market)) {
        const k = rowKey(row.market, row.symbol)
        if (seen.has(k)) continue
        seen.add(k)
        out.push(row)
      }
    }
    return out
  }, [markets, watchlists])

  const pinnedInstruments = useMemo(() => {
    const byKey = new Map<string, Instrument>()
    for (const item of allWatchlistInstruments) {
      byKey.set(rowKey(item.market, item.symbol), item)
    }
    const out: Instrument[] = []
    for (const key of groupsState.pinned) {
      const found = byKey.get(key)
      if (found !== undefined) out.push(found)
    }
    return out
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
    setPagerSource(nextSource)
    setPagerPage(0)
    store.loadInstruments(list.slice(0, pageSize))
    setLoadMenuOpen(false)
  }

  const stepPager = (delta: -1 | 1): void => {
    const next = Math.max(0, Math.min(totalPages - 1, safePage + delta))
    if (next === safePage) return
    setPagerPage(next)
    store.loadInstruments(pagerList.slice(next * pageSize, (next + 1) * pageSize))
  }

  const refreshSingleTicker = (instrument: Instrument): void => {
    const batch = new Map<MarketId, string[]>([[instrument.market, [instrument.symbol]]])
    void pollBatchGroups(batch)
  }

  return (
    <div className={css.stage} data-dshtrading-multi-quote="">
      {/* 顶部控制栏 */}
      <div className={css.controls}>
        <div className={css.controlsLeft}>
          <div className={css.layoutGroup} role="group" aria-label={t('multiQuote.layout.aria')}>
            {LAYOUT_KEYS.map((id) => {
              const spec = MULTI_QUOTE_LAYOUTS[id]
              const active = state.layout === id
              return (
                <button
                  key={id}
                  type="button"
                  className={css.layoutBtn}
                  aria-pressed={active}
                  data-active={active ? 'true' : undefined}
                  data-layout-btn={id}
                  onClick={() => { store.setLayout(id) }}
                >
                  <IconGridPreset cols={spec.cols} rows={spec.rows} size={12} />
                  <span>{t(LAYOUT_LABEL_KEY[id])}</span>
                </button>
              )
            })}
          </div>

          <div className={css.menuAnchor} ref={syncMenuRef}>
            <button
              type="button"
              className={css.toolbarBtn}
              aria-expanded={syncMenuOpen}
              title={t('multiQuote.syncIntervalTitle')}
              onClick={() => {
                setSyncMenuOpen(open => !open)
                setLoadMenuOpen(false)
              }}
            >
              <span>{t('multiQuote.syncInterval')}</span>
              <IconChevronDown size={11} />
            </button>
            {syncMenuOpen && (
              <div className={css.menuPanel} role="menu">
                {SYNC_INTERVALS.map(entry => (
                  <button
                    key={entry.id}
                    type="button"
                    role="menuitem"
                    className={css.menuItem}
                    onClick={() => {
                      store.setAllIntervals(entry.id)
                      setSyncMenuOpen(false)
                    }}
                  >
                    {t(entry.key)}
                  </button>
                ))}
              </div>
            )}
          </div>

          <button
            type="button"
            className={css.toolbarBtn}
            aria-pressed={state.syncCrosshair}
            data-active={state.syncCrosshair ? 'true' : undefined}
            data-sync-crosshair-btn=""
            title={t('multiQuote.syncCrosshairTitle')}
            onClick={() => { store.toggleSyncCrosshair() }}
          >
            <IconCrosshair size={12} />
            <span>{t('multiQuote.syncCrosshair')}</span>
          </button>
        </div>

        <div className={css.controlsRight}>
          {maximizedCell !== null && (
            <button
              type="button"
              className={css.toolbarBtn}
              data-active="true"
              onClick={() => { store.exitMaximized() }}
            >
              <IconMinimize size={12} />
              <span>{t('multiQuote.exitMaximize')}</span>
            </button>
          )}

          {pagerList.length > pageSize && maximizedCell === null && (
            <div className={css.pagerGroup} data-mq-pager="">
              <button
                type="button"
                className={css.pagerBtn}
                disabled={safePage <= 0}
                aria-label={t('multiQuote.pager.prev')}
                title={t('multiQuote.pager.prev')}
                onClick={() => { stepPager(-1) }}
              >
                <IconChevronLeft size={11} />
              </button>
              <span className={css.pagerLabel}>
                {t('multiQuote.pager.range', { start: pageStart, end: pageEnd, total: pagerList.length })}
              </span>
              <button
                type="button"
                className={css.pagerBtn}
                disabled={safePage >= totalPages - 1}
                aria-label={t('multiQuote.pager.next')}
                title={t('multiQuote.pager.next')}
                onClick={() => { stepPager(1) }}
              >
                <IconChevronRight size={11} />
              </button>
            </div>
          )}

          <div className={css.menuAnchor} ref={loadMenuRef}>
            <button
              type="button"
              className={css.toolbarBtn}
              aria-expanded={loadMenuOpen}
              title={t('multiQuote.loadGroupTitle')}
              onClick={() => {
                setLoadMenuOpen(open => !open)
                setSyncMenuOpen(false)
              }}
            >
              <span>{t('multiQuote.loadGroup')}</span>
              <IconChevronDown size={11} />
            </button>
            {loadMenuOpen && (
              <div className={`${css.menuPanel} ${css.menuPanelRight}`} role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className={css.menuItem}
                  onClick={() => { selectPagerAndLoad({ kind: 'all' }, allWatchlistInstruments) }}
                >
                  {t('multiQuote.loadAllWatchlist')}
                </button>
                {pinnedInstruments.length > 0 && (
                  <button
                    type="button"
                    role="menuitem"
                    className={css.menuItem}
                    onClick={() => { selectPagerAndLoad({ kind: 'pinned' }, pinnedInstruments) }}
                  >
                    {t('multiQuote.loadPinned')}
                  </button>
                )}
                {groupsState.groups.length > 0 && (
                  <>
                    <div className={css.menuDivider} />
                    {groupsState.groups.map(group => (
                      <button
                        key={group.id}
                        type="button"
                        role="menuitem"
                        className={css.menuItem}
                        onClick={() => {
                          const groupItems = allWatchlistInstruments.filter(it => it.groups?.includes(group.id))
                          selectPagerAndLoad({ kind: 'group', id: group.id }, groupItems)
                        }}
                      >
                        {group.name}
                      </button>
                    ))}
                  </>
                )}
                <div className={css.menuDivider} />
                {markets.map(market => (
                  <button
                    key={market}
                    type="button"
                    role="menuitem"
                    className={css.menuItem}
                    onClick={() => {
                      selectPagerAndLoad({ kind: 'market', market }, rowsFor(watchlists, market))
                    }}
                  >
                    {t(MARKET_TAB_KEY[market])}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 网格主体 */}
      <div className={css.gridWrap}>
        <div
          className={css.grid}
          data-layout={state.layout}
          data-maximized={maximizedCell !== null ? 'true' : undefined}
          style={{
            ['--mq-cols' as string]: layoutSpec.cols,
            ['--mq-rows' as string]: layoutSpec.rows,
          }}
        >
          {activeCells.map((cell, visiblePos) => {
            const slotIndex = Number(cell.id.replace('slot-', ''))
            const colIndex = maximizedCell !== null ? 0 : visiblePos % layoutSpec.cols
            const ticker = cell.instrument !== null
              ? tickers[rowKey(cell.instrument.market, cell.instrument.symbol)]
              : undefined
            const syncedHoverTime = state.syncCrosshair
              && maximizedCell === null
              && syncedHover !== null
              && syncedHover.cellId !== cell.id
              ? syncedHover.time
              : null
            return (
              <MultiQuoteCell
                key={cell.id}
                t={t}
                cell={cell}
                index={slotIndex}
                focused={state.focusedIndex === slotIndex}
                maximized={maximizedCell !== null}
                colIndex={colIndex}
                colsCount={layoutSpec.cols}
                ticker={ticker}
                capabilities={capabilities}
                watchlists={watchlists}
                markets={markets}
                colorMode={colorMode}
                syncedHoverTime={syncedHoverTime}
                dragging={dragSourceIndex === slotIndex}
                dropTarget={dragSourceIndex !== null && dragSourceIndex !== slotIndex && dragTargetIndex === slotIndex}
                onFocus={() => { store.setFocusedIndex(slotIndex) }}
                onSelectInstrument={(inst) => { store.setCellInstrument(slotIndex, inst) }}
                onClearInstrument={() => { store.setCellInstrument(slotIndex, null) }}
                onChangeInterval={(iv) => { store.setCellInterval(slotIndex, iv) }}
                onToggleMainIndicator={(id) => { store.toggleCellMainIndicator(slotIndex, id) }}
                onSetSubIndicator={(id) => { store.setCellSubIndicator(slotIndex, id) }}
                onToggleMaximize={() => { store.toggleMaximized(cell.id) }}
                onOpenDetail={onOpenSingleQuote}
                onRefreshTicker={refreshSingleTicker}
                getPreferredIntraday={getPreferredIntraday}
                onIntradayGranularity={handleIntradayGranularity}
                onHoverTimeChange={(time) => {
                  if (!state.syncCrosshair || maximizedCell !== null) return
                  if (time !== null) {
                    setSyncedHover({ cellId: cell.id, time })
                  } else {
                    setSyncedHover(prev => (prev?.cellId === cell.id ? null : prev))
                  }
                }}
                onDragStartCell={(idx) => {
                  setDragSourceIndex(idx)
                  setDragTargetIndex(null)
                }}
                onDragOverCell={(idx) => {
                  if (dragSourceIndex !== null && dragSourceIndex !== idx) {
                    setDragTargetIndex(idx)
                  }
                }}
                onDropOnCell={(idx) => {
                  if (dragSourceIndex !== null && dragSourceIndex !== idx) {
                    store.swapCells(dragSourceIndex, idx)
                  }
                  setDragSourceIndex(null)
                  setDragTargetIndex(null)
                }}
                onDragEndCell={() => {
                  setDragSourceIndex(null)
                  setDragTargetIndex(null)
                }}
              />
            )
          })}
        </div>
      </div>
    </div>
  )
}
