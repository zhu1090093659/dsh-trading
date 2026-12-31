/**
 * SignalPicker 交互单测（jsdom）：选策略、浮点步进调参、按标的覆盖/恢复全局、
 * 缺失策略 fail-closed 提示与五日分时不可用提示。
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { strategyParadigms, type ChartSignalBinding } from '@dshtrading/strategies'
import { SignalPicker } from '../src/client/SignalPicker.tsx'
import type { MarketLocaleKey } from '../src/client/contract.ts'

const t = (key: MarketLocaleKey, params?: Record<string, unknown>): string => (
  params === undefined ? key : `${key}:${JSON.stringify(params)}`
)

afterEach(() => { cleanup() })

describe('SignalPicker', () => {
  it('用户选择策略、编辑浮点步进参数并切换按标的覆盖与恢复全局', () => {
    // Given 已绑定全局 bollinger-reversion（multiplier=2.5），当前标的 002714.SZ
    const applied: Array<{ binding: ChartSignalBinding; onlySymbol: boolean }> = []
    let resetCount = 0
    const view = render(
      <SignalPicker
        t={t}
        strategies={strategyParadigms}
        rosterLoaded
        rosterError={null}
        computeError={null}
        effective={{ enabled: true, strategyId: 'bollinger-reversion', params: { period: 20, multiplier: 2.5 }, source: 'symbol' }}
        chartInterval="1d"
        scopeKey="cn:002714.SZ"
        symbolLabel="002714.SZ"
        onRetryRoster={() => {}}
        onApplyBinding={(binding, onlySymbol) => { applied.push({ binding, onlySymbol }) }}
        onTurnOff={() => {}}
        onResetSymbol={() => { resetCount += 1 }}
        onClose={() => {}}
      />,
    )

    // When 展开参数编辑器并将 multiplier 改为 3.5 后点击应用
    fireEvent.click(view.getByText('indicator.params'))
    const inputs = view.container.querySelectorAll('input[type="number"]')
    expect(inputs.length).toBe(2)
    expect((inputs[1] as HTMLInputElement).step).toBe('0.5')
    fireEvent.change(inputs[1] as HTMLInputElement, { target: { value: '3.5' } })
    fireEvent.click(view.getByText('indicator.apply'))

    // Then 保留浮点步进值并按标的写入
    expect(applied[0]).toEqual({
      binding: { enabled: true, strategyId: 'bollinger-reversion', params: { period: 20, multiplier: 3.5 } },
      onlySymbol: true,
    })

    // When 点击恢复全局
    fireEvent.click(view.getByText('indicator.symbolScopeReset'))
    // Then 触发单标的清除回调
    expect(resetCount).toBe(1)
  })

  it('用户遇到已删绑定策略或五日分时视图时看到明确状态提示且不静默回退', () => {
    // Given 当前绑定策略 deleted-one 不在名册里且处于五日分时
    const view = render(
      <SignalPicker
        t={t}
        strategies={strategyParadigms}
        rosterLoaded
        rosterError="network down"
        computeError="boom"
        effective={{ enabled: true, strategyId: 'deleted-one', params: {}, source: 'global' }}
        chartInterval="5d"
        onRetryRoster={() => {}}
        onApplyBinding={() => {}}
        onTurnOff={() => {}}
        onResetSymbol={() => {}}
        onClose={() => {}}
      />,
    )

    // When 渲染弹窗
    const text = view.container.textContent ?? ''

    // Then 四条诚实提示全部呈现
    expect(text).toContain('signal.picker.fiveDayUnsupported')
    expect(text).toContain('signal.picker.missingStrategy')
    expect(text).toContain('deleted-one')
    expect(text).toContain('signal.picker.computeFailed')
    expect(text).toContain('signal.picker.rosterLoadFailed')
  })
})
