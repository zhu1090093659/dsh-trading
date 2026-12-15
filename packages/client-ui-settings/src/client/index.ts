/**
 * Trading settings surface, browser half: registers 'settings.section' (trading)
 * and per-market 'dshtrading.market.tab' list slots backed by configForms.
 */
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from './contract/locale-keys.ts'
import {
  createTradingSettingsStore,
  requireAccepted,
  type TradingSettings,
  type TradingSettingsActions,
} from './trading-settings-controller.ts'
import { TradingSettingsSection, type TradingMarketTabEntry } from './TradingSettingsSection.tsx'
import { MarketProviderPanel } from './MarketProviderPanel.tsx'
import { PluginsLauncherIcon, PluginsLauncherSection } from './PluginsLauncherSection.tsx'
import { en, zh } from './locales.ts'

const NS = 'dshtrading.settings'
const SETTINGS_ENTRY_ID = 'dsh-trading-market-router'
const PLUGINS_LAUNCHER_ID = 'dshtrading-plugins'
const OFFICIAL_PLUGINS_ID = 'plugins'

const resolveSlotLabel = (label: unknown): string | undefined =>
  typeof label === 'function' ? (label as () => string)() : typeof label === 'string' ? label : undefined

export const inject = ['slots', 'locale', 'configForms']

const MARKET_TABS: readonly { id: string; order: number }[] = [
  { id: 'crypto', order: 0 },
  { id: 'us', order: 1 },
  { id: 'cn', order: 2 },
  { id: 'hk', order: 3 },
  { id: 'futures', order: 4 },
  { id: 'global', order: 5 },
]

export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-trading-settings: dictionaries')

  const form = ctx.configForms.get<TradingSettings>(SETTINGS_ENTRY_ID)
  const store = createTradingSettingsStore(form)
  const setOp = (path: string[], value: unknown): Promise<void> =>
    requireAccepted(form.mutate([{ op: 'set', path, value: value as never }]), SETTINGS_ENTRY_ID)
  const unsetOp = (path: string[]): Promise<void> =>
    requireAccepted(form.mutate([{ op: 'unset', path }]), SETTINGS_ENTRY_ID)

  const actions: TradingSettingsActions = {
    setProvider: (market, provider) => setOp(['markets', market, 'provider'], provider),
    resetProvider: (market) => unsetOp(['markets', market, 'provider']),
    setCredential: (provider, fields) => setOp(['credentials', provider], fields),
    deleteCredential: (provider) => unsetOp(['credentials', provider]),
    setNewsKey: (value) => (value.trim() ? setOp(['news', 'cryptoPanicKey'], value.trim()) : unsetOp(['news', 'cryptoPanicKey'])),
    resetNewsKey: () => unsetOp(['news', 'cryptoPanicKey']),
    setNewsSources: (market, ids) => setOp(['news', 'sources', market], [...ids]),
    resetNewsSources: (market) => unsetOp(['news', 'sources', market]),
    setJin10Token: (value) => (value.trim() ? setOp(['credentials', 'jin10'], { token: value.trim() }) : unsetOp(['credentials', 'jin10'])),
    clearJin10Token: () => unsetOp(['credentials', 'jin10']),
    async setColorMode(mode) {
      await setOp(['colorMode'], mode)
      try { localStorage.setItem('dshtrading.color_mode.v1', JSON.stringify(mode)) } catch { /* unavailable */ }
      try { window.dispatchEvent(new Event('dshtrading-color-mode-changed')) } catch { /* SSR guard */ }
    },
    setProxy: (next) => setOp(['proxy'], { mode: next.mode, url: next.url.trim(), noProxy: next.noProxy.trim() }),
    resetProxy: () => unsetOp(['proxy']),
  }

  let tabsVersion = -1
  let tabsRevision = -1
  let tabs: readonly TradingMarketTabEntry[] = []
  const tabsHook = {
    getSnapshot: () => {
      const version = ctx.slots.getVersion('dshtrading.market.tab')
      const revision = ctx.locale.getSnapshot().revision
      if (version !== tabsVersion || revision !== tabsRevision) {
        tabsVersion = version
        tabsRevision = revision
        tabs = ctx.slots.entries('dshtrading.market.tab')
          .map((entry) => ({
            id: entry.options.id ?? '',
            order: entry.options.order ?? 0,
            label: resolveSlotLabel(entry.options.label) ?? '',
          }))
          .sort((a, b) => a.order - b.order)
      }
      return tabs
    },
    subscribe: (listener: () => void) => {
      const offLedger = ctx.slots.subscribe('dshtrading.market.tab', listener)
      const offLocale = ctx.locale.subscribe(listener)
      return () => { offLedger(); offLocale() }
    },
  }

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'trading',
    order: 8,
    label: () => t('nav'),
    locale: NS,
    inject: () => ({
      hooks: { tabs: tabsHook, controller: store },
      setColorMode: actions.setColorMode,
      setJin10Token: actions.setJin10Token,
      clearJin10Token: actions.clearJin10Token,
      setProxy: actions.setProxy,
      resetProxy: actions.resetProxy,
    }),
    children: { 'dshtrading.market.tab': { kind: 'list', scope: 'root' } },
  }, TradingSettingsSection))

  ctx.slots.inject('dshtrading.market.tab', function* () {
    for (const market of MARKET_TABS) {
      yield ctx.slots.register({
        name: 'dshtrading.market.tab',
        id: market.id,
        order: market.order,
        label: () => t(('market.' + market.id) as never),
        locale: NS,
        inject: () => ({
          hooks: { controller: store },
          market: market.id,
          ...actions,
        }),
      }, MarketProviderPanel)
    }
  })

  const readService = (name: string): unknown =>
    typeof (ctx as unknown as { get?: (key: string, strict?: boolean) => unknown }).get === 'function'
      ? (ctx as unknown as { get(key: string, strict?: boolean): unknown }).get(name, false)
      : undefined

  const openPlugins = (): boolean => {
    const nav = readService('pluginNavigation') as { openList?: () => void } | undefined
    if (typeof nav?.openList === 'function') {
      nav.openList()
      return true
    }
    const layout = readService('layout') as { selectPanel?: (id: string | null) => void } | undefined
    const mainEntries = (ctx.slots as unknown as { entries(key: string): readonly { options: { key?: string } }[] }).entries('main')
    if (mainEntries.some((entry) => entry.options.key === OFFICIAL_PLUGINS_ID) && typeof layout?.selectPanel === 'function') {
      layout.selectPanel(OFFICIAL_PLUGINS_ID)
      return true
    }
    return false
  }

  ctx.slots.inject('settings.section', () => {
    const rawSlots = ctx.slots as unknown as {
      entries(key: string): readonly { options: { id?: string; key?: string } }[]
      subscribe(key: string, fn: () => void): () => void
    }
    let unregister: (() => void) | undefined
    let syncing = false
    const sync = (): void => {
      if (syncing) return
      syncing = true
      try {
        const hasOfficial = rawSlots.entries('settings.section').some((entry) => entry.options.id === OFFICIAL_PLUGINS_ID)
        const hasNav = typeof (readService('pluginNavigation') as { openList?: unknown } | undefined)?.openList === 'function'
        const hasPanel = rawSlots.entries('main').some((entry) => entry.options.key === OFFICIAL_PLUGINS_ID)
        if (!hasOfficial && (hasNav || hasPanel)) {
          unregister ??= ctx.slots.register({
            name: 'settings.section',
            id: PLUGINS_LAUNCHER_ID,
            order: 15,
            label: () => t('plugins.nav'),
            locale: NS,
            inject: () => ({ openPlugins }),
          }, PluginsLauncherSection)
        } else if (unregister !== undefined) {
          const dispose = unregister
          unregister = undefined
          dispose()
        }
      } finally {
        syncing = false
      }
    }
    const offMain = rawSlots.subscribe('main', sync)
    const offSections = rawSlots.subscribe('settings.section', sync)
    sync()
    return () => {
      offMain()
      offSections()
      unregister?.()
      unregister = undefined
    }
  })

  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
    name: 'settings.section.icon',
    id: PLUGINS_LAUNCHER_ID,
    order: 15,
    label: () => t('plugins.nav'),
  }, PluginsLauncherIcon as never))
}
