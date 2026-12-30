/**
 * SessionRail 底部全局面板快捷入口（插件管理 / IM 机器人）BDD 用例。
 *
 * 零 mock、零 sleep：验证入口显隐、开关切换与 data-active 激活语义（不使用 aria-pressed，
 * 避免命中 session-rail.module.css 中对按下态 SVG 的水平翻转规则）。
 *
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { MarketLocaleKey } from '../src/client/contract.ts'
import type { GlobalPanelEntry, GlobalPanelInfoSnapshot } from '../src/client/GlobalPanelHost.tsx'
import { SessionRail } from '../src/client/SessionRail.tsx'

const t = (key: MarketLocaleKey): string => key

function renderRail(options: {
  activePanelId?: string | null
  entries?: readonly GlobalPanelEntry[]
} = {}) {
  const selected: Array<string | null> = []
  const panelState: GlobalPanelInfoSnapshot = { activePanelId: options.activePanelId ?? null }
  const entries = options.entries ?? []
  const view = render(
    <SessionRail
      t={t}
      useFolded={<T,>(sel: (value: boolean) => T): T => sel(false)}
      useRightbar={<T,>(sel: (value: boolean) => T): T => sel(false)}
      usePanelState={<T,>(sel: (value: GlobalPanelInfoSnapshot) => T): T => sel(panelState)}
      usePanelEntries={<T,>(sel: (value: readonly GlobalPanelEntry[]) => T): T => sel(entries)}
      selectGlobalPanel={(panelId) => { selected.push(panelId) }}
      startNewSession={() => {}}
      toggleFold={() => {}}
      openSession={() => {}}
      openFilesPanel={() => {}}
      collapseRightbar={() => {}}
    />,
  )
  return { selected, view }
}

afterEach(() => {
  cleanup()
  delete document.body.dataset.dshtradingChatFolded
})

describe('SessionRail 全局面板快捷入口', () => {
  it('用户在未注册 IM 面板时仅看到插件管理快捷钮并可开关插件管理', () => {
    // Given: 仅存在插件管理全局面板（无 im-bots 条目）
    const closed = renderRail({ activePanelId: null, entries: [{ id: 'plugins', label: '插件', order: 10 }] })

    // When: 点击插件管理快捷钮，随后在激活态再渲染并点击
    const pluginsBtn = screen.getByRole('button', { name: 'globalPanel.pluginsTitle' })
    expect(screen.queryByRole('button', { name: 'globalPanel.imBotsTitle' })).toBeNull()
    expect(pluginsBtn.getAttribute('aria-pressed')).toBeNull()
    expect(pluginsBtn.getAttribute('data-active')).toBeNull()
    fireEvent.click(pluginsBtn)
    closed.view.unmount()

    const opened = renderRail({ activePanelId: 'plugins', entries: [{ id: 'plugins', label: '插件', order: 10 }] })
    const activeBtn = screen.getByRole('button', { name: 'globalPanel.pluginsTitle' })
    fireEvent.click(activeBtn)

    // Then: 关闭态打开 plugins、激活态通过 data-active 高亮且不置 aria-pressed，再点击收起为 null
    expect(closed.selected).toEqual(['plugins'])
    expect(activeBtn.getAttribute('data-active')).toBe('true')
    expect(activeBtn.getAttribute('aria-pressed')).toBeNull()
    expect(opened.selected).toEqual([null])
  })

  it('用户在注册 IM 机器人面板时看到动态入口并可切换与收起', () => {
    // Given: 宿主同时注册插件管理与 IM 机器人全局面板，当前激活 im-bots
    const entries: GlobalPanelEntry[] = [
      { id: 'plugins', label: '插件', order: 10 },
      { id: 'im-bots', label: 'IM 机器人', order: 20 },
    ]
    const opened = renderRail({ activePanelId: 'im-bots', entries })

    // When: 检查按钮状态并先后点击 IM 机器人与插件管理按钮
    const imBtn = screen.getByRole('button', { name: 'IM 机器人' })
    const pluginsBtn = screen.getByRole('button', { name: 'globalPanel.pluginsTitle' })
    fireEvent.click(imBtn)
    fireEvent.click(pluginsBtn)

    // Then: IM 按钮以 data-active 高亮且不含 aria-pressed；点击自身收起、点击插件管理切换至 plugins
    expect(imBtn.getAttribute('data-active')).toBe('true')
    expect(imBtn.getAttribute('aria-pressed')).toBeNull()
    expect(pluginsBtn.getAttribute('data-active')).toBeNull()
    expect(opened.selected).toEqual([null, 'plugins'])
  })
})
