/**
 * Shared roster management hook + card grid used by StrategyView and ScreenerPane.
 */
import { useEffect, useState } from 'react'
import prim from '../../../dsh-i18n/src/ui/primitives.module.css'
import { cx } from '../../../dsh-i18n/src/ui/formatters.ts'
import type { StrategyLocaleKey } from './contract.ts'
import css from './StrategyView.module.css'

export function useManagedRoster<TDef, TRec extends { id: string }>(options: {
  enabled: boolean
  reloadKey: number
  fetchRaw: () => Promise<Array<Record<string, unknown>>>
  validate: (raw: never) => Promise<{ ok: true; definition: TDef; record: TRec } | { ok: false; reason: string }>
  fetchTombstones?: (() => Promise<string[]>) | undefined
  subscribe?: ((handlers: { strategies?: () => void }) => () => void) | undefined
  logLabel: string
}): { customDefs: TDef[]; records: TRec[]; tombstones: string[] } {
  const [customDefs, setCustomDefs] = useState<TDef[]>([])
  const [records, setRecords] = useState<TRec[]>([])
  const [tombstones, setTombstones] = useState<string[]>([])

  useEffect(() => {
    if (!options.enabled) return
    let cancelled = false
    let generation = 0
    const load = async () => {
      const gen = ++generation
      try {
        const rawRecords = await options.fetchRaw()
        const defs: TDef[] = []
        const validRecords: TRec[] = []
        for (const raw of rawRecords) {
          const result = await options.validate(raw as never)
          if (result.ok) {
            defs.push(result.definition)
            validRecords.push(result.record)
          }
        }
        const deleted = options.fetchTombstones !== undefined ? await options.fetchTombstones() : []
        if (cancelled || gen !== generation) return
        setCustomDefs(defs)
        setRecords(validRecords)
        setTombstones(deleted)
      } catch (e) {
        console.warn(`[dsh-trading] failed to load ${options.logLabel}:`, e)
      }
    }
    void load()
    const unsubscribe = options.subscribe?.({ strategies: () => { void load() } })
    return () => { cancelled = true; unsubscribe?.() }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- bridge callbacks are bound to a stable ref by caller
  }, [options.enabled, options.reloadKey])

  return { customDefs, records, tombstones }
}

export function RosterCardGrid<TItem extends { id: string }>(props: {
  t: (key: StrategyLocaleKey, params?: Record<string, unknown>) => string
  items: readonly TItem[]
  tombstoned: readonly TItem[]
  selectedId: string
  disabled?: boolean
  mgmtAvailable: boolean
  modifiedIds: ReadonlySet<string>
  isBuiltin: (id: string) => boolean
  getTitle: (item: TItem) => string
  getSummary: (item: TItem) => string
  onSelect: (id: string) => void
  onEdit: (item: TItem) => void
  onRestore: (id: string) => void
  onDelete: (item: TItem) => void
}) {
  const { t, items, tombstoned, selectedId, disabled, mgmtAvailable, modifiedIds, isBuiltin } = props
  return (
    <div className={css.strategyCards}>
      {items.map((item) => {
        const modified = modifiedIds.has(item.id)
        const builtin = isBuiltin(item.id)
        const badgeCls = modified ? prim.badgeWarn : builtin ? undefined : prim.badgeDown
        return (
          <div
            key={item.id}
            role="button"
            tabIndex={disabled ? -1 : 0}
            className={css.strategyCard}
            data-active={item.id === selectedId ? 'true' : undefined}
            data-disabled={disabled ? 'true' : undefined}
            onClick={() => { if (!disabled) props.onSelect(item.id) }}
            onKeyDown={(e) => {
              if (!disabled && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); props.onSelect(item.id) }
            }}
          >
            <div className={css.cardTitleRow}>
              <span className={css.cardTitle}>{props.getTitle(item)}</span>
              <span className={cx(prim.badge, badgeCls)} data-kind={modified ? 'modified' : builtin ? 'builtin' : 'custom'}>
                {t(modified ? 'sv.mgmt.badge.modified' : builtin ? 'sv.mgmt.badge.builtin' : 'sv.mgmt.badge.custom')}
              </span>
            </div>
            <div className={css.cardSummary}>{props.getSummary(item)}</div>
            {mgmtAvailable && !disabled ? (
              <div className={css.cardActions} onClick={(e) => e.stopPropagation()}>
                <button type="button" className={cx(prim.btn, prim.btnSm)} onClick={() => props.onEdit(item)}>{t('sv.mgmt.edit')}</button>
                {builtin && modified ? (
                  <button type="button" className={cx(prim.btn, prim.btnSm)} onClick={() => props.onRestore(item.id)}>{t('sv.mgmt.restore')}</button>
                ) : null}
                <button type="button" className={cx(prim.btn, prim.btnDanger, prim.btnSm)} onClick={() => props.onDelete(item)}>{t('sv.mgmt.delete')}</button>
              </div>
            ) : null}
          </div>
        )
      })}
      {tombstoned.map((item) => (
        <div key={item.id} className={css.strategyCard} data-deleted="true">
          <div className={css.cardTitleRow}>
            <span className={css.cardTitle}>{props.getTitle(item)}</span>
            <span className={cx(prim.badge, prim.badgeUp)} data-kind="deleted">{t('sv.mgmt.deleted')}</span>
          </div>
          <div className={css.cardSummary}>{props.getSummary(item)}</div>
          <div className={css.cardActions} onClick={(e) => e.stopPropagation()}>
            <button type="button" className={cx(prim.btn, prim.btnSm)} onClick={() => props.onRestore(item.id)}>{t('sv.mgmt.restore')}</button>
          </div>
        </div>
      ))}
    </div>
  )
}
