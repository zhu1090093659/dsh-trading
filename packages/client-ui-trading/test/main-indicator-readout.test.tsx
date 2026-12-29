/** @vitest-environment jsdom */
/**
 * 主图指标分层读数组件（MainIndicatorReadout）单测：
 * - 一指标一行，行首展示组标题，分量不再重复拼指标名前缀；
 * - 组行尾独立挂载对应 IndicatorHelpButton，无 help 映射不渲染；
 * - 跨 KDAS 锚点移动 readoutIndex 时行数、项数与值列 minWidth 恒定且缺值占位 '—'；
 * - readoutIndex 为 null 或输出全部 hideReadout 时不渲染空容器；
 * - 深色模式按 themeColor.dark 着色。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import type { IndicatorOutput } from '@dshtrading/indicators'
import { MainIndicatorReadout } from '../src/client/MainIndicatorReadout.tsx'
import { buildIndicatorHelpContent, type IndicatorHelpContent } from '../src/client/IndicatorHelpButton.tsx'
import type { IndicatorReadoutGroup } from '../src/client/indicator-readout.ts'

const HELP_LABELS = {
  button: '指标使用方法',
  heading: '使用方法',
  params: '参数说明',
  defaultWord: '默认',
  rangeWord: '范围',
  close: '关闭',
}

function makeHelp(title: string, description: string): IndicatorHelpContent {
  return buildIndicatorHelpContent({
    title,
    description,
    fallbackUsage: '兜底说明',
    paramSpecs: [],
    currentParams: {},
    labels: HELP_LABELS,
  })
}

const GROUPS: IndicatorReadoutGroup[] = [
  {
    key: 'ema:default',
    title: 'EMA',
    outputs: [
      { key: 'EMA5', kind: 'line', color: '#e6b800', values: [19.1, 19.43] },
      { key: 'EMA20', kind: 'line', color: '#c05fd8', values: [18.9, 19.44] },
    ],
  },
  {
    key: 'kdas:anchor',
    title: 'KDAS',
    outputs: [
      { key: 'KDAS_26-06-29', kind: 'line', color: '#e6b800', precision: 3, values: [undefined, 16.073] },
      { key: 'KDAS_26-08-10', kind: 'line', color: '#ef4444', precision: 3, values: [undefined, 16.547] },
    ],
  },
  {
    key: 'boll:default',
    title: 'BOLL',
    outputs: [
      { key: 'MID', kind: 'line', color: '#64748b', themeColor: { light: '#475569', dark: '#cbd5e1' }, values: [17.5, 17.6] } as IndicatorOutput,
    ],
  },
]

afterEach(() => {
  cleanup()
})

describe('MainIndicatorReadout 主图指标分层读数组件', () => {
  it('用户查看多个主图指标时每个指标独占一行且分量不重复拼指标名前缀', () => {
    // Given EMA、KDAS 与 BOLL 三个主图指标组
    const view = render(<MainIndicatorReadout groups={GROUPS} readoutIndex={1} />)

    // When 读取渲染出的读数行
    const rows = Array.from(view.container.querySelectorAll<HTMLElement>('[data-dshtrading-readout-row]'))

    // Then 恰好 3 行，标题仅在行首显示一次，分量不再出现重复前缀
    expect(rows.map(r => r.getAttribute('data-dshtrading-readout-row'))).toEqual(['ema:default', 'kdas:anchor', 'boll:default'])
    expect(rows[0]?.textContent).toContain('EMA')
    expect(rows[0]?.textContent).toContain('EMA5: 19.43')
    expect(rows[0]?.textContent).not.toContain('EMA EMA5:')
    expect(rows[1]?.textContent).toContain('KDAS')
    expect(rows[1]?.textContent).toContain('KDAS_26-06-29: 16.073')
    expect(rows[1]?.textContent).not.toContain('KDAS KDAS_26-06-29:')
    expect(rows[2]?.textContent).toContain('BOLL')
    expect(rows[2]?.textContent).toContain('MID: 17.60')
  })

  it('用户查看配置了帮助说明的指标时各行行尾独立渲染对应问号按钮而未配置行不渲染', () => {
    // Given 仅为 EMA 和 KDAS 提供 helpMap，BOLL 缺省
    const helpMap = new Map<string, IndicatorHelpContent>([
      ['ema:default', makeHelp('EMA', 'EMA 使用说明')],
      ['kdas:anchor', makeHelp('KDAS', 'KDAS 使用说明')],
    ])

    // When 渲染主图读数区
    const view = render(<MainIndicatorReadout groups={GROUPS} readoutIndex={1} helpMap={helpMap} />)
    const rows = Array.from(view.container.querySelectorAll<HTMLElement>('[data-dshtrading-readout-row]'))

    // Then EMA 与 KDAS 行尾各有 1 个对应 ? 按钮，BOLL 行没有按钮
    const emaBtn = rows[0]?.querySelector('[data-dshtrading-indicator-help]')
    const kdasBtn = rows[1]?.querySelector('[data-dshtrading-indicator-help]')
    const bollBtn = rows[2]?.querySelector('[data-dshtrading-indicator-help]')
    expect(emaBtn?.getAttribute('data-dshtrading-help-title')).toBe('EMA')
    expect(kdasBtn?.getAttribute('data-dshtrading-help-title')).toBe('KDAS')
    expect(bollBtn).toBeNull()
  })

  it('用户悬停跨过KDAS锚点时行数、每行项数与每项值列最小宽度保持恒定且缺值显示占位符', () => {
    // Given 初始渲染在锚点前（下标 0，KDAS 为 undefined）
    const view = render(<MainIndicatorReadout groups={GROUPS} readoutIndex={0} />)
    const snapshot = () => Array.from(view.container.querySelectorAll<HTMLElement>('[data-dshtrading-readout-row]')).map(row => {
      const valueEls = Array.from(row.querySelectorAll<HTMLElement>('span > span'))
      return {
        key: row.getAttribute('data-dshtrading-readout-row'),
        count: valueEls.length,
        widths: valueEls.map(el => el.style.minWidth),
        texts: valueEls.map(el => el.textContent),
      }
    })
    const before = snapshot()

    // When 切换到锚点后（下标 1，KDAS 有数值）
    view.rerender(<MainIndicatorReadout groups={GROUPS} readoutIndex={1} />)
    const after = snapshot()

    // Then 行数、每行项数与值列 minWidth 完全一致，锚点前渲染 '—'、锚点后渲染数值
    expect(before.map(r => ({ key: r.key, count: r.count, widths: r.widths }))).toEqual(
      after.map(r => ({ key: r.key, count: r.count, widths: r.widths })),
    )
    expect(before[1]?.texts).toEqual(['—', '—'])
    expect(after[1]?.texts).toEqual(['16.073', '16.547'])
  })

  it('用户在序列未就绪或所有输出均声明 hideReadout 时不渲染空读数容器', () => {
    // Given readoutIndex 为 null 与全部 hideReadout 的指标组
    const hiddenOnly: IndicatorReadoutGroup[] = [
      { key: 'h:1', title: 'Hidden', outputs: [{ key: 'X', kind: 'line', color: '#000', hideReadout: true, values: [1] }] },
    ]

    // When 分别渲染
    const emptyIdx = render(<MainIndicatorReadout groups={GROUPS} readoutIndex={null} />)
    const allHidden = render(<MainIndicatorReadout groups={hiddenOnly} readoutIndex={0} />)

    // Then 两种情况都不输出 [data-dshtrading-main-readout] 容器
    expect(emptyIdx.container.querySelector('[data-dshtrading-main-readout]')).toBeNull()
    expect(allHidden.container.querySelector('[data-dshtrading-main-readout]')).toBeNull()
  })

  it('用户在深色主题下查看带 themeColor 的主图指标时分量使用 dark 配色', () => {
    // Given dark={true} 且 BOLL MID 带双色 themeColor
    const view = render(<MainIndicatorReadout groups={GROUPS} readoutIndex={1} dark />)

    // When 读取 BOLL 分量 span 的计算颜色
    const bollRow = view.container.querySelector<HTMLElement>('[data-dshtrading-readout-row="boll:default"]')
    const itemEl = bollRow?.querySelector<HTMLElement>(':scope > div > span')

    // Then 使用 themeColor.dark（#cbd5e1 → rgb(203, 213, 225)）
    expect(itemEl?.style.color).toBe('rgb(203, 213, 225)')
  })
})
