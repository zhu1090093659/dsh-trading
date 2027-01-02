/**
 * 图表策略信号绑定模型、文件存储与 Agent 工具单测。
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  EMPTY_CHART_SIGNAL_CONFIG,
  bollingerReversionStrategy,
  clampStrategyParams,
  createMemoryBuiltinTombstonesStore,
  createMemoryChartSignalStore,
  createMemoryCustomStrategyStore,
  resolveChartSignal,
  sanitizeChartSignalBinding,
  sanitizeChartSignalConfig,
  signalScopeKey,
  withGlobalChartSignal,
  withSymbolChartSignal,
} from '../src/index.ts'
import {
  createFileChartSignalStore,
  createStrategyActivateTool,
  createStrategyDeactivateTool,
  createStrategyListTool,
} from '../src/plugin.ts'

describe('图表策略信号纯模型', () => {
  it('用户清洗非法绑定时：strategyId 为 null 或空白强制关闭并清空参数', () => {
    // Given 带脏 enabled/params 的空策略与未知类型输入
    // When 执行绑定清洗
    const emptyId = sanitizeChartSignalBinding({ enabled: true, strategyId: '   ', params: { period: 20 } })
    const nullId = sanitizeChartSignalBinding({ enabled: true, strategyId: null, params: { a: 1 } })
    const bad = sanitizeChartSignalBinding('not-an-object')
    // Then 均 fail-closed，不保留悬空启用态
    expect(emptyId).toEqual({ enabled: false, strategyId: null, params: {} })
    expect(nullId).toEqual({ enabled: false, strategyId: null, params: {} })
    expect(bad).toBeUndefined()
  })

  it('用户清洗整份配置时：单条坏标的覆盖被丢弃，空表省略字段', () => {
    // Given 混合合法与损坏 symbolBindings 的原始对象
    const raw = {
      global: { enabled: true, strategyId: 'ema-crossover', params: { fastPeriod: 10, bad: NaN } },
      symbolBindings: {
        'cn:002714.SZ': { enabled: true, strategyId: 'bollinger-reversion', params: { period: 20, multiplier: 2.5 } },
        '': { enabled: true, strategyId: 'ema-crossover', params: {} },
        'us:BAD': 123,
      },
    }
    // When 执行配置清洗
    const clean = sanitizeChartSignalConfig(raw)
    // Then 合法条目保真且保留浮点参数，坏条目丢弃；无覆盖时不出现 symbolBindings 键
    expect(clean).toEqual({
      global: { enabled: true, strategyId: 'ema-crossover', params: { fastPeriod: 10 } },
      symbolBindings: {
        'cn:002714.SZ': { enabled: true, strategyId: 'bollinger-reversion', params: { period: 20, multiplier: 2.5 } },
      },
    })
    const cleared = withSymbolChartSignal(clean, 'cn:002714.SZ', undefined)
    expect(Object.hasOwn(cleared, 'symbolBindings')).toBe(false)
  })

  it('用户解析当前标的绑定时：按标的覆盖优先于全局默认', () => {
    // Given 全局绑定 ema-crossover，而港股 00700.HK 覆盖为关闭
    let cfg = withGlobalChartSignal(EMPTY_CHART_SIGNAL_CONFIG, {
      enabled: true,
      strategyId: 'ema-crossover',
      params: { fastPeriod: 12, slowPeriod: 26 },
    })
    cfg = withSymbolChartSignal(cfg, signalScopeKey('hk', '00700.HK'), {
      enabled: false,
      strategyId: 'ema-crossover',
      params: { fastPeriod: 12, slowPeriod: 26 },
    })
    // When 分别解析有覆盖与无覆盖标的
    const hk = resolveChartSignal(cfg, 'hk', '00700.HK')
    const us = resolveChartSignal(cfg, 'us', 'AAPL')
    // Then 港股命中覆盖，美股回落全局
    expect(hk).toMatchObject({ enabled: false, source: 'symbol' })
    expect(us).toMatchObject({ enabled: true, strategyId: 'ema-crossover', source: 'global' })
  })

  it('用户调整浮点步进参数时：clampStrategyParams 不做取整', () => {
    // Given 布林带策略声明 multiplier step=0.5，min=1，max=4
    // When 分别传入合法小数 2.5、越界值 9 和非法值 NaN
    const clamped = clampStrategyParams(bollingerReversionStrategy.params, {
      period: 20,
      multiplier: 2.5,
      extra: 99,
    })
    const bounded = clampStrategyParams(bollingerReversionStrategy.params, {
      period: 1,
      multiplier: 9,
    })
    const fallback = clampStrategyParams(bollingerReversionStrategy.params, {
      period: Number.NaN,
      multiplier: Number.POSITIVE_INFINITY,
    })
    // Then 小数原样保留、越界收敛、未声明键丢弃、非法值回退默认
    expect(clamped).toEqual({ period: 20, multiplier: 2.5 })
    expect(bounded).toEqual({ period: 5, multiplier: 4 })
    expect(fallback).toEqual({ period: 20, multiplier: 2 })
  })
})

describe('createFileChartSignalStore', () => {
  const tempDirs: string[] = []
  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
  })

  it('管理员：落盘往返、损坏 JSON 恢复与并发按标的写入不丢覆盖', async () => {
    // Given 隔离临时目录中的文件存储
    // home-guard-allow: 单元测试使用 mkdtemp 隔离目录，不碰真实 DSH_HOME
    const dir = await mkdtemp(join(tmpdir(), 'dsh-chart-signals-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'chart-signals.json')
    const store = createFileChartSignalStore(filePath)

    // When 并发写入两个不同标的的覆盖
    await Promise.all([
      store.update(cur => withSymbolChartSignal(cur, 'us:AAPL', {
        enabled: true, strategyId: 'ema-crossover', params: { fastPeriod: 10, slowPeriod: 30 },
      })),
      store.update(cur => withSymbolChartSignal(cur, 'cn:002714.SZ', {
        enabled: true, strategyId: 'bollinger-reversion', params: { period: 20, multiplier: 2.5 },
      })),
    ])

    // Then 两个覆盖都持久化成功，新实例可完整回读浮点参数
    const reloaded = createFileChartSignalStore(filePath)
    const saved = await reloaded.get()
    expect(saved.symbolBindings?.['us:AAPL']?.strategyId).toBe('ema-crossover')
    expect(saved.symbolBindings?.['cn:002714.SZ']?.params).toEqual({ period: 20, multiplier: 2.5 })
    const rawText = await readFile(filePath, 'utf8')
    expect(rawText).toContain('bollinger-reversion')

    // And 文件损坏时降级为空配置而不崩溃
    await writeFile(filePath, '{corrupt json', 'utf8')
    const recovered = createFileChartSignalStore(filePath)
    expect(await recovered.get()).toEqual(EMPTY_CHART_SIGNAL_CONFIG)
  })
})

describe('strategy_activate / strategy_deactivate / strategy_list 工具', () => {
  it('用户挂载全局与按标的策略、调浮点参、拒半参/未知/墓碑并触发 chart 事件', async () => {
    // Given 内存 store、墓碑表与事件计数器
    const store = createMemoryCustomStrategyStore()
    const tombstones = createMemoryBuiltinTombstonesStore(['sma-baseline'])
    const chartSignals = createMemoryChartSignalStore()
    let chartEmits = 0
    const activate = createStrategyActivateTool({ store, tombstones, chartSignals, onWritten: () => { chartEmits += 1 } })
    const deactivate = createStrategyDeactivateTool({ chartSignals, onWritten: () => { chartEmits += 1 } })
    const listTool = createStrategyListTool({ store, tombstones, chartSignals })

    // When 全局挂载 bollinger-reversion（multiplier=2.5），再按标的挂载 ema-crossover
    const globalRes = JSON.parse(String(await activate.execute({
      strategyId: 'bollinger-reversion',
      paramsJson: '{"period":20,"multiplier":2.5}',
    }))) as Record<string, unknown>
    expect(globalRes).toMatchObject({ ok: true, scope: 'global', params: { period: 20, multiplier: 2.5 } })

    const scopedRes = JSON.parse(String(await activate.execute({
      strategyId: 'ema-crossover',
      market: 'cn',
      symbol: '002714.SZ',
      paramsJson: '{"fastPeriod":10,"slowPeriod":30}',
    }))) as Record<string, unknown>
    expect(scopedRes).toMatchObject({ ok: true, scope: 'cn:002714.SZ' })

    // Then strategy_list 反映当前 chartSignals 绑定，且拒绝半参/未知参数/墓碑/未知策略
    const listWire = JSON.parse(String(await listTool.execute({}))) as { chartSignals: { global: { strategyId: string }; symbolBindings: Record<string, { strategyId: string }> } }
    expect(listWire.chartSignals.global.strategyId).toBe('bollinger-reversion')
    expect(listWire.chartSignals.symbolBindings['cn:002714.SZ']?.strategyId).toBe('ema-crossover')
    expect(chartEmits).toBe(2)

    expect(String(await activate.execute({ strategyId: 'ema-crossover', market: 'us' }))).toContain('must be supplied together')
    expect(String(await activate.execute({ strategyId: 'ema-crossover', paramsJson: '{"unknown":1}' }))).toContain('unknown param')
    await expect(activate.execute({ strategyId: 'sma-baseline' })).rejects.toThrow(/deleted/)
    await expect(activate.execute({ strategyId: 'no-such-strategy' })).rejects.toThrow(/unknown strategyId/)
    expect(chartEmits).toBe(2)

    // When 仅停用 cn:002714.SZ（因全局已启用，需写入显式关闭覆盖）
    const offScoped = JSON.parse(String(await deactivate.execute({ market: 'cn', symbol: '002714.SZ' }))) as { ok: boolean; config: { symbolBindings: Record<string, { enabled: boolean; strategyId: string }> } }
    expect(offScoped.ok).toBe(true)
    expect(offScoped.config.symbolBindings['cn:002714.SZ']).toMatchObject({ enabled: false, strategyId: 'ema-crossover' })
    expect(chartEmits).toBe(3)

    // When 全局停用，则全局与全部标的覆盖一起清空；半参请求被拒绝且不递增事件
    const badDeact = JSON.parse(String(await deactivate.execute({ market: 'cn' }))) as { ok: boolean }
    expect(badDeact.ok).toBe(false)
    expect(chartEmits).toBe(3)
    const offAll = JSON.parse(String(await deactivate.execute({}))) as { ok: boolean; config: unknown }
    expect(offAll).toEqual({ ok: true, scope: 'global', config: EMPTY_CHART_SIGNAL_CONFIG })
    expect(chartEmits).toBe(4)
  })
})
