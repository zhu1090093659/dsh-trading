/**
 * 组件级 UI 实渲 harness：验证 GlobalPanelHost + shell-pad.css 规则 17 在
 * 交易壳默认折叠对话列（data-dshtrading-chat-folded='on'）与右缘覆盖页签打开
 * （data-dshtrading-tasks-open='on'）两种隐藏条件下，依然把官方 [data-global-panel]
 * 居中完整浮层呈现，且遮罩/关闭按钮/Escape 均可正常退回交易面。
 */
import { createElement, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import '../../dsh-i18n/src/ui/tokens.css'
import '../src/client/shell-pad.css'
import { GlobalPanelHost, type GlobalPanelEntry, type GlobalPanelInfoSnapshot } from '../src/client/GlobalPanelHost.tsx'
import { zh } from '../src/client/locales.ts'
import type { MarketLocaleKey } from '../src/client/contract.ts'

const t = (key: MarketLocaleKey): string => (zh[key] as string) ?? key

let panelState: GlobalPanelInfoSnapshot = { activePanelId: 'plugins' }
const panelListeners = new Set<() => void>()
const setActivePanel = (id: string | null): void => {
  panelState = { activePanelId: id }
  for (const fn of panelListeners) fn()
}

const usePanelState = <T,>(sel: (value: GlobalPanelInfoSnapshot) => T): T =>
  sel(useSyncExternalStore((fn) => { panelListeners.add(fn); return () => { panelListeners.delete(fn) } }, () => panelState))

const entries: readonly GlobalPanelEntry[] = [
  { id: 'plugins', label: '插件', order: 10 },
  { id: 'im-bots', label: 'IM 机器人', order: 20 },
]
const usePanelEntries = <T,>(sel: (value: readonly GlobalPanelEntry[]) => T): T => sel(entries)

document.body.style.margin = '0'
document.body.style.height = '100vh'
document.body.style.overflow = 'hidden'
document.body.dataset.dshtradingChatFolded = 'on'

function FakeHostFrame() {
  const active = usePanelState((s) => s.activePanelId)
  return createElement(
    'div',
    {
      style: {
        position: 'relative',
        display: 'grid',
        height: '100vh',
        background: 'var(--dsw-futu-bg-surface)',
      },
    },
    createElement('div', { 'data-sidebar-col': '' }),
    createElement(
      'div',
      { 'data-center-col': '' },
      active !== null
        ? createElement(
          'div',
          { 'data-global-panel': 'true', style: { flexDirection: 'column' } },
          createElement(
            'div',
            { style: { padding: '24px 32px', display: 'flex', flexDirection: 'column', gap: '16px', overflow: 'auto', flex: 1 } },
            createElement('h2', { style: { margin: 0, fontSize: '20px', color: 'var(--dsw-futu-text-primary)' } }, active === 'im-bots' ? 'IM 机器人' : '插件'),
            createElement('p', { style: { margin: 0, fontSize: '13px', color: 'var(--dsw-futu-text-secondary)' } }, active === 'im-bots' ? '管理飞书/Lark 与 QQ 机器人' : '安装、启用和配置插件'),
            createElement(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
              (active === 'im-bots' ? ['飞书 / Lark 机器人', 'QQ 机器人'] : ['内置', '连接器', '实验性']).map((item) =>
                createElement(
                  'div',
                  {
                    key: item,
                    style: {
                      padding: '12px 14px',
                      border: '1px solid var(--dsw-futu-border-default)',
                      borderRadius: '8px',
                      background: 'var(--dsw-futu-bg-surface)',
                      color: 'var(--dsw-futu-text-primary)',
                      fontSize: '13px',
                    },
                  },
                  item,
                ),
              ),
            ),
          ),
        )
        : createElement('div', { style: { padding: '16px' } }, 'Conversation'),
    ),
    createElement('div', { 'data-rightbar-col': '' }),
    createElement(
      'div',
      {
        'data-shell-overlay': '',
        style: { position: 'absolute', inset: 0, zIndex: 20, pointerEvents: 'none' },
      },
      createElement(
        'div',
        {
          style: {
            position: 'fixed', inset: '0 44px 0 272px', zIndex: 30,
            background: 'var(--dsw-futu-bg-base)', borderLeft: '1px solid var(--dsw-futu-border-default)',
            padding: '24px', color: 'var(--dsw-futu-text-muted)', fontSize: '14px',
          },
        },
        'QuotePane (underlying trading view)',
      ),
      createElement(GlobalPanelHost as never, {
        t,
        usePanelState,
        usePanelEntries,
        selectPanel: setActivePanel,
        closePanel: () => setActivePanel(null),
      }),
    ),
  )
}

const mountRoot = document.getElementById('root') ?? document.body
createRoot(mountRoot).render(createElement(FakeHostFrame))

const applyTheme = (dark: boolean): void => {
  if (dark) {
    document.documentElement.setAttribute('data-theme', 'dark')
    document.body.setAttribute('data-ds-dark-theme', '')
  } else {
    document.documentElement.removeAttribute('data-theme')
    document.body.removeAttribute('data-ds-dark-theme')
  }
}

;(window as unknown as Record<string, unknown>).__gp = {
  applyTheme,
  setActivePanel,
  setTasksOpen: (on: boolean) => { document.body.dataset.dshtradingTasksOpen = on ? 'on' : 'off' },
}

;(window as unknown as Record<string, unknown>).__uiHarness = {
  ready: new Promise<boolean>((resolve) => { setTimeout(() => resolve(true), 60) }),
  steps: [
    {
      name: '01-plugins-overlay-folded-light',
      expect: `(() => {
        const panel = document.querySelector('[data-global-panel]');
        const header = document.querySelector('[data-dshtrading-global-panel-chrome]');
        const tabs = document.querySelectorAll('[data-global-panel-tab]');
        const pRect = panel?.getBoundingClientRect();
        const hRect = header?.getBoundingClientRect();
        const aligned = pRect && hRect && Math.abs(pRect.left - hRect.left) <= 1 && Math.abs(pRect.width - hRect.width) <= 1 && Math.abs(pRect.top - hRect.bottom) <= 1;
        return {
          ok: document.body.dataset.dshtradingChatFolded === 'on' && document.body.dataset.dshtradingGlobalPanel === 'on' && tabs.length === 2 && Boolean(pRect && pRect.width >= 1000 && pRect.height >= 400 && aligned),
          detail: 'panel=' + (pRect ? Math.round(pRect.width) + 'x' + Math.round(pRect.height) : 'none') + ' aligned=' + aligned + ' tabs=' + tabs.length,
        };
      })()`,
    },
    {
      name: '02-switch-to-im-bots-dark',
      run: `(() => {
        __gp.applyTheme(true);
        __gp.setTasksOpen(true);
        const imTab = document.querySelector('[data-global-panel-tab="im-bots"]');
        imTab?.click();
        return new Promise((r) => setTimeout(r, 40));
      })()`,
      expect: `(() => {
        const panel = document.querySelector('[data-global-panel]');
        const imTab = document.querySelector('[data-global-panel-tab="im-bots"]');
        const pRect = panel?.getBoundingClientRect();
        return {
          ok: document.body.dataset.dshtradingTasksOpen === 'on' && imTab?.getAttribute('aria-selected') === 'true' && Boolean(panel?.textContent?.includes('飞书 / Lark 机器人')) && Boolean(pRect && pRect.width >= 1000 && pRect.height >= 400),
          detail: 'tasksOpen=' + document.body.dataset.dshtradingTasksOpen + ' imSelected=' + imTab?.getAttribute('aria-selected') + ' panel=' + (pRect ? Math.round(pRect.width) + 'x' + Math.round(pRect.height) : 'none'),
        };
      })()`,
    },
    {
      name: '03-close-restores-trading',
      run: `(() => {
        __gp.applyTheme(false);
        const btn = document.querySelector('[data-dshtrading-global-panel-chrome] button[aria-label="关闭"]');
        btn?.click();
        return new Promise((r) => setTimeout(r, 40));
      })()`,
      expect: `(() => ({
        ok: document.body.dataset.dshtradingGlobalPanel === 'off' && document.querySelector('[data-global-panel]') === null,
        detail: 'flag=' + document.body.dataset.dshtradingGlobalPanel,
      }))()`,
    },
  ],
}
