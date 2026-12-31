/**
 * Trading GUI shell client entry: registers locale dictionaries, stores, host sync,
 * tradingStageViews/tradingBridge services, slot overlays, toolviews, and KDAS context menu.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { ISessions, SessionSearchFrame, SessionSearchStreamRequest, SessionTarget } from '@deepseek-ai/dsh-api-session-controller/client'
import { effectiveInstanceParams, symbolScopeKey, type IndicatorMarketScope, type IndicatorRegistry } from '@dshtrading/indicators'
import type { Instrument, MarketId } from './types.ts'
import { createSelectionStore, createWatchlistGroupsStore, createWatchlistSortStore, createWatchlistStore } from './store.ts'
import { createChartStateStore } from './chart-state.ts'
import { createChartSignalStateStore } from './chart-signal-state.ts'
import { wireHostChartSignalSync } from './host-chart-signal-sync.ts'
import { strategyRoster } from './strategy-roster.ts'
import type { ChartSignalBinding } from '@dshtrading/strategies'
import { indicators, unmarkCustomIndicator } from './indicator-registry.ts'
import { customIndicatorLoader } from './indicator-load.ts'
import { stageViews } from './stage-views.ts'
import { createTradingBridgeService, deleteCustomIndicator, subscribeTradingBridgeReady, subscribeTradingEvents } from './api.ts'
import { OrderCard, WatchlistChipCard } from './toolview.tsx'
import { MarketDock } from './MarketDock.tsx'
import { QuotePane } from './QuotePane.tsx'
import { HomeHistory } from './HomeHistory.tsx'
import { SessionRail } from './SessionRail.tsx'
import { ChatResizeHandle } from './ChatResizeHandle.tsx'
import { GlobalPanelHost, type GlobalPanelEntry, type GlobalPanelInfoSnapshot } from './GlobalPanelHost.tsx'
import { KdasDayDot } from './QuoteStage.tsx'
import {
  KDAS_ACTION_ADD, KDAS_ACTION_MOUNT, KDAS_ACTION_REMOVE_ANCHOR, KDAS_ID, KDAS_MENU_DAY_ICON,
  KDAS_MENU_TARGET, addKdasDay, installKdasContextMenu, kdasDayFromActionId, kdasMenuActions,
  removeKdasDay, type KdasContextMenus, type KdasMenuValue,
} from './kdas-menu.ts'
import { foldStore, marketFoldStore } from './fold-store.ts'
import { rightbarStore } from './rightbar-store.ts'
import { wireHostWatchlistSync } from './host-watchlist-sync.ts'
import { wireHostChartSync } from './host-chart-sync.ts'
import '../../../dsh-i18n/src/ui/tokens.css'
import './shell-pad.css'
import { en, zh } from './locales.ts'

const NS = 'dshtrading.market'
export const inject = ['slots', 'locale', 'sessions', 'uiWorkspace']

interface WorkspaceNavigation {
  startSession(workspaceId?: string): void
  openSession(sessionId: string): void
  forkSession(sessionId: string): Promise<void>
  archiveSession(sessionId: string): Promise<void>
  editProject?(workspaceId: string): void
}
interface SettingsShellStoreFace { create(): { actions: { open(): void } } }
interface SidebarRightFace { openTab(kind: string): void; isExpanded(): boolean; toggleExpanded(): void }
interface LayoutPanelFace {
  readonly panelInfo: {
    getSnapshot(): GlobalPanelInfoSnapshot
    subscribe(listener: () => void): () => void
  }
  selectPanel(panelId: string | null): void
}

const resolveSlotLabel = (label: unknown): string | undefined =>
  typeof label === 'function' ? (label as () => string)() : typeof label === 'string' ? label : undefined

export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind(NS)
  const tStrategy = ctx.locale.bind('dshtrading.strategies' as never) as unknown as (key: string, params?: Record<string, unknown>) => string
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-trading-market: dictionaries')

  const selection = createSelectionStore()
  const watchlists = createWatchlistStore()
  const watchlistGroups = createWatchlistGroupsStore()
  const watchlistSort = createWatchlistSortStore()
  const chart = createChartStateStore(indicators)
  const chartSignals = createChartSignalStateStore()
  const sessions = ctx.sessions as unknown as ISessions

  const uiWorkspace = (): WorkspaceNavigation | undefined => ctx.get('uiWorkspace', false) as unknown as WorkspaceNavigation | undefined
  const startNewSession = (): void => { uiWorkspace()?.startSession() }
  const openSession = (sessionId: string): void => { uiWorkspace()?.openSession(sessionId) }

  const openSettings = (): void => {
    const ledger = ctx.slots as unknown as { entries(key: string): readonly { store?: SettingsShellStoreFace }[] }
    try { ledger.entries('sidebar.settings')[0]?.store?.create().actions.open() } catch { return }
    try { document.body.dataset.dshtradingSettingsPath = 'store' } catch { /* SSR guard */ }
  }

  const chatFolded = foldStore()
  const marketFolded = marketFoldStore()
  const toggleFold = (): void => { chatFolded.toggle() }
  const toggleMarketFold = (): void => { marketFolded.toggle() }

  ctx.effect(() => {
    try { document.body.dataset.dshtradingChatFolded = chatFolded.getSnapshot() ? 'on' : 'off' } catch { /* SSR */ }
    return () => { try { delete document.body.dataset.dshtradingChatFolded } catch { /* SSR */ } }
  }, 'dsh-trading-market: initial chat fold attribute')

  const rightbar = rightbarStore()
  const sidebarRight = (): SidebarRightFace | undefined => ctx.get('sidebarRight', false) as SidebarRightFace | undefined
  const openFilesPanel = (): void => { sidebarRight()?.openTab('files') }
  const collapseRightbar = (): void => { const svc = sidebarRight(); if (svc?.isExpanded()) svc.toggleExpanded() }

  ctx.slots.onEntryError((slot: string, _entry: unknown, error: unknown) => { console.error(`[dsh-trading] slot entry crashed: ${slot}`, error) })
  ctx.reflect.provide('tradingStageViews', stageViews)
  ctx.reflect.provide('tradingBridge', createTradingBridgeService())

  ctx.slots.inject('tool.call.toolview', function* () {
    for (const market of ['crypto', 'us', 'cn', 'hk', 'futures', 'global'] as const) {
      yield ctx.slots.register({ name: 'tool.call.toolview', key: `${market}_place_order`, locale: NS }, OrderCard as never)
    }
    yield ctx.slots.register({ name: 'tool.call.toolview', key: 'watchlist_add', locale: NS }, WatchlistChipCard as never)
    yield ctx.slots.register({ name: 'tool.call.toolview', key: 'watchlist_select', locale: NS }, WatchlistChipCard as never)
  })

  ctx.inject(['tradingIndicators'] as never, scope => {
    for (const def of (scope as unknown as { tradingIndicators: IndicatorRegistry }).tradingIndicators.list()) indicators.register(def)
  })

  void customIndicatorLoader.load()
  void strategyRoster.load()
  subscribeTradingBridgeReady(() => {
    customIndicatorLoader.bridgeReady()
    void strategyRoster.bridgeReady()
  })
  subscribeTradingEvents({
    indicators: () => customIndicatorLoader.reload(),
    strategies: () => { void strategyRoster.reload() },
  })
  wireHostWatchlistSync({ watchlists, selection, groups: watchlistGroups })
  wireHostChartSync({ chart })
  wireHostChartSignalSync({ chartSignals })

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'dshtrading-market-dock', order: 10, locale: NS,
    inject: () => ({
      hooks: { selection, watchlists, marketFolded, groups: watchlistGroups, sortPrefs: watchlistSort },
      addInstrument: (m: MarketId, inst: Instrument) => watchlists.add(m, inst),
      removeInstrument: (m: MarketId, sym: string) => watchlists.remove(m, sym),
      selectInstrument: (inst: Instrument) => selection.select(inst),
      toggleFold: toggleMarketFold,
      openSettings,
      createGroup: (name: string) => watchlistGroups.create(name),
      renameGroup: (id: string, name: string) => watchlistGroups.rename(id, name),
      deleteGroup: (id: string) => watchlistGroups.delete(id),
      assignGroupMember: (id: string, m: string, sym: string, member: boolean, name?: string) => watchlistGroups.assignMember(id, m, sym, member, name),
      setActiveGroup: (id: string | null) => watchlistGroups.setActiveGroup(id),
      setPinned: (key: string, pinned: boolean) => watchlistGroups.setPinned(key, pinned),
      cycleSort: (zone: 'rows' | 'pinned') => watchlistSort.cycle(zone),
    }),
  }, MarketDock))

  ctx.slots.inject('sidebar.workspaces', () => ctx.slots.register({
    name: 'sidebar.workspaces', id: 'dshtrading-home-history', priority: -1, locale: NS,
    inject: () => ({
      openSession,
      startNewSession,
      renameSession: async (sessionId: string, title: string) => {
        await sessions.using(sessionId as SessionTarget, { source: 'controllerOperation' }, async ref => {
          const result = await ref.binding.session.rename(title)
          if (!result.ok) throw new Error(result.error.message)
        })
      },
      forkSession: (sessionId: string) => { uiWorkspace()?.forkSession(sessionId).catch(e => console.warn('[dsh-trading] session fork rejected:', e)) },
      archiveSession: (sessionId: string) => { uiWorkspace()?.archiveSession(sessionId).catch(e => console.warn('[dsh-trading] session archive rejected:', e)) },
      deleteWorkspace: async (workspaceId: string) => {
        const ws = ctx.get('workspaces', false) as unknown as { delete(id: string): Promise<void> } | undefined
        if (ws === undefined) throw new Error('workspaces service unavailable')
        await ws.delete(workspaceId)
      },
      editWorkspace: (workspaceId: string) => { uiWorkspace()?.editProject?.(workspaceId) },
      searchSessions: typeof sessions.searchStream === 'function'
        ? (request: SessionSearchStreamRequest, signal: AbortSignal): AsyncIterable<SessionSearchFrame> => sessions.searchStream(request, signal)
        : undefined,
    }),
  } as never, HomeHistory as never))

  let panelSnapshot: GlobalPanelInfoSnapshot = { activePanelId: null }
  const panelStateListeners = new Set<() => void>()
  const setPanelSnapshot = (next: GlobalPanelInfoSnapshot): void => {
    if (next.activePanelId === panelSnapshot.activePanelId) return
    panelSnapshot = next
    for (const listener of panelStateListeners) listener()
  }
  const panelState = {
    getSnapshot: (): GlobalPanelInfoSnapshot => panelSnapshot,
    subscribe: (listener: () => void): (() => void) => {
      panelStateListeners.add(listener)
      return () => { panelStateListeners.delete(listener) }
    },
  }
  let activeLayout: LayoutPanelFace | undefined
  const selectGlobalPanel = (panelId: string | null): void => { activeLayout?.selectPanel(panelId) }

  let entriesVersion = -1
  let entriesRevision = -1
  let entriesCache: readonly GlobalPanelEntry[] = []
  const panelEntries = {
    getSnapshot: (): readonly GlobalPanelEntry[] => {
      const version = ctx.slots.getVersion('sidebar.panellist')
      const revision = ctx.locale.getSnapshot().revision
      if (version !== entriesVersion || revision !== entriesRevision) {
        entriesVersion = version
        entriesRevision = revision
        const collected: Array<GlobalPanelEntry & { readonly index: number }> = []
        const seen = new Set<string>()
        const raw = ctx.slots.entries('sidebar.panellist')
        for (let i = 0; i < raw.length; i += 1) {
          const opts = raw[i]!.options as { id?: unknown; label?: unknown; order?: unknown }
          const id = typeof opts.id === 'string' ? opts.id : ''
          if (!id || seen.has(id)) continue
          seen.add(id)
          const label = resolveSlotLabel(opts.label) || id
          const order = typeof opts.order === 'number' ? opts.order : 0
          collected.push({ id, label, order, index: i })
        }
        collected.sort((a, b) => a.order - b.order || a.index - b.index)
        entriesCache = collected.map(({ id, label, order }) => ({ id, label, order }))
      }
      return entriesCache
    },
    subscribe: (listener: () => void): (() => void) => {
      const offLedger = ctx.slots.subscribe('sidebar.panellist', listener)
      const offLocale = ctx.locale.subscribe(listener)
      return () => { offLedger(); offLocale() }
    },
  }

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'dshtrading-session-rail', order: 60, locale: NS,
    inject: () => ({
      startNewSession,
      toggleFold,
      openSession,
      openFilesPanel,
      collapseRightbar,
      selectGlobalPanel,
      hooks: { folded: chatFolded, rightbar, panelState, panelEntries },
    }),
  }, SessionRail as never))

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'dshtrading-chat-resize-handle', order: 61, locale: NS,
    inject: () => ({ hooks: { folded: chatFolded } }),
  }, ChatResizeHandle))

  ctx.inject(['layout', 'slots'] as never, scope => {
    const layout = (scope as unknown as { layout: LayoutPanelFace }).layout
    const scopeSlots = (scope as unknown as { slots: typeof ctx.slots }).slots
    scope.effect(() => {
      activeLayout = layout
      setPanelSnapshot(layout.panelInfo.getSnapshot())
      const off = layout.panelInfo.subscribe(() => { setPanelSnapshot(layout.panelInfo.getSnapshot()) })
      return () => {
        off()
        if (activeLayout === layout) activeLayout = undefined
        setPanelSnapshot({ activePanelId: null })
      }
    }, 'dsh-trading-market: layout panel bridge')
    scopeSlots.inject('shell.overlay', () => scopeSlots.register({
      name: 'shell.overlay',
      id: 'dshtrading-global-panel-host',
      order: 85,
      locale: NS,
      inject: () => ({
        hooks: { panelState, panelEntries },
        selectPanel: selectGlobalPanel,
        closePanel: () => { selectGlobalPanel(null) },
      }),
    }, GlobalPanelHost as never))
  })

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'dshtrading-quote-pane', order: 50, locale: NS,
    inject: () => ({
      hooks: { selection, chart, chartSignals, watchlists, watchlistGroups },
      setChartSignalGlobal: (binding: ChartSignalBinding) => chartSignals.setGlobal(binding),
      setChartSignalSymbol: (m: MarketId, sym: string, binding: ChartSignalBinding) => chartSignals.setSymbol(m, sym, binding),
      clearChartSignalSymbol: (m: MarketId, sym: string) => chartSignals.clearSymbol(m, sym),
      clearChartSignals: () => chartSignals.clearAll(),
      tStrategy,
      selectInstrument: (inst: Instrument) => selection.select(inst),
      toggleIndicator: (id: string) => chart.togglePreset(id),
      setIndicatorParams: (id: string, params: Record<string, number>, scopeKey?: string) => chart.setParams(id, params, scopeKey),
      clearIndicatorSymbolParams: (id: string, scopeKey: string) => chart.clearSymbolParams(id, scopeKey),
      setIndicatorVisible: (id: string, visible: boolean, scopeKey?: string) => {
        const split = scopeKey !== undefined ? scopeKey.indexOf(':') : -1
        if (scopeKey !== undefined && split > 0) chart.setSymbolVisibility(id, scopeKey.slice(0, split), scopeKey.slice(split + 1), visible)
      },
      setIndicatorScope: (id: string, m: MarketId, scope: IndicatorMarketScope | undefined) => chart.setMarketScope(id, m, scope),
      removeIndicator: (id: string) => { if (chart.isActive(id)) chart.togglePreset(id) },
      deleteIndicator: async (id: string) => {
        const ok = await deleteCustomIndicator(id)
        if (ok) { indicators.unregister(id); unmarkCustomIndicator(id); chart.removeInstance(id) }
        return ok
      },
    }),
  }, QuotePane))

  const runKdasAction = (value: KdasMenuValue, id: string): void => {
    const write = (params: Record<string, number>): void => chart.setParams(KDAS_ID, params, symbolScopeKey(value.market, value.symbol))
    const inst = chart.instanceFor(KDAS_ID)
    const current = inst === undefined ? {} : effectiveInstanceParams(inst, value.market, value.symbol)
    if (id === KDAS_ACTION_MOUNT || id === KDAS_ACTION_ADD) {
      const added = addKdasDay(current, value.barDay)
      if (added.ok) write(added.params)
      return
    }
    const kd = id === KDAS_ACTION_REMOVE_ANCHOR ? value.anchorDay : kdasDayFromActionId(id)
    if (kd !== null) { const removed = removeKdasDay(current, kd); if (removed.ok) write(removed.params) }
  }

  ctx.inject(['contextMenus'] as never, scope => {
    const menus = (scope as unknown as { contextMenus: KdasContextMenus }).contextMenus
    scope.effect(() => installKdasContextMenu(menus), 'dsh-trading-market: kdas menu service')
    scope.effect(() => menus.register({
      id: 'dshtrading-kdas', target: KDAS_MENU_TARGET, order: 0,
      resolve: (value: KdasMenuValue) => kdasMenuActions(value, t).map(a => ({ ...a, run: () => runKdasAction(value, a.id) })),
    }), 'dsh-trading-market: kdas menu actions')
    const iconSlot = ctx.slots as unknown as {
      inject(key: string, provider: () => () => void): void
      register(options: { readonly name: string; readonly key: string }, component: unknown): () => void
    }
    iconSlot.inject('contextMenu.icon', () => iconSlot.register({ name: 'contextMenu.icon', key: KDAS_MENU_DAY_ICON }, KdasDayDot))
  })
}
