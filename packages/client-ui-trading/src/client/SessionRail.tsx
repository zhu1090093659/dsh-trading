/**
 * Right-edge 44px persistent vertical session rail with 6 mutually exclusive panel tabs
 * (tasks, holdings, flash, macro, files, prediction).
 */
import { useEffect, useState, useSyncExternalStore, type ReactElement } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { FoldStore } from './fold-store.ts'
import type { RightbarStore } from './rightbar-store.ts'
import type { Observable } from './store.ts'
import type { GlobalPanelEntry, GlobalPanelInfoSnapshot } from './GlobalPanelHost.tsx'
import { holdingsPanelStore, setHoldingsPanelOpen } from './holdings-store.ts'
import { IconClock, IconFlash, IconFolder, IconFoldPanel, IconGlobe, IconImBot, IconNewSession, IconPlugins, IconPrediction, IconWallet } from './icons.tsx'
import { ScheduledTasksPanel } from './ScheduledTasksPanel.tsx'
import { HoldingsPanel } from './HoldingsPanel.tsx'
import { FlashPanel } from './FlashPanel.tsx'
import { MacroPanel } from './MacroPanel.tsx'
import { PolymarketPanel } from './PolymarketPanel.tsx'
import type { MarketLocaleKey } from './contract.ts'
import css from './session-rail.module.css'

export interface SessionRailInjected {
  startNewSession(): void
  toggleFold(): void
  openSession(sessionId: string): void
  openFilesPanel(): void
  collapseRightbar(): void
  hooks: { folded: FoldStore; rightbar: RightbarStore }
}

export interface SessionRailGlobalPanelInjected {
  hooks: {
    panelState: Observable<GlobalPanelInfoSnapshot>
    panelEntries: Observable<readonly GlobalPanelEntry[]>
  }
  selectGlobalPanel(panelId: string | null): void
}

export type SessionRailProps =
  PropsRuntime<'shell.overlay'>
  & PropsLocale<'dshtrading.market'>
  & InjectFace<SessionRailInjected>
  & Partial<InjectFace<SessionRailGlobalPanelInjected>>

const DEFAULT_PANEL_STATE: GlobalPanelInfoSnapshot = { activePanelId: null }
const DEFAULT_PANEL_ENTRIES: readonly GlobalPanelEntry[] = []
const defaultUsePanelState = <T,>(sel: (value: GlobalPanelInfoSnapshot) => T): T => sel(DEFAULT_PANEL_STATE)
const defaultUsePanelEntries = <T,>(sel: (value: readonly GlobalPanelEntry[]) => T): T => sel(DEFAULT_PANEL_ENTRIES)

type LocalTab = 'tasks' | 'flash' | 'macro' | 'prediction'

function useBodyFlag(key: string, on: boolean): void {
  useEffect(() => {
    document.body.dataset[key] = on ? 'on' : 'off'
    return () => { delete document.body.dataset[key] }
  }, [key, on])
}

export function SessionRail({
  t,
  useFolded,
  useRightbar,
  usePanelState = defaultUsePanelState,
  usePanelEntries = defaultUsePanelEntries,
  selectGlobalPanel,
  startNewSession,
  toggleFold,
  openSession,
  openFilesPanel,
  collapseRightbar,
}: SessionRailProps) {
  const folded = useFolded(v => v)
  const filesOpen = useRightbar(v => v)
  const activePanelId = usePanelState(info => info.activePanelId)
  const panelEntries = usePanelEntries(entries => entries)
  const holdingsOpen = useSyncExternalStore(holdingsPanelStore.subscribe, holdingsPanelStore.getSnapshot)
  const [localTab, setLocalTab] = useState<LocalTab | null>(null)
  const imEntry = panelEntries.find(e => e.id === 'im-bots')
  const imLabel = imEntry?.label || t('globalPanel.imBotsTitle')

  const tasksOpen = localTab === 'tasks'
  const flashOpen = localTab === 'flash'
  const macroOpen = localTab === 'macro'
  const predictionOpen = localTab === 'prediction'

  useBodyFlag('dshtradingChatFolded', folded)
  useBodyFlag('dshtradingTasksOpen', tasksOpen)
  useBodyFlag('dshtradingHoldingsOpen', holdingsOpen)
  useBodyFlag('dshtradingFlashOpen', flashOpen)
  useBodyFlag('dshtradingMacroOpen', macroOpen)
  useBodyFlag('dshtradingFilesOpen', filesOpen)
  useBodyFlag('dshtradingPredictionOpen', predictionOpen)

  useEffect(() => { if (holdingsOpen) { setLocalTab(null); collapseRightbar() } }, [holdingsOpen])
  useEffect(() => { if (filesOpen) { setLocalTab(null); setHoldingsPanelOpen(false) } }, [filesOpen])

  const toggleLocal = (tab: LocalTab): void => {
    const next = localTab === tab ? null : tab
    setLocalTab(next)
    if (next !== null) { setHoldingsPanelOpen(false); collapseRightbar() }
  }
  const toggleHoldings = (): void => {
    const next = !holdingsOpen
    setHoldingsPanelOpen(next)
    if (next) { setLocalTab(null); collapseRightbar() }
  }
  const closeContainer = (): void => { setLocalTab(null); setHoldingsPanelOpen(false); collapseRightbar() }

  const railTabs: Array<{ key: string; pressed: boolean; label: MarketLocaleKey; icon: ReactElement; onClick: () => void }> = [
    { key: 'tasks', pressed: tasksOpen, label: 'tasks.open', icon: <IconClock size={16} />, onClick: () => toggleLocal('tasks') },
    { key: 'holdings', pressed: holdingsOpen, label: 'trade.holdings.panel.open', icon: <IconWallet size={16} />, onClick: toggleHoldings },
    { key: 'flash', pressed: flashOpen, label: 'stage.flash', icon: <IconFlash size={16} />, onClick: () => toggleLocal('flash') },
    { key: 'macro', pressed: macroOpen, label: 'stage.macro', icon: <IconGlobe size={16} />, onClick: () => toggleLocal('macro') },
    { key: 'files', pressed: filesOpen, label: 'files.open', icon: <IconFolder size={16} />, onClick: () => { if (filesOpen) collapseRightbar(); else openFilesPanel() } },
    { key: 'prediction', pressed: predictionOpen, label: 'stage.prediction', icon: <IconPrediction size={16} />, onClick: () => toggleLocal('prediction') },
  ]

  return (
    <div className={css.rail} data-dshtrading-rail="" role="toolbar" aria-orientation="vertical">
      <button type="button" className={css.button} aria-pressed={folded} aria-label={t(folded ? 'chat.expand' : 'chat.fold')} title={t(folded ? 'chat.expand' : 'chat.fold')} onClick={toggleFold}>
        <IconFoldPanel size={16} />
      </button>
      <button type="button" className={css.button} aria-label={t('entry.new')} title={t('entry.new')} onClick={() => { closeContainer(); if (folded) toggleFold(); startNewSession() }}>
        <IconNewSession size={16} />
      </button>
      <div className={css.divider} aria-hidden="true" />
      {railTabs.map(tab => (
        <button key={tab.key} type="button" className={css.button} aria-pressed={tab.pressed} aria-label={t(tab.label)} title={t(tab.label)} onClick={tab.onClick}>
          {tab.icon}
        </button>
      ))}
      {selectGlobalPanel !== undefined && (
        <div className={css.bottomGroup}>
          <div className={css.divider} aria-hidden="true" />
          <button
            type="button"
            className={css.button}
            data-dshtrading-rail-panel="plugins"
            data-active={activePanelId === 'plugins' ? 'true' : undefined}
            aria-label={t('globalPanel.pluginsTitle')}
            title={t('globalPanel.pluginsTitle')}
            onClick={() => selectGlobalPanel(activePanelId === 'plugins' ? null : 'plugins')}
          >
            <IconPlugins size={16} />
          </button>
          {imEntry !== undefined && (
            <button
              type="button"
              className={css.button}
              data-dshtrading-rail-panel="im-bots"
              data-active={activePanelId === 'im-bots' ? 'true' : undefined}
              aria-label={imLabel}
              title={imLabel}
              onClick={() => selectGlobalPanel(activePanelId === 'im-bots' ? null : 'im-bots')}
            >
              <IconImBot size={16} />
            </button>
          )}
        </div>
      )}
      {tasksOpen && <ScheduledTasksPanel t={t} openSession={sid => { setLocalTab(null); if (folded) toggleFold(); openSession(sid) }} close={() => setLocalTab(null)} />}
      {holdingsOpen && <HoldingsPanel t={t} onClose={() => setHoldingsPanelOpen(false)} />}
      {flashOpen && <FlashPanel t={t} onClose={() => setLocalTab(null)} />}
      {macroOpen && <MacroPanel t={t} onClose={() => setLocalTab(null)} />}
      {predictionOpen && <PolymarketPanel t={t} onClose={() => setLocalTab(null)} />}
    </div>
  )
}
