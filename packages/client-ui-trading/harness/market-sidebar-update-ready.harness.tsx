/**
 * 组件级 UI 实渲 harness：验证 MarketSidebar 底部的「新版本已就绪 + 一键重启」条
 * 与「更新中…」「有新版」底栏入口状态在浅色/深色主题下的布局、对比度与点击行为。
 */
import { createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../../dsh-i18n/src/ui/tokens.css'
import type { UpdateBadgeState } from '../src/client/api.ts'
import type { MarketLocaleKey } from '../src/client/contract.ts'
import { zh } from '../src/client/locales.ts'
import { MarketSidebar } from '../src/client/MarketSidebar.tsx'
import {
  createWatchlistGroupsStore,
  createWatchlistSortStore,
  createWatchlistStore,
  type SelectionState,
  type Watchlists,
} from '../src/client/store.ts'

const t = (key: MarketLocaleKey, params?: Record<string, unknown>): string => {
  const template = (zh[key] as string | undefined) ?? key
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match))
}

window.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url.includes('/dshtrading/api/markets')) {
    return new Response(JSON.stringify({ ok: true, markets: [{ id: 'us' }, { id: 'cn' }, { id: 'crypto' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  if (url.includes('/dshtrading/api/symbols')) {
    return new Response(JSON.stringify({ ok: true, symbols: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  if (url.includes('/dshtrading/api/tickers')) {
    return new Response(JSON.stringify({ ok: true, tickers: {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  if (url.includes('/dshtrading/api/klines')) {
    return new Response(JSON.stringify({ ok: true, klines: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
}) as typeof fetch

const watchlists = createWatchlistStore()
watchlists.add('crypto', { market: 'crypto', symbol: 'BTCUSDT', name: 'Bitcoin' })
watchlists.add('us', { market: 'us', symbol: 'NVDA', name: 'NVIDIA' })
watchlists.add('cn', { market: 'cn', symbol: '600519.SH', name: '贵州茅台' })
const groups = createWatchlistGroupsStore()
const sort = createWatchlistSortStore()
const selection: SelectionState = { instrument: null }

let currentBadge: UpdateBadgeState = { status: 'ready', available: true, version: '0.10.3' }
let setBadgeHook: ((next: UpdateBadgeState) => void) | undefined
let relaunchClicks = 0
let openUpdaterClicks = 0

function Demo() {
  const [badge, setBadge] = useState<UpdateBadgeState>(currentBadge)
  setBadgeHook = setBadge
  return createElement(MarketSidebar as never, {
    t,
    useSelection: <T,>(sel: (value: SelectionState) => T): T => sel(selection),
    useWatchlists: <T,>(sel: (value: Watchlists) => T): T => sel(watchlists.getSnapshot()),
    useGroups: <T,>(sel: (value: ReturnType<typeof groups.getSnapshot>) => T): T => sel(groups.getSnapshot()),
    useSortPrefs: <T,>(sel: (value: ReturnType<typeof sort.getSnapshot>) => T): T => sel(sort.getSnapshot()),
    addInstrument: () => {},
    removeInstrument: () => {},
    selectInstrument: () => {},
    openSettings: () => {},
    createGroup: async () => ({ ok: false as const, reason: 'unavailable' as const }),
    renameGroup: async () => ({ ok: false as const, reason: 'unavailable' as const }),
    deleteGroup: async () => false,
    assignGroupMember: async () => true,
    setActiveGroup: () => {},
    setPinned: async (key: string, pinned: boolean) => groups.setPinned(key, pinned),
    cycleSort: (zone: Parameters<typeof sort.cycle>[0]) => sort.cycle(zone),
    updateBadge: badge,
    onOpenUpdater: () => { openUpdaterClicks += 1 },
    onRestartToUpdate: () => { relaunchClicks += 1 },
  })
}

document.body.style.margin = '0'
document.body.style.padding = '0'
document.body.style.minHeight = '100vh'
document.body.style.fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'

const mountRoot = document.getElementById('root') ?? document.body
mountRoot.style.padding = '32px'
mountRoot.style.height = 'auto'
mountRoot.style.minHeight = '100%'
mountRoot.style.boxSizing = 'border-box'

const dockFrame = document.createElement('div')
dockFrame.style.width = '272px'
dockFrame.style.height = '620px'
dockFrame.style.margin = '0 auto'
dockFrame.style.borderRadius = '10px'
dockFrame.style.overflow = 'hidden'
dockFrame.style.boxSizing = 'border-box'
mountRoot.appendChild(dockFrame)

const applyTheme = (dark: boolean) => {
  if (dark) {
    document.documentElement.setAttribute('data-theme', 'dark')
    document.body.style.background = '#0b1220'
    mountRoot.style.background = '#0b1220'
    dockFrame.style.border = '1px solid #2e3342'
  } else {
    document.documentElement.removeAttribute('data-theme')
    document.body.style.background = '#f1f5f9'
    mountRoot.style.background = '#f1f5f9'
    dockFrame.style.border = '1px solid #cbd5e1'
  }
}

applyTheme(false)
const root = createRoot(dockFrame)
root.render(createElement(Demo))

const checkNoOverflow = () => document.documentElement.scrollWidth <= window.innerWidth + 1

;(window as unknown as Record<string, unknown>).__h = {
  applyTheme,
  checkNoOverflow,
  setBadge: (next: UpdateBadgeState) => new Promise<void>((resolve) => {
    currentBadge = next
    setBadgeHook?.(next)
    setTimeout(resolve, 40)
  }),
  getCounts: () => ({ relaunchClicks, openUpdaterClicks }),
  clickRestart: () => {
    const btn = [...document.querySelectorAll('button')].find((el) => el.textContent === zh['entry.restartNow'])
    btn?.click()
  },
}

;(window as unknown as Record<string, unknown>).__uiHarness = {
  ready: new Promise<boolean>((resolve) => {
    setTimeout(() => resolve(true), 80)
  }),
  steps: [
    {
      name: '01-ready-light',
      expect: `(() => {
        const text = document.body.innerText;
        __h.clickRestart();
        const ok = text.includes('新版本 0.10.3 已就绪') && text.includes('重启') && text.includes('软件更新') && __h.getCounts().relaunchClicks === 1 && __h.checkNoOverflow();
        return {
          ok,
          detail: 'ready=' + text.includes('新版本 0.10.3 已就绪') + ' relaunchClicks=' + __h.getCounts().relaunchClicks,
        };
      })()`,
    },
    {
      name: '02-ready-dark',
      run: `(() => {
        __h.applyTheme(true);
        return new Promise((r) => setTimeout(r, 40));
      })()`,
      expect: `(() => ({
        ok: document.documentElement.getAttribute('data-theme') === 'dark' && document.body.innerText.includes('新版本 0.10.3 已就绪') && __h.checkNoOverflow(),
        detail: 'darkReady=' + document.body.innerText.includes('新版本 0.10.3 已就绪'),
      }))()`,
    },
    {
      name: '03-updating-light',
      run: `(() => {
        __h.applyTheme(false);
        return __h.setBadge({ status: 'updating', available: false, version: '0.10.3' });
      })()`,
      expect: `(() => {
        const text = document.body.innerText;
        const ok = text.includes('更新中…') && !text.includes('新版本 0.10.3 已就绪') && __h.checkNoOverflow();
        return {
          ok,
          detail: 'updating=' + text.includes('更新中…') + ' noReadyBar=' + !text.includes('新版本 0.10.3 已就绪'),
        };
      })()`,
    },
    {
      name: '04-available-light',
      run: `(() => {
        return __h.setBadge({ status: 'available', available: true, version: '0.11.0' });
      })()`,
      expect: `(() => {
        const text = document.body.innerText;
        const ok = text.includes('有新版') && !text.includes('更新中…') && __h.checkNoOverflow();
        return {
          ok,
          detail: 'available=' + text.includes('有新版'),
        };
      })()`,
    },
  ],
}
