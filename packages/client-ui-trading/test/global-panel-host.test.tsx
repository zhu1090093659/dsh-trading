/**
 * GlobalPanelHost modal chrome, body flag, and Escape layering tests.
 *
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { GlobalPanelHost, type GlobalPanelInfoSnapshot } from '../src/client/GlobalPanelHost.tsx'
import type { MarketLocaleKey } from '../src/client/contract.ts'

const t = (key: MarketLocaleKey): string => key

function renderHost(
  activePanelId: string | null,
  options: { labels?: Record<string, string>; onClose?: () => void } = {},
) {
  let closes = 0
  const closePanel = (): void => {
    closes += 1
    options.onClose?.()
  }
  const panelState: GlobalPanelInfoSnapshot = { activePanelId }
  const labels = options.labels ?? {}
  const view = render(
    <GlobalPanelHost
      t={t}
      usePanelState={<T,>(sel: (v: GlobalPanelInfoSnapshot) => T): T => sel(panelState)}
      usePanelLabels={<T,>(sel: (v: Readonly<Record<string, string>>) => T): T => sel(labels)}
      closePanel={closePanel}
    />,
  )
  return { view, getCloses: () => closes }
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
})
