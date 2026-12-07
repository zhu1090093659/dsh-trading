/**
 * Software-update dialog shell ('shell.overlay' entry).
 */
import { useCallback, useEffect, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { cx } from '../../../dsh-i18n/src/ui/formatters.ts'
import p from '../../../dsh-i18n/src/ui/primitives.module.css'
import { shouldCloseModalOnKey } from '../../../dsh-i18n/src/ui/ui-primitives.ts'
import { UPDATER_OPEN_EVENT } from './contract.ts'
import { UpdaterPanel } from './UpdaterPanel.tsx'
import css from './updater-dialog.module.css'

export type UpdaterDialogProps = PropsLocale<'dshtrading.updater'>

export function UpdaterDialog({ t }: UpdaterDialogProps) {
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])

  useEffect(() => {
    const onOpen = () => setOpen(true)
    window.addEventListener(UPDATER_OPEN_EVENT, onOpen)
    return () => window.removeEventListener(UPDATER_OPEN_EVENT, onOpen)
  }, [])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => { if (shouldCloseModalOnKey(event)) close() }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open, close])

  if (!open) return null
  return (
    <div className={cx(p.modalOverlay, css.overlay)} role="presentation">
      <div className={css.mask} aria-hidden="true" onClick={close} />
      <div className={cx(p.modalDialog, css.panel)} role="dialog" aria-modal="true" aria-label={t('nav')}>
        <div className={p.modalHeader}>
          <span className={css.title}>{t('nav')}</span>
          <button type="button" className={p.iconBtn} aria-label={t('close')} title={t('close')} onClick={close}>
            <svg viewBox="0 0 16 16" width={14} height={14} aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4.25 4.25l7.5 7.5M11.75 4.25l-7.5 7.5" />
            </svg>
          </button>
        </div>
        <div className={p.modalBody}>
          <UpdaterPanel t={t} />
        </div>
      </div>
    </div>
  )
}
