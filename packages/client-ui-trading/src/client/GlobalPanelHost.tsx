/**
 * Modal overlay host for official DSH global panels (e.g. PluginManagerPage
 * rendered inside AppFrame's [data-global-panel]).
 *
 * Trading shell hides column 2 when chat is folded (shell-pad.css Rule 9) or
 * when a right-rail overlay tab is active (Rules 11-16). Watching layout.panelInfo
 * lets any global panel open cleanly above the trading surface (z-index 840-851)
 * while staying beneath official DSH Modals (1000) and Menus/Toasts (1100).
 */
import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { Observable } from './store.ts'
import { IconClose } from './icons.tsx'
import css from './global-panel-host.module.css'

export interface GlobalPanelInfoSnapshot {
  readonly activePanelId: string | null
}

export interface GlobalPanelHostInjected {
  hooks: {
    panelState: Observable<GlobalPanelInfoSnapshot>
    panelLabels: Observable<Readonly<Record<string, string>>>
  }
  closePanel(): void
}

export type GlobalPanelHostProps =
  PropsRuntime<'shell.overlay'>
  & PropsLocale<'dshtrading.market'>
  & InjectFace<GlobalPanelHostInjected>

function hasNestedOverlay(): boolean {
  return document.querySelector(
    '[role="dialog"]:not([data-dshtrading-global-panel-chrome]), [role="alertdialog"], [role="menu"]',
  ) !== null
}

export function GlobalPanelHost({ t, usePanelState, usePanelLabels, closePanel }: GlobalPanelHostProps) {
  const activePanelId = usePanelState(info => info.activePanelId)
  const panelLabels = usePanelLabels(labels => labels)
  const open = activePanelId !== null

  useEffect(() => {
    document.body.dataset.dshtradingGlobalPanel = open ? 'on' : 'off'
    return () => { delete document.body.dataset.dshtradingGlobalPanel }
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (hasNestedOverlay()) return
      event.preventDefault()
      closePanel()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [open, closePanel])

  if (!open || typeof document === 'undefined') return null

  const title = activePanelId === 'plugins'
    ? t('globalPanel.pluginsTitle')
    : (panelLabels[activePanelId] || activePanelId)

  return createPortal(
    <>
      <div className={css.mask} data-dshtrading-global-panel-mask="true" aria-hidden="true" onClick={closePanel} />
      <div className={css.header} data-dshtrading-global-panel-chrome="true">
        <span className={css.title}>{title}</span>
        <button
          type="button"
          className={css.close}
          aria-label={t('globalPanel.close')}
          title={t('globalPanel.close')}
          onClick={closePanel}
        >
          <IconClose size={14} />
        </button>
      </div>
    </>,
    document.body,
  )
}
