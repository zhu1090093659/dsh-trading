/** @vitest-environment jsdom */
/**
 * 「流通市值筹码集中度」客户端接线用例：四条外部序列键、字段映射、请求级去重、
 * 三种空态文案区分、取数失败 30s 自动重试与终态停止重试、旧曲线清除与向后兼容。
 * 取数器全部以普通闭包函数注入，不引入任何通用测试替身工具。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { HolderFloatConcentrationHistory, HolderFloatConcentrationPoint } from '@dshtrading/api'
import {
  CN_ACTIVE_BUY_KEY,
  CN_ETF_RESCUE_DEPTH_KEY,
  HOLDER_FLOAT_AUX_KEYS,
  HOLDER_MV_BASE_KEY,
  HOLDER_MV_FREE_INST_KEY,
  HOLDER_MV_INST_KEY,
  HOLDER_MV_NORTH_KEY,
  HOLDER_RETRY_POLL_INTERVAL_MS,
  HK_CONNECT_HOLDING_KEY,
  auxEmptyNoticeKey,
  createHolderFloatMemo,
  holderFloatToAuxPoints,
  isHolderFloatAuxKey,
  loadAuxSeries,
  loadAuxSeriesSnapshot,
  nextHolderAwarePollIntervalMs,
  shouldRefreshHolderAwareOnPoll,
} from '../src/client/aux-series.ts'
import type { HolderFloatFetcher } from '../src/client/aux-series.ts'
import { mergeAuxSeriesState, useAuxSeries } from '../src/client/useAuxSeries.ts'
import type { AuxSeriesState } from '../src/client/useAuxSeries.ts'
import { en, zh } from '../src/client/locales.ts'

const D1 = Date.UTC(2026, 7, 3)
const D2 = Date.UTC(2026, 8, 7)
const HOLDER_KEYS = [HOLDER_MV_INST_KEY, HOLDER_MV_BASE_KEY, HOLDER_MV_FREE_INST_KEY, HOLDER_MV_NORTH_KEY] as const
const noHoldings = async () => undefined
const noActiveBuy = async () => undefined

function pointOf(date: number, inst: number, base: number, free: number, north: number): HolderFloatConcentrationPoint {
  return { date, instFloatPct: inst, baseFloatPct: base, freeInstPct: free, northFloatPct: north }
}

function readyHistory(symbol = '600519.SH', shift = 0): HolderFloatConcentrationHistory {
  return {
    symbol,
    status: 'ready',
    source: 'test-fixture',
    latestReportDate: '2026-06-30',
    latestNoticeDate: '2026-08-25',
    points: [
      pointOf(D1, 11.1 + shift, 21.2 + shift, 31.3 + shift, 41.4 + shift),
      pointOf(D2, 12.5 + shift, 22.6 + shift, 32.7 + shift, 42.8 + shift),
    ],
  }
}

function unavailableHistory(reason: 'not-a-share-stock' | 'no-disclosed-holders'): HolderFloatConcentrationHistory {
  return { symbol: '510300.SH', status: 'unavailable', reason, source: 'test-fixture', points: [] }
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => { await Promise.resolve() })
  }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('流通市值筹码集中度外部序列接线', () => {
  it('用户核对流通市值筹码集中度的四条外部序列键与顺序时逐字等于冻结契约', () => {
    // Given 契约冻结的四个键字面量
    // When 读取前端常量与导出数组
    // Then 四个键与数组顺序逐字一致
    expect(HOLDER_MV_INST_KEY).toBe('holder-mv-inst-pct')
    expect(HOLDER_MV_BASE_KEY).toBe('holder-mv-base-pct')
    expect(HOLDER_MV_FREE_INST_KEY).toBe('holder-mv-free-inst-pct')
    expect(HOLDER_MV_NORTH_KEY).toBe('holder-mv-north-pct')
    expect(HOLDER_FLOAT_AUX_KEYS).toEqual(['holder-mv-inst-pct', 'holder-mv-base-pct', 'holder-mv-free-inst-pct', 'holder-mv-north-pct'])
    expect(HOLDER_FLOAT_AUX_KEYS).toHaveLength(4)
  })

  it('用户判断一个外部序列键是否为筹码集中度键时只认冻结的四条键', () => {
    // Given 四条 holder 键与多条非 holder 键
    const others = [HK_CONNECT_HOLDING_KEY, CN_ACTIVE_BUY_KEY, CN_ETF_RESCUE_DEPTH_KEY, 'holder-mv-unknown', '']
    // When 逐个判定
    const holderResult = HOLDER_FLOAT_AUX_KEYS.map(key => isHolderFloatAuxKey(key))
    const otherResult = others.map(key => isHolderFloatAuxKey(key))
    // Then 四条键全为真，其余全为假
    expect(holderResult).toEqual([true, true, true, true])
    expect(otherResult).toEqual([false, false, false, false, false])
  })

  it('用户读取前十机构流通市值序列时只取 instFloatPct 字段而非其它分项', () => {
    // Given 四字段各不相同的 ready 历史
    const history = readyHistory()
    // When 按前十机构键映射
    const points = holderFloatToAuxPoints(history, HOLDER_MV_INST_KEY)
    // Then 值与日期逐条来自 instFloatPct
    expect(points).toEqual([{ date: D1, value: 11.1 }, { date: D2, value: 12.5 }])
  })

  it('用户读取前十底仓流通市值序列时只取 baseFloatPct 字段而非其它分项', () => {
    // Given 四字段各不相同的 ready 历史
    const history = readyHistory()
    // When 按前十底仓键映射
    const points = holderFloatToAuxPoints(history, HOLDER_MV_BASE_KEY)
    // Then 值与日期逐条来自 baseFloatPct
    expect(points).toEqual([{ date: D1, value: 21.2 }, { date: D2, value: 22.6 }])
  })

  it('用户读取浮筹前十机构占比序列时只取 freeInstPct 字段而非其它分项', () => {
    // Given 四字段各不相同的 ready 历史
    const history = readyHistory()
    // When 按浮筹前十机构键映射
    const points = holderFloatToAuxPoints(history, HOLDER_MV_FREE_INST_KEY)
    // Then 值与日期逐条来自 freeInstPct
    expect(points).toEqual([{ date: D1, value: 31.3 }, { date: D2, value: 32.7 }])
  })

  it('用户读取北向托管流通市值（readoutOnly）序列时只取 northFloatPct 字段', () => {
    // Given 四字段各不相同的 ready 历史
    const history = readyHistory()
    // When 按北向托管键映射
    const points = holderFloatToAuxPoints(history, HOLDER_MV_NORTH_KEY)
    // Then 值与日期逐条来自 northFloatPct
    expect(points).toEqual([{ date: D1, value: 41.4 }, { date: D2, value: 42.8 }])
  })

  it('用户遇到不可用、空点或全非法数历史时映射函数不返回任何可画点', () => {
    // Given unavailable 历史、空 points 历史与全非有限脏点历史
    const dirty = { ...readyHistory(), points: [pointOf(Number.NaN, Number.NaN, 1, 2, 3), pointOf(D1, Number.NaN, 1, 2, 3)] }
    const empty = { ...readyHistory(), points: [] }
    // When 分别按前十机构键映射
    // Then 一律返回 undefined（空不等于 0，不画零线）
    expect(holderFloatToAuxPoints(undefined, HOLDER_MV_INST_KEY)).toBeUndefined()
    expect(holderFloatToAuxPoints(unavailableHistory('not-a-share-stock'), HOLDER_MV_INST_KEY)).toBeUndefined()
    expect(holderFloatToAuxPoints(empty, HOLDER_MV_INST_KEY)).toBeUndefined()
    expect(holderFloatToAuxPoints(dirty, HOLDER_MV_INST_KEY)).toBeUndefined()
  })

  it('用户把非持有者键喂给映射函数时一律不返回序列', () => {
    // Given 一份合法 ready 历史
    const history = readyHistory()
    // When 用三条既有 aux 键与一个未知键映射
    const mapped = [
      holderFloatToAuxPoints(history, HK_CONNECT_HOLDING_KEY),
      holderFloatToAuxPoints(history, CN_ACTIVE_BUY_KEY),
      holderFloatToAuxPoints(history, CN_ETF_RESCUE_DEPTH_KEY),
      holderFloatToAuxPoints(history, 'some-future-key'),
    ]
    // Then 全部返回 undefined
    expect(mapped).toEqual([undefined, undefined, undefined, undefined])
  })

  it('用户遇到部分脏数据点时只过滤非法点并保留其余有效点', () => {
    // Given 第二点的 instFloatPct 非有限而 baseFloatPct 合法
    const mixed: HolderFloatConcentrationHistory = {
      ...readyHistory(),
      points: [pointOf(D1, 11.1, 21.2, 31.3, 41.4), pointOf(D2, Number.NaN, 22.6, 32.7, 42.8)],
    }
    // When 分别按前十机构键与前十底仓键映射
    const instPoints = holderFloatToAuxPoints(mixed, HOLDER_MV_INST_KEY)
    const basePoints = holderFloatToAuxPoints(mixed, HOLDER_MV_BASE_KEY)
    // Then inst 键过滤掉脏点只剩第一点，base 键两点都保留
    expect(instPoints).toEqual([{ date: D1, value: 11.1 }])
    expect(basePoints).toEqual([{ date: D1, value: 21.2 }, { date: D2, value: 22.6 }])
  })

  it('用户同时请求四条 holder 键时请求级缓存只向取数器发起一次调用', async () => {
    // Given 计数取数器与一份 ready 历史
    let calls = 0
    const fetcher = async (_market: string, symbol: string): Promise<HolderFloatConcentrationHistory | undefined> => {
      calls += 1
      return readyHistory(symbol)
    }
    const memo = createHolderFloatMemo(fetcher)
    // When Promise.all 并发加载四条 holder 键
    const snapshots = await Promise.all(HOLDER_FLOAT_AUX_KEYS.map(key =>
      loadAuxSeriesSnapshot(key, 'cn', '600519.SH', noHoldings, undefined, undefined, memo)))
    // Then 取数器只被调用一次，四条快照各取自己的字段且都不标盘中
    expect(calls).toBe(1)
    expect(snapshots.map(snapshot => snapshot.live)).toEqual([false, false, false, false])
    expect(snapshots.map(snapshot => snapshot.points?.[0]?.value)).toEqual([11.1, 21.2, 31.3, 41.4])
    expect(snapshots.map(snapshot => snapshot.points?.[1]?.value)).toEqual([12.5, 22.6, 32.7, 42.8])
    await memo('cn', '000001.SZ')
    expect(calls).toBe(2)
  })

  it('用户未注入 holder 取数器时缓存返回 undefined 且快照给出取数失败可重试', async () => {
    // Given 缺席的取数器与由它构造的请求级缓存
    const memo = createHolderFloatMemo(undefined)
    // When 直接调用缓存并走快照加载
    const direct = await memo('cn', '600519.SH')
    const snapshot = await loadAuxSeriesSnapshot(HOLDER_MV_INST_KEY, 'cn', '600519.SH', noHoldings, undefined, undefined, memo)
    // Then 缓存恒 undefined，快照标可重试且文案为取数失败
    expect(direct).toBeUndefined()
    expect(snapshot).toEqual({
      points: undefined,
      live: false,
      retryable: true,
      emptyNoticeKey: 'indicator.auxEmpty.holdMvFetchFailed',
    })
  })

  it('用户取到 ready 历史时快照返回对应点、live 为 false 且无重试或空态标记', async () => {
    // Given 返回 ready 历史的取数器
    const fetcher: HolderFloatFetcher = async () => readyHistory()
    // When 加载北向托管键快照
    const snapshot = await loadAuxSeriesSnapshot(HOLDER_MV_NORTH_KEY, 'cn', '600519.SH', noHoldings, undefined, undefined, fetcher)
    // Then PIT 阶梯线永远不标盘中，也不带重试/空态字段
    expect(snapshot).toEqual({
      points: [{ date: D1, value: 41.4 }, { date: D2, value: 42.8 }],
      live: false,
    })
    expect(snapshot.retryable).toBeUndefined()
    expect(snapshot.emptyNoticeKey).toBeUndefined()
  })

  it('用户遇到非 A 股个股时快照给出品种不适用文案且不标记自动重试', async () => {
    // Given 取数器返回 unavailable 且原因为非个股
    const fetcher: HolderFloatFetcher = async () => unavailableHistory('not-a-share-stock')
    // When 加载快照
    const snapshot = await loadAuxSeriesSnapshot(HOLDER_MV_INST_KEY, 'cn', '510300.SH', noHoldings, undefined, undefined, fetcher)
    // Then 空态为品种不适用，不带可重试（终态不轮询）
    expect(snapshot).toEqual({ points: undefined, live: false, emptyNoticeKey: 'indicator.auxEmpty.holdMvNotStock' })
    expect(snapshot.retryable).not.toBe(true)
  })

  it('用户遇到次新股无披露历史时快照给出披露历史专属文案且不标记自动重试', async () => {
    // Given 取数器返回 unavailable 且原因为尚无披露历史
    const fetcher: HolderFloatFetcher = async () => unavailableHistory('no-disclosed-holders')
    // When 加载快照
    const snapshot = await loadAuxSeriesSnapshot(HOLDER_MV_INST_KEY, 'cn', '301999.SZ', noHoldings, undefined, undefined, fetcher)
    // Then 空态为披露历史不足，不与其他两类混淆且不带可重试
    expect(snapshot).toEqual({ points: undefined, live: false, emptyNoticeKey: 'indicator.auxEmpty.holdMvNoData' })
    expect(snapshot.retryable).not.toBe(true)
  })

  it('用户遇到 holder 取数返回 undefined、抛错或未传取数器时快照均可重试并给出取数失败文案', async () => {
    // Given 返回 undefined 的取数器、抛错取数器与缺席取数器
    const missing: HolderFloatFetcher = async () => undefined
    const throwing: HolderFloatFetcher = async () => { throw new Error('upstream down') }
    // When 分别加载快照
    const results = [
      await loadAuxSeriesSnapshot(HOLDER_MV_INST_KEY, 'cn', '000001.SZ', noHoldings, undefined, undefined, missing),
      await loadAuxSeriesSnapshot(HOLDER_MV_INST_KEY, 'cn', '000001.SZ', noHoldings, undefined, undefined, throwing),
      await loadAuxSeriesSnapshot(HOLDER_MV_INST_KEY, 'cn', '000001.SZ', noHoldings, undefined, undefined, undefined),
    ]
    // Then 三者都是可重试的取数失败空态
    const expected = { points: undefined, live: false, retryable: true, emptyNoticeKey: 'indicator.auxEmpty.holdMvFetchFailed' }
    expect(results).toEqual([expected, expected, expected])
  })

  it('用户遇到 ready 历史但无有效点时快照按不可用空态兜底而不是画零线', async () => {
    // Given status ready 但 points 为空的两份历史（一份带原因码，一份不带）
    const emptyWithReason: HolderFloatConcentrationHistory = {
      symbol: '301999.SZ', status: 'ready', reason: 'no-disclosed-holders', source: 'test-fixture', points: [],
    }
    const emptyNoReason: HolderFloatConcentrationHistory = {
      symbol: '510300.SH', status: 'ready', source: 'test-fixture', points: [],
    }
    // When 分别加载快照
    const withReason = await loadAuxSeriesSnapshot(HOLDER_MV_INST_KEY, 'cn', '301999.SZ', noHoldings, undefined, undefined, async () => emptyWithReason)
    const noReason = await loadAuxSeriesSnapshot(HOLDER_MV_INST_KEY, 'cn', '510300.SH', noHoldings, undefined, undefined, async () => emptyNoReason)
    // Then 按 reason 区分空态且均不带可重试，points 恒为 undefined
    expect(withReason).toEqual({ points: undefined, live: false, emptyNoticeKey: 'indicator.auxEmpty.holdMvNoData' })
    expect(noReason).toEqual({ points: undefined, live: false, emptyNoticeKey: 'indicator.auxEmpty.holdMvNotStock' })
  })

  it('用户用旧调用方式加载港股通序列时追加的可选尾随参数保持向后兼容', async () => {
    // Given 一个只返回港股通持股历史的取数器
    const holdings = async () => ({
      symbol: '00700.HK',
      points: [{ date: D1, holdRatio: 11.9, holdShares: 100, holdMarketCap: 1000 }],
    })
    // When 以旧的 4 参与 6 参签名分别调用 loadAuxSeries 与 loadAuxSeriesSnapshot
    const legacyPoints = await loadAuxSeries(HK_CONNECT_HOLDING_KEY, 'hk', '00700.HK', holdings)
    const legacySnapshot = await loadAuxSeriesSnapshot(HK_CONNECT_HOLDING_KEY, 'hk', '00700.HK', holdings)
    // Then 结果与旧行为逐字一致（无新增字段、无额外请求）
    expect(legacyPoints).toEqual([{ date: D1, value: 11.9 }])
    expect(legacySnapshot).toEqual({ points: [{ date: D1, value: 11.9 }], live: false })
  })

  it('用户在同一请求下看到 holder 键从有到无时旧曲线与盘中标记被清除并带出新空态', () => {
    // Given 同一 request 先有一轮四条 holder 键的非空序列（其中一条带 live 标记）
    const previous: AuxSeriesState = { request: '', keys: [], series: {}, liveKeys: [], emptyNoticeKeys: {}, retryableKeys: [] }
    const readyEntries = HOLDER_KEYS.map((key, index) => [key, {
      points: [{ date: D1, value: 10 + index }],
      live: index === 0,
    }] as const)
    const ready = mergeAuxSeriesState(previous, 'cn:600519.SH', HOLDER_KEYS, readyEntries)
    // When 同一 request 再合并一轮四条都为空的可重试快照
    const failedEntries = HOLDER_KEYS.map(key => [key, {
      points: undefined,
      live: false,
      retryable: true,
      emptyNoticeKey: 'indicator.auxEmpty.holdMvFetchFailed' as const,
    }] as const)
    const failed = mergeAuxSeriesState(ready, 'cn:600519.SH', HOLDER_KEYS, failedEntries)
    // Then 旧 holder 曲线被删除、liveKeys 清空、四条键带出失败空态与可重试清单
    expect(ready.liveKeys).toEqual([HOLDER_MV_INST_KEY])
    expect(ready.series[HOLDER_MV_INST_KEY]).toEqual([{ date: D1, value: 10 }])
    expect(failed.series).toEqual({})
    expect(failed.liveKeys).toEqual([])
    expect(failed.retryableKeys).toEqual([...HOLDER_KEYS])
    expect(failed.emptyNoticeKeys).toEqual({
      [HOLDER_MV_INST_KEY]: 'indicator.auxEmpty.holdMvFetchFailed',
      [HOLDER_MV_BASE_KEY]: 'indicator.auxEmpty.holdMvFetchFailed',
      [HOLDER_MV_FREE_INST_KEY]: 'indicator.auxEmpty.holdMvFetchFailed',
      [HOLDER_MV_NORTH_KEY]: 'indicator.auxEmpty.holdMvFetchFailed',
    })
  })

  it('用户在同一请求下看到非 holder 键变为空快照时旧曲线按原逻辑保留而 holder 键被清除', () => {
    // Given 同 request 下港股通键与 holder 键都有旧曲线，港股通带 live
    const previous: AuxSeriesState = {
      request: '', keys: [], series: {}, liveKeys: [], emptyNoticeKeys: {}, retryableKeys: [],
    }
    const keys = [HK_CONNECT_HOLDING_KEY, HOLDER_MV_INST_KEY] as const
    const ready = mergeAuxSeriesState(previous, 'cn:600519.SH', keys, [
      [HK_CONNECT_HOLDING_KEY, { points: [{ date: D1, value: 11.9 }], live: true }],
      [HOLDER_MV_INST_KEY, { points: [{ date: D1, value: 11.1 }], live: false }],
    ])
    // When 同一 request 再合并一轮：港股通空快照、holder 空且可重试快照
    const next = mergeAuxSeriesState(ready, 'cn:600519.SH', keys, [
      [HK_CONNECT_HOLDING_KEY, { points: undefined, live: false }],
      [HOLDER_MV_INST_KEY, { points: undefined, live: false, retryable: true, emptyNoticeKey: 'indicator.auxEmpty.holdMvFetchFailed' }],
    ])
    // Then 港股通旧序列与 live 保留，holder 旧序列被清除且不进 liveKeys
    expect(next.series[HK_CONNECT_HOLDING_KEY]).toEqual([{ date: D1, value: 11.9 }])
    expect(next.series[HOLDER_MV_INST_KEY]).toBeUndefined()
    expect(next.liveKeys).toEqual([HK_CONNECT_HOLDING_KEY])
    expect(next.retryableKeys).toEqual([HOLDER_MV_INST_KEY])
    expect(next.emptyNoticeKeys).toEqual({ [HOLDER_MV_INST_KEY]: 'indicator.auxEmpty.holdMvFetchFailed' })
  })

  it('用户合并空 entries 时仍得到完整的默认空字段结构', () => {
    // Given 旧 4 参风格的空前一状态（无新可选字段）
    const previous: AuxSeriesState = { request: '', keys: [], series: {}, liveKeys: [] }
    // When 以空 entries 合并
    const merged = mergeAuxSeriesState(previous, 'cn:600519.SH', [HOLDER_MV_INST_KEY], [])
    // Then 返回结构补齐 emptyNoticeKeys 与 retryableKeys
    expect(merged).toEqual({
      request: 'cn:600519.SH',
      keys: [HOLDER_MV_INST_KEY],
      series: {},
      liveKeys: [],
      emptyNoticeKeys: {},
      retryableKeys: [],
    })
  })

  it('用户处于 holder 重试状态时轮询间隔恒为 30 秒且不受周末非交易时段限制', () => {
    // Given 周六凌晨（非交易时段）与四条 holder 键
    const weekendNow = Date.parse('2026-10-17T02:00:00+08:00')
    // When 计算重试中与无重试两种状态的轮询间隔
    const retrying = nextHolderAwarePollIntervalMs({ market: 'cn', keys: HOLDER_FLOAT_AUX_KEYS, holderRetrying: true, nowMs: weekendNow })
    const withActiveBuy = nextHolderAwarePollIntervalMs({ market: 'cn', keys: [CN_ACTIVE_BUY_KEY, HOLDER_MV_INST_KEY], holderRetrying: true, nowMs: weekendNow })
    // Then 持有重试时一律返回 30 秒（常量），不受主动买盘 5 分钟规则影响
    expect(HOLDER_RETRY_POLL_INTERVAL_MS).toBe(30_000)
    expect(retrying).toBe(30_000)
    expect(withActiveBuy).toBe(30_000)
  })

  it('用户未处于 holder 重试状态时轮询间隔保持原有主动买盘与空规则', () => {
    // Given 非重试状态下的 A 股、仅 holder 与港股键组合
    const nowMs = Date.parse('2026-10-17T02:00:00+08:00')
    // When 计算各组合的轮询间隔
    const activeBuy = nextHolderAwarePollIntervalMs({ market: 'cn', keys: [CN_ACTIVE_BUY_KEY, HOLDER_MV_INST_KEY], holderRetrying: false, nowMs })
    const holderOnly = nextHolderAwarePollIntervalMs({ market: 'cn', keys: HOLDER_FLOAT_AUX_KEYS, holderRetrying: false, nowMs })
    const hk = nextHolderAwarePollIntervalMs({ market: 'hk', keys: [CN_ACTIVE_BUY_KEY], holderRetrying: true, nowMs })
    // Then 仅 A 股主动买盘为 300000，其余为 null
    expect(activeBuy).toBe(300_000)
    expect(holderOnly).toBeNull()
    expect(hk).toBeNull()
  })

  it('用户判断轮询是否复取时 holder 重试在周末也放行而 covered 为假一律拒绝', () => {
    // Given 周末非交易时段、交易窗内与交易窗外三个时点
    const weekendNow = Date.parse('2026-10-18T03:00:00+08:00')
    const inWindow = Date.parse('2026-10-13T10:00:00+08:00')
    const outWindow = Date.parse('2026-10-13T20:00:00+08:00')
    // When 逐一判定是否刷新
    const results = [
      shouldRefreshHolderAwareOnPoll({ market: 'cn', keys: HOLDER_FLOAT_AUX_KEYS, holderRetrying: true, covered: true, nowMs: weekendNow }),
      shouldRefreshHolderAwareOnPoll({ market: 'cn', keys: HOLDER_FLOAT_AUX_KEYS, holderRetrying: true, covered: false, nowMs: weekendNow }),
      shouldRefreshHolderAwareOnPoll({ market: 'cn', keys: HOLDER_FLOAT_AUX_KEYS, holderRetrying: false, covered: true, nowMs: inWindow }),
      shouldRefreshHolderAwareOnPoll({ market: 'cn', keys: [CN_ACTIVE_BUY_KEY], holderRetrying: false, covered: true, nowMs: inWindow }),
      shouldRefreshHolderAwareOnPoll({ market: 'cn', keys: [CN_ACTIVE_BUY_KEY], holderRetrying: false, covered: true, nowMs: outWindow }),
    ]
    // Then 仅 holder 重试 covered 为真与交易窗内主动买盘放行
    expect(results).toEqual([true, false, false, true, false])
  })

  it('用户看到三条预置空态文案时中英词典与冻结字面量逐字一致且互不相同', () => {
    // Given 冻结的三条中文与三条英文文案
    const zhNotStock = zh['indicator.auxEmpty.holdMvNotStock']
    const zhNoData = zh['indicator.auxEmpty.holdMvNoData']
    const zhFailed = zh['indicator.auxEmpty.holdMvFetchFailed']
    const enNotStock = en['indicator.auxEmpty.holdMvNotStock']
    const enNoData = en['indicator.auxEmpty.holdMvNoData']
    const enFailed = en['indicator.auxEmpty.holdMvFetchFailed']
    // When 与冻结字面量逐字比对
    // Then 六条文案逐字相等且三条中文互不相同
    expect(zhNotStock).toBe('按 A 股个股股东名册计算流通市值集中度，ETF、指数及其他品种不适用')
    expect(zhNoData).toBe('该标的暂无足够的前十大流通股东披露历史（可能上市未满一期报告或暂缺披露数据）')
    expect(zhFailed).toBe('数据获取失败（股东名册上游暂不可用），每 30 秒自动重试')
    expect(enNotStock).toBe('Computed from A-share stock holder filings; does not apply to ETFs, indices, or other instruments')
    expect(enNoData).toBe('Insufficient top-10 floating-holder filing history for this symbol (likely listed less than one reporting period or filings unavailable)')
    expect(enFailed).toBe('Data fetch failed (holder filings upstream unavailable); retrying automatically every 30s')
    expect(new Set([zhNotStock, zhNoData, zhFailed]).size).toBe(3)
  })

  it('用户在 holder 取数失败后等待 30 秒无需手动触发即自动恢复四条序列并停止重试', async () => {
    // Given 周六非交易时段、取数器先返回 undefined 随后切为 ready
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-10-17T02:00:00+08:00'))
    let mode: 'failed' | 'ready' = 'failed'
    let calls = 0
    const fetcher: HolderFloatFetcher = async (_market, symbol) => {
      calls += 1
      return mode === 'failed' ? undefined : readyHistory(symbol)
    }
    const { result } = renderHook(() => useAuxSeries('cn', '600519.SH', HOLDER_FLOAT_AUX_KEYS, noHoldings, noActiveBuy, undefined, fetcher))
    await flushMicrotasks()
    // When 初始失败进入重试状态，再把取数器切为 ready 并推进 30 秒
    expect(result.current.retryableKeys).toEqual([...HOLDER_FLOAT_AUX_KEYS])
    expect(result.current.emptyNoticeKeys?.[HOLDER_MV_INST_KEY]).toBe('indicator.auxEmpty.holdMvFetchFailed')
    expect(result.current.series[HOLDER_MV_INST_KEY]).toBeUndefined()
    mode = 'ready'
    const settledCalls = calls
    await act(async () => { await vi.advanceTimersByTimeAsync(HOLDER_RETRY_POLL_INTERVAL_MS) })
    await flushMicrotasks()
    // Then 30 秒后自动恢复出四条序列、清空重试与空态，再推进 60 秒不再多发请求
    expect(result.current.series[HOLDER_MV_INST_KEY]).toEqual([{ date: D1, value: 11.1 }, { date: D2, value: 12.5 }])
    expect(result.current.series[HOLDER_MV_BASE_KEY]).toEqual([{ date: D1, value: 21.2 }, { date: D2, value: 22.6 }])
    expect(result.current.series[HOLDER_MV_FREE_INST_KEY]).toEqual([{ date: D1, value: 31.3 }, { date: D2, value: 32.7 }])
    expect(result.current.series[HOLDER_MV_NORTH_KEY]).toEqual([{ date: D1, value: 41.4 }, { date: D2, value: 42.8 }])
    expect(result.current.liveKeys).toEqual([])
    expect(result.current.retryableKeys).toEqual([])
    expect(result.current.emptyNoticeKeys).toEqual({})
    expect(calls).toBe(settledCalls + 1)
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    await flushMicrotasks()
    expect(calls).toBe(settledCalls + 1)
  })

  it('用户遇到不可用终态时推进 120 秒也不启动 holder 自动重试', async () => {
    // Given 周六非交易时段、取数器对四条键返回 no-disclosed-holders 终态
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-10-17T02:00:00+08:00'))
    let calls = 0
    const fetcher: HolderFloatFetcher = async () => {
      calls += 1
      return unavailableHistory('no-disclosed-holders')
    }
    const { result } = renderHook(() => useAuxSeries('cn', '301999.SZ', HOLDER_FLOAT_AUX_KEYS, noHoldings, noActiveBuy, undefined, fetcher))
    await flushMicrotasks()
    // When 记录初始调用次数并推进 120 秒
    const before = calls
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
    await flushMicrotasks()
    // Then 终态不轮询：请求次数不变、无重试键、空态文案为披露历史不足
    expect(before).toBe(1)
    expect(calls).toBe(1)
    expect(result.current.retryableKeys).toEqual([])
    expect(result.current.emptyNoticeKeys?.[HOLDER_MV_INST_KEY]).toBe('indicator.auxEmpty.holdMvNoData')
    expect(result.current.series).toEqual({})
  })

  it('用户换标的时旧标的在途的 holder 应答被丢弃且新标的序列保留', async () => {
    // Given 第一条 holder 请求被手动挂在途
    let release: (history: HolderFloatConcentrationHistory) => void = () => { throw new Error('request not started') }
    let first = true
    const fetcher: HolderFloatFetcher = async (_market, symbol) => {
      if (first) {
        first = false
        return await new Promise<HolderFloatConcentrationHistory>(resolve => { release = resolve })
      }
      return readyHistory(symbol, symbol === '000001.SZ' ? 5 : 0)
    }
    const { result, rerender } = renderHook(
      ({ symbol }) => useAuxSeries('cn', symbol, HOLDER_FLOAT_AUX_KEYS, noHoldings, noActiveBuy, undefined, fetcher),
      { initialProps: { symbol: '600519.SH' } },
    )
    await flushMicrotasks()
    // When 切到新标的等它落定，再释放旧标的应答
    rerender({ symbol: '000001.SZ' })
    await flushMicrotasks()
    await act(async () => { release(readyHistory('600519.SH')) })
    await flushMicrotasks()
    // Then 图上是新标的值，旧应答被丢弃，request 指向新标的
    expect(result.current.request).toBe('cn:000001.SZ')
    expect(result.current.series[HOLDER_MV_INST_KEY]).toEqual([{ date: D1, value: 16.1 }, { date: D2, value: 17.5 }])
    expect(result.current.retryableKeys).toEqual([])
  })
})

describe('流通市值筹码集中度加载期空态兜底文案', () => {
  it('用户切换标的加载在途时显示专属读取中提示而不闪通用无记录文案', () => {
    // Given 四个 holder 键与一个非 holder 未知键
    // When 未到达快照前请求静态空态文案键
    const holderKeysOut = HOLDER_KEYS.map(k => auxEmptyNoticeKey(k))
    const unknownOut = auxEmptyNoticeKey('unknown-holder-unrelated-key')
    // Then holder 键返回专属读取中文案且词典存在原文，未知键仍回落 generic
    expect(holderKeysOut).toEqual(HOLDER_KEYS.map(() => 'indicator.auxEmpty.holdMvLoading'))
    expect(zh['indicator.auxEmpty.holdMvLoading']).toBe('正在读取股东名册披露数据…')
    expect(en['indicator.auxEmpty.holdMvLoading']).toContain('Loading shareholder filing data')
    expect(unknownOut).toBe('indicator.auxEmpty.generic')
  })
})

