/**
 * Watchlist & custom group management dialog (portalled to body).
 */
import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { fetchMarkets, fetchSymbols } from './api.ts'
import { searchAllMarkets, updateDynamicCatalog } from './symbol-catalog.ts'
import { rowsFor, type Observable, type WatchlistGroupOpResult, type WatchlistGroupsState, type Watchlists } from './store.ts'
import type { Instrument, MarketId } from './types.ts'
import { entryMeta, formBadgeKey, resolveAssetClass, type InstrumentMeta } from './instrument-meta.ts'
import { inferInputMarket, MARKET_TAB_KEY, normalizeSymbolInput } from './market-vocab.ts'
import { IconClose, IconPlus, IconRename, IconTrash } from './icons.tsx'
import { GroupMembershipPopover } from './WatchlistGroups.tsx'
import { useEscapeKey } from './ui-kit.tsx'
import css from './watchlist-manager.module.css'

export interface WatchlistManagerInjected {
  hooks: { watchlists: Observable<Watchlists>; watchlistGroups: Observable<WatchlistGroupsState> }
  addInstrument(market: MarketId, instrument: Instrument): void
  removeInstrument(market: MarketId, symbol: string): void
  createGroup(name: string): Promise<WatchlistGroupOpResult>
  renameGroup(id: string, name: string): Promise<WatchlistGroupOpResult>
  deleteGroup(id: string): Promise<boolean>
  assignGroupMember(id: string, market: string, symbol: string, member: boolean, name?: string): Promise<boolean>
  onClose(): void
}

export type WatchlistManagerProps = PropsLocale<'dshtrading.market'> & InjectFace<WatchlistManagerInjected>

const FALLBACK_MARKETS: MarketId[] = ['crypto', 'us', 'cn', 'hk', 'futures', 'global']
type GroupErr = 'duplicate' | 'not-found' | 'failed' | null

function InlineGroupForm({ value, placeholder, ariaLabel, error, t, onChange, onSubmit, onCancel }: {
  value: string; placeholder?: string; ariaLabel: string; error: GroupErr
  t: WatchlistManagerProps['t']; onChange: (v: string) => void; onSubmit: () => void; onCancel: () => void
}): React.JSX.Element {
  return (
    <form className={css.railCreateForm} onSubmit={e => { e.preventDefault(); onSubmit() }}>
      <input
        className={css.railCreateInput} value={value} maxLength={24} autoFocus placeholder={placeholder} aria-label={ariaLabel}
        onChange={e => onChange(e.target.value)}
        onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onCancel() } }}
      />
      {error !== null && (
        <div className={css.railCreateError}>{t(error === 'duplicate' ? 'group.duplicateName' : error === 'not-found' ? 'group.notFound' : 'group.createFailed')}</div>
      )}
      <div className={css.railCreateActions}>
        <button type="button" className={css.miniBtn} onClick={onCancel}>{t('manager.cancel')}</button>
        <button type="submit" className={css.miniBtnPrimary} disabled={value.trim() === ''}>{t('manager.ok')}</button>
      </div>
    </form>
  )
}

export function WatchlistManager({
  t, useWatchlists, useWatchlistGroups, addInstrument, removeInstrument,
  createGroup, renameGroup, deleteGroup, assignGroupMember, onClose,
}: WatchlistManagerProps) {
  const watchlists = useWatchlists(v => v)
  const groups = useWatchlistGroups(v => v).groups
  const [selected, setSelected] = useState<string | 'all'>('all')
  const [markets, setMarkets] = useState<MarketId[]>(FALLBACK_MARKETS)
  const [creating, setCreating] = useState(false)
  const [createDraft, setCreateDraft] = useState('')
  const [createError, setCreateError] = useState<GroupErr>(null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [confirmRemoveKey, setConfirmRemoveKey] = useState<string | null>(null)
  const [rowMenuKey, setRowMenuKey] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [catalogVersion, setCatalogVersion] = useState(0)

  useEffect(() => {
    let cancelled = false
    fetchMarkets().then(infos => { if (!cancelled && infos.length > 0) setMarkets(infos.map(i => i.id)) }).catch(() => {})
    return () => { cancelled = true }
  }, [])
  useEscapeKey(true, onClose)

  const allRows = useMemo(() => markets.flatMap(m => rowsFor(watchlists, m)), [markets, watchlists])
  const groupCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const r of allRows) for (const id of r.groups ?? []) counts.set(id, (counts.get(id) ?? 0) + 1)
    return counts
  }, [allRows])

  const scope: string | 'all' = selected === 'all' || groups.some(g => g.id === selected) ? selected : 'all'
  const visibleRows = scope === 'all' ? allRows : allRows.filter(r => r.groups?.includes(scope))

  const suggestions = useMemo(() => searchAllMarkets(draft), [draft, catalogVersion])
  useEffect(() => {
    const raw = draft.trim()
    if (raw.length < 1) return
    let cancelled = false
    const timer = setTimeout(() => {
      for (const m of FALLBACK_MARKETS) {
        fetchSymbols(m, raw).then(items => {
          if (cancelled || items.length === 0) return
          const valid = items.filter(it => it.symbol && it.name && !/\(A股\)|\(港股\)/.test(it.name)) // i18n-allow: 数据源占位名匹配谓词，非 UI 文案
          if (valid.length > 0) { updateDynamicCatalog(m, valid); setCatalogVersion(v => v + 1) }
        }).catch(() => {})
      }
    }, 200)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [draft])

  const mapReason = (reason?: string): GroupErr => (reason === 'duplicate' ? 'duplicate' : reason === 'not-found' ? 'not-found' : 'failed')

  const submitCreate = async (): Promise<void> => {
    const name = createDraft.trim()
    if (name === '') return
    const res = await createGroup(name)
    if (res.ok) { setSelected(res.group.id); setCreating(false); setCreateDraft(''); setCreateError(null) }
    else setCreateError(mapReason(res.reason))
  }

  const submitRename = async (id: string): Promise<void> => {
    const name = renameDraft.trim()
    if (name === '') return
    const res = await renameGroup(id, name)
    if (res.ok) { setRenamingId(null); setRenameDraft('') }
    else setCreateError(mapReason(res.reason))
  }

  const addToScope = (market: MarketId, symbol: string, name?: string, meta: InstrumentMeta = {}): void => {
    const item: Instrument = {
      market, symbol,
      ...(name ? { name } : {}),
      ...(meta.form !== undefined ? { form: meta.form } : {}),
      ...(meta.assetClass !== undefined ? { assetClass: meta.assetClass } : {}),
      ...(scope !== 'all' ? { groups: [scope] } : {}),
    }
    addInstrument(market, item)
    if (scope !== 'all') void assignGroupMember(scope, market, symbol, true, name)
  }

  const submitDraft = (): void => {
    const rawDraft = draft.trim()
    if (rawDraft === '') return
    const raw = rawDraft.toUpperCase()
    const match = suggestions.find(s => s.symbol.toUpperCase() === raw || s.name?.toUpperCase() === raw)
      ?? suggestions.find(s => s.symbol.toUpperCase().startsWith(raw) || s.name?.toUpperCase().startsWith(raw))
      ?? suggestions[0]
    if (match) { addToScope(match.market, match.symbol, match.name, entryMeta(match.market, match)); setDraft(''); return }
    if (/[\u4e00-\u9fa5]/.test(rawDraft)) return
    const target = inferInputMarket(rawDraft)
    const symbol = normalizeSymbolInput(target, rawDraft)
    addToScope(target, symbol, undefined, entryMeta(target, { symbol }))
    setDraft('')
  }

  const selectedName = scope === 'all' ? t('group.all') : groups.find(g => g.id === scope)?.name ?? t('group.all')

  return createPortal(
    <div className={css.overlay} role="dialog" aria-modal="true" aria-label={t('manager.title')} onMouseDown={onClose}>
      <div className={css.dialog} onMouseDown={e => e.stopPropagation()}>
        <header className={css.head}>
          <span className={css.title}>{t('manager.title')}</span>
          <button type="button" className={css.closeBtn} aria-label={t('manager.close')} onClick={onClose}><IconClose size={13} /></button>
        </header>
        <div className={css.body}>
          <aside className={css.rail}>
            {creating ? (
              <InlineGroupForm
                value={createDraft} placeholder={t('group.createPlaceholder')} ariaLabel={t('group.create')} error={createError} t={t}
                onChange={v => { setCreateDraft(v); setCreateError(null) }}
                onSubmit={() => { void submitCreate() }}
                onCancel={() => { setCreating(false); setCreateDraft(''); setCreateError(null) }}
              />
            ) : (
              <button type="button" className={css.createBtn} onClick={() => setCreating(true)}><IconPlus size={11} /><span>{t('group.create')}</span></button>
            )}
            <div className={css.groupList}>
              <button type="button" className={css.groupRow} data-active={scope === 'all' ? 'true' : undefined} onClick={() => setSelected('all')}>
                <span className={css.groupRowName}>{t('group.all')}</span>
                <span className={css.groupRowCount}>{allRows.length}</span>
              </button>
              {groups.map(group => renamingId === group.id ? (
                <InlineGroupForm
                  key={group.id} value={renameDraft} ariaLabel={t('manager.rename')} error={createError} t={t}
                  onChange={v => { setRenameDraft(v); setCreateError(null) }}
                  onSubmit={() => { void submitRename(group.id) }}
                  onCancel={() => { setRenamingId(null); setRenameDraft(''); setCreateError(null) }}
                />
              ) : (
                <div
                  key={group.id} className={css.groupRowWrap} data-active={scope === group.id ? 'true' : undefined}
                  role="button" tabIndex={0} onClick={() => setSelected(group.id)}
                  onKeyDown={e => { if (e.key === 'Enter') setSelected(group.id) }}
                >
                  <button type="button" className={css.groupRow} data-active={scope === group.id ? 'true' : undefined} tabIndex={-1}>
                    <span className={css.groupRowName}>{group.name}</span>
                    <span className={css.groupRowCount}>{groupCounts.get(group.id) ?? 0}</span>
                  </button>
                  <span className={css.groupRowActions}>
                    {confirmDeleteId === group.id ? (
                      <>
                        <button type="button" className={css.miniBtnDanger} onClick={e => { e.stopPropagation(); void deleteGroup(group.id).then(ok => { setConfirmDeleteId(null); if (ok && selected === group.id) setSelected('all') }) }}>{t('manager.confirmRemove')}</button>
                        <button type="button" className={css.miniBtn} onClick={e => { e.stopPropagation(); setConfirmDeleteId(null) }}>{t('manager.cancel')}</button>
                      </>
                    ) : (
                      <>
                        <button type="button" className={css.groupRowAction} aria-label={t('manager.rename')} title={t('manager.rename')} onClick={e => { e.stopPropagation(); setRenamingId(group.id); setRenameDraft(group.name) }}><IconRename size={12} /></button>
                        <button type="button" className={css.groupRowAction} aria-label={t('manager.deleteGroup')} title={t('manager.deleteGroupHint')} onClick={e => { e.stopPropagation(); setConfirmDeleteId(group.id) }}><IconTrash size={12} /></button>
                      </>
                    )}
                  </span>
                </div>
              ))}
            </div>
          </aside>

          <section className={css.pane}>
            <header className={css.paneHead}>
              <span className={css.paneTitle}>{selectedName}</span>
              <span className={css.paneCount}>{visibleRows.length}</span>
              <form className={css.paneAdd} onSubmit={e => { e.preventDefault(); submitDraft() }}>
                <input className={css.paneAddInput} value={draft} placeholder={t('manager.addPlaceholder')} aria-label={t('manager.addPlaceholder')} onChange={e => setDraft(e.target.value)} />
                <button type="submit" className={css.paneAddBtn} disabled={draft.trim() === ''}><IconPlus size={11} /><span>{t('sidebar.add')}</span></button>
                {suggestions.length > 0 && (
                  <div className={css.suggestions} role="listbox" aria-label={t('manager.addPlaceholder')}>
                    {suggestions.map(entry => {
                      const badge = formBadgeKey(entry, resolveAssetClass(entry.market, entry))
                      return (
                        <button
                          key={`${entry.market}:${entry.symbol}`} type="button" role="option" aria-selected="true" className={css.suggestion}
                          onMouseDown={e => e.preventDefault()} onClick={() => { addToScope(entry.market, entry.symbol, entry.name, entryMeta(entry.market, entry)); setDraft('') }}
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
            </header>
            <div className={css.tableHead}>
              <span>{t('manager.col.code')}</span><span>{t('manager.col.name')}</span><span>{t('manager.col.market')}</span><span>{t('manager.col.groups')}</span><span />
            </div>
            <div className={css.tableBody}>
              {visibleRows.length === 0 ? (
                <div className={css.empty}>{t(scope === 'all' ? 'sidebar.emptyHint' : 'group.emptyHint')}</div>
              ) : visibleRows.map(row => {
                const key = `${row.market}:${row.symbol}`
                const memberOf = row.groups ?? []
                const formBadge = formBadgeKey(row, resolveAssetClass(row.market, row))
                return (
                  <div key={key} className={css.tableRow}>
                    <span className={css.cellCode}>
                      <span className={css.cellCodeSymbol}>{row.symbol}</span>
                      {formBadge !== null && <span className={css.formBadge}>{t(formBadge)}</span>}
                    </span>
                    <span className={css.cellName}>{row.name && row.name !== row.symbol ? row.name : row.symbol}</span>
                    <span className={css.cellMarket}>{t(MARKET_TAB_KEY[row.market])}</span>
                    <span className={css.cellGroups}>
                      {memberOf.length === 0
                        ? <span className={css.cellUngrouped}>{t('group.ungrouped')}</span>
                        : memberOf.map(id => <span key={id} className={css.groupChip}>{groups.find(g => g.id === id)?.name ?? '?'}</span>)}
                    </span>
                    <span className={css.cellActions}>
                      <button type="button" className={css.rowAction} aria-label={t('row.group')} title={t('row.group')} onClick={() => setRowMenuKey(c => (c === key ? null : key))}>{t('row.group')}</button>
                      {rowMenuKey === key && (
                        <GroupMembershipPopover t={t} groups={groups} memberOf={memberOf} onToggle={(gid, member) => { void assignGroupMember(gid, row.market, row.symbol, member, row.name) }} onClose={() => setRowMenuKey(null)} />
                      )}
                      {confirmRemoveKey === key ? (
                        <button type="button" className={css.rowActionDanger} onClick={() => {
                          if (scope === 'all') removeInstrument(row.market, row.symbol)
                          else void assignGroupMember(scope, row.market, row.symbol, false, row.name)
                          setConfirmRemoveKey(null)
                        }}>
                          {t('manager.confirmRemove')}
                        </button>
                      ) : (
                        <button type="button" className={css.rowAction} aria-label={t(scope === 'all' ? 'manager.removeRow' : 'group.remove')} title={t(scope === 'all' ? 'manager.removeRow' : 'group.remove')} onClick={() => setConfirmRemoveKey(key)}>✕</button>
                      )}
                    </span>
                  </div>
                )
              })}
            </div>
          </section>
        </div>
      </div>
    </div>,
    document.body,
  )
}
