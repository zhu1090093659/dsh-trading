/**
 * Market & watchlist sidebar (left dock content): group selector, market tabs, symbol search/add,
 * pinned + main sorted instrument rows with sparklines/live quotes, update banner, and footer actions.
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { fetchKlines, fetchMarkets, fetchSymbols, fetchTickers, subscribeTradingEvents, type UpdateBadgeState } from './api.ts'
import { searchAllMarkets, searchSymbols, setDynamicCatalog, updateDynamicCatalog } from './symbol-catalog.ts'
import type { MarketLocaleKey } from './contract.ts'
import {
  rowsFor, type Observable, type SelectionState, type WatchlistGroupOpResult, type WatchlistGroupsState,
  type WatchlistSortMode, type WatchlistSortPrefs, type WatchlistSortZone, type Watchlists,
} from './store.ts'
import { orderWatchlistRows } from './watchlist-order.ts'
import { changePercent, directionColor, fmtPercent, fmtPrice } from './format.ts'
import { TICKERS_CHUNK } from './holdings-store.ts'
import { intradayCandidates, intradayRequest, selectIntradaySeries } from './intraday-series.ts'
import { publishMarketProviders } from './market-providers.ts'
import { colorModeStore } from './color-mode.ts'
import { entryForm, entryMeta, formBadgeKey, resolveAssetClass, type InstrumentMeta } from './instrument-meta.ts'
import { MARKET_TAB_KEY, normalizeSymbolInput } from './market-vocab.ts'
import { Sparkline } from './Sparkline.tsx'
import { IconChevronDown, IconFolder, IconFoldPanel, IconPin, IconSettings, IconUpdate } from './icons.tsx'
import { GroupMenu, GroupMembershipPopover, type GroupCreateOutcome, type GroupPopoverAnchor } from './WatchlistGroups.tsx'
import { WatchlistManager } from './WatchlistManager.tsx'
import { resolveDisplayName } from './chart-shared.ts'
import { cx } from './ui-kit.tsx'
import type { InstrumentForm } from '@dshtrading/api'
import type { Instrument, MarketId, MarketInfo, ReferenceSeries, Ticker } from './types.ts'
import { usePoll } from './usePoll.ts'
import { isResidentPollMarket } from './quote-budget.ts'
import css from './market-sidebar.module.css'

export type MarketTab = MarketId | 'watch'

export interface MarketSidebarInjected {
  hooks: {
    selection: Observable<SelectionState>
    watchlists: Observable<Watchlists>
    groups: Observable<WatchlistGroupsState>
    sortPrefs: Observable<WatchlistSortPrefs>
  }
  addInstrument(market: MarketId, instrument: Instrument): void
  removeInstrument(market: MarketId, symbol: string): void
  selectInstrument(instrument: Instrument): void
  openSettings(): void
  createGroup(name: string): Promise<WatchlistGroupOpResult>
  renameGroup(id: string, name: string): Promise<WatchlistGroupOpResult>
  deleteGroup(id: string): Promise<boolean>
  assignGroupMember(id: string, market: string, symbol: string, member: boolean, name?: string): Promise<boolean>
  setActiveGroup(id: string | null): void
  setPinned(key: string, pinned: boolean): Promise<boolean>
  cycleSort(zone: WatchlistSortZone): WatchlistSortMode
}

export type MarketSidebarProps = PropsLocale<'dshtrading.market'> & InjectFace<MarketSidebarInjected> & {
  onFold?: () => void
  updateAvailable?: boolean
  updateBadge?: UpdateBadgeState
  onOpenUpdater?: () => void
  onRestartToUpdate?: (() => void) | undefined
}

const SERIES_TTL_MS = 10 * 60 * 1000
const PRICE_POLL_MS = 8000
const SERIES_POLL_MS = 60 * 1000
const DAILY_FALLBACK_LIMIT = 32
const ALL_MARKETS: readonly MarketId[] = ['crypto', 'us', 'cn', 'hk', 'futures', 'global']
const SEARCH_MARKETS: readonly MarketId[] = ['cn', 'hk', 'us', 'crypto', 'futures', 'global']
const EMPTY_CLOSES: readonly number[] = []
const SORT_LABEL_KEY: Record<WatchlistSortMode, MarketLocaleKey> = { default: 'sort.default', 'pct-desc': 'sort.pctDesc', 'pct-asc': 'sort.pctAsc' }
const PLACEHOLDER_RE = /\(A股\)|\(港股\)/ // i18n-allow: 数据源占位名匹配谓词（"xx (A股)"），非 UI 文案

export const rowKey = (market: string, symbol: string): string => `${market}:${symbol}`

export function pruneRecord<T>(current: Record<string, T>, live: ReadonlySet<string>): Record<string, T> {
  let changed = false
  const next: Record<string, T> = {}
  for (const [k, v] of Object.entries(current)) { if (live.has(k)) next[k] = v; else changed = true }
  return changed ? next : current
}

export function displayTickerEqual(prev: Ticker | undefined, next: Ticker): boolean {
  return prev !== undefined && prev.symbol === next.symbol && prev.name === next.name
    && prev.price === next.price && prev.prevClose === next.prevClose && prev.changePercent === next.changePercent
}

function pctOfRow(row: Instrument, prices: Record<string, Ticker>, series: Record<string, ReferenceSeries>): number | undefined {
  const k = rowKey(row.market, row.symbol)
  return changePercent(prices[k]?.price, prices[k]?.prevClose ?? series[k]?.prevClose)
}

export function MarketSidebar({
  t, useSelection, useWatchlists, useGroups, useSortPrefs, addInstrument, removeInstrument, selectInstrument, onFold, openSettings,
  createGroup, renameGroup, deleteGroup, assignGroupMember, setActiveGroup, cycleSort, setPinned,
  updateAvailable, updateBadge, onOpenUpdater, onRestartToUpdate,
}: MarketSidebarProps) {
  const effectiveBadge: UpdateBadgeState = updateBadge ?? (updateAvailable === true ? { status: 'available', available: true } : { status: 'idle', available: false })
  const selection = useSelection(v => v.instrument)
  const watchlists = useWatchlists(v => v)
  const groupState = useGroups(v => v)
  const sortPrefs = useSortPrefs(v => v)
  const [tab, setTab] = useState<MarketTab>('watch')
  const [markets, setMarkets] = useState<MarketInfo[] | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [prices, setPrices] = useState<Record<string, Ticker>>({})
  const [series, setSeries] = useState<Record<string, ReferenceSeries>>({})
  const [draft, setDraft] = useState('')
  const [addMarket, setAddMarket] = useState<MarketId>('crypto')
  const [formFilter, setFormFilter] = useState<'all' | InstrumentForm>('all')
  const [catalogVersion, setCatalogVersion] = useState(0)
  const [groupMenuOpen, setGroupMenuOpen] = useState(false)
  const [managerOpen, setManagerOpen] = useState(false)
  const [rowGroupMenu, setRowGroupMenu] = useState<{ key: string; anchor: GroupPopoverAnchor } | null>(null)
  const colorMode = useSyncExternalStore(colorModeStore.subscribe, colorModeStore.getSnapshot)
  const syncedNames = useRef(new Map<string, string>())
  const selectedRowRef = useRef<HTMLButtonElement | null>(null)
  const keyboardPinRef = useRef<{ key: string; pinned: boolean } | null>(null)

  const activeGroupId = groupState.activeGroupId
  const activeGroup = activeGroupId !== null ? groupState.groups.find(g => g.id === activeGroupId) ?? null : null

  const reloadMarkets = useRef((): void => {})
  reloadMarkets.current = () => {
    fetchMarkets().then(infos => { setMarkets(infos); setLoadError(false); publishMarketProviders(infos) }).catch(() => setLoadError(true))
  }
  useEffect(() => { reloadMarkets.current() }, [])
  useEffect(() => subscribeTradingEvents({ routing: () => reloadMarkets.current() }), [])

  useEffect(() => {
    let cancelled = false
    for (const m of tab === 'watch' ? ALL_MARKETS : [tab]) {
      fetchSymbols(m).then(syms => {
        if (!cancelled && syms.length > 0) { setDynamicCatalog(m, syms); setCatalogVersion(v => v + 1) }
      }).catch(() => {})
    }
    return () => { cancelled = true }
  }, [tab])

  const availableMarkets = markets ?? []
  const allRows = useMemo(() => availableMarkets.flatMap(info => rowsFor(watchlists, info.id)), [markets, watchlists])
  const rows = useMemo(
    () => (activeGroupId !== null ? allRows.filter(r => r.groups?.includes(activeGroupId)) : tab === 'watch' ? allRows : rowsFor(watchlists, tab)),
    [allRows, tab, activeGroupId, watchlists],
  )
  const { pinned: pinnedRows, rest: restRows } = useMemo(
    () => orderWatchlistRows({ rows, pinned: groupState.pinned, sort: sortPrefs, pctOf: r => pctOfRow(r, prices, series), keyOf: r => rowKey(r.market, r.symbol) }),
    [rows, groupState.pinned, sortPrefs, prices, series],
  )

  useEffect(() => {
    const live = new Set(allRows.map(r => rowKey(r.market, r.symbol)))
    setPrices(c => pruneRecord(c, live))
    setSeries(c => pruneRecord(c, live))
    for (const k of syncedNames.current.keys()) if (!live.has(k)) syncedNames.current.delete(k)
  }, [allRows])

  useEffect(() => { selectedRowRef.current?.scrollIntoView?.({ block: 'nearest' }) }, [selection?.market, selection?.symbol])

  useEffect(() => {
    const act = keyboardPinRef.current
    if (act === null) return
    keyboardPinRef.current = null
    if (groupState.pinned.includes(act.key) !== act.pinned || document.activeElement !== document.body) return
    Array.from(document.querySelectorAll<HTMLElement>('[data-row-key]'))
      .find(el => el.dataset.rowKey === act.key)
      ?.querySelector<HTMLElement>('[data-pin-toggle]')?.focus()
  }, [groupState.pinned])

  const groupCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const r of allRows) for (const id of r.groups ?? []) counts.set(id, (counts.get(id) ?? 0) + 1)
    return counts
  }, [allRows])

  const rowsKey = rows.map(r => rowKey(r.market, r.symbol)).join('|')
  const residentRows = useMemo(() => rows.filter(r => isResidentPollMarket(r.market)), [rows])
  const seriesOnDemandKeyRef = useRef('')
  const pricesOnDemandKeyRef = useRef('')
  const addTarget: MarketId = tab === 'watch' ? addMarket : tab
  const activeForm: InstrumentForm | undefined = addTarget === 'crypto' && formFilter !== 'all' ? formFilter : undefined

  const suggestions = useMemo(
    () => (tab === 'watch' ? searchAllMarkets(draft, 8, activeForm) : searchSymbols(tab, draft, 8, activeForm).map(e => ({ ...e, market: tab }))),
    [tab, draft, catalogVersion, activeForm],
  )

  useEffect(() => {
    const raw = draft.trim()
    if (raw.length < 1) return
    let cancelled = false
    const timer = setTimeout(() => {
      for (const m of tab === 'watch' ? SEARCH_MARKETS : [tab]) {
        fetchSymbols(m, raw).then(items => {
          if (cancelled || items.length === 0) return
          const valid = items.filter(it => it.symbol && it.name && !PLACEHOLDER_RE.test(it.name) && (activeForm === undefined || entryForm(it) === activeForm))
          if (valid.length > 0) { updateDynamicCatalog(m, valid); setCatalogVersion(v => v + 1) }
        }).catch(() => {})
      }
    }, 200)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [draft, tab, activeForm])

  usePoll(async () => {
    const onDemand = seriesOnDemandKeyRef.current !== rowsKey
    seriesOnDemandKeyRef.current = rowsKey
    const targets = onDemand ? rows : residentRows
    if (targets.length === 0) return
    const now = Date.now()
    await Promise.all(targets.map(async row => {
      const key = rowKey(row.market, row.symbol)
      const cached = series[key]
      if (cached?.mode === 'daily' && now - cached.fetchedAt < SERIES_TTL_MS) return
      const candidates = cached?.mode === 'intraday' && cached.interval !== undefined ? [cached.interval] : intradayCandidates(row.market)
      let storedIntraday = false
      for (const interval of candidates) {
        try {
          const req = intradayRequest(row.market, interval)
          const picked = selectIntradaySeries(row.market, await fetchKlines(row.market, row.symbol, req.interval, req.limit))
          if (picked.closes.length === 0) throw new Error('empty intraday series')
          setSeries(c => ({ ...c, [key]: { closes: picked.closes, ...(picked.xFractions !== undefined ? { xFractions: picked.xFractions } : {}), prevClose: c[key]?.prevClose, fetchedAt: Date.now(), mode: 'intraday', interval } }))
          storedIntraday = true
          break
        } catch { /* try next */ }
      }
      if (!storedIntraday) {
        try {
          const daily = await fetchKlines(row.market, row.symbol, '1d', DAILY_FALLBACK_LIMIT)
          if (daily.length > 0) {
            setSeries(c => ({ ...c, [key]: { closes: daily.map(k => k.close), prevClose: daily.length >= 2 ? daily[daily.length - 2]?.close : c[key]?.prevClose, fetchedAt: Date.now(), mode: 'daily' } }))
          }
        } catch { /* ignore */ }
      }
      if (prices[key] === undefined || prices[key].prevClose !== undefined || series[key]?.prevClose !== undefined) return
      try {
        const pair = await fetchKlines(row.market, row.symbol, '1d', 2)
        const prevClose = pair.length >= 2 ? pair[pair.length - 2]?.close : undefined
        if (prevClose !== undefined) setSeries(c => (c[key] === undefined ? c : { ...c, [key]: { ...c[key]!, prevClose } }))
      } catch { /* retry next */ }
    }))
  }, SERIES_POLL_MS, [rowsKey])

  usePoll(async () => {
    const onDemand = pricesOnDemandKeyRef.current !== rowsKey
    pricesOnDemandKeyRef.current = rowsKey
    const targets = onDemand ? rows : residentRows
    if (targets.length === 0) return
    const byMarket = new Map<MarketId, string[]>()
    const rowByKey = new Map<string, Instrument>()
    for (const r of targets) {
      rowByKey.set(rowKey(r.market, r.symbol), r)
      const list = byMarket.get(r.market) ?? []
      list.push(r.symbol)
      byMarket.set(r.market, list)
    }
    const next: Record<string, Ticker> = {}
    const dynamicUpdates = new Map<MarketId, Array<{ symbol: string; name: string }>>()
    const batches: Array<{ market: MarketId; symbols: string[] }> = []
    for (const [market, symbols] of byMarket.entries()) {
      for (let i = 0; i < symbols.length; i += TICKERS_CHUNK) batches.push({ market, symbols: symbols.slice(i, i + TICKERS_CHUNK) })
    }
    await Promise.all(batches.map(async ({ market, symbols }) => {
      try {
        const outcome = await fetchTickers(market, symbols)
        for (const [symbol, res] of Object.entries(outcome)) {
          if (!res.ok) continue
          const key = rowKey(market, symbol)
          next[key] = res.ticker
          const name = res.ticker.name
          if (!name || name === symbol || PLACEHOLDER_RE.test(name) || syncedNames.current.get(key) === name) continue
          syncedNames.current.set(key, name)
          const list = dynamicUpdates.get(market) ?? []
          list.push({ symbol, name })
          dynamicUpdates.set(market, list)
          const existing = rowByKey.get(key)
          if (existing && (!existing.name || existing.name === symbol || PLACEHOLDER_RE.test(existing.name))) addInstrument(market, { market, symbol, name })
        }
      } catch { /* retry next */ }
    }))
    if (Object.keys(next).length > 0) {
      setPrices(c => {
        let changed = false
        const merged = { ...c }
        for (const [k, tk] of Object.entries(next)) if (!displayTickerEqual(c[k], tk)) { merged[k] = tk; changed = true }
        return changed ? merged : c
      })
    }
    if (dynamicUpdates.size > 0) {
      for (const [m, entries] of dynamicUpdates.entries()) updateDynamicCatalog(m, entries)
      setCatalogVersion(v => v + 1)
    }
  }, PRICE_POLL_MS, [rowsKey])

  const tabs: { id: MarketTab; label: string }[] = [
    { id: 'watch', label: t('tab.watch') },
    ...availableMarkets.map(info => ({ id: info.id as MarketTab, label: t(MARKET_TAB_KEY[info.id]) })),
  ]

  const createGroupFromMenu = async (name: string): Promise<GroupCreateOutcome> => {
    const result = await createGroup(name)
    if (result.ok) { setActiveGroup(result.group.id); setTab('watch'); return 'created' }
    return result.reason === 'duplicate' ? 'duplicate' : 'failed'
  }

  const submitAdd = (market: MarketId, symbol: string, name: string | undefined, meta: InstrumentMeta = {}): void => {
    const item: Instrument = {
      market, symbol,
      ...(name !== undefined ? { name } : {}),
      ...(meta.form !== undefined ? { form: meta.form } : {}),
      ...(meta.assetClass !== undefined ? { assetClass: meta.assetClass } : {}),
      ...(activeGroupId !== null ? { groups: [activeGroupId] } : {}),
    }
    addInstrument(market, item)
    if (activeGroupId !== null) void assignGroupMember(activeGroupId, market, symbol, true, name)
    selectInstrument(item)
    if (activeGroupId === null && tab !== 'watch' && tab !== market) setTab(market)
    setDraft('')
  }

  const renderSortButton = (zone: WatchlistSortZone, mode: WatchlistSortMode) => (
    <button type="button" className={css.sortBtn} data-sort-zone={zone} data-sort-mode={mode} aria-label={t(SORT_LABEL_KEY[mode])} title={t(SORT_LABEL_KEY[mode])} onClick={() => cycleSort(zone)}>
      <span className={css.sortBtnLabel}>{t('header.priceChange')}</span>
      {mode !== 'default' && <IconChevronDown size={10} />}
    </button>
  )

  const renderRow = (row: Instrument, isPinned: boolean) => {
    const key = rowKey(row.market, row.symbol)
    const ticker = prices[key]
    const ref = series[key]
    const pct = pctOfRow(row, prices, series)
    const selected = selection !== null && selection.market === row.market && selection.symbol === row.symbol
    const memberOf = row.groups ?? []
    const rowGroupOpen = rowGroupMenu !== null && rowGroupMenu.key === key
    const formBadge = formBadgeKey(row, resolveAssetClass(row.market, row))
    const col = directionColor(pct ?? 0, colorMode)
    return (
      <button
        key={key} ref={selected ? selectedRowRef : undefined} type="button" role="option" aria-selected={selected}
        className={css.row} data-row-key={key} data-pinned={isPinned ? 'true' : undefined} data-selected={selected ? 'true' : undefined}
        title={t('row.select')} onClick={() => selectInstrument(row)}
      >
        <span className={css.idents}>
          <span className={css.name}>{resolveDisplayName(row, ticker, row.symbol)}</span>
          <span className={css.codeRow}>
            <span className={css.code}>{row.symbol}</span>
            {formBadge !== null && <span className={css.formBadge}>{t(formBadge)}</span>}
            {(tab === 'watch' || activeGroupId !== null) && <span className={css.marketTag}>{t(MARKET_TAB_KEY[row.market])}</span>}
          </span>
        </span>
        <span className={css.spark}>
          <Sparkline values={ref?.closes ?? EMPTY_CLOSES} {...(ref?.xFractions !== undefined ? { xFractions: ref.xFractions } : {})} width={56} height={22} up={(pct ?? 0) >= 0} colorMode={colorMode} />
        </span>
        <span className={css.quote}>
          <span className={css.price} style={{ color: col }}>{fmtPrice(ticker?.price)}</span>
          <span className={css.pct} style={{ color: col }}>{fmtPercent(pct)}</span>
        </span>
        <span
          role="button" tabIndex={0} data-pin-toggle="true" aria-pressed={isPinned}
          aria-label={t(isPinned ? 'row.unpin' : 'row.pin')} title={t(isPinned ? 'row.unpin' : 'row.pin')} className={css.pinBtn}
          onClick={e => { e.stopPropagation(); void setPinned(key, !isPinned) }}
          onKeyDown={e => {
            if (e.key !== 'Enter' && e.key !== ' ') return
            e.preventDefault(); e.stopPropagation()
            keyboardPinRef.current = { key, pinned: !isPinned }
            void setPinned(key, !isPinned)
          }}
        >
          <IconPin size={13} pressed={isPinned} />
        </span>
        <span
          role="button" aria-haspopup="menu" aria-expanded={rowGroupOpen} aria-label={t('row.group')} title={t('row.group')} className={css.rowGroupBtn}
          onClick={e => {
            e.stopPropagation(); setGroupMenuOpen(false)
            const r = e.currentTarget.getBoundingClientRect()
            setRowGroupMenu(c => (c !== null && c.key === key ? null : { key, anchor: { top: r.top, bottom: r.bottom, right: r.right } }))
          }}
        >
          <IconFolder size={13} />
        </span>
        {rowGroupOpen && (
          <GroupMembershipPopover
            t={t} groups={groupState.groups} memberOf={memberOf} anchor={rowGroupMenu.anchor}
            onToggle={(gid, member) => { void assignGroupMember(gid, row.market, row.symbol, member, row.name) }}
            onClose={() => setRowGroupMenu(null)}
          />
        )}
        <span
          role="button" aria-label={t(activeGroupId !== null ? 'group.remove' : 'row.remove')} title={t(activeGroupId !== null ? 'group.remove' : 'row.remove')} className={css.remove}
          onClick={e => {
            e.stopPropagation()
            if (activeGroupId !== null) void assignGroupMember(activeGroupId, row.market, row.symbol, false, row.name)
            else removeInstrument(row.market, row.symbol)
          }}
        >
          ✕
        </span>
      </button>
    )
  }

  const updateTitleKey: MarketLocaleKey = effectiveBadge.status === 'updating' ? 'entry.updating'
    : effectiveBadge.status === 'available' ? 'entry.updateAvailable'
      : effectiveBadge.status === 'ready' ? 'entry.updateReadyTitle' : 'entry.update'

  return (
    <div className={css.root} data-dshtrading-market-sidebar="">
      <div className={css.topBar}>
        <button type="button" className={css.titleGroup} title={activeGroup?.name ?? t('tab.watch')} aria-haspopup="menu" aria-expanded={groupMenuOpen} onClick={() => { setGroupMenuOpen(o => !o); setRowGroupMenu(null) }}>
          <span>{activeGroup?.name ?? t('tab.watch')}</span><IconChevronDown size={12} />
        </button>
        {onFold !== undefined && (
          <button type="button" className={css.foldBtn} aria-label={t('sidebar.fold')} title={t('sidebar.fold')} onClick={onFold}><IconFoldPanel size={15} /></button>
        )}
      </div>
      {groupMenuOpen && (
        <GroupMenu
          t={t} groups={groupState.groups} activeGroupId={activeGroupId} allCount={allRows.length} countOf={id => groupCounts.get(id) ?? 0}
          onSelect={id => { setActiveGroup(id); setTab('watch'); setDraft('') }}
          onCreate={createGroupFromMenu} onOpenManager={() => { setManagerOpen(true); setRowGroupMenu(null) }} onClose={() => setGroupMenuOpen(false)}
        />
      )}

      <div className={css.tabs} role="tablist" aria-label={t('sidebar.markets')} data-muted={activeGroupId !== null ? 'true' : undefined}>
        {tabs.map(entry => (
          <button
            key={entry.id} type="button" role="tab" aria-selected={entry.id === tab && activeGroupId === null}
            className={css.tab} data-active={entry.id === tab && activeGroupId === null ? 'true' : undefined}
            onClick={() => { setTab(entry.id); setDraft(''); if (activeGroupId !== null) setActiveGroup(null); setRowGroupMenu(null) }}
          >
            {entry.label}
          </button>
        ))}
      </div>

      {loadError && (
        <div className={css.error}>
          <div>{t('sidebar.loadFailed')}</div>
          <button type="button" onClick={() => reloadMarkets.current()}>{t('sidebar.retry')}</button>
        </div>
      )}

      <form
        className={css.addRow}
        onSubmit={e => {
          e.preventDefault()
          const rawDraft = draft.trim()
          if (rawDraft === '') return
          const raw = rawDraft.toUpperCase()
          const match = suggestions.find(s => s.symbol.toUpperCase() === raw || s.name?.toUpperCase() === raw)
            ?? suggestions.find(s => s.symbol.toUpperCase().startsWith(raw) || s.name?.toUpperCase().startsWith(raw))
            ?? suggestions[0]
          if (match) { submitAdd(match.market ?? addTarget, match.symbol, match.name, entryMeta(match.market ?? addTarget, match)); return }
          if (/[\u4e00-\u9fa5]/.test(rawDraft)) return
          const sym = normalizeSymbolInput(addTarget, rawDraft)
          submitAdd(addTarget, sym, undefined, entryMeta(addTarget, { symbol: sym }))
        }}
      >
        {tab === 'watch' && (
          <button type="button" className={css.addMarketToggle} title={t('sidebar.addMarketHint')} onClick={() => setAddMarket(ALL_MARKETS[(ALL_MARKETS.indexOf(addMarket) + 1) % ALL_MARKETS.length] ?? 'crypto')}>
            {t(MARKET_TAB_KEY[addMarket])}
          </button>
        )}
        {addTarget === 'crypto' && (
          <button
            type="button" className={css.addMarketToggle} data-form-filter={formFilter} aria-label={t('form.filter.aria')} title={t('form.filter.hint')}
            onClick={() => setFormFilter(c => (c === 'all' ? 'spot' : c === 'spot' ? 'perp' : 'all'))}
          >
            {t(formFilter === 'all' ? 'form.filter.all' : formFilter === 'spot' ? 'form.filter.spot' : 'form.filter.perp')}
          </button>
        )}
        <input className={css.addInput} value={draft} placeholder={t('sidebar.addPlaceholder')} onChange={e => setDraft(e.target.value)} />
        <button className={css.addButton} type="submit" disabled={draft.trim() === ''}>{t('sidebar.add')}</button>
        {suggestions.length > 0 && (
          <div className={css.suggestions} role="listbox" aria-label={t('sidebar.addPlaceholder')}>
            {suggestions.map(entry => {
              const badge = formBadgeKey(entry, resolveAssetClass(entry.market, entry))
              return (
                <button
                  key={`${entry.market}:${entry.symbol}`} type="button" role="option" aria-selected={false} className={css.suggestion}
                  onMouseDown={e => e.preventDefault()} onClick={() => submitAdd(entry.market, entry.symbol, entry.name, entryMeta(entry.market, entry))}
                >
                  <span className={css.suggestionSymbol}>{entry.symbol}</span>
                  {badge !== null && <span className={css.formBadge}>{t(badge)}</span>}
                  <span className={css.suggestionName}>{entry.name}</span>
                  <span className={css.suggestionMarket}>{t(MARKET_TAB_KEY[entry.market])}</span>
                </button>
              )
            })}
          </div>
        )}
      </form>

      <div className={css.listHeader}>
        <span>{t('header.symbol')}</span>
        <span className={css.listHeaderColCenter}>{t('header.trend')}</span>
        {renderSortButton('rows', sortPrefs.rows)}
      </div>

      {rows.length === 0 && !loadError ? (
        <div className={css.empty}>{t(activeGroupId !== null ? 'group.emptyHint' : tab === 'watch' ? 'sidebar.emptyHint' : 'sidebar.empty')}</div>
      ) : (
        <div className={css.list} role="listbox" aria-label={t('sidebar.markets')}>
          {pinnedRows.length > 0 && (
            <div role="group" aria-label={t('pinned.title')}>
              <div className={cx(css.listHeader, css.pinnedHeader)} data-pinned-header="true">
                <span className={css.pinnedTitle}>{t('pinned.title')}</span>
                {renderSortButton('pinned', sortPrefs.pinned)}
              </div>
              {pinnedRows.map(r => renderRow(r, true))}
            </div>
          )}
          {pinnedRows.length > 0 && restRows.length > 0 && <div className={css.pinnedDivider} data-pinned-divider="true" aria-hidden="true" />}
          {restRows.map(r => renderRow(r, false))}
        </div>
      )}

      {managerOpen && (
        <WatchlistManager
          t={t} useWatchlists={useWatchlists} useWatchlistGroups={useGroups}
          addInstrument={addInstrument} removeInstrument={removeInstrument}
          createGroup={createGroup} renameGroup={renameGroup} deleteGroup={deleteGroup}
          assignGroupMember={assignGroupMember} onClose={() => setManagerOpen(false)}
        />
      )}

      {effectiveBadge.status === 'ready' && (
        <div className={css.updateReadyBar}>
          <button type="button" className={css.updateReadyInfo} title={t('entry.updateReadyTitle')} onClick={() => onOpenUpdater?.()}>
            <IconUpdate size={14} />
            <span className={css.updateReadyText}>
              {effectiveBadge.version !== undefined ? t('entry.updateReady', { version: effectiveBadge.version }) : t('entry.updateReadyGeneric')}
            </span>
          </button>
          {onRestartToUpdate !== undefined && <button type="button" className={css.updateReadyBtn} onClick={onRestartToUpdate}>{t('entry.restartNow')}</button>}
        </div>
      )}

      <div className={css.footBar}>
        <button
          type="button" className={cx(css.footBtn, css.updateBtn)}
          data-available={effectiveBadge.status === 'available' ? 'true' : undefined} data-status={effectiveBadge.status}
          aria-label={t('entry.update')} title={t(updateTitleKey)} onClick={() => onOpenUpdater?.()}
        >
          <IconUpdate size={15} />
          <span>{t(effectiveBadge.status === 'updating' ? 'entry.updating' : effectiveBadge.status === 'available' ? 'entry.updateAvailable' : 'entry.update')}</span>
        </button>
        <button type="button" className={css.footBtn} aria-label={t('entry.settings')} title={t('entry.settings')} onClick={openSettings}>
          <IconSettings size={15} /><span>{t('entry.settings')}</span>
        </button>
      </div>
    </div>
  )
}
