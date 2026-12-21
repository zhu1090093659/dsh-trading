/** @vitest-environment jsdom */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { ChipConcentrationHistory, SouthboundHoldingHistory } from '@dshtrading/api'
import type { AuxSeriesMap, IndicatorDefinition } from '@dshtrading/indicators'
import type { Kline } from '../src/client/types.ts'
import {
  AUX_LIVE_POLL_INTERVAL_MS,
  CHIP_BACKFILL_MAX_POLLS,
  CHIP_BACKFILL_POLL_INTERVAL_MS,
  CHIP_TAIL_POLL_INTERVAL_MS,
  CN_ACTIVE_BUY_KEY,
  CN_CHIP_CONC70_KEY,
  CN_CHIP_CONC90_KEY,
  HK_CONNECT_HOLDING_KEY,
  chipConcentrationToAuxPoints,
  createChipConcentrationMemo,
  loadAuxSeries,
  loadAuxSeriesSnapshot,
  nextAuxPollIntervalMs,
  shouldRefreshAuxOnPoll,
} from '../src/client/aux-series.ts'
import type { ChipConcentrationFetcher } from '../src/client/aux-series.ts'
import { mergeAuxSeriesState, useAuxSeries } from '../src/client/useAuxSeries.ts'
import type { AuxSeriesState } from '../src/client/useAuxSeries.ts'
import { fetchChipConcentration } from '../src/client/api.ts'
import { dispatchIndicatorGroups } from '../src/client/indicator-dispatch.ts'
import { en, zh } from '../src/client/locales.ts'

const DAY = 86_400_000
const SYMBOL_STOCK = '600519.SH'
const SYMBOL_ETF = '510300.SH'
const CHIP_KEYS = [CN_CHIP_CONC90_KEY, CN_CHIP_CONC70_KEY]
const IN_WINDOW_MS = Date.parse('2026-10-13T10:00:00+08:00')
const OUT_OF_WINDOW_MS = Date.parse('2026-10-17T20:00:00+08:00')

const noHoldings = async () => undefined
const noActiveBuy = async () => undefined

function readyHistory(symbol: string, live = false, base = 12): ChipConcentrationHistory {
  return {
    symbol,
    mode: symbol.startsWith('51') ? 'etf' : 'stock',
    algorithmVersion: 1,
    source: 'fixture',
    status: 'ready',
    ...(live ? { live: true } : {}),
    points: [
      { date: Date.UTC(2026, 9, 12), conc90: base + 0.5, conc70: base / 2 },
      { date: Date.UTC(2026, 9, 13), conc90: base + 1.25, conc70: base / 2 + 0.75 },
    ],
  }
}

function backfillingHistory(symbol: string): ChipConcentrationHistory {
  return {
    symbol,
    mode: 'etf',
    algorithmVersion: 1,
    source: 'fixture',
    status: 'backfilling',
    progress: { done: 12, total: 700 },
    points: [],
  }
}

const localDefinition: IndicatorDefinition = {
  id: 'chip-concentration',
  title: '筹码集中度',
  pane: 'sub',
  markets: ['cn'],
  params: [{ key: 'smooth', label: '平滑周期', default: 1, min: 1, max: 60 }],
  aux: CHIP_KEYS,
  compute: () => [],
  computeAux: (bars, _params, aux: AuxSeriesMap) => {
    const p90 = aux[CN_CHIP_CONC90_KEY] ?? []
    const p70 = aux[CN_CHIP_CONC70_KEY] ?? []
    const at = (date: number, points: readonly { date: number; value: number }[]): number | undefined =>
      points.filter(p => p.date <= date).at(-1)?.value
    return [
      { key: '90集中度%', kind: 'line', color: '#3b82f6', precision: 2, values: bars.map(b => at(b.openTime, p90)) },
      { key: '70集中度%', kind: 'line', color: '#e6a23c', precision: 2, values: bars.map(b => at(b.openTime, p70)) },
    ]
  },
}

const sampleBars: Kline[] = [
  { openTime: Date.UTC(2026, 9, 12), closeTime: Date.UTC(2026, 9, 12) + DAY - 1, open: 10, high: 11, low: 9, close: 10.5, volume: 100 },
  { openTime: Date.UTC(2026, 9, 13), closeTime: Date.UTC(2026, 9, 13) + DAY - 1, open: 10.5, high: 11.5, low: 10, close: 11, volume: 120 },
]

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
  })
}

function listen(server: Server): Promise<string> {
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo
      resolve(`http://127.0.0.1:${address.port}`)
    })
  })
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections()
  return new Promise(resolve => { server.close(() => resolve()) })
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('筹码集中度外部序列接线', () => {
  it('用户看到两条冻结 aux 键字面量与三条中英文空态文案同步', () => {
    // Given 冻结的键名与三条 locale key 契约
    const noticeKeys = [
      'indicator.auxEmpty.cnChipBackfilling',
      'indicator.auxEmpty.cnChipUnsupported',
      'indicator.auxEmpty.cnChipFetchFailed',
    ] as const
    // When 读取常量与词典值
    const zhValues = noticeKeys.map(key => zh[key])
    const enValues = noticeKeys.map(key => en[key])
    // Then 键名逐字匹配，zh/en 各自非空互不相同且与冻结文案一致
    expect(CN_CHIP_CONC90_KEY).toBe('cn-chip-conc90')
    expect(CN_CHIP_CONC70_KEY).toBe('cn-chip-conc70')
    expect(zhValues).toEqual([
      '正在补齐交易所历史份额并计算筹码分布（首次使用 ETF 约需 1–2 分钟），就绪后自动显示',
      '该标的暂无筹码集中度数据（仅支持沪深 A 股个股与场内 ETF）',
      '筹码集中度数据获取失败（行情或份额上游暂不可用），请稍后重试',
    ])
    expect(enValues).toEqual([
      'Backfilling exchange ETF share history and computing chip concentration (1–2 min on first ETF use); the chart appears automatically when ready',
      'Chip concentration is not available for this symbol (only Shanghai/Shenzhen A-share stocks and listed ETFs are supported)',
      'Failed to fetch chip concentration data (quote or share upstream temporarily unavailable); please retry later',
    ])
  })

  it('用户映射筹码历史时 conc90 与 conc70 各取自己的字段且空不等于零', () => {
    // Given 一条 ready 筹码历史与不支持/非 ready 形态
    const history = readyHistory(SYMBOL_STOCK)
    const emptyReady: ChipConcentrationHistory = { symbol: '000300.SH', algorithmVersion: 1, source: 'fixture', status: 'ready', points: [] }
    // When 分别用两条键与异常输入转换
    const p90 = chipConcentrationToAuxPoints(history, CN_CHIP_CONC90_KEY)
    const p70 = chipConcentrationToAuxPoints(history, CN_CHIP_CONC70_KEY)
    // Then 两键分别映射 conc90 / conc70；空态、未就绪与未知键一律 undefined
    expect(p90).toEqual([{ date: Date.UTC(2026, 9, 12), value: 12.5 }, { date: Date.UTC(2026, 9, 13), value: 13.25 }])
    expect(p70).toEqual([{ date: Date.UTC(2026, 9, 12), value: 6 }, { date: Date.UTC(2026, 9, 13), value: 6.75 }])
    expect(chipConcentrationToAuxPoints(undefined, CN_CHIP_CONC90_KEY)).toBeUndefined()
    expect(chipConcentrationToAuxPoints(backfillingHistory(SYMBOL_ETF), CN_CHIP_CONC70_KEY)).toBeUndefined()
    expect(chipConcentrationToAuxPoints(emptyReady, CN_CHIP_CONC90_KEY)).toBeUndefined()
    expect(chipConcentrationToAuxPoints(history, 'unrelated-key')).toBeUndefined()
  })

  it('用户映射筹码点时非有限数值被剔除且全非有限视同无数据', () => {
    // Given 混有 NaN、Infinity、-Infinity 与非有限日期的点集
    const history: ChipConcentrationHistory = {
      symbol: SYMBOL_STOCK, algorithmVersion: 1, source: 'fixture', status: 'ready',
      points: [
        { date: Date.UTC(2026, 9, 12), conc90: 10, conc70: Number.NaN },
        { date: Date.UTC(2026, 9, 13), conc90: Number.POSITIVE_INFINITY, conc70: 8 },
        { date: Date.UTC(2026, 9, 14), conc90: 12, conc70: Number.NEGATIVE_INFINITY },
        { date: Number.NaN, conc90: 11, conc70: 5 },
      ],
    }
    const allBad: ChipConcentrationHistory = {
      ...history,
      points: [{ date: Date.UTC(2026, 9, 12), conc90: Number.NaN, conc70: Number.NaN }],
    }
    // When 转换两条键
    const p90 = chipConcentrationToAuxPoints(history, CN_CHIP_CONC90_KEY)
    const p70 = chipConcentrationToAuxPoints(history, CN_CHIP_CONC70_KEY)
    // Then 仅保留该字段有限的点，绝不出现 NaN/Infinity，全坏时返回 undefined
    expect(p90).toEqual([{ date: Date.UTC(2026, 9, 12), value: 10 }, { date: Date.UTC(2026, 9, 14), value: 12 }])
    expect(p70).toEqual([{ date: Date.UTC(2026, 9, 13), value: 8 }])
    expect(chipConcentrationToAuxPoints(allBad, CN_CHIP_CONC90_KEY)).toBeUndefined()
    expect(chipConcentrationToAuxPoints(allBad, CN_CHIP_CONC70_KEY)).toBeUndefined()
  })

  it('用户在一次取数批次内用 memo 对两条筹码键只调用一次上游', async () => {
    // Given 带计数闭包的上游 fetcher 与 memo 包装
    let calls = 0
    const fetcher: ChipConcentrationFetcher = async (_market, symbol) => {
      calls += 1
      return readyHistory(symbol)
    }
    const memo = createChipConcentrationMemo(fetcher)
    // When 并发用 memo 读取两条键，再新建一份 memo 读取
    const [a90, a70] = await Promise.all([
      loadAuxSeries(CN_CHIP_CONC90_KEY, 'cn', SYMBOL_STOCK, noHoldings, undefined, undefined, memo),
      loadAuxSeries(CN_CHIP_CONC70_KEY, 'cn', SYMBOL_STOCK, noHoldings, undefined, undefined, memo),
    ])
    const callsAfterBatch = calls
    await createChipConcentrationMemo(fetcher)('cn', SYMBOL_STOCK)
    const absent = await createChipConcentrationMemo(undefined)('cn', SYMBOL_STOCK)
    // Then 同一 memo 并发两键只打一次上游；新批次新 memo 重新取数；缺席 fetcher 恒 undefined
    expect(callsAfterBatch).toBe(1)
    expect(calls).toBe(2)
    expect(a90?.[0]?.value).toBe(12.5)
    expect(a70?.[0]?.value).toBe(6)
    expect(absent).toBeUndefined()
  })

  it('用户遇到 backfilling 响应时得到回填标记、回填文案键且无数据点', async () => {
    // Given 返回 backfilling 状态的注入 fetcher
    const fetchChip: ChipConcentrationFetcher = async (_m, s) => backfillingHistory(s)
    // When 加载两条筹码键快照
    const [s90, s70] = await Promise.all([
      loadAuxSeriesSnapshot(CN_CHIP_CONC90_KEY, 'cn', SYMBOL_ETF, noHoldings, undefined, undefined, fetchChip),
      loadAuxSeriesSnapshot(CN_CHIP_CONC70_KEY, 'cn', SYMBOL_ETF, noHoldings, undefined, undefined, fetchChip),
    ])
    // Then 快照无点、live=false、backfilling=true、文案键为回填中
    expect(s90).toEqual({ points: undefined, live: false, backfilling: true, emptyNoticeKey: 'indicator.auxEmpty.cnChipBackfilling' })
    expect(s70).toEqual({ points: undefined, live: false, backfilling: true, emptyNoticeKey: 'indicator.auxEmpty.cnChipBackfilling' })
  })

  it('用户遇到 ready 且空 points 的不支持标的时得到不支持文案键', async () => {
    // Given 指数标的上游返回 ready 空 points（无 mode）
    const fetchChip: ChipConcentrationFetcher = async symbolMarket => ({
      symbol: symbolMarket, algorithmVersion: 1, source: 'fixture', status: 'ready', points: [],
    })
    // When 加载两条键快照
    const s90 = await loadAuxSeriesSnapshot(CN_CHIP_CONC90_KEY, 'cn', '000300.SH', noHoldings, undefined, undefined, fetchChip)
    const s70 = await loadAuxSeriesSnapshot(CN_CHIP_CONC70_KEY, 'cn', '000300.SH', noHoldings, undefined, undefined, fetchChip)
    // Then points 与 live 均为空态，emptyNoticeKey 指向不支持，backfilling 不为真
    expect(s90.points).toBeUndefined()
    expect(s70.points).toBeUndefined()
    expect(s90.emptyNoticeKey).toBe('indicator.auxEmpty.cnChipUnsupported')
    expect(s70.emptyNoticeKey).toBe('indicator.auxEmpty.cnChipUnsupported')
    expect(s90.live).toBe(false)
    expect(s90.backfilling ?? false).toBe(false)
  })

  it('用户拿到 ready 有数据的响应时得到映射序列与正确 live 标志', async () => {
    // Given live=true 与未声明 live 的两种 ready 历史
    const liveFetcher: ChipConcentrationFetcher = async (_m, s) => readyHistory(s, true)
    const closeFetcher: ChipConcentrationFetcher = async (_m, s) => readyHistory(s, false)
    // When 分别读取快照
    const liveSnap = await loadAuxSeriesSnapshot(CN_CHIP_CONC90_KEY, 'cn', SYMBOL_STOCK, noHoldings, undefined, undefined, liveFetcher)
    const closeSnap = await loadAuxSeriesSnapshot(CN_CHIP_CONC70_KEY, 'cn', SYMBOL_STOCK, noHoldings, undefined, undefined, closeFetcher)
    // Then 序列非空、live 标志精确跟随 history.live、不带空态覆盖
    expect(liveSnap.points?.length).toBe(2)
    expect(liveSnap.live).toBe(true)
    expect(liveSnap.emptyNoticeKey).toBeUndefined()
    expect(liveSnap.backfilling ?? false).toBe(false)
    expect(closeSnap.points?.[1]).toEqual({ date: Date.UTC(2026, 9, 13), value: 6.75 })
    expect(closeSnap.live).toBe(false)
  })

  it('用户遇到取数 undefined 或抛错异常时统一得到取数失败文案键', async () => {
    // Given 返回 undefined 的 fetcher 与抛错的 fetcher
    const undefinedFetcher: ChipConcentrationFetcher = async () => undefined
    const throwingFetcher: ChipConcentrationFetcher = async () => { throw new Error('bridge unavailable') }
    // When 读取快照
    const failedSnap = await loadAuxSeriesSnapshot(CN_CHIP_CONC90_KEY, 'cn', SYMBOL_ETF, noHoldings, undefined, undefined, undefinedFetcher)
    const thrownSnap = await loadAuxSeriesSnapshot(CN_CHIP_CONC70_KEY, 'cn', SYMBOL_ETF, noHoldings, undefined, undefined, throwingFetcher)
    // Then 两者都不抛异常，points undefined、live false、emptyNoticeKey 为取数失败
    expect(failedSnap).toEqual({ points: undefined, live: false, retryable: true, emptyNoticeKey: 'indicator.auxEmpty.cnChipFetchFailed' })
    expect(thrownSnap).toEqual({ points: undefined, live: false, retryable: true, emptyNoticeKey: 'indicator.auxEmpty.cnChipFetchFailed' })
  })

  it('用户旧参数顺序调用快照与序列函数保持向后兼容', async () => {
    // Given 旧签名（4–6 参，不含 fetchChip）的调用方式
    const hkHistory: SouthboundHoldingHistory = {
      symbol: '00700.HK',
      points: [{ date: Date.UTC(2026, 9, 12), holdRatio: 5.5, holdShares: 1000, holdMarketCap: 50000 }],
    }
    const holdings = async (): Promise<SouthboundHoldingHistory> => hkHistory
    // When 用旧参数调用港股通、主动买盘与筹码键
    const hkSnap = await loadAuxSeriesSnapshot(HK_CONNECT_HOLDING_KEY, 'hk', '00700.HK', holdings)
    const hkPoints = await loadAuxSeries(HK_CONNECT_HOLDING_KEY, 'hk', '00700.HK', holdings)
    const chipWithoutFetcher = await loadAuxSeriesSnapshot(CN_CHIP_CONC90_KEY, 'cn', SYMBOL_STOCK, noHoldings, noActiveBuy, undefined)
    // Then 港股通旧路径行为不变；筹码键在未传 fetchChip 时安全回落无点而非抛错
    expect(hkSnap).toEqual({ points: [{ date: Date.UTC(2026, 9, 12), value: 5.5 }], live: false })
    expect(hkPoints).toEqual([{ date: Date.UTC(2026, 9, 12), value: 5.5 }])
    expect(chipWithoutFetcher).toEqual({ points: undefined, live: false, retryable: true, emptyNoticeKey: 'indicator.auxEmpty.cnChipFetchFailed' })
  })

  it('用户合并回填快照时透传 emptyNoticeKeys 与 backfillingKeys 且清除陈旧序列', () => {
    // Given 同请求此前已有 ready 点与 live 徽标
    const previous: AuxSeriesState = {
      request: 'cn:510300.SH', keys: CHIP_KEYS, series: { [CN_CHIP_CONC90_KEY]: [{ date: 1, value: 9 }] }, liveKeys: [CN_CHIP_CONC90_KEY],
    }
    const backfillSnap = { points: undefined, live: false, backfilling: true, emptyNoticeKey: 'indicator.auxEmpty.cnChipBackfilling' as const }
    // When 合并回填批次
    const merged = mergeAuxSeriesState(previous, 'cn:510300.SH', CHIP_KEYS, [[CN_CHIP_CONC90_KEY, backfillSnap], [CN_CHIP_CONC70_KEY, backfillSnap]])
    // Then backfillingKeys 含两键，emptyNoticeKeys 按两键映射，series 不残留旧点冒充就绪
    expect(merged.backfillingKeys).toEqual(CHIP_KEYS)
    expect(merged.emptyNoticeKeys).toEqual({
      [CN_CHIP_CONC90_KEY]: 'indicator.auxEmpty.cnChipBackfilling',
      [CN_CHIP_CONC70_KEY]: 'indicator.auxEmpty.cnChipBackfilling',
    })
    expect(merged.series[CN_CHIP_CONC90_KEY]).toBeUndefined()
    expect(merged.liveKeys).toEqual([])
  })

  it('用户筹码键同标的由就绪变为失败或不支持时清除旧序列且非筹码键不受影响', () => {
    // Given 同 request 先合并一次 ready 有数据且带 live 徽标的批次（含一个非筹码对照键）
    const request = 'cn:510300.SH'
    const initial: AuxSeriesState = { request, keys: [...CHIP_KEYS, HK_CONNECT_HOLDING_KEY], series: {}, liveKeys: [] }
    const readyState = mergeAuxSeriesState(initial, request, [...CHIP_KEYS, HK_CONNECT_HOLDING_KEY], [
      [CN_CHIP_CONC90_KEY, { points: [{ date: 1, value: 10 }], live: true }],
      [CN_CHIP_CONC70_KEY, { points: [{ date: 1, value: 5 }], live: true }],
      [HK_CONNECT_HOLDING_KEY, { points: [{ date: 1, value: 7 }], live: true }],
    ])
    const failedNotice = { points: undefined, live: false, emptyNoticeKey: 'indicator.auxEmpty.cnChipFetchFailed' as const }
    const unsupportedNotice = { points: undefined, live: false, emptyNoticeKey: 'indicator.auxEmpty.cnChipUnsupported' as const }
    // When 同 request 第二次分别合并取数失败快照、ready 空点快照与非筹码空快照
    const failed = mergeAuxSeriesState(readyState, request, CHIP_KEYS, [[CN_CHIP_CONC90_KEY, failedNotice], [CN_CHIP_CONC70_KEY, failedNotice]])
    const unsupported = mergeAuxSeriesState(readyState, request, CHIP_KEYS, [[CN_CHIP_CONC90_KEY, unsupportedNotice], [CN_CHIP_CONC70_KEY, unsupportedNotice]])
    const nonChipEmpty = mergeAuxSeriesState(readyState, request, [HK_CONNECT_HOLDING_KEY], [[HK_CONNECT_HOLDING_KEY, { points: undefined, live: false }]])
    // Then 首回合筹码序列与 live 就位；失败与不支持时两筹码键序列和 live 全清空且 emptyNoticeKeys 指向对应文案；港股通旧值保留
    expect(readyState.series[CN_CHIP_CONC90_KEY]?.length).toBe(1)
    expect(readyState.series[CN_CHIP_CONC70_KEY]?.length).toBe(1)
    expect(readyState.liveKeys).toEqual(expect.arrayContaining(CHIP_KEYS))
    expect(failed.series[CN_CHIP_CONC90_KEY]).toBeUndefined()
    expect(failed.series[CN_CHIP_CONC70_KEY]).toBeUndefined()
    expect(failed.liveKeys).toEqual([])
    expect(failed.emptyNoticeKeys).toEqual({ [CN_CHIP_CONC90_KEY]: 'indicator.auxEmpty.cnChipFetchFailed', [CN_CHIP_CONC70_KEY]: 'indicator.auxEmpty.cnChipFetchFailed' })
    expect(unsupported.series[CN_CHIP_CONC90_KEY]).toBeUndefined()
    expect(unsupported.series[CN_CHIP_CONC70_KEY]).toBeUndefined()
    expect(unsupported.liveKeys).toEqual([])
    expect(unsupported.emptyNoticeKeys).toEqual({ [CN_CHIP_CONC90_KEY]: 'indicator.auxEmpty.cnChipUnsupported', [CN_CHIP_CONC70_KEY]: 'indicator.auxEmpty.cnChipUnsupported' })
    expect(nonChipEmpty.series[HK_CONNECT_HOLDING_KEY]).toEqual([{ date: 1, value: 7 }])
    expect(nonChipEmpty.liveKeys).toEqual([HK_CONNECT_HOLDING_KEY])
  })

  it('用户旧四参 mergeAuxSeriesState 合并语义保持兼容并产出空覆盖表', () => {
    // Given 旧格式 snapshot（不带新可选字段）与已有状态
    const prev: AuxSeriesState = { request: 'cn:600519.SH', keys: [HK_CONNECT_HOLDING_KEY], series: { [HK_CONNECT_HOLDING_KEY]: [{ date: 1, value: 4 }] }, liveKeys: [] }
    // When 分别合并同请求空快照、异请求空快照与正常 live 快照
    const sameReq = mergeAuxSeriesState(prev, 'cn:600519.SH', [HK_CONNECT_HOLDING_KEY], [[HK_CONNECT_HOLDING_KEY, { points: undefined, live: false }]])
    const diffReq = mergeAuxSeriesState(prev, 'cn:000001.SZ', [HK_CONNECT_HOLDING_KEY], [[HK_CONNECT_HOLDING_KEY, { points: undefined, live: false }]])
    const ready = mergeAuxSeriesState(prev, 'cn:600519.SH', CHIP_KEYS, [[CN_CHIP_CONC90_KEY, { points: [{ date: 2, value: 11 }], live: true }]])
    // Then 同请求保留旧点、异请求清空，backfillingKeys 与 emptyNoticeKeys 为空集合，live 正确归集
    expect(sameReq.series[HK_CONNECT_HOLDING_KEY]).toEqual([{ date: 1, value: 4 }])
    expect(diffReq.series[HK_CONNECT_HOLDING_KEY]).toBeUndefined()
    expect(sameReq.emptyNoticeKeys).toEqual({})
    expect(sameReq.backfillingKeys).toEqual([])
    expect(ready.series[CN_CHIP_CONC90_KEY]).toEqual([{ date: 2, value: 11 }])
    expect(ready.liveKeys).toEqual([CN_CHIP_CONC90_KEY])
  })

  it('用户遇到 pendingTail 前缀时保留曲线并记入 pendingTailKeys，完整就绪后清空标记', () => {
    // Given 先收到带前缀点的 pendingTail 快照，随后收到无 pendingTail 的完整 ready 快照
    const prefix = [{ date: 1, value: 8 }]
    const prev: AuxSeriesState = { request: 'cn:510300.SH', keys: CHIP_KEYS, series: {}, liveKeys: [] }
    // When 先后合并两次快照
    const tailState = mergeAuxSeriesState(prev, 'cn:510300.SH', CHIP_KEYS, [[CN_CHIP_CONC90_KEY, { points: prefix, live: false, pendingTail: true }]])
    const doneState = mergeAuxSeriesState(tailState, 'cn:510300.SH', CHIP_KEYS, [[CN_CHIP_CONC90_KEY, { points: prefix, live: false }]])
    // Then 尾宽限期间前缀点保留且 pendingTailKeys 记录两键，完整后 pendingTailKeys 清空
    expect(tailState.series[CN_CHIP_CONC90_KEY]).toEqual(prefix)
    expect(tailState.pendingTailKeys).toEqual([CN_CHIP_CONC90_KEY])
    expect(doneState.pendingTailKeys).toEqual([])
  })

  it('用户快照对尾宽限、未满预热期与终态不支持分别给出精确状态与专属文案', async () => {
    // Given 五种不同后端响应夹具
    const tailWithPoints = async (_m: 'cn', s: string): Promise<ChipConcentrationHistory> => ({ ...readyHistory(s), pendingTail: true })
    const tailEmpty = async (_m: 'cn', s: string): Promise<ChipConcentrationHistory> => ({ ...backfillingHistory(s), status: 'ready', pendingTail: true })
    const warmupEmpty = async (_m: 'cn', s: string): Promise<ChipConcentrationHistory> => ({ symbol: s, mode: 'etf', algorithmVersion: 1, source: 'fixture', status: 'ready', points: [] })
    const unsupportedEmpty = async (_m: 'cn', s: string): Promise<ChipConcentrationHistory> => ({ symbol: s, algorithmVersion: 1, source: 'fixture', status: 'ready', points: [] })
    // When 分别读取筹码快照
    const a = await loadAuxSeriesSnapshot(CN_CHIP_CONC90_KEY, 'cn', SYMBOL_ETF, noHoldings, undefined, undefined, tailWithPoints)
    const b = await loadAuxSeriesSnapshot(CN_CHIP_CONC90_KEY, 'cn', SYMBOL_ETF, noHoldings, undefined, undefined, tailEmpty)
    const c = await loadAuxSeriesSnapshot(CN_CHIP_CONC90_KEY, 'cn', SYMBOL_ETF, noHoldings, undefined, undefined, warmupEmpty)
    const d = await loadAuxSeriesSnapshot(CN_CHIP_CONC90_KEY, 'cn', SYMBOL_ETF, noHoldings, undefined, undefined, unsupportedEmpty)
    // Then 尾宽限带点保留前缀、尾宽限空点走回填文案、预热不足与终态不支持文案分开
    expect(a.points?.length).toBe(2)
    expect(a.pendingTail).toBe(true)
    expect(a.emptyNoticeKey).toBeUndefined()
    expect(b).toEqual({ points: undefined, live: false, pendingTail: true, emptyNoticeKey: 'indicator.auxEmpty.cnChipBackfilling' })
    expect(c.emptyNoticeKey).toBe('indicator.auxEmpty.cnChipWarmup')
    expect(c.retryable ?? false).toBe(false)
    expect(c.pendingTail ?? false).toBe(false)
    expect(d.emptyNoticeKey).toBe('indicator.auxEmpty.cnChipUnsupported')
    expect(zh['indicator.auxEmpty.cnChipWarmup'].length).toBeGreaterThan(10)
    expect(en['indicator.auxEmpty.cnChipWarmup'].length).toBeGreaterThan(10)
  })

  it('用户轮询纯函数对尾宽限前缀与取数失败给 30 秒慢轮询而终态空停止', () => {
    // Given 非交易时段下 backfilling、pendingTail、retryableError 全 false 的基准输入
    const base = { market: 'cn' as const, keys: CHIP_KEYS, backfilling: false, chipLive: false, backfillPollCount: 0, nowMs: OUT_OF_WINDOW_MS }
    // When 分别开启 pendingTail 与 retryableError
    const tailInterval = nextAuxPollIntervalMs({ ...base, pendingTail: true })
    const retryInterval = nextAuxPollIntervalMs({ ...base, retryableError: true })
    const terminalInterval = nextAuxPollIntervalMs(base)
    // Then 两种待恢复态均为 30s 且允许轮询刷新，终态无相关键回落 null 不刷新
    expect(CHIP_TAIL_POLL_INTERVAL_MS).toBe(30_000)
    expect([tailInterval, retryInterval, terminalInterval]).toEqual([30_000, 30_000, null])
    expect(shouldRefreshAuxOnPoll({ ...base, pendingTail: true, covered: true })).toBe(true)
    expect(shouldRefreshAuxOnPoll({ ...base, retryableError: true, covered: true })).toBe(true)
    expect(shouldRefreshAuxOnPoll({ ...base, covered: true })).toBe(false)
  })

  it('用户取数失败后 hook 在 30 秒自动重拉无需手动触发即可恢复出图并停止轮询', async () => {
    // Given 先失败随后转为 ready 的 fetcher 与 fake timers
    vi.useFakeTimers()
    vi.setSystemTime(OUT_OF_WINDOW_MS)
    let fail = true
    let calls = 0
    const fetchChip: ChipConcentrationFetcher = async (_m, symbol) => {
      calls += 1
      return fail ? undefined : readyHistory(symbol, false, 18)
    }
    const { result } = renderHook(() => useAuxSeries('cn', SYMBOL_ETF, CHIP_KEYS, noHoldings, noActiveBuy, undefined, fetchChip))
    await flush()
    const failCalls = calls
    // When 切为可用后推进 30s 慢轮询，随后再推进 60s 确认已停止
    fail = false
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); for (let j = 0; j < 10; j += 1) await Promise.resolve() })
    await flush()
    const recoveredCalls = calls
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); for (let j = 0; j < 10; j += 1) await Promise.resolve() })
    // Then 30s 自动重拉恢复出图、retryableKeys 清空，恢复后不再继续打请求
    expect(recoveredCalls).toBeGreaterThan(failCalls)
    expect(result.current.series[CN_CHIP_CONC90_KEY]?.[0]?.value).toBe(18.5)
    expect(result.current.retryableKeys).toEqual([])
    expect(calls).toBe(recoveredCalls)
  })

  it('用户尾宽限前缀出图后 hook 在 30 秒自动轮询直至完整就绪并停止轮询', async () => {
    // Given 先返回 pendingTail 前缀后返回完整数据的计数 fetcher
    vi.useFakeTimers()
    vi.setSystemTime(OUT_OF_WINDOW_MS)
    let tail = true
    let calls = 0
    const fetchChip: ChipConcentrationFetcher = async (_m, symbol) => {
      calls += 1
      return tail ? { ...readyHistory(symbol, false, 10), pendingTail: true } : readyHistory(symbol, false, 30)
    }
    const { result } = renderHook(() => useAuxSeries('cn', SYMBOL_ETF, CHIP_KEYS, noHoldings, noActiveBuy, undefined, fetchChip))
    await flush()
    // When 确认前缀已画出后切换完整态并推进 30s，再推进 30s 确认停止
    tail = false
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); for (let j = 0; j < 10; j += 1) await Promise.resolve() })
    await flush()
    const doneCalls = calls
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); for (let j = 0; j < 10; j += 1) await Promise.resolve() })
    // Then 完整值替换前缀值、pendingTailKeys 清空且不再轮询
    expect(result.current.series[CN_CHIP_CONC90_KEY]?.[0]?.value).toBe(30.5)
    expect(result.current.pendingTailKeys).toEqual([])
    expect(calls).toBe(doneCalls)
  })

  it('用户轮询间隔纯函数覆盖回填、live、非交易时段、主动买盘与无关键五种场景', () => {
    // Given 五种典型场景输入（nowMs 显式注入）
    const base = { market: 'cn' as const, chipLive: false, backfillPollCount: 0, nowMs: IN_WINDOW_MS }
    const backfill = nextAuxPollIntervalMs({ ...base, keys: CHIP_KEYS, backfilling: true })
    const liveInWindow = nextAuxPollIntervalMs({ ...base, keys: CHIP_KEYS, backfilling: false, chipLive: true })
    const liveOutWindow = nextAuxPollIntervalMs({ ...base, keys: CHIP_KEYS, backfilling: false, chipLive: true, nowMs: OUT_OF_WINDOW_MS })
    const activeBuyOut = nextAuxPollIntervalMs({ ...base, keys: [CN_ACTIVE_BUY_KEY], backfilling: false, nowMs: OUT_OF_WINDOW_MS })
    const noRelevant = nextAuxPollIntervalMs({ ...base, keys: [HK_CONNECT_HOLDING_KEY], backfilling: false })
    // When 同时查询 shouldRefreshAuxOnPoll 决策
    const refreshBackfillOut = shouldRefreshAuxOnPoll({ ...base, keys: CHIP_KEYS, backfilling: true, covered: true, nowMs: OUT_OF_WINDOW_MS })
    const refreshLiveIn = shouldRefreshAuxOnPoll({ ...base, keys: CHIP_KEYS, backfilling: false, chipLive: true, covered: true })
    const refreshLiveOut = shouldRefreshAuxOnPoll({ ...base, keys: CHIP_KEYS, backfilling: false, chipLive: true, covered: true, nowMs: OUT_OF_WINDOW_MS })
    const refreshActiveOut = shouldRefreshAuxOnPoll({ ...base, keys: [CN_ACTIVE_BUY_KEY], backfilling: false, covered: true, nowMs: OUT_OF_WINDOW_MS })
    const refreshUnrelatedBackfillFlag = shouldRefreshAuxOnPoll({ ...base, keys: [HK_CONNECT_HOLDING_KEY], backfilling: true, covered: true })
    // Then 回填 3s、live 窗口内 5 分钟、live 窗口外无主动买盘则 null、主动买盘恒 5 分钟、无关键 null
    expect([backfill, liveInWindow, liveOutWindow, activeBuyOut, noRelevant]).toEqual([
      CHIP_BACKFILL_POLL_INTERVAL_MS, AUX_LIVE_POLL_INTERVAL_MS, null, AUX_LIVE_POLL_INTERVAL_MS, null,
    ])
    expect([refreshBackfillOut, refreshLiveIn, refreshLiveOut, refreshActiveOut, refreshUnrelatedBackfillFlag]).toEqual([true, true, false, false, false])
    expect(shouldRefreshAuxOnPoll({ ...base, keys: CHIP_KEYS, backfilling: true, covered: false })).toBe(false)
    expect(nextAuxPollIntervalMs({ ...base, market: 'hk', keys: CHIP_KEYS, backfilling: true })).toBeNull()
  })

  it('用户轮询在回填前 120 次用 3 秒快轮询超过后降为 5 分钟慢轮询且不拒绝刷新', () => {
    // Given 回填轮询次数在 0、119、120、500 的输入以及非回填对照输入
    const input = { market: 'cn' as const, keys: CHIP_KEYS, backfilling: true, chipLive: false, nowMs: OUT_OF_WINDOW_MS }
    const counts = [0, 119, 120, 500]
    // When 取各计数下的轮询间隔与刷新许可，并测非回填无 live 无主动买盘回落
    const intervals = counts.map(backfillPollCount => nextAuxPollIntervalMs({ ...input, backfillPollCount }))
    const allowed = counts.map(backfillPollCount => shouldRefreshAuxOnPoll({ ...input, backfillPollCount, covered: true }))
    const idleInterval = nextAuxPollIntervalMs({ ...input, backfilling: false, backfillPollCount: 130 })
    const idleAllowed = shouldRefreshAuxOnPoll({ ...input, backfilling: false, backfillPollCount: 130, covered: true })
    // Then 0/119 为 3s，120/500 降为 5 分钟慢轮询且允许刷新；非回填无 live 无主动买盘归 null 不刷新
    expect(CHIP_BACKFILL_POLL_INTERVAL_MS).toBe(3000)
    expect(CHIP_BACKFILL_MAX_POLLS).toBe(120)
    expect(intervals).toEqual([3000, 3000, 300_000, 300_000])
    expect(allowed).toEqual([true, true, true, true])
    expect(idleInterval).toBeNull()
    expect(idleAllowed).toBe(false)
  })

  it('用户从桥端点取数时请求冻结路径并在拒绝或失败信封时拿到 undefined', async () => {
    // Given 本地 HTTP 桥服务按模式返回成功信封、ok:false 或 500
    const realFetch = globalThis.fetch
    const seenUrls: string[] = []
    let mode: 'ready' | 'rejected' | 'http500' = 'ready'
    const history = readyHistory(SYMBOL_ETF)
    const server = createServer((req, res) => {
      seenUrls.push(req.url ?? '')
      res.setHeader('content-type', 'application/json')
      if (mode === 'http500') {
        res.statusCode = 500
        res.end('{}')
        return
      }
      if (mode === 'rejected') {
        res.end(JSON.stringify({ ok: false, code: 'TRADING_UNSUPPORTED_SYMBOL', message: 'only cn supported' }))
        return
      }
      res.end(JSON.stringify({ ok: true, chipConcentration: history }))
    })
    const baseUrl = await listen(server)
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => upstreamFetch(baseUrl, input, init))
    function upstreamFetch(base: string, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const target = String(input)
      return realFetch(target.startsWith('http') ? target : base + target, init)
    }
    try {
      // When 依次在三种桥响应下调用 fetchChipConcentration
      const okResult = await fetchChipConcentration('cn', SYMBOL_ETF)
      mode = 'rejected'
      const rejectedResult = await fetchChipConcentration('cn', SYMBOL_ETF)
      mode = 'http500'
      const httpFailResult = await fetchChipConcentration('us', 'AAPL')
      // Then 路径与 query 命中冻结端点，ok:true 解出 chipConcentration，ok:false 与 500 返回 undefined
      expect(seenUrls).toEqual([
        `/dshtrading/api/chip-concentration?market=cn&symbol=${encodeURIComponent(SYMBOL_ETF)}`,
        `/dshtrading/api/chip-concentration?market=cn&symbol=${encodeURIComponent(SYMBOL_ETF)}`,
        '/dshtrading/api/chip-concentration?market=us&symbol=AAPL',
      ])
      expect(okResult).toEqual(history)
      expect(rejectedResult).toBeUndefined()
      expect(httpFailResult).toBeUndefined()
    } finally {
      globalThis.fetch = realFetch
      await closeServer(server)
    }
  })

  it('用户 hook 首批就绪非 live 时两条键只发一次请求且不挂回填轮询', async () => {
    // Given 计数 fetcher 返回 ready 非 live 数据
    let calls = 0
    const fetchChip: ChipConcentrationFetcher = async (_m, symbol) => {
      calls += 1
      return readyHistory(symbol, false)
    }
    // When 真实 hook 加载两条筹码键
    const { result } = renderHook(() => useAuxSeries('cn', SYMBOL_STOCK, CHIP_KEYS, noHoldings, noActiveBuy, undefined, fetchChip))
    await flush()
    // Then 两条序列齐备、仅 1 次上游调用、liveKeys 为空且无回填键
    expect(calls).toBe(1)
    expect(result.current.series[CN_CHIP_CONC90_KEY]?.[1]?.value).toBe(13.25)
    expect(result.current.series[CN_CHIP_CONC70_KEY]?.[1]?.value).toBe(6.75)
    expect(result.current.liveKeys).toEqual([])
    expect(result.current.backfillingKeys ?? []).toEqual([])
  })

  it('用户在非交易时段回填时 hook 仍每 3 秒轮询并在 ready 后停止与出图', async () => {
    // Given 上海周末夜间（非交易时段）+ 先回填后就绪的 ETF fetcher
    vi.useFakeTimers()
    vi.setSystemTime(OUT_OF_WINDOW_MS)
    let mode: 'backfilling' | 'ready' = 'backfilling'
    let calls = 0
    const fetchChip: ChipConcentrationFetcher = async (_m, symbol) => {
      calls += 1
      return mode === 'backfilling' ? backfillingHistory(symbol) : readyHistory(symbol, false, 20)
    }
    const { result } = renderHook(() => useAuxSeries('cn', SYMBOL_ETF, CHIP_KEYS, noHoldings, noActiveBuy, undefined, fetchChip))
    await flush()
    const callsAtBackfill = calls
    // When 先推进 3 秒确认仍在回填时轮询，再切 ready 推进 3 秒出图，随后推进 30 秒
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); for (let j = 0; j < 8; j += 1) await Promise.resolve() })
    const callsAfterOneTick = calls
    expect(result.current.backfillingKeys?.length).toBe(2)
    mode = 'ready'
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); for (let j = 0; j < 8; j += 1) await Promise.resolve() })
    await flush()
    const callsAtReady = calls
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); for (let j = 0; j < 8; j += 1) await Promise.resolve() })
    // Then 非交易时段 backfilling 也按 3s 轮询；ready 后 series 就绪、backfilling 清空且不再继续打请求
    expect(callsAfterOneTick).toBeGreaterThan(callsAtBackfill)
    expect(result.current.series[CN_CHIP_CONC90_KEY]?.[0]?.value).toBe(20.5)
    expect(result.current.backfillingKeys ?? []).toEqual([])
    expect(result.current.emptyNoticeKeys?.[CN_CHIP_CONC90_KEY]).toBeUndefined()
    expect(calls).toBe(callsAtReady)
  })

  it('用户桥持续回填超过 120 次后 hook 降为五分钟慢轮询且切回标签页立即可复取', async () => {
    // Given 永远返回 backfilling 的上游、fake timers 与可见标签页
    vi.useFakeTimers()
    vi.setSystemTime(OUT_OF_WINDOW_MS)
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    let calls = 0
    const fetchChip: ChipConcentrationFetcher = async (_m, symbol) => {
      calls += 1
      return backfillingHistory(symbol)
    }
    const { result } = renderHook(() => useAuxSeries('cn', SYMBOL_ETF, CHIP_KEYS, noHoldings, noActiveBuy, undefined, fetchChip))
    await flush()
    // When 先驱动 125 个 3s 周期越过 120 快轮询预算，再分别推进 30 秒与 300 秒，最后模拟切回标签页
    for (let i = 0; i < 125; i += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); for (let j = 0; j < 8; j += 1) await Promise.resolve() })
    }
    await flush()
    const callsInSlowPhase = calls
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); for (let j = 0; j < 8; j += 1) await Promise.resolve() })
    const callsAfterThirtySeconds = calls
    await act(async () => { await vi.advanceTimersByTimeAsync(300_000); for (let j = 0; j < 8; j += 1) await Promise.resolve() })
    const callsAfterFiveMinutes = calls
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      for (let j = 0; j < 8; j += 1) await Promise.resolve()
    })
    // Then 30 秒内不再发快轮询请求（已降速）；5 分钟慢轮询与标签页复见仍能拉取（不卡死）；状态仍诚实回填中
    expect(callsInSlowPhase).toBeGreaterThanOrEqual(121)
    expect(callsAfterThirtySeconds).toBe(callsInSlowPhase)
    expect(callsAfterFiveMinutes).toBeGreaterThan(callsAfterThirtySeconds)
    expect(calls).toBeGreaterThan(callsAfterFiveMinutes)
    expect(result.current.backfillingKeys?.length).toBe(2)
    expect(result.current.emptyNoticeKeys?.[CN_CHIP_CONC90_KEY]).toBe('indicator.auxEmpty.cnChipBackfilling')
  })

  it('用户在慢速回填阶段换标的时清零轮询计数并恢复三秒快轮询', async () => {
    // Given 两个标的都持续 backfilling 的计数 fetcher
    vi.useFakeTimers()
    vi.setSystemTime(OUT_OF_WINDOW_MS)
    const callsBySymbol = new Map<string, number>()
    const fetchChip: ChipConcentrationFetcher = async (_m, symbol) => {
      callsBySymbol.set(symbol, (callsBySymbol.get(symbol) ?? 0) + 1)
      return backfillingHistory(symbol)
    }
    const totalCalls = (): number => [...callsBySymbol.values()].reduce((a, b) => a + b, 0)
    const { rerender } = renderHook(
      ({ symbol }: { symbol: string }) => useAuxSeries('cn', symbol, CHIP_KEYS, noHoldings, noActiveBuy, undefined, fetchChip),
      { initialProps: { symbol: SYMBOL_ETF } },
    )
    await flush()
    // When 旧标的跑到 125 次进入慢轮询并确认 15 秒内无请求后，切到新标的并只推进 3 秒
    for (let i = 0; i < 125; i += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); for (let j = 0; j < 8; j += 1) await Promise.resolve() })
    }
    await flush()
    const beforeFifteenSeconds = totalCalls()
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); for (let j = 0; j < 8; j += 1) await Promise.resolve() })
    const afterFifteenSeconds = totalCalls()
    rerender({ symbol: SYMBOL_STOCK })
    await flush()
    const callsOnSwitchSettle = totalCalls()
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); for (let j = 0; j < 8; j += 1) await Promise.resolve() })
    // Then 旧标的慢阶段 15 秒无请求；换标的清零计数后回到 3s 快轮询（3 秒内即发起新一轮请求）
    expect(afterFifteenSeconds).toBe(beforeFifteenSeconds)
    expect(totalCalls()).toBeGreaterThan(callsOnSwitchSettle)
    expect(callsBySymbol.get(SYMBOL_STOCK) ?? 0).toBeGreaterThanOrEqual(2)
  })

  it('用户换标的时旧标的迟到应答被守卫丢弃且不污染新标的副图', async () => {
    // Given 首个标的挂起在途应答，第二个标的立即返回独立数值
    let releaseOld: (value: ChipConcentrationHistory) => void = () => { throw new Error('not started') }
    let first = true
    const fetchChip: ChipConcentrationFetcher = async (_m, symbol) => {
      if (first) {
        first = false
        return new Promise<ChipConcentrationHistory>(resolve => { releaseOld = resolve })
      }
      return readyHistory(symbol, false, 30)
    }
    const { result, rerender } = renderHook(
      ({ symbol }: { symbol: string }) => useAuxSeries('cn', symbol, CHIP_KEYS, noHoldings, noActiveBuy, undefined, fetchChip),
      { initialProps: { symbol: SYMBOL_ETF } },
    )
    await flush()
    // When 切到新标的落定后，再释放旧标的迟到响应
    rerender({ symbol: SYMBOL_STOCK })
    await flush()
    await act(async () => { releaseOld(readyHistory(SYMBOL_ETF, false, 99)); await Promise.resolve() })
    await flush()
    // Then 图上只保留新标的数值，request 指向新标的
    expect(result.current.request).toBe(`cn:${SYMBOL_STOCK}`)
    expect(result.current.series[CN_CHIP_CONC90_KEY]?.[0]?.value).toBe(30.5)
    expect(result.current.series[CN_CHIP_CONC70_KEY]?.[0]?.value).toBe(15)
  })

  it('用户空态调度出占位组时经动态键映射到对应词典文案且不画零线', async () => {
    // Given 分别处于 backfilling、ready 空点、失败三种快照输入
    const mkGroups = (series: AuxSeriesMap) => dispatchIndicatorGroups({
      klines: sampleBars, instances: [{ id: 'chip-concentration', params: {} }], market: 'cn', symbol: SYMBOL_ETF, aux: series,
      deps: {
        getDefinition: id => (id === localDefinition.id ? localDefinition : undefined),
        clampParams: (_def, params) => params,
        instanceKey: inst => inst.id,
      },
    })
    // When 合并三种快照并经真实调度生成占位组，再按 QuoteStage 同规则解析文案
    const snapshots = [
      { fetcher: (async (_m: string, s: string) => backfillingHistory(s)) as ChipConcentrationFetcher, text: zh['indicator.auxEmpty.cnChipBackfilling'] },
      { fetcher: (async () => ({ symbol: '000300.SH', algorithmVersion: 1, source: 'fixture', status: 'ready', points: [] })) as ChipConcentrationFetcher, text: zh['indicator.auxEmpty.cnChipUnsupported'] },
      { fetcher: (async () => undefined) as ChipConcentrationFetcher, text: zh['indicator.auxEmpty.cnChipFetchFailed'] },
    ]
    const resolved: Array<{ notice: string | undefined; outputs: number; auxEmptyKey: string | undefined }> = []
    for (const item of snapshots) {
      const entries = await Promise.all(CHIP_KEYS.map(async key => [key, await loadAuxSeriesSnapshot(key, 'cn', '000300.SH', noHoldings, undefined, undefined, item.fetcher)] as const))
      const state = mergeAuxSeriesState({ request: '', keys: [], series: {}, liveKeys: [] }, 'cn:000300.SH', CHIP_KEYS, entries)
      const groups = mkGroups(state.series)
      const g = groups[0]
      const dynamicKey = g?.auxEmptyKey !== undefined ? state.emptyNoticeKeys?.[g.auxEmptyKey] : undefined
      resolved.push({ notice: dynamicKey !== undefined ? zh[dynamicKey] : undefined, outputs: g?.outputs.length ?? -1, auxEmptyKey: g?.auxEmptyKey })
    }
    // Then 三种场景都出 0 输出占位组，且各自解析到对应的三种词典原文
    expect(resolved.map(r => r.outputs)).toEqual([0, 0, 0])
    expect(resolved.map(r => r.auxEmptyKey)).toEqual([CN_CHIP_CONC90_KEY, CN_CHIP_CONC90_KEY, CN_CHIP_CONC90_KEY])
    expect(resolved.map(r => r.notice)).toEqual([
      zh['indicator.auxEmpty.cnChipBackfilling'],
      zh['indicator.auxEmpty.cnChipUnsupported'],
      zh['indicator.auxEmpty.cnChipFetchFailed'],
    ])
    expect(snapshots[0]?.text).toBe(zh['indicator.auxEmpty.cnChipBackfilling'])
  })
})
