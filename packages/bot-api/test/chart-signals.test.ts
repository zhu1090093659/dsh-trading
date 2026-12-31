/**
 * 图表策略信号桥端点单测（GET / PUT / DELETE /chart/signals）。
 */
import { describe, expect, it } from 'vitest'
import {
  EMPTY_CHART_SIGNAL_CONFIG,
  createMemoryBuiltinTombstonesStore,
  createMemoryChartSignalStore,
  createMemoryCustomStrategyStore,
} from '@dshtrading/strategies'
import { TradingBridge, createBridgeHost } from '../src/bridge.ts'

function makeBridge(options: { deleted?: string[] } = {}) {
  const chartSignalsStore = createMemoryChartSignalStore()
  const strategyStore = createMemoryCustomStrategyStore()
  const tombstonesStore = createMemoryBuiltinTombstonesStore(options.deleted ?? [])
  const bridge = new TradingBridge(createBridgeHost({
    legacy: () => undefined,
    chartSignalsStore,
    strategyStore,
    tombstonesStore,
  }))
  return { bridge, chartSignalsStore, strategyStore, tombstonesStore }
}

describe('图表策略信号桥端点', () => {
  it('用户读取初始配置时得到关闭态空配置', async () => {
    // Given 全新内存宿主桥
    const { bridge } = makeBridge()
    // When 读取 /chart/signals
    const res = await bridge.chartSignals()
    // Then 返回 ok + EMPTY_CHART_SIGNAL_CONFIG
    expect(res).toEqual({ ok: true, config: EMPTY_CHART_SIGNAL_CONFIG })
  })

  it('用户写入全局与按标的策略、保留浮点参数并可清除单标的覆盖', async () => {
    // Given 宿主桥已挂载内存 store
    const { bridge } = makeBridge()

    // When 设置全局布林带（multiplier=2.5），再覆盖 cn:002714.SZ 为 ema-crossover
    const g = await bridge.putChartSignal({
      strategyId: 'bollinger-reversion',
      enabled: true,
      params: { period: 18, multiplier: 2.5 },
    })
    expect(g).toEqual({
      ok: true,
      config: { global: { enabled: true, strategyId: 'bollinger-reversion', params: { period: 18, multiplier: 2.5 } } },
    })

    const s = await bridge.putChartSignal({
      market: 'cn',
      symbol: '002714.SZ',
      strategyId: 'ema-crossover',
      enabled: true,
      params: { fastPeriod: 8, slowPeriod: 21 },
    })
    expect(s.ok).toBe(true)
    if (!s.ok) return
    expect(s.config.symbolBindings?.['cn:002714.SZ']).toEqual({
      enabled: true,
      strategyId: 'ema-crossover',
      params: { fastPeriod: 8, slowPeriod: 21 },
    })

    // When 只切 enabled=false 而不传 strategyId
    const toggled = await bridge.putChartSignal({ market: 'cn', symbol: '002714.SZ', enabled: false })
    expect(toggled.ok).toBe(true)
    if (!toggled.ok) return
    expect(toggled.config.symbolBindings?.['cn:002714.SZ']).toEqual({
      enabled: false,
      strategyId: 'ema-crossover',
      params: { fastPeriod: 8, slowPeriod: 21 },
    })

    // When clearSymbol 删除该标的覆盖，然后 DELETE 全局清空
    const cleared = await bridge.putChartSignal({ market: 'cn', symbol: '002714.SZ', clearSymbol: true })
    expect(cleared.ok).toBe(true)
    if (!cleared.ok) return
    expect(cleared.config.symbolBindings).toBeUndefined()
    expect(cleared.config.global.strategyId).toBe('bollinger-reversion')

    const removed = await bridge.removeChartSignal()
    expect(removed).toEqual({ ok: true, config: EMPTY_CHART_SIGNAL_CONFIG })
  })

  it('用户提交半参 scope、未知策略、已删内置策略或无策略启用时均被 fail-closed 拒绝', async () => {
    // Given sma-baseline 已被墓碑删除
    const { bridge } = makeBridge({ deleted: ['sma-baseline'] })

    // When 提交各类非法写请求
    const halfScope = await bridge.putChartSignal({ market: 'us', strategyId: 'ema-crossover' })
    const clearHalf = await bridge.putChartSignal({ clearSymbol: true, market: 'us' })
    const unknown = await bridge.putChartSignal({ strategyId: 'nope' })
    const deleted = await bridge.putChartSignal({ strategyId: 'sma-baseline' })
    const missingStrategy = await bridge.putChartSignal({ enabled: true, strategyId: null })

    // Then 均返回业务拒绝信封且配置保持干净
    expect(halfScope).toMatchObject({ ok: false, code: 'TRADING_INVALID_SCOPE' })
    expect(clearHalf).toMatchObject({ ok: false, code: 'TRADING_INVALID_SCOPE' })
    expect(unknown).toMatchObject({ ok: false, code: 'TRADING_UNKNOWN_STRATEGY' })
    expect(deleted).toMatchObject({ ok: false, code: 'TRADING_STRATEGY_DELETED' })
    expect(missingStrategy).toMatchObject({ ok: false, code: 'TRADING_SIGNAL_STRATEGY_REQUIRED' })
    expect(await bridge.chartSignals()).toEqual({ ok: true, config: EMPTY_CHART_SIGNAL_CONFIG })
    await expect(bridge.putChartSignal({ strategyId: 123 })).rejects.toThrow(/string or null/)
    await expect(bridge.removeChartSignal('us')).rejects.toThrow(/supplied together/)
  })
})
