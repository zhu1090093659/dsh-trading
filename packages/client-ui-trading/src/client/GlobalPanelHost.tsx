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
import { IconClose, IconImBot, IconPlugins } from './icons.tsx'
import css from './global-panel-host.module.css'

export interface GlobalPanelInfoSnapshot {
  readonly activePanelId: string | null
}

export interface GlobalPanelEntry {
  readonly id: string
  readonly label: string
  readonly order: number
}

export interface GlobalPanelHostInjected {
  hooks: {
    panelState: Observable<GlobalPanelInfoSnapshot>
    panelEntries: Observable<readonly GlobalPanelEntry[]>
  }
  selectPanel(panelId: string | null): void
  closePanel(): void
}

export type GlobalPanelHostProps =
  PropsRuntime<'shell.overlay'>
  & PropsLocale<'dshtrading.market'>
  & InjectFace<GlobalPanelHostInjected>

export function globalPanelTitle(
  id: string,
  entries: readonly GlobalPanelEntry[],
  t: GlobalPanelHostProps['t'],
): string {
  if (id === 'plugins') return t('globalPanel.pluginsTitle')
  if (id === 'im-bots') return entries.find(e => e.id === 'im-bots')?.label || t('globalPanel.imBotsTitle')
  return entries.find(e => e.id === id)?.label || id
}

function panelIcon(id: string) {
  if (id === 'plugins') return <IconPlugins size={14} />
  if (id === 'im-bots') return <IconImBot size={14} />
  return null
}

function uniqueEntries(entries: readonly GlobalPanelEntry[]): GlobalPanelEntry[] {
  const seen = new Set<string>()
  const out: GlobalPanelEntry[] = []
  for (const entry of entries) {
    if (!entry.id || seen.has(entry.id)) continue
    seen.add(entry.id)
    out.push(entry)
  }
  return out
}

function hasNestedOverlay(): boolean {
  return document.querySelector(
    '[role="dialog"]:not([data-dshtrading-global-panel-chrome]), [role="alertdialog"], [role="menu"]',
  ) !== null
}

export function GlobalPanelHost({ t, usePanelState, usePanelEntries, selectPanel, closePanel }: GlobalPanelHostProps) {
  const activePanelId = usePanelState(info => info.activePanelId)
  const rawEntries = usePanelEntries(entries => entries)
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

  const tabs = uniqueEntries(rawEntries)

  return createPortal(
    <>
      <div className={css.mask} data-dshtrading-global-panel-mask="true" aria-hidden="true" onClick={closePanel} />
      <div className={css.header} data-dshtrading-global-panel-chrome="true">
        {tabs.length > 1 ? (
          <div className={css.tabs} role="tablist" aria-label={t('globalPanel.switcher')}>
            {tabs.map(entry => {
              const selected = entry.id === activePanelId
              return (
                <button
                  key={entry.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-global-panel-tab={entry.id}
                  className={css.tab}
                  onClick={() => { selectPanel(entry.id) }}
                >
                  {panelIcon(entry.id)}
                  <span>{globalPanelTitle(entry.id, tabs, t)}</span>
                </button>
              )
            })}
          </div>
        ) : (
          <span className={css.title}>{globalPanelTitle(activePanelId, tabs, t)}</span>
        )}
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
