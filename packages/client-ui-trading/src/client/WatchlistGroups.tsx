/**
 * Watchlist group dropdown menu & per-row group membership popover.
 */
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { WatchlistGroupMeta } from './types.ts'
import { IconCheck, IconClose, IconFolder, IconManageList, IconPlus } from './icons.tsx'
import { cx, useEscapeKey } from './ui-kit.tsx'
import css from './market-sidebar.module.css'

export type GroupCreateOutcome = 'created' | 'duplicate' | 'failed'

export interface GroupMenuProps {
  groups: WatchlistGroupMeta[]
  activeGroupId: string | null
  allCount: number
  countOf(groupId: string): number
  onSelect(groupId: string | null): void
  onCreate(name: string): Promise<GroupCreateOutcome>
  onOpenManager(): void
  onClose(): void
}

function usePointerOutside(ref: React.RefObject<HTMLDivElement | null>, onClose: () => void): void {
  useEffect(() => {
    const onDown = (e: PointerEvent): void => { if (ref.current !== null && !ref.current.contains(e.target as Node)) onClose() }
    document.addEventListener('pointerdown', onDown)
    return () => { document.removeEventListener('pointerdown', onDown) }
  }, [ref, onClose])
}

export function GroupMenu({ t, groups, activeGroupId, allCount, countOf, onSelect, onCreate, onOpenManager, onClose }: GroupMenuProps & PropsLocale<'dshtrading.market'>) {
  const [mode, setMode] = useState<'list' | 'create'>('list')
  const [draft, setDraft] = useState('')
  const [createError, setCreateError] = useState<'duplicate' | 'failed' | null>(null)
  const [busy, setBusy] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  usePointerOutside(ref, onClose)
  useEffect(() => { if (mode === 'create') inputRef.current?.focus() }, [mode])

  const submitCreate = async (): Promise<void> => {
    const name = draft.trim()
    if (name === '' || busy) return
    setBusy(true)
    const outcome = await onCreate(name)
    setBusy(false)
    if (outcome === 'created') { setDraft(''); setCreateError(null); setMode('list'); onClose() }
    else setCreateError(outcome)
  }

  return (
    <div className={css.groupMenu} role="menu" aria-label={t('group.menu.aria')} ref={ref}>
      {mode === 'list' ? (
        <>
          <button type="button" role="menuitem" className={css.groupMenuItem} data-active={activeGroupId === null ? 'true' : undefined} onClick={() => { onSelect(null); onClose() }}>
            <span className={css.groupMenuItemLabel}>{t('group.all')}</span>
            <span className={css.groupMenuItemCount}>{allCount}</span>
            {activeGroupId === null && <IconCheck size={12} />}
          </button>
          {groups.map(group => (
            <button key={group.id} type="button" role="menuitem" className={css.groupMenuItem} data-active={group.id === activeGroupId ? 'true' : undefined} onClick={() => { onSelect(group.id); onClose() }}>
              <span className={css.groupMenuItemLabel}>{group.name}</span>
              <span className={css.groupMenuItemCount}>{countOf(group.id)}</span>
              {group.id === activeGroupId && <IconCheck size={12} />}
            </button>
          ))}
          <div className={css.groupMenuDivider} aria-hidden="true" />
          <button type="button" role="menuitem" className={css.groupMenuItem} onClick={() => { setMode('create'); setCreateError(null) }}>
            <IconPlus size={11} /><span className={css.groupMenuItemLabel}>{t('group.create')}</span>
          </button>
          <button type="button" role="menuitem" className={css.groupMenuItem} onClick={() => { onOpenManager(); onClose() }}>
            <IconManageList size={13} /><span className={css.groupMenuItemLabel}>{t('group.manage')}</span>
          </button>
        </>
      ) : (
        <form className={css.groupCreateForm} onSubmit={e => { e.preventDefault(); void submitCreate() }}>
          <input
            ref={inputRef} className={css.groupCreateInput} value={draft} maxLength={24}
            placeholder={t('group.createPlaceholder')} aria-label={t('group.create')}
            onChange={e => { setDraft(e.target.value); setCreateError(null) }}
            onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setMode('list'); setCreateError(null); setDraft('') } }}
          />
          {createError !== null && <div className={css.groupCreateError}>{t(createError === 'duplicate' ? 'group.duplicateName' : 'group.createFailed')}</div>}
          <div className={css.groupCreateActions}>
            <button type="button" className={css.groupCreateCancel} onClick={() => { setMode('list'); setCreateError(null); setDraft('') }}>{t('manager.cancel')}</button>
            <button type="submit" className={css.groupCreateOk} disabled={draft.trim() === '' || busy}>{t('group.create')}</button>
          </div>
        </form>
      )}
    </div>
  )
}

export interface GroupPopoverAnchor { top: number; bottom: number; right: number }

export interface GroupMembershipPopoverProps {
  memberOf: string[]
  anchor?: GroupPopoverAnchor | null
  onToggle(groupId: string, member: boolean): void
  onClose(): void
}

function floatingStyle(anchor: GroupPopoverAnchor): CSSProperties {
  const gap = 4
  const up = anchor.bottom + 240 > window.innerHeight
  return { left: 'auto', right: window.innerWidth - anchor.right, top: up ? 'auto' : anchor.bottom + gap, bottom: up ? window.innerHeight - anchor.top + gap : 'auto' }
}

export function GroupMembershipPopover({ t, groups, memberOf, anchor, onToggle, onClose }: GroupMembershipPopoverProps & { groups: WatchlistGroupMeta[] } & PropsLocale<'dshtrading.market'>) {
  const ref = useRef<HTMLDivElement>(null)
  const anchorRect = anchor ?? null

  usePointerOutside(ref, onClose)
  useEscapeKey(true, onClose)
  useEffect(() => {
    if (anchorRect === null) return
    window.addEventListener('scroll', onClose, { capture: true, passive: true })
    return () => { window.removeEventListener('scroll', onClose, { capture: true }) }
  }, [anchorRect, onClose])

  const panel = (
    <div
      className={cx(css.groupPop, anchorRect !== null && css.groupPopFloating)} role="menu" aria-label={t('row.group')}
      ref={ref} style={anchorRect === null ? undefined : floatingStyle(anchorRect)} onClick={e => e.stopPropagation()}
    >
      <div className={css.groupPopHead}>
        <IconFolder size={12} /><span>{t('row.group')}</span>
        <button type="button" className={css.groupPopClose} aria-label={t('manager.close')} onClick={onClose}><IconClose size={10} /></button>
      </div>
      {groups.length === 0 ? <div className={css.groupPopEmpty}>{t('group.noneHint')}</div> : groups.map(group => {
        const member = memberOf.includes(group.id)
        return (
          <button key={group.id} type="button" role="menuitemcheckbox" aria-checked={member} className={css.groupPopItem} onClick={() => onToggle(group.id, !member)}>
            <span className={css.groupMenuItemLabel}>{group.name}</span>
            {member && <IconCheck size={11} />}
          </button>
        )
      })}
    </div>
  )
  return anchorRect === null ? panel : createPortal(panel, document.body)
}
