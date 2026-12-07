/**
 * Unified holdings & trading ledger panel (right rail tab): positions, multi-currency summary,
 * closed-round history, orders, fills, balances, and staged confirmation / manual edit dialogs.
 */
import { Fragment, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { fetchTradeOpenOrders, fetchTradeFills, fetchTradeBalances, type TradeRowsReason } from './api.ts'
import { IconChevronRight, IconClose, IconPlus, IconWallet } from './icons.tsx'
import { HOLDINGS_BASE_CURRENCIES, HOLDINGS_MARKETS, MARKET_DEFAULT_CURRENCY, isHoldingMarket } from './holdings-types.ts'
import type { Holding, HoldingMarket, NewHolding, NewHoldingInput, PositionOrigin, TaggedPosition } from './holdings-types.ts'
import type { AccountBalance, MarketId, Order, TradeFill } from './types.ts'
import { colorModeStore, type ColorMode } from './color-mode.ts'
import type { MarketLocaleKey } from './contract.ts'
import { directionColor, fmtPercent, fmtPrice } from './format.ts'
import { aggregateHoldings, isCashPosition, type HoldingDetailRow, type HoldingSummaryRow } from './holdings-aggregate.ts'
import { MARKET_TAB_KEY } from './market-vocab.ts'
import { residentTargetKeys } from './quote-budget.ts'
import { convertUsdToBase, derivePositionRounds, type SymbolRoundHistory } from './position-rounds.ts'
import { paperTradingStore } from './paper-trading-store.ts'
import {
  holdingsActions, holdingsBaseStore, holdingsDataStore, refreshFx, refreshLiveTagged, refreshM2mPrices,
  reloadHoldingsBook, setHoldingsBaseCurrency, stagedHoldings, subscribeTradingEventsHoldings,
} from './holdings-store.ts'
import { tradeModeStore, writeTradeMode } from './trade-mode-store.ts'
import { useEscapeKey } from './ui-kit.tsx'
import css from './holdings-panel.module.css'

export type HoldingsPanelTranslate = (key: MarketLocaleKey, params?: Record<string, unknown>) => string
export interface HoldingsPanelProps { t: HoldingsPanelTranslate; onClose: () => void }

type PanelTab = 'positions' | 'summary' | 'orders' | 'fills' | 'balances'
type OriginFilter = 'all' | PositionOrigin
type HoldingsBaseCurrencyType = Parameters<typeof setHoldingsBaseCurrency>[0]
interface MarketTaggedRow<T> { market: MarketId; row: T }

const ORIGIN_BADGE_KEY: Record<PositionOrigin, MarketLocaleKey> = {
  paper: 'trade.holdings.badge.paper', live: 'trade.holdings.badge.live', imported: 'trade.holdings.badge.imported',
}
const TAB_LABEL_KEY: Record<PanelTab, MarketLocaleKey> = {
  positions: 'trade.tab.positions', summary: 'trade.tab.summary', orders: 'trade.tab.orders', fills: 'trade.tab.fills', balances: 'trade.tab.balances',
}
const ORIGIN_FILTERS: ReadonlyArray<readonly [OriginFilter, MarketLocaleKey]> = [
  ['all', 'trade.holdings.filter.all'], ['imported', 'trade.holdings.filter.real'],
  ['paper', 'trade.holdings.filter.sim'], ['live', 'trade.holdings.filter.live'],
]

const fmtDay = (ts: number): string => new Date(ts).toLocaleDateString()
const signedPrice = (v: number): string => `${v >= 0 ? '+' : ''}${fmtPrice(v)}`

function OriginBadge({ origin, t }: { origin: PositionOrigin; t: HoldingsPanelTranslate }): React.JSX.Element {
  return <span className={css.originBadge} data-origin={origin}>{t(ORIGIN_BADGE_KEY[origin])}</span>
}

function EmptyHint({ text }: { text: string }): React.JSX.Element {
  return <div className={css.empty}><IconWallet size={26} /><span>{text}</span></div>
}

function MarketBadge({ market, t }: { market: MarketId | undefined; t: HoldingsPanelTranslate }): React.JSX.Element {
  return <span className={css.marketLabel}>{market === undefined ? t('trade.holdings.unknownMarket') : t(MARKET_TAB_KEY[market])}</span>
}

function useDelayedUnmount(open: boolean, ms = 160): boolean {
  const [mounted, setMounted] = useState(open)
  useEffect(() => {
    if (open) { setMounted(true); return }
    const timer = setTimeout(() => setMounted(false), ms)
    return () => clearTimeout(timer)
  }, [open, ms])
  return mounted
}

interface HoldingDraft { market: HoldingMarket; symbol: string; size: string; entryPrice: string; account: string; kind: 'real' | 'sim' }

function draftFromHolding(h: Holding): HoldingDraft {
  return { market: h.market, symbol: h.symbol, size: String(h.size), entryPrice: h.entryPrice !== undefined ? String(h.entryPrice) : '', account: h.account, kind: h.kind }
}

function draftToNewHolding(draft: HoldingDraft): NewHoldingInput | null {
  const symbol = draft.symbol.trim()
  const size = Number(draft.size)
  if (symbol === '' || !Number.isFinite(size) || size <= 0) return null
  const entryPrice = draft.entryPrice.trim() === '' ? undefined : Number(draft.entryPrice)
  if (entryPrice !== undefined && (!Number.isFinite(entryPrice) || entryPrice <= 0)) return null
  const account = draft.account.trim()
  return {
    market: draft.market, symbol, side: 'long', size,
    ...(entryPrice !== undefined ? { entryPrice } : {}),
    ...(account !== '' ? { account } : {}),
    kind: draft.kind,
  }
}

function HoldingDraftFields({ t, draft, onChange }: { t: HoldingsPanelTranslate; draft: HoldingDraft; onChange: (next: HoldingDraft) => void }): React.JSX.Element {
  return (
    <div className={css.formGrid}>
      <label className={css.formField}>
        <span>{t('trade.holdings.field.market')}</span>
        <select value={draft.market} onChange={e => onChange({ ...draft, market: e.target.value as HoldingMarket })}>
          {(['crypto', 'us', 'cn', 'hk'] as const).map(m => <option key={m} value={m}>{t(MARKET_TAB_KEY[m])}</option>)}
        </select>
      </label>
      <label className={css.formField}>
        <span>{t('trade.symbol')}</span>
        <input value={draft.symbol} placeholder="AAPL / 002714.SZ / BTCUSDT" onChange={e => onChange({ ...draft, symbol: e.target.value })} />
      </label>
      <label className={css.formField}>
        <span>{t('trade.size')}</span>
        <input type="number" min="0" step="any" value={draft.size} onChange={e => onChange({ ...draft, size: e.target.value })} />
      </label>
      <label className={css.formField}>
        <span>{t('trade.entryPrice')}</span>
        <input type="number" min="0" step="any" value={draft.entryPrice} placeholder={t('trade.holdings.field.entryPriceHint')} onChange={e => onChange({ ...draft, entryPrice: e.target.value })} />
      </label>
      <label className={css.formField}>
        <span>{t('trade.holdings.account')}</span>
        <input value={draft.account} placeholder={t('trade.holdings.defaultAccount')} onChange={e => onChange({ ...draft, account: e.target.value })} />
      </label>
      <label className={css.formField}>
        <span>{t('trade.holdings.field.kind')}</span>
        <select value={draft.kind} onChange={e => onChange({ ...draft, kind: e.target.value as 'real' | 'sim' })}>
          <option value="real">{t('trade.holdings.kind.real')}</option>
          <option value="sim">{t('trade.holdings.kind.sim')}</option>
        </select>
      </label>
    </div>
  )
}

function HoldingFormDialog({ t, title, initial, open, onSubmit, onClose }: {
  t: HoldingsPanelTranslate; title: string; initial: HoldingDraft; open: boolean; onSubmit: (draft: HoldingDraft) => Promise<boolean>; onClose: () => void
}): React.JSX.Element | null {
  const mounted = useDelayedUnmount(open)
  useEscapeKey(open, onClose)
  const [draft, setDraft] = useState<HoldingDraft>(initial)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => { if (open) { setDraft(initial); setBusy(false); setFailed(false) } }, [open])
  if (!mounted) return null
  return (
    <div className={css.dialogOverlay} role="dialog" aria-label={title} data-state={open ? 'open' : 'closed'} onClick={onClose}>
      <div className={css.dialog} onClick={e => e.stopPropagation()}>
        <div className={css.dialogTitle}>{title}</div>
        <HoldingDraftFields t={t} draft={draft} onChange={setDraft} />
        {failed && <div className={css.dialogError}>{t('trade.holdings.actionFailed')}</div>}
        <div className={css.dialogActions}>
          <button type="button" className={css.cancelBtn} onClick={onClose}>{t('trade.holdings.cancel')}</button>
          <button
            type="button" className={css.primaryBtn} disabled={draftToNewHolding(draft) === null || busy}
            onClick={() => {
              setBusy(true); setFailed(false)
              void onSubmit(draft).then(ok => { setBusy(false); if (ok) onClose(); else setFailed(true) })
            }}
          >
            {t('trade.holdings.save')}
          </button>
        </div>
      </div>
    </div>
  )
}

function StagedConfirmDialog({ t, staged, open, onClose }: { t: HoldingsPanelTranslate; staged: Holding[]; open: boolean; onClose: () => void }): React.JSX.Element | null {
  const mounted = useDelayedUnmount(open)
  useEscapeKey(open, onClose)
  const [drafts, setDrafts] = useState<Record<string, HoldingDraft>>(() => Object.fromEntries(staged.map(h => [h.id, draftFromHolding(h)])))
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => { if (open) setDrafts(Object.fromEntries(staged.map(h => [h.id, draftFromHolding(h)]))) }, [open])
  if (!mounted) return null
  const rows = staged.filter(h => drafts[h.id] !== undefined)
  const invalid = rows.some(h => draftToNewHolding(drafts[h.id]!) === null)
  const run = (fn: () => Promise<boolean>): void => {
    setBusy(true); setFailed(false)
    void fn().then(ok => { setBusy(false); if (ok) onClose(); else setFailed(true) })
  }
  return (
    <div className={css.dialogOverlay} role="dialog" aria-label={t('trade.holdings.confirm.title')} data-state={open ? 'open' : 'closed'} onClick={onClose}>
      <div className={css.dialog} data-wide="true" onClick={e => e.stopPropagation()}>
        <div className={css.dialogTitle}>{t('trade.holdings.confirm.title')}</div>
        <div className={css.confirmList}>
          {rows.map(h => (
            <div key={h.id} className={css.confirmRow}>
              <HoldingDraftFields t={t} draft={drafts[h.id]!} onChange={next => setDrafts(p => ({ ...p, [h.id]: next }))} />
              <button
                type="button" className={css.cancelBtn} disabled={busy} title={t('trade.holdings.discardOne')}
                onClick={() => {
                  setDrafts(p => { const n = { ...p }; delete n[h.id]; return n })
                  void holdingsActions.discard([h.id])
                }}
              >
                {t('trade.holdings.discardOne')}
              </button>
            </div>
          ))}
        </div>
        {failed && <div className={css.dialogError}>{t('trade.holdings.actionFailed')}</div>}
        <div className={css.dialogActions}>
          <button type="button" className={css.cancelBtn} disabled={busy} onClick={() => run(() => holdingsActions.discard(rows.map(h => h.id)))}>{t('trade.holdings.discardAll')}</button>
          <button
            type="button" className={css.primaryBtn} disabled={busy || invalid || rows.length === 0}
            onClick={() => {
              const edits: Record<string, Partial<NewHolding>> = {}
              for (const h of rows) { const p = draftToNewHolding(drafts[h.id]!); if (p !== null) edits[h.id] = p }
              run(() => holdingsActions.confirm(rows.map(h => h.id), edits))
            }}
          >
            {t('trade.holdings.confirm.all')}
          </button>
        </div>
      </div>
    </div>
  )
}

function OrderListRow({ order, market, t, colorMode }: { order: Order; market?: MarketId; t: HoldingsPanelTranslate; colorMode: ColorMode }): React.JSX.Element {
  return (
    <div className={css.listRow}>
      <div className={css.listMain}>
        <div className={css.listTitle}>
          <span>{order.symbol}</span>
          {market !== undefined && <MarketBadge market={market} t={t} />}
          <span style={{ color: directionColor(order.side === 'buy' ? 1 : -1, colorMode) }}>{t(order.side === 'buy' ? 'trade.buy' : 'trade.sell')}</span>
          <span style={{ color: 'var(--dsw-futu-text-muted)', fontWeight: 400 }}>{t(order.type === 'market' ? 'trade.market' : 'trade.limit')}</span>
        </div>
        <div className={css.listMeta}>
          <span>{t('trade.price')} {order.price !== undefined ? fmtPrice(order.price) : '—'}</span>
          <span>{t('trade.size')} {order.quantity}</span>
          <span>{t('trade.filled')} {order.filledQuantity ?? 0}</span>
        </div>
      </div>
    </div>
  )
}

function FillListRow({ fill, market, t, colorMode }: { fill: TradeFill; market?: MarketId; t: HoldingsPanelTranslate; colorMode: ColorMode }): React.JSX.Element {
  return (
    <div className={css.listRow}>
      <div className={css.listMain}>
        <div className={css.listTitle}><span className={css.timeCell}>{new Date(fill.timestamp).toLocaleString()}</span></div>
        <div className={css.listMeta}>
          <span className={css.assetCell}>{fill.symbol}</span>
          {market !== undefined && <MarketBadge market={market} t={t} />}
          <span style={{ color: directionColor(fill.side === 'buy' ? 1 : -1, colorMode) }}>{t(fill.side === 'buy' ? 'trade.buy' : 'trade.sell')}</span>
          <span>{fmtPrice(fill.price)}</span>
          <span>× {fill.amount}</span>
        </div>
      </div>
    </div>
  )
}

function BalanceListRow({ b, market, t }: { b: AccountBalance; market?: MarketId; t: HoldingsPanelTranslate }): React.JSX.Element {
  return (
    <div className={css.listRow}>
      <div className={css.listMain}>
        <div className={css.listTitle}><span className={css.assetCell}>{b.asset}</span>{market !== undefined && <MarketBadge market={market} t={t} />}</div>
        <div className={css.listMeta}>
          <span>{t('trade.drawer.available')} {fmtPrice(b.free)}</span>
          <span>{t('trade.drawer.locked')} {fmtPrice(b.locked)}</span>
          <span>{t('trade.drawer.total')} {fmtPrice(b.free + b.locked)}</span>
        </div>
      </div>
    </div>
  )
}

function aggregateDegradedHint(reasons: TradeRowsReason[], t: HoldingsPanelTranslate): string {
  return t(reasons.length > 0 && reasons.every(r => r === 'no-trade-service') ? 'trade.noTradeService' : 'trade.credentialHint')
}

export function HoldingsPanel({ t, onClose }: HoldingsPanelProps): React.JSX.Element {
  const [activeTab, setActiveTab] = useState<PanelTab>('positions')
  const [originFilter, setOriginFilter] = useState<OriginFilter>('all')
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const [editingHolding, setEditingHolding] = useState<TaggedPosition | null>(null)
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(new Set())

  const data = useSyncExternalStore(holdingsDataStore.subscribe, holdingsDataStore.getSnapshot)
  const baseCurrency = useSyncExternalStore(holdingsBaseStore.subscribe, holdingsBaseStore.getSnapshot)
  const tradeMode = useSyncExternalStore(tradeModeStore.subscribe, tradeModeStore.getSnapshot)
  const colorMode = useSyncExternalStore(colorModeStore.subscribe, colorModeStore.getSnapshot)
  const [paperTick, setPaperTick] = useState(0)
  useEffect(() => paperTradingStore.subscribe(() => setPaperTick(v => v + 1)), [])
  useEffect(() => { void reloadHoldingsBook(); return subscribeTradingEventsHoldings() }, [])

  const taggedPositions = useMemo<TaggedPosition[]>(() => {
    void paperTick
    const paperRows = paperTradingStore.getPositions().map((p): TaggedPosition => ({
      ...p, origin: 'paper', kind: 'sim', market: p.market, account: t('trade.holdings.paperAccount'),
      ...(p.market !== undefined ? { currency: MARKET_DEFAULT_CURRENCY[p.market] } : {}),
    }))
    const importedRows = (data.book?.holdings ?? []).map((h: Holding): TaggedPosition => ({
      symbol: h.symbol, side: h.side, size: h.size, timestamp: h.updatedAt, origin: 'imported', kind: h.kind, market: h.market, account: h.account, holdingId: h.id,
      ...(h.entryPrice !== undefined ? { entryPrice: h.entryPrice } : {}),
      ...(h.currency !== undefined ? { currency: h.currency } : {}),
    }))
    return [...paperRows, ...data.liveTagged, ...importedRows]
  }, [paperTick, data.liveTagged, data.book, t])

  const m2mTargetsKey = useMemo(() => {
    const keys = new Set<string>()
    for (const p of taggedPositions) if (p.market !== undefined && !isCashPosition(p)) keys.add(`${p.market}:${p.symbol}`)
    return [...keys].sort().join(',')
  }, [taggedPositions])

  useEffect(() => {
    void refreshLiveTagged()
    const timer = setInterval(() => { void refreshLiveTagged() }, 30000)
    return () => clearInterval(timer)
  }, [])

  const m2mOnDemandKeyRef = useRef('')
  useEffect(() => {
    const tick = (): void => {
      const onDemand = m2mOnDemandKeyRef.current !== m2mTargetsKey
      m2mOnDemandKeyRef.current = m2mTargetsKey
      void refreshM2mPrices(onDemand ? m2mTargetsKey : residentTargetKeys(m2mTargetsKey))
    }
    tick()
    const timer = setInterval(tick, 30000)
    return () => clearInterval(timer)
  }, [m2mTargetsKey])

  useEffect(() => { void refreshFx(baseCurrency) }, [baseCurrency])

  const [liveOrders, setLiveOrders] = useState<MarketTaggedRow<Order>[] | null>(null)
  const [ordersReasons, setOrdersReasons] = useState<TradeRowsReason[]>([])
  const [liveFills, setLiveFills] = useState<MarketTaggedRow<TradeFill>[] | null>(null)
  const [liveBalances, setLiveBalances] = useState<MarketTaggedRow<AccountBalance>[] | null>(null)
  const [balancesReasons, setBalancesReasons] = useState<TradeRowsReason[]>([])

  useEffect(() => {
    if (tradeMode !== 'live' || (activeTab !== 'orders' && activeTab !== 'fills' && activeTab !== 'balances')) return
    let cancelled = false
    const tick = (): void => {
      if (activeTab === 'orders') {
        void Promise.all(HOLDINGS_MARKETS.map(async m => ({ m, ...(await fetchTradeOpenOrders(m)) }))).then(per => {
          if (cancelled) return
          setOrdersReasons(per.map(p => p.reason))
          setLiveOrders(per.flatMap(p => (p.rows ?? []).map(row => ({ market: p.m, row }))))
        })
      } else if (activeTab === 'fills') {
        void Promise.all(HOLDINGS_MARKETS.map(async m => ({ m, ...(await fetchTradeFills(m)) }))).then(per => {
          if (!cancelled) setLiveFills(per.flatMap(p => (p.rows ?? []).map(row => ({ market: p.m, row }))))
        })
      } else {
        void Promise.all(HOLDINGS_MARKETS.map(async m => ({ m, ...(await fetchTradeBalances(m)) }))).then(per => {
          if (cancelled) return
          setBalancesReasons(per.map(p => p.reason))
          setLiveBalances(per.flatMap(p => (p.rows ?? []).map(row => ({ market: p.m, row }))))
        })
      }
    }
    tick()
    const timer = setInterval(tick, 30000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [activeTab, tradeMode])

  const aggregation = useMemo(() => aggregateHoldings(taggedPositions, data.prices, data.fx ?? undefined), [taggedPositions, data.prices, data.fx])
  const roundsOutcome = useMemo(() => { void paperTick; return derivePositionRounds(paperTradingStore.getFills()) }, [paperTick])
  const realizedBase = useMemo(() => convertUsdToBase(roundsOutcome.totalRealizedPnl, data.fx ?? undefined), [roundsOutcome, data.fx])
  const realizedRatio = roundsOutcome.totalRealizedCost > 0 ? roundsOutcome.totalRealizedPnl / roundsOutcome.totalRealizedCost : undefined
  const filteredRows = useMemo(() => (originFilter === 'all' ? aggregation.rows : aggregation.rows.filter(r => r.position.origin === originFilter)), [aggregation, originFilter])

  const tabCounts: Partial<Record<PanelTab, number>> = {
    positions: taggedPositions.length,
    orders: tradeMode === 'paper' ? paperTradingStore.getOrders().length : (liveOrders?.length ?? 0),
    fills: tradeMode === 'paper' ? paperTradingStore.getFills().length : (liveFills?.length ?? 0),
  }

  const toggleExpand = (key: string): void => {
    setExpandedKeys(prev => { const n = new Set(prev); if (n.has(key)) n.delete(key); else n.add(key); return n })
  }

  const fmtVal = (baseVal: number | undefined, origVal: number | undefined, cur: string | undefined): string =>
    baseVal !== undefined ? `${fmtPrice(baseVal)} ${aggregation.base}`
      : origVal !== undefined ? `${fmtPrice(origVal)}${cur ? ` ${cur}` : ''}` : '—'

  const renderPosCard = (row: HoldingDetailRow): React.JSX.Element => {
    const p = row.position
    return (
      <div key={`${p.origin}-${p.holdingId ?? `${p.account}-${p.symbol}`}`} className={css.posCard} data-origin={p.origin}>
        <div className={css.posHead}>
          <OriginBadge origin={p.origin} t={t} />
          <span className={css.posSymbol}>{p.symbol}</span>
          <MarketBadge market={p.market} t={t} />
          <span className={css.sidePill} style={{ color: directionColor(p.side === 'long' ? 1 : -1, colorMode) }}>{t(p.side === 'long' ? 'trade.long' : 'trade.short')}</span>
        </div>
        <div className={css.posMeta}>
          <span>{p.account}</span>
          <span>{t('trade.size')} <span className={css.num}>{p.size}</span></span>
          <span>{t('trade.entryPrice')} <span className={css.num}>{p.entryPrice !== undefined ? fmtPrice(p.entryPrice) : '—'}</span></span>
        </div>
        <div className={css.posFoot}>
          <span className={css.mvLabel}>{t('trade.holdings.marketValue')}</span>
          <span className={css.mvValue}>{fmtVal(undefined, row.marketValue, row.currency)}</span>
          {row.unrealizedPnl !== undefined
            ? <span className={css.posPnl} style={{ color: directionColor(row.unrealizedPnl, colorMode) }}>{t('trade.unrealizedPnl')} {signedPrice(row.unrealizedPnl)}</span>
            : <span className={css.posPnl} data-na="true">{t('trade.unrealizedPnl')} —</span>}
          {p.origin === 'imported' && p.holdingId !== undefined && (
            <span className={css.posActions}>
              <button type="button" className={css.ghostBtn} onClick={() => setEditingHolding(p)}>{t('trade.holdings.edit')}</button>
              <button type="button" className={css.ghostBtn} onClick={() => { if (window.confirm(t('trade.holdings.deleteConfirm'))) void holdingsActions.remove(p.holdingId!) }}>{t('trade.holdings.delete')}</button>
            </span>
          )}
        </div>
      </div>
    )
  }

  const renderSummaryRow = (row: HoldingSummaryRow): React.JSX.Element => {
    const expanded = expandedKeys.has(row.key)
    const pnlVal = row.unrealizedPnlBase ?? row.unrealizedPnl
    return (
      <Fragment key={row.key}>
        <div className={css.sumRow} onClick={() => toggleExpand(row.key)}>
          <div className={css.sumTitle}>
            <span className={css.expandCaret} data-expanded={expanded ? 'true' : undefined}><IconChevronRight size={11} /></span>
            <span className={css.posSymbol}>{row.symbol}</span>
            <MarketBadge market={row.market} t={t} />
          </div>
          <div className={css.sumMeta}>
            <span>{t('trade.holdings.totalSize')} <span className={css.num}>{row.totalSize}</span></span>
            <span>{t('trade.holdings.weightedCost')} <span className={css.num}>{row.weightedCost !== undefined ? fmtPrice(row.weightedCost) : '—'}</span></span>
            <span>{t('trade.holdings.markPrice')} <span className={css.num}>{row.markPrice !== undefined ? fmtPrice(row.markPrice) : '—'}</span></span>
          </div>
          <div className={css.sumFoot}>
            <span className={css.mvLabel}>{t('trade.holdings.marketValue')}</span>
            <span className={css.mvValue}>{fmtVal(row.marketValueBase, row.marketValue, row.currency)}</span>
            {pnlVal !== undefined ? (
              <span className={css.posPnl} style={{ color: directionColor(pnlVal, colorMode) }}>
                {t('trade.unrealizedPnl')} {signedPrice(pnlVal)}{row.unrealizedPnlBase === undefined && row.currency ? ` ${row.currency}` : ''}
              </span>
            ) : <span className={css.posPnl} data-na="true">{t('trade.unrealizedPnl')} —</span>}
          </div>
          {row.origins.length > 0 && <div className={css.posMeta}>{row.origins.map(o => <OriginBadge key={o} origin={o} t={t} />)}</div>}
        </div>
        {expanded && row.members.map((m, i) => (
          <div key={`${row.key}#${i}`} className={css.memberRow}>
            <OriginBadge origin={m.position.origin} t={t} />
            <span>{m.position.account}</span>
            <span>{t('trade.size')} {m.position.size}</span>
            <span>{t('trade.entryPrice')} {m.position.entryPrice !== undefined ? fmtPrice(m.position.entryPrice) : '—'}</span>
            <span>{t('trade.holdings.marketValue')} {fmtVal(m.marketValueBase, m.marketValue, m.currency)}</span>
          </div>
        ))}
      </Fragment>
    )
  }

  const renderHistoryRow = (h: SymbolRoundHistory): React.JSX.Element => {
    const expandKey = `history:${h.key}`
    const expanded = expandedKeys.has(expandKey)
    return (
      <Fragment key={expandKey}>
        <div className={css.sumRow} onClick={() => toggleExpand(expandKey)}>
          <div className={css.sumTitle}>
            <span className={css.expandCaret} data-expanded={expanded ? 'true' : undefined}><IconChevronRight size={11} /></span>
            <span className={css.posSymbol}>{h.symbol}</span>
            {h.market !== undefined && <MarketBadge market={h.market} t={t} />}
            <span className={css.historyBadge}>{t('trade.holdings.history.badge')}</span>
          </div>
          <div className={css.sumMeta}>
            <span>{t('trade.holdings.history.roundCount', { count: h.rounds.length })}</span>
            <span>{t('trade.holdings.history.lastClose')} {fmtDay(h.lastCloseTs)}</span>
          </div>
          <div className={css.sumFoot}>
            <span className={css.mvLabel}>{t('trade.summary.realizedPnl')}</span>
            <span className={css.posPnl} style={{ color: directionColor(h.realizedPnl, colorMode) }}>{signedPrice(h.realizedPnl)} USD</span>
            {h.realizedCost > 0 && <span className={css.equityRatio}>{fmtPercent((h.realizedPnl / h.realizedCost) * 100)}</span>}
          </div>
        </div>
        {expanded && h.rounds.map((r, i) => (
          <div key={`${expandKey}#${i}`} className={css.memberRow}>
            <span className={css.historyRoundIdx}>#{i + 1}</span>
            <span>{fmtDay(r.openTs)} → {fmtDay(r.closeTs)}</span>
            <span>{t('trade.size')} {r.closedSize}</span>
            <span>{fmtPrice(r.avgEntry)} → {fmtPrice(r.avgExit)}</span>
            <span style={{ color: directionColor(r.realizedPnl, colorMode) }}>{signedPrice(r.realizedPnl)}</span>
          </div>
        ))}
      </Fragment>
    )
  }

  const staged = stagedHoldings()
  const holdingsAvailable = data.book !== null
  const editingSnapshotRef = useRef<TaggedPosition | null>(null)
  if (editingHolding !== null) editingSnapshotRef.current = editingHolding
  const editingSnapshot = editingHolding ?? editingSnapshotRef.current

  return (
    <div className={css.root} data-dshtrading-holdings-panel="">
      <div className={css.head}>
        <span className={css.title}>{t('trade.holdings.panel.title')}</span>
        {tradeMode === 'paper' && <span className={css.paperBadge}>{t('trade.paper.drawerTag')}</span>}
        <span className={css.headSpacer} />
        <button type="button" className={css.modeBtn} data-mode={tradeMode} title={t('trade.holdings.panel.modeHint')} onClick={() => writeTradeMode(tradeMode === 'paper' ? 'live' : 'paper')}>
          {t(tradeMode === 'paper' ? 'trade.mode.paper' : 'trade.mode.live')}
        </button>
        {holdingsAvailable && (
          <button type="button" className={css.addBtn} title={t('trade.holdings.add.title')} onClick={() => setAddOpen(true)}>
            <IconPlus size={11} />{t('trade.holdings.add')}
          </button>
        )}
        <button type="button" className={css.closeBtn} aria-label={t('trade.holdings.panel.close')} onClick={onClose}><IconClose size={13} /></button>
      </div>

      <div className={css.tabBar} role="tablist">
        {(Object.keys(TAB_LABEL_KEY) as PanelTab[]).map(tab => (
          <button key={tab} type="button" role="tab" aria-selected={activeTab === tab} data-active={activeTab === tab ? 'true' : undefined} className={css.tabBtn} onClick={() => setActiveTab(tab)}>
            {t(TAB_LABEL_KEY[tab])}
            {(tabCounts[tab] ?? 0) > 0 && <span className={css.tabBadge}>{tabCounts[tab]}</span>}
          </button>
        ))}
      </div>

      {staged.length > 0 && (
        <div className={css.stagedBanner} data-dshtrading-holdings-staged="">
          <span className={css.stagedText}><span className={css.stagedDot} />{t('trade.holdings.stagedBanner', { count: staged.length })}</span>
          <button type="button" className={css.primaryBtn} onClick={() => setConfirmOpen(true)}>{t('trade.holdings.stagedReview')}</button>
        </div>
      )}

      <div className={css.body} key={activeTab}>
        {activeTab === 'positions' && (
          <>
            <div className={css.equityStrip}>
              <span className={css.equityLabel}>{t('trade.summary.totalAssets')}</span>
              <span className={css.equityValue} title={aggregation.approximate ? t('trade.summary.approxHint') : undefined}>
                {aggregation.approximate ? '≈ ' : ''}<span className={css.equityNum}>{fmtPrice(aggregation.totalBase)}</span>
                <span className={css.equityBase}>{aggregation.base}</span>
              </span>
              {([
                [realizedBase, realizedRatio, 'trade.summary.realizedPnl', 'trade.summary.realizedHint'],
                [aggregation.totalPnlBase, aggregation.pnlRatio, 'trade.summary.floatingPnl', 'trade.summary.floatingHint'],
              ] as Array<[number | undefined, number | undefined, MarketLocaleKey, MarketLocaleKey]>).map(([val, ratio, labelKey, hintKey]) => val === undefined ? null : (
                <span key={labelKey} className={css.equityPnlGroup} title={t(hintKey)}>
                  <span className={css.equityLabel}>{t(labelKey)}</span>
                  <span className={css.equityPnl} style={{ color: directionColor(val, colorMode) }}>
                    <span className={css.equityPnlNum}>{signedPrice(val)}</span>
                    {ratio !== undefined && <span className={css.equityRatio}>{fmtPercent(ratio * 100)}</span>}
                  </span>
                </span>
              ))}
            </div>
            <div className={css.chips}>
              {ORIGIN_FILTERS.map(([value, key]) => (
                <button key={value} type="button" className={css.chip} data-active={originFilter === value ? 'true' : undefined} onClick={() => setOriginFilter(value)}>{t(key)}</button>
              ))}
            </div>
            {tradeMode === 'paper' && holdingsAvailable && (
              <div className={css.actionRow}>
                <button type="button" className={css.resetBtn} title={t('trade.paper.reset')} onClick={() => { if (typeof window !== 'undefined' && window.confirm(t('trade.paper.resetConfirm'))) paperTradingStore.resetAccount() }}>
                  {t('trade.paper.reset')}
                </button>
              </div>
            )}
            {filteredRows.length === 0 ? <EmptyHint text={t('trade.empty')} /> : filteredRows.map(renderPosCard)}
          </>
        )}

        {activeTab === 'summary' && (
          <>
            <div className={css.summaryCard}>
              <div className={css.summaryTop}>
                <label className={css.basePicker}>
                  <span>{t('trade.summary.base')}</span>
                  <select value={baseCurrency} onChange={e => setHoldingsBaseCurrency(e.target.value as HoldingsBaseCurrencyType)}>
                    {HOLDINGS_BASE_CURRENCIES.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                </label>
                <span className={css.totalLabel}>{t('trade.summary.totalAssets')}</span>
              </div>
              <span className={css.totalValue} title={aggregation.approximate ? t('trade.summary.approxHint') : undefined}>
                {aggregation.approximate ? '≈ ' : ''}{fmtPrice(aggregation.totalBase)} {aggregation.base}
              </span>
              {aggregation.byOrigin.map(sub => (
                <div key={sub.origin} className={css.subtotalLine}>
                  {t(ORIGIN_BADGE_KEY[sub.origin])} {fmtPrice(sub.totalBase)} {aggregation.base}
                  {sub.unconverted.length > 0 && <span className={css.unconverted}> (+{sub.unconverted.map(u => `${fmtPrice(u.amount)} ${u.currency}`).join(' + ')})</span>}
                </div>
              ))}
              {aggregation.byCurrency.length > 0 && (
                <div className={css.subtotalLine} title={t('trade.summary.byCurrency')}>
                  {aggregation.byCurrency.map(c => `${fmtPrice(c.amount)} ${c.currency}${c.amountBase !== undefined ? '' : '*'}`).join(' · ')}
                </div>
              )}
              {aggregation.unconverted.length > 0 && (
                <div className={css.subtotalLine} title={t('trade.summary.unconvertedHint')}>
                  <span className={css.unconverted}>{t('trade.summary.unconverted')}: {aggregation.unconverted.map(u => `${fmtPrice(u.amount)} ${u.currency}`).join(' + ')}</span>
                </div>
              )}
            </div>
            {aggregation.summaries.length === 0 && roundsOutcome.bySymbol.length === 0 ? (
              <EmptyHint text={t('trade.empty')} />
            ) : aggregation.summaries.length > 0 && (
              <><div className={css.sectionTitle}>{t('trade.summary.tab')}</div>{aggregation.summaries.map(renderSummaryRow)}</>
            )}
            {roundsOutcome.bySymbol.length > 0 && (
              <><div className={css.sectionTitle} title={t('trade.holdings.history.hint')}>{t('trade.holdings.history.title')}</div>{roundsOutcome.bySymbol.map(renderHistoryRow)}</>
            )}
          </>
        )}

        {activeTab === 'orders' && (tradeMode === 'paper'
          ? (paperTradingStore.getOrders().length === 0 ? <EmptyHint text={t('trade.empty')} /> : paperTradingStore.getOrders().slice().reverse().map((o, i) => <OrderListRow key={`${o.id}-${i}`} order={o} t={t} colorMode={colorMode} />))
          : liveOrders === null ? <div className={css.empty}>…</div>
            : liveOrders.length === 0 ? <EmptyHint text={t(ordersReasons.length > 0 && ordersReasons.every(r => r === 'no-trade-service') ? 'trade.noTradeService' : 'trade.empty')} />
              : liveOrders.map(({ market, row }, i) => <OrderListRow key={`${market}-${row.id}-${i}`} order={row} market={market} t={t} colorMode={colorMode} />))}

        {activeTab === 'fills' && (tradeMode === 'paper'
          ? (paperTradingStore.getFills().length === 0 ? <EmptyHint text={t('trade.empty')} /> : paperTradingStore.getFills().slice().reverse().map((f, i) => <FillListRow key={`${f.id}-${i}`} fill={f} t={t} colorMode={colorMode} />))
          : liveFills === null ? <div className={css.empty}>…</div>
            : liveFills.length === 0 ? <EmptyHint text={t('trade.empty')} />
              : liveFills.map(({ market, row }, i) => <FillListRow key={`${market}-${row.id}-${i}`} fill={row} market={market} t={t} colorMode={colorMode} />))}

        {activeTab === 'balances' && (tradeMode === 'paper'
          ? (paperTradingStore.getBalances().length === 0 ? <EmptyHint text={t('trade.empty')} /> : paperTradingStore.getBalances().map((b, i) => <BalanceListRow key={`${b.asset}-${i}`} b={b} t={t} />))
          : liveBalances === null ? <div className={css.empty}>…</div>
            : liveBalances.length === 0 ? <EmptyHint text={aggregateDegradedHint(balancesReasons, t)} />
              : liveBalances.map(({ market, row }, i) => <BalanceListRow key={`${market}-${row.asset}-${i}`} b={row} market={market} t={t} />))}
      </div>

      <StagedConfirmDialog t={t} staged={staged} open={confirmOpen && staged.length > 0} onClose={() => setConfirmOpen(false)} />
      <HoldingFormDialog
        t={t} title={t('trade.holdings.add.title')}
        initial={{ market: 'crypto', symbol: '', size: '', entryPrice: '', account: '', kind: 'real' }}
        open={addOpen}
        onSubmit={d => { const item = draftToNewHolding(d); return item === null ? Promise.resolve(false) : holdingsActions.add(item) }}
        onClose={() => setAddOpen(false)}
      />
      <HoldingFormDialog
        key={editingSnapshot?.holdingId ?? 'edit'}
        t={t} title={t('trade.holdings.edit.title')}
        initial={{
          market: isHoldingMarket(editingSnapshot?.market) ? editingSnapshot.market : 'crypto',
          symbol: editingSnapshot?.symbol ?? '',
          size: editingSnapshot !== null ? String(editingSnapshot.size) : '',
          entryPrice: editingSnapshot?.entryPrice !== undefined ? String(editingSnapshot.entryPrice) : '',
          account: editingSnapshot?.account ?? '',
          kind: editingSnapshot?.kind ?? 'real',
        }}
        open={editingHolding !== null && editingHolding.holdingId !== undefined}
        onSubmit={d => {
          const parsed = draftToNewHolding(d)
          const id = editingSnapshot?.holdingId
          return parsed === null || id === undefined ? Promise.resolve(false) : holdingsActions.update(id, parsed)
        }}
        onClose={() => setEditingHolding(null)}
      />
    </div>
  )
}
