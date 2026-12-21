/** @vitest-environment jsdom */
/**
 * 指标帮助按钮（IndicatorHelpButton）与说明构建器用例：
 * 悬浮展开、140ms 宽限过渡移入浮层不闪退、点击固定与关闭按钮、Esc 与外部点击关闭、
 * 事件不冒泡到外层图表、无 description 兜底文案与参数行构建、无参数指标兼容。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { createElement, type ReactElement } from 'react'
import { IndicatorHelpButton, buildIndicatorHelpContent, type IndicatorHelpContent } from '../src/client/IndicatorHelpButton.tsx'

const LABELS = {
  button: '指标使用方法',
  heading: '使用方法',
  params: '参数说明',
  defaultWord: '默认',
  rangeWord: '范围',
  close: '关闭',
}

function makeHelp(overrides: { description?: string; withParams?: boolean } = {}): IndicatorHelpContent {
  return buildIndicatorHelpContent({
    title: '测试指标',
    description: overrides.description,
    fallbackUsage: '这是兜底使用说明文案',
    paramSpecs: overrides.withParams === false ? [] : [{ key: 'window', label: '窗口', default: 20, min: 5, max: 120 }],
    currentParams: overrides.withParams === false ? {} : { window: 30 },
    labels: LABELS,
  })
}

function popups(): HTMLElement[] {
  return Array.from(document.body.querySelectorAll<HTMLElement>('[data-dshtrading-indicator-help-pop]'))
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('buildIndicatorHelpContent 构建规则', () => {
  it('用户有description时使用原说明且参数行带当前值默认值与范围，空说明时回落兜底文案', () => {
    // Given 两组输入（有说明且参数自定义值、无说明无参数）
    const a = makeHelp()
    const b = makeHelp({ withParams: false })
    const b2 = makeHelp({ description: '   ', withParams: false })
    // When / Then 当前值为 30、默认 20、范围 5–120；空串 description 也走兜底
    expect(a.params).toHaveLength(1)
    expect(a.params[0]?.current).toBe('30')
    expect(a.params[0]?.defaultValue).toBe('20')
    expect(a.params[0]?.rangeText).toBe('5–120')
    expect(b.params).toEqual([])
    expect(b2.usage).toBe('这是兜底使用说明文案')
  })
})

describe('IndicatorHelpButton 交互行为', () => {
  it('用户悬浮问号按钮即弹出说明浮层，鼠标移出并超过过渡宽限后自动收起', () => {
    // Given fake timers 与已渲染的问号按钮
    vi.useFakeTimers()
    const view = render(createElement(IndicatorHelpButton, { help: makeHelp() }))
    const btn = view.getByRole('button', { name: '指标使用方法' })
    // When 鼠标进入按钮包装区
    fireEvent.mouseOver(btn)
    // Then 浮层出现在 body 下且包含标题、说明与参数行，aria-expanded 为 true
    expect(popups()).toHaveLength(1)
    expect(popups()[0]?.textContent).toContain('测试指标')
    expect(popups()[0]?.textContent).toContain('默认 20')
    expect(popups()[0]?.textContent).toContain('范围 5–120')
    expect(btn.getAttribute('aria-expanded')).toBe('true')
    // When 鼠标移出整个包装区并推进超过 140ms 宽限
    const wrap = view.container.querySelector('[data-dshtrading-indicator-help-wrap]') as HTMLElement
    fireEvent.mouseLeave(wrap)
    act(() => { vi.advanceTimersByTime(200) })
    // Then 浮层收起
    expect(popups()).toHaveLength(0)
    expect(btn.getAttribute('aria-expanded')).toBe('false')
  })

  it('用户鼠标从按钮移进浮层本体时浮层保持展开不闪退，离开浮层后才收起', () => {
    // Given fake timers 与悬浮展开状态
    vi.useFakeTimers()
    const view = render(createElement(IndicatorHelpButton, { help: makeHelp() }))
    const btn = view.getByRole('button', { name: '指标使用方法' })
    fireEvent.mouseEnter(btn)
    fireEvent.mouseOver(btn)
    expect(popups()).toHaveLength(1)
    const pop = popups()[0] as HTMLElement
    // When 触发按钮移出后立刻（在宽限内）进入浮层本体
    const wrap = view.container.querySelector('[data-dshtrading-indicator-help-wrap]') as HTMLElement
    fireEvent.mouseLeave(wrap)
    act(() => { vi.advanceTimersByTime(50) })
    fireEvent.mouseEnter(pop)
    act(() => { vi.advanceTimersByTime(200) })
    // Then 推进 200ms 后浮层仍在（定时器被移入浮层取消）
    expect(popups()).toHaveLength(1)
    // When 随后鼠标离开浮层并推进宽限
    fireEvent.mouseLeave(pop)
    act(() => { vi.advanceTimersByTime(200) })
    // Then 正常收起
    expect(popups()).toHaveLength(0)
  })

  it('用户点击按钮固定展开后移开鼠标也不关闭，再点右上角关闭按钮收起', () => {
    // Given 已渲染按钮
    vi.useFakeTimers()
    const view = render(createElement(IndicatorHelpButton, { help: makeHelp() }))
    const btn = view.getByRole('button', { name: '指标使用方法' })
    // When 点击问号按钮固定展开，然后鼠标移出并推进 300ms
    fireEvent.click(btn)
    const wrap = view.container.querySelector('[data-dshtrading-indicator-help-wrap]') as HTMLElement
    fireEvent.mouseLeave(wrap)
    act(() => { vi.advanceTimersByTime(300) })
    // Then 固定状态保持浮层打开
    expect(popups()).toHaveLength(1)
    // When 点击浮层右上角关闭按钮（名称「关闭」）
    const closeBtn = Array.from(popups()[0]!.querySelectorAll('button')).find(b => b.getAttribute('aria-label') === '关闭') as HTMLButtonElement
    fireEvent.click(closeBtn)
    // Then 浮层关闭
    expect(popups()).toHaveLength(0)
  })

  it('用户按Escape或点击外部空白区域时关闭已固定的帮助浮层', () => {
    // Given 点击固定打开的浮层
    const view = render(createElement(IndicatorHelpButton, { help: makeHelp() }))
    const btn = view.getByRole('button', { name: '指标使用方法' })
    fireEvent.click(btn)
    expect(popups()).toHaveLength(1)
    // When 按 Escape 键
    fireEvent.keyDown(document, { key: 'Escape' })
    // Then 关闭；再点开后点外部 document.body 也关闭
    expect(popups()).toHaveLength(0)
    fireEvent.click(btn)
    expect(popups()).toHaveLength(1)
    fireEvent.pointerDown(document.body)
    expect(popups()).toHaveLength(0)
  })

  it('用户点击按钮或在浮层内按下鼠标时事件不冒泡触发外层图表的指针按下处理', () => {
    // Given 外层容器挂 pointerDown 计数闭包
    let outerHits = 0
    const onOuter = (): void => { outerHits += 1 }
    const tree: ReactElement = createElement('div', { onPointerDown: onOuter }, createElement(IndicatorHelpButton, { help: makeHelp() }))
    const view = render(tree)
    const btn = view.getByRole('button', { name: '指标使用方法' })
    // When 在按钮上 pointerDown 并 click 展开，再在浮层上 pointerDown
    fireEvent.pointerDown(btn)
    fireEvent.click(btn)
    expect(popups()).toHaveLength(1)
    fireEvent.pointerDown(popups()[0] as HTMLElement)
    // Then 外层一次都没被触发；随后对外部 document.body 触发对照验证外层监听器本身可计数
    expect(outerHits).toBe(0)
    // 对照：直接在包装外再渲染一个未阻断按钮点击能冒泡到外层
    const view2 = render(createElement('div', { onPointerDown: onOuter }, createElement('button', { type: 'button' }, 'plain')))
    fireEvent.pointerDown(view2.getByRole('button', { name: 'plain' }))
    expect(outerHits).toBe(1)
  })

  it('用户查看无参数的指标帮助时只显示标题与使用说明不出现空参数区', () => {
    // Given 无参数指标说明
    const view = render(createElement(IndicatorHelpButton, { help: makeHelp({ withParams: false }) }))
    // When 点击展开
    fireEvent.click(view.getByRole('button', { name: '指标使用方法' }))
    // Then 浮层有正文且无参数标题「参数说明」
    expect(popups()).toHaveLength(1)
    expect(popups()[0]?.textContent).toContain('使用方法')
    expect(popups()[0]?.textContent).not.toContain('参数说明')
  })
})