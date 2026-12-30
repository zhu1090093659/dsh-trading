/**
 * GlobalPanelHost modal chrome, body flag, and Escape layering tests.
 *
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { GlobalPanelHost, type GlobalPanelEntry, type GlobalPanelInfoSnapshot } from '../src/client/GlobalPanelHost.tsx'
import type { MarketLocaleKey } from '../src/client/contract.ts'

const t = (key: MarketLocaleKey): string => key

function renderHost(
  activePanelId: string | null,
  options: { entries?: GlobalPanelEntry[]; onClose?: () => void; onSelect?: (id: string | null) => void } = {},
) {
  let closes = 0
  const selected: Array<string | null> = []
  const closePanel = (): void => {
    closes += 1
    options.onClose?.()
  }
  const selectPanel = (id: string | null): void => {
    selected.push(id)
    options.onSelect?.(id)
  }
  const panelState: GlobalPanelInfoSnapshot = { activePanelId }
  const entries = options.entries ?? []
  const view = render(
    <GlobalPanelHost
      t={t}
      usePanelState={<T,>(sel: (v: GlobalPanelInfoSnapshot) => T): T => sel(panelState)}
      usePanelEntries={<T,>(sel: (v: readonly GlobalPanelEntry[]) => T): T => sel(entries)}
      selectPanel={selectPanel}
      closePanel={closePanel}
    />,
  )
  return { view, getCloses: () => closes, selected }
}

afterEach(() => {
  cleanup()
  delete document.body.dataset.dshtradingGlobalPanel
})

describe('GlobalPanelHost 全局面板浮层承载', () => {
  it('用户打开插件管理全局面板时挂载顶栏遮罩并写入 body 显形标志', () => {
    // Given: 当前宿主活动全局面板切换为 plugins
    const { view } = renderHost('plugins')

    // When: 读取 body 属性与挂载到 document.body 的浮层结构
    const flag = document.body.dataset.dshtradingGlobalPanel
    const mask = document.body.querySelector('[data-dshtrading-global-panel-mask]')
    const chrome = document.body.querySelector('[data-dshtrading-global-panel-chrome]')

    // Then: body 显形标志开启且顶栏展示插件管理标题与关闭按钮
    expect(flag).toBe('on')
    expect(mask).not.toBeNull()
    expect(chrome?.textContent).toContain('globalPanel.pluginsTitle')
    expect(screen.getByRole('button', { name: 'globalPanel.close' })).not.toBeNull()
    view.unmount()
    expect(document.body.dataset.dshtradingGlobalPanel).toBeUndefined()
  })

  it('用户点击关闭按钮或遮罩层时请求关闭全局面板', () => {
    // Given: 插件管理全局面板处于打开状态
    const { getCloses } = renderHost('plugins')

    // When: 分别点击关闭按钮与背景遮罩
    fireEvent.click(screen.getByRole('button', { name: 'globalPanel.close' }))
    const mask = document.body.querySelector('[data-dshtrading-global-panel-mask]') as HTMLElement
    fireEvent.click(mask)

    // Then: 两次操作均触发 closePanel
    expect(getCloses()).toBe(2)
  })

  it('用户在全局面板内打开官方子弹窗时按 Escape 不误关外层面板', () => {
    // Given: 插件管理全局面板已打开，且内部弹出官方添加插件对话框
    const { getCloses } = renderHost('plugins')
    const nestedDialog = document.createElement('div')
    nestedDialog.setAttribute('role', 'dialog')
    document.body.appendChild(nestedDialog)

    // When: 子弹窗存在时按 Escape，随后移除子弹窗再按 Escape
    fireEvent.keyDown(document, { key: 'Escape' })
    const closesWhileNestedOpen = getCloses()
    nestedDialog.remove()
    fireEvent.keyDown(document, { key: 'Escape' })
    const closesAfterNestedClosed = getCloses()

    // Then: 子弹窗在场时不关闭外层面板，子弹窗关闭后 Escape 正常退出
    expect(closesWhileNestedOpen).toBe(0)
    expect(closesAfterNestedClosed).toBe(1)
  })

  it('用户未打开全局面板时返回空渲染并将 body 标志置为 off', () => {
    // Given: 当前处于普通会话视图（activePanelId = null）
    renderHost(null)

    // When: 检查 body 标志与浮层节点
    const flag = document.body.dataset.dshtradingGlobalPanel
    const chrome = document.body.querySelector('[data-dshtrading-global-panel-chrome]')

    // Then: 不挂载任何浮层且显形标志为 off
    expect(flag).toBe('off')
    expect(chrome).toBeNull()
  })

  it('用户面对多个全局面板时看到顶栏切换标签并可一键切换面板', () => {
    // Given: 宿主同时注册插件管理与 IM 机器人两个全局面板，当前打开插件管理
    const { selected } = renderHost('plugins', {
      entries: [
        { id: 'plugins', label: '插件', order: 10 },
        { id: 'im-bots', label: 'IM 机器人', order: 20 },
        { id: 'im-bots', label: '重复项', order: 30 },
      ],
    })

    // When: 读取 tablist 并点击 IM 机器人标签
    const tablist = screen.getByRole('tablist', { name: 'globalPanel.switcher' })
    const tabs = screen.getAllByRole('tab')
    const pluginsTab = screen.getByRole('tab', { name: 'globalPanel.pluginsTitle' })
    const imTab = screen.getByRole('tab', { name: 'IM 机器人' })
    fireEvent.click(imTab)

    // Then: 重复项被去重、当前项标记 aria-selected=true、点击另一项触发 selectPanel
    expect(tablist).not.toBeNull()
    expect(tabs).toHaveLength(2)
    expect(pluginsTab.getAttribute('aria-selected')).toBe('true')
    expect(imTab.getAttribute('aria-selected')).toBe('false')
    expect(selected).toEqual(['im-bots'])
  })

  it('用户面对单个全局面板时顶栏只展示标题而不渲染切换标签', () => {
    // Given: 宿主仅注册插件管理一个全局面板
    renderHost('plugins', {
      entries: [{ id: 'plugins', label: '插件', order: 10 }],
    })

    // When: 检查是否存在 tablist 与单标题文本
    const tablist = screen.queryByRole('tablist')
    const chrome = document.body.querySelector('[data-dshtrading-global-panel-chrome]')

    // Then: 不渲染切换标签且保留插件管理标题
    expect(tablist).toBeNull()
    expect(chrome?.textContent).toContain('globalPanel.pluginsTitle')
  })
})
