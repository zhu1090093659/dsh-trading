/**
 * 指标参数编辑器（IndicatorParamEditor）按标的作用域行为单测（BDD）：
 * - 声明 symbolScopedParams 的指标（如 DV-ZScore）打开编辑器默认勾选「仅应用于当前标的」，小额预算 300 不被截断
 * - 普通全局指标（如 MA）默认不勾选，仅在用户勾选时提交单标的覆盖
 * - 已存在专属覆盖时展示「恢复全局」操作；取消勾选后应用传递 onlyCurrentSymbol = false
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { DV_ZSCORE_ID, presetDefinitions } from '@dshtrading/indicators'
import { IndicatorParamEditor } from '../src/client/QuoteStage.tsx'
import type { MarketLocaleKey } from '../src/client/contract.ts'
import { zh } from '../src/client/locales.ts'

afterEach(cleanup)

const t = (key: MarketLocaleKey, params?: Record<string, unknown>): string => {
  const template = zh[key] as string
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m))
}

function definitionOf(id: string) {
  const found = presetDefinitions().find(item => item.id === id)
  if (found === undefined) throw new Error(`missing preset ${id}`)
  return found
}

describe('IndicatorParamEditor 按标的独立调参', () => {
  it('用户在 DV-ZScore 上编辑并输入小额预算 300 时，默认勾选仅应用于当前标的且按单标的提交', () => {
    // Given DV-ZScore（symbolScopedParams: true）首次打开编辑器，无历史覆盖
    const dv = definitionOf(DV_ZSCORE_ID)
    const calls: Array<{ params: Record<string, number>; onlyCurrentSymbol: boolean }> = []
    const view = render(
      <IndicatorParamEditor
        definition={dv}
        initial={{ side: 0, triggerMode: 1, budget: 100_000, cycle: 120, baseUnits: 0, startDay: 0, continuous: 0 }}
        symbolLabel="AAPL"
        hasSymbolOverride={false}
        defaultSymbolScoped={dv.symbolScopedParams === true}
        t={t}
        onCancel={() => undefined}
        onApply={(params, onlyCurrentSymbol) => calls.push({ params, onlyCurrentSymbol })}
        onResetSymbol={() => undefined}
      />,
    )

    // When 检查默认勾选状态（未有覆盖不显示恢复全局），修改总建仓金额为 300 并点击应用
    const checkbox = view.getByRole('checkbox', { name: '仅应用于 AAPL' }) as HTMLInputElement
    expect(checkbox.checked).toBe(true)
    expect(view.queryByRole('button', { name: '恢复全局' })).toBeNull()

    const budgetInput = view.getByLabelText('总建仓金额') as HTMLInputElement
    fireEvent.change(budgetInput, { target: { value: '300' } })
    fireEvent.click(view.getByRole('button', { name: '应用' }))

    // Then 提交参数保留 side=0 / triggerMode=1 与 budget=300 且 onlyCurrentSymbol 为 true
    expect(calls).toEqual([
      {
        params: { side: 0, triggerMode: 1, budget: 300, cycle: 120, baseUnits: 0, startDay: 0, continuous: 0 },
        onlyCurrentSymbol: true,
      },
    ])
  })

  it('用户在 DV-ZScore 上将建仓方向从做多切换为做空、触发时机切为收盘确认时，按当前标的提交', () => {
    // Given 支持多空双向与触发时机选择的 DV-ZScore 参数编辑器
    const dv = definitionOf(DV_ZSCORE_ID)
    const calls: Array<{ params: Record<string, number>; onlyCurrentSymbol: boolean }> = []
    const view = render(
      <IndicatorParamEditor
        definition={dv}
        initial={{ side: 0, triggerMode: 1, budget: 100_000, cycle: 120, baseUnits: 0, startDay: 0, continuous: 0 }}
        symbolLabel="BTCUSDT"
        hasSymbolOverride={false}
        defaultSymbolScoped={dv.symbolScopedParams === true}
        t={t}
        onCancel={() => undefined}
        onApply={(params, onlyCurrentSymbol) => calls.push({ params, onlyCurrentSymbol })}
      />,
    )

    // When 将建仓方向下拉切换为做空、触发时机下拉切换为收盘确认(0)并点击应用
    const sideSelect = view.getByLabelText('建仓方向') as HTMLSelectElement
    const triggerSelect = view.getByLabelText('触发时机') as HTMLSelectElement
    expect(sideSelect.value).toBe('0')
    expect(triggerSelect.value).toBe('1')
    fireEvent.change(sideSelect, { target: { value: '1' } })
    fireEvent.change(triggerSelect, { target: { value: '0' } })
    fireEvent.click(view.getByRole('button', { name: '应用' }))

    // Then 提交参数带 side=1 与 triggerMode=0 且按当前标的提交
    expect(calls).toEqual([
      {
        params: { side: 1, triggerMode: 0, budget: 100_000, cycle: 120, baseUnits: 0, startDay: 0, continuous: 0 },
        onlyCurrentSymbol: true,
      },
    ])
  })

  it('用户在普通指标（MA）打开编辑器且无覆盖时，默认不勾选单标的，勾选后才按单标的提交', () => {
    // Given MA 未声明 symbolScopedParams
    const ma = definitionOf('ma')
    const calls: Array<{ params: Record<string, number>; onlyCurrentSymbol: boolean }> = []
    const view = render(
      <IndicatorParamEditor
        definition={ma}
        initial={{ n1: 5, n2: 10, n3: 20, n4: 30, n5: 60, n6: 120 }}
        symbolLabel="600519.SH"
        hasSymbolOverride={false}
        defaultSymbolScoped={ma.symbolScopedParams === true}
        t={t}
        onCancel={() => undefined}
        onApply={(params, onlyCurrentSymbol) => calls.push({ params, onlyCurrentSymbol })}
      />,
    )

    // When 默认不勾选直接点应用，再勾选后再点应用
    const checkbox = view.getByRole('checkbox', { name: '仅应用于 600519.SH' }) as HTMLInputElement
    expect(checkbox.checked).toBe(false)
    fireEvent.click(view.getByRole('button', { name: '应用' }))
    fireEvent.click(checkbox)
    expect(checkbox.checked).toBe(true)
    fireEvent.click(view.getByRole('button', { name: '应用' }))

    // Then 两次应用分别按全局（false）与单标的（true）提交
    expect(calls.map(entry => entry.onlyCurrentSymbol)).toEqual([false, true])
  })

  it('用户编辑已存在专属覆盖的标的时可点恢复全局，也可取消勾选改为应用全局', () => {
    // Given 已存在 symbolParams 专属覆盖的 DV-ZScore
    const dv = definitionOf(DV_ZSCORE_ID)
    let resets = 0
    const applies: Array<{ params: Record<string, number>; onlyCurrentSymbol: boolean }> = []
    const view = render(
      <IndicatorParamEditor
        definition={dv}
        initial={{ budget: 300, cycle: 60, baseUnits: 20, startDay: 20261102, continuous: 1 }}
        symbolLabel="TSLA"
        hasSymbolOverride={true}
        defaultSymbolScoped={true}
        t={t}
        onCancel={() => undefined}
        onApply={(params, onlyCurrentSymbol) => applies.push({ params, onlyCurrentSymbol })}
        onResetSymbol={() => { resets += 1 }}
      />,
    )

    // When 点击恢复全局，并测试取消勾选后应用
    const resetButton = view.getByRole('button', { name: '恢复全局' })
    fireEvent.click(resetButton)
    const checkbox = view.getByRole('checkbox', { name: '仅应用于 TSLA' }) as HTMLInputElement
    expect(checkbox.checked).toBe(true)
    fireEvent.click(checkbox)
    expect(checkbox.checked).toBe(false)
    fireEvent.click(view.getByRole('button', { name: '应用' }))

    // Then 触发恢复全局回调，且取消勾选后的应用按全局提交
    expect(resets).toBe(1)
    expect(applies).toHaveLength(1)
    expect(applies[0]?.onlyCurrentSymbol).toBe(false)
  })
})
