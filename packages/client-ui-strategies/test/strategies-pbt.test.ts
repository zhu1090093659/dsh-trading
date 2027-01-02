/**
 * Property-based regression tests for @dshtrading/client-ui-strategies covering
 * A-BATCH-07-CLIENT-UI-AUX: BUG-038, BUG-039 (plus BUG-049 bridge stability).
 *
 * @vitest-environment jsdom
 */
import { createElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { run, strategyParadigms, type Kline } from '@dshtrading/strategies'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import { BACKTEST_KLINE_LIMIT, StrategyView, type UseStoreState } from '../src/client/StrategyView.tsx'
import { SCAN_KLINE_LIMIT } from '../src/client/ScreenerPane.tsx'
import { apply as applyClient } from '../src/client/index.ts'
import { screenerColumnLabel, screenerParamLabel, screenerReason, screenerSummary } from '../src/client/strategy-locale.ts'
import { IconClose } from '../src/client/icons.tsx'
import { zh } from '../src/client/locales.ts'
import type { SelectionState } from '../src/client/shell-faces.ts'

afterEach(() => { cleanup() })

const t = (key: keyof typeof zh): string => zh[key]

function buildSyntheticBars(basePrice: number, amp: number, drift: number, count: number): Kline[] {
  const bars: Kline[] = []
  for (let i = 0; i < count; i++) {
    const close = Math.max(1, basePrice + amp * Math.sin(i / 7) + drift * i)
    bars.push({
      openTime: 1_700_000_000_000 + i * 86_400_000,
      open: close * 0.996,
      high: close * 1.012,
      low: close * 0.988,
      close,
      volume: 1000 + (i % 9) * 250,
    })
  }
  return bars
}

describe('client-ui-strategies property invariants (A-BATCH-07)', () => {
  it('user: StrategyView always calls useSelection with a selector function and renders the selected symbol (BUG-038)', () => {
    // Given: arbitrary market/symbol selection states
    const selectionGen = gen.record({
      hasInstrument: gen.bool(),
      market: gen.constantFrom('crypto', 'us', 'cn', 'hk'),
      symbol: gen.constantFrom('BTCUSDT', 'ETHUSDT', 'AAPL', 'NVDA', '600519.SH', '00700.HK'),
    })
    // When/Then: every sampled render invokes useSelection strictly with a function selector and shows the resolved symbol
    assertProperty(
      selectionGen,
      ({ hasInstrument, market, symbol }) => {
        const state: SelectionState = {
          instrument: hasInstrument ? { market, symbol } : null,
        }
        const selectorTypes: string[] = []
        const useSelection: UseStoreState<SelectionState> = (selector) => {
          selectorTypes.push(typeof selector)
          return selector(state)
        }
        const bridge = {
          fetchKlines: async () => [],
          fetchCustomStrategies: async () => [],
          fetchSymbols: async () => [],
          subscribeTradingEvents: () => () => {},
        }
        const { container, unmount } = render(
          createElement(StrategyView, { t: t as never, bridge, useSelection }),
        )
        expect(selectorTypes.length).toBeGreaterThan(0)
        expect(selectorTypes.every((kind) => kind === 'function')).toBe(true)
        const expectedSymbol = hasInstrument ? symbol : 'BTCUSDT'
        expect(container.textContent).toContain(expectedSymbol)
        unmount()
      },
      { seed: 7038, runs: 20 },
    )
  })

  it('user: backtest kline cap stays within OKX 300-bar ceiling and every paradigm produces finite equity on 300 bars (BUG-039)', async () => {
    // Given: arbitrary 300-bar OHLCV series and all built-in strategy paradigms
    expect(BACKTEST_KLINE_LIMIT).toBeLessThanOrEqual(300)
    expect(BACKTEST_KLINE_LIMIT).toBeGreaterThanOrEqual(250)
    expect(SCAN_KLINE_LIMIT).toBeGreaterThanOrEqual(500)

    const seriesGen = gen.record({
      basePrice: gen.float(10, 5000),
      amp: gen.float(1, 80),
      drift: gen.float(-0.2, 0.5),
      paradigmIdx: gen.int(0, strategyParadigms.length - 1),
    })
    // When/Then: every sampled paradigm backtests cleanly on 300 bars with zero NaN equity points
    assertProperty(
      seriesGen,
      ({ basePrice, amp, drift, paradigmIdx }) => {
        const bars = buildSyntheticBars(basePrice, amp, drift, BACKTEST_KLINE_LIMIT)
        const paradigm = strategyParadigms[paradigmIdx]!
        const res = run(bars, paradigm)
        expect(res.equity.length).toBe(BACKTEST_KLINE_LIMIT)
        expect(res.equity.every((pt) => Number.isFinite(pt.equity))).toBe(true)
        expect(Number.isFinite(res.metrics.totalReturn)).toBe(true)
        expect(Number.isFinite(res.metrics.maxDrawdown)).toBe(true)
      },
      { seed: 7039, runs: 40 },
    )

    // Also verify StrategyView's Run Backtest button calls fetchKlines with limit <= 300
    await assertAsyncProperty(
      gen.record({
        market: gen.constantFrom('crypto', 'us', 'cn'),
        symbol: gen.constantFrom('BTCUSDT', 'AAPL', '600519.SH'),
      }),
      async ({ market, symbol }) => {
        const requestedLimits: number[] = []
        const bridge = {
          fetchKlines: async (_m: string, _s: string, _i: string, limit: number) => {
            requestedLimits.push(limit)
            return buildSyntheticBars(100, 20, 0.05, limit)
          },
          fetchCustomStrategies: async () => [],
          fetchSymbols: async () => [],
          subscribeTradingEvents: () => () => {},
          saveCustomStrategy: async () => ({ ok: true as const }),
          deleteCustomStrategy: async () => true,
          resetStrategy: async () => ({ ok: true, changed: true }),
          fetchStrategyTombstones: async () => [],
        }
        const useSelection: UseStoreState<SelectionState> = (sel) => sel({ instrument: { market, symbol } })
        const { getByRole, container, unmount } = render(
          createElement(StrategyView, { t: t as never, bridge, useSelection }),
        )
        const numInput = container.querySelector('input[type="number"]') as HTMLInputElement | null
        if (numInput) fireEvent.change(numInput, { target: { value: '20' } })
        fireEvent.click(getByRole('button', { name: zh['sv.run'] }))
        await waitFor(() => { expect(requestedLimits.length).toBeGreaterThan(0) }, { interval: 1 })
        expect(requestedLimits.every((lim) => lim > 0 && lim <= 300)).toBe(true)
        fireEvent.click(getByRole('tab', { name: zh['sv.horizon.swing'] }))
        fireEvent.click(getByRole('tab', { name: zh['sv.horizon.long'] }))
        fireEvent.click(getByRole('tab', { name: zh['sv.horizon.short'] }))
        const newBtn = container.querySelector('button')
        if (newBtn) {
          const addBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(zh['sv.mgmt.new']))
          if (addBtn) {
            fireEvent.click(addBtn)
            const cancelBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === zh['sv.mgmt.cancel'])
            if (cancelBtn) fireEvent.click(cancelBtn)
          }
        }
        fireEvent.click(getByRole('tab', { name: zh['sv.section.screener'] }))
        fireEvent.click(getByRole('tab', { name: zh['sv.section.quant'] }))
        unmount()
      },
      { seed: 7139, runs: 8 },
    )
  }, 20_000)

  it('user: client apply passes a referentially stable bridge across repeated strategy stage renders (BUG-049)', () => {
    // Given: registered strategy stage view from apply()
    let registeredRender: ((props: { t: (k: string) => string; view: string }) => { props?: { bridge?: unknown } }) | null = null
    const ctx = {
      locale: { bind: () => (k: string) => k, register: () => () => {} },
      effect: (fn: () => () => void) => { fn() },
      inject: (_deps: unknown, cb: (scope: unknown) => void) => {
        cb({
          tradingStageViews: {
            register: (def: { render: typeof registeredRender }) => { registeredRender = def.render },
          },
          tradingBridge: {
            fetchKlines: async () => [],
            fetchCustomStrategies: async () => [],
            fetchSymbols: async () => [],
            subscribeTradingEvents: () => () => {},
          },
        })
      },
      slots: { inject: () => {}, register: () => () => {} },
    }
    applyClient(ctx as never)
    expect(registeredRender).not.toBeNull()
    // When/Then: repeated stage renders pass the exact same bridge object reference
    assertProperty(
      gen.int(2, 10),
      (renders) => {
        const firstBridge = registeredRender?.({ t: (k) => k, view: 'strategy' })?.props?.bridge
        expect(firstBridge).toBeDefined()
        for (let i = 1; i < renders; i++) {
          const nextBridge = registeredRender?.({ t: (k) => k, view: 'strategy' })?.props?.bridge
          expect(nextBridge).toBe(firstBridge)
        }
      },
      { seed: 7049, runs: 15 },
    )
    const liveBridge = registeredRender?.({ t: (k) => k, view: 'strategy' })?.props?.bridge as {
      fetchKlines: (m: string, s: string, i: string, l: number) => Promise<unknown[]>
      fetchCustomStrategies: () => Promise<unknown[]>
      fetchSymbols: (m: string) => Promise<unknown[]>
      subscribeTradingEvents: (h: Record<string, () => void>) => () => void
    }
    expect(liveBridge.fetchKlines('crypto', 'BTCUSDT', '1d', 10)).toBeInstanceOf(Promise)
    expect(liveBridge.fetchCustomStrategies()).toBeInstanceOf(Promise)
    expect(liveBridge.fetchSymbols('crypto')).toBeInstanceOf(Promise)
    expect(typeof liveBridge.subscribeTradingEvents({})).toBe('function')
    expect(screenerSummary({ id: 'scr.rsi-oversold', summary: 'fb' }, t as never)).toBe(zh['scr.rsi-oversold.summary'])
    expect(screenerParamLabel({ id: 'scr.rsi-oversold' }, { key: 'period', label: 'fb' }, t as never)).toBe(zh['scr.rsi-oversold.param.period'])
    expect(screenerColumnLabel({ id: 'scr.rsi-oversold' }, { key: 'rsi', label: 'fb' }, t as never)).toBe(zh['scr.rsi-oversold.col.rsi'])
    expect(screenerReason({ reason: 'raw' }, t as never)).toBe('raw')
    expect(screenerReason({ reason: 'raw', reasonKey: 'scr.rsi-oversold.reason', reasonParams: { period: 14, rsi: 25, threshold: 30 } }, t as never)).toContain('RSI')
    const iconRender = render(createElement(IconClose, { size: 12 }))
    expect(iconRender.container.querySelector('svg')).not.toBeNull()
    iconRender.unmount()
  })
})
