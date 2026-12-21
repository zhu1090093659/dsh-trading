/** @vitest-environment jsdom */
/**
 * 「流通市值筹码集中度」前端接线用例：两条外部序列键映射（负数与真值 0 保留）、
 * 请求级去重、四类文案与 retryable/live 状态区分、旧曲线清除与向后兼容、
 * 30s 失败自动重试与盘中 live 5 分钟轮询、加载期文案兜底与冻结词典。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { FloatChipConcentrationHistory } from '@dshtrading/api'
import {
  CN_ACTIVE_BUY_KEY,
  CN_ETF_RESCUE_DEPTH_KEY,
  FLOAT_CHIP_AUX_KEYS,
  FLOAT_CHIP_LIVE_POLL_INTERVAL_MS,
  FLOAT_CHIP_MAIN_KEY,
  FLOAT_CHIP_R0_KEY,
  FLOAT_CHIP_RETRY_POLL_INTERVAL_MS,
  auxEmptyNoticeKey,
  createFloatChipMemo,
  floatChipToAuxPoints,
  isFloatChipAuxKey,
  loadAuxSeries,
  loadAuxSeriesSnapshot,
  nextFloatChipAwarePollIntervalMs,
  shouldRefreshFloatChipOnPoll,
} from '../src/client/aux-series.ts'
import type { FloatChipFetcher } from '../src/client/aux-series.ts'
import { mergeAuxSeriesState, useAuxSeries } from '../src/client/useAuxSeries.ts'
import type { AuxSeriesState } from '../src/client/useAuxSeries.ts'
import { en, zh } from '../src/client/locales.ts'

const D1 = Date.UTC(2026, 11, 18)
const D2 = Date.UTC(2026, 11, 21)
const FC_KEYS = [FLOAT_CHIP_MAIN_KEY, FLOAT_CHIP_R0_KEY] as const

function readyHistory(symbol: string, live = false): FloatChipConcentrationHistory {
  return {
    symbol,
    status: 'ready',
    source: 'fixture',
    live,
    points: [
      { date: D1, mainFloatPct: -0.35, r0FloatPct: 0 },
      { date: D2, mainFloatPct: 0.48, r0FloatPct: -0.12 },
    ],
  }
}

function unavailableHistory(symbol: string, reason: 'unsupported-symbol' | 'no-valid-history'): FloatChipConcentrationHistory {
  return { symbol, status: 'unavailable', reason, source: 'fixture', points: [] }
}

const noHoldings = async () => undefined
const noActiveBuy = async () => undefined
async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => { await Promise.resolve() })
  }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('键常量映射与请求级去重', () => {
  it('用户读取两条冻结键常量时字面量与顺序精确', () => {
    // Given 导出的键常量
    // When 读取
    // Then 字面量正确
    expect(FLOAT_CHIP_MAIN_KEY).toBe('float-chip-main-pct')
    expect(FLOAT_CHIP_R0_KEY).toBe('float-chip-r0-pct')
    expect(FLOAT_CHIP_AUX_KEYS).toEqual([FLOAT_CHIP_MAIN_KEY, FLOAT_CHIP_R0_KEY])
    expect(isFloatChipAuxKey(FLOAT_CHIP_MAIN_KEY)).toBe(true)
    expect(isFloatChipAuxKey(CN_ETF_RESCUE_DEPTH_KEY)).toBe(false)
    expect(isFloatChipAuxKey(CN_ACTIVE_BUY_KEY)).toBe(false)
  })

  it('用户映射日频点时负数与真值 0 都原样保留而不把零当空过滤', () => {
    // Given 一正一负与真值 0 的历史点
    const h = readyHistory('600519.SH')
    // When 分别取两键
    const main = floatChipToAuxPoints(h, FLOAT_CHIP_MAIN_KEY)
    const r0 = floatChipToAuxPoints(h, FLOAT_CHIP_R0_KEY)
    // Then 负数与 0 都在结果里
    expect(main).toEqual([{ date: D1, value: -0.35 }, { date: D2, value: 0.48 }])
    expect(r0).toEqual([{ date: D1, value: 0 }, { date: D2, value: -0.12 }])
  })

  it('用户对 unavailable 空 points 或非本指标键调用映射时返回 undefined', () => {
    // Given unavailable 与未知键
    const u = unavailableHistory('000300.SH', 'unsupported-symbol')
    // When 映射
    // Then undefined
    expect(floatChipToAuxPoints(u, FLOAT_CHIP_MAIN_KEY)).toBeUndefined()
    expect(floatChipToAuxPoints(readyHistory('x'), CN_ETF_RESCUE_DEPTH_KEY)).toBeUndefined()
  })

  it('用户同一批 Promise.all 请求两条键时 memo 只触发一次底层 GET', async () => {
    // Given 计数 fetcher
    let calls = 0
    const base: FloatChipFetcher = async (_m, s) => { calls += 1; return readyHistory(s) }
    const memo = createFloatChipMemo(base)
    // When 同时请求两键
    const [a, b] = await Promise.all([
      loadAuxSeries(FLOAT_CHIP_MAIN_KEY, 'cn', '600519.SH', noHoldings, noActiveBuy, undefined, memo),
      loadAuxSeries(FLOAT_CHIP_R0_KEY, 'cn', '600519.SH', noHoldings, noActiveBuy, undefined, memo),
    ])
    // Then fetcher 只调用 1 次且两键序列都有值
    expect(calls).toBe(1)
    expect(a).toHaveLength(2)
    expect(b).toHaveLength(2)
  })
})

describe('loadAuxSeriesSnapshot 状态与文案映射', () => {
  it('用户拿到正常非 live 或盘中 live 历史时分别返回对应 live 标志且无重试', async () => {
    // Given live=false 与 live=true 两种 fetcher
    const fFalse: FloatChipFetcher = async (_m, s) => readyHistory(s, false)
    const fTrue: FloatChipFetcher = async (_m, s) => readyHistory(s, true)
    // When 取快照
    const s1 = await loadAuxSeriesSnapshot(FLOAT_CHIP_MAIN_KEY, 'cn', '600519.SH', noHoldings, noActiveBuy, undefined, fFalse)
    const s2 = await loadAuxSeriesSnapshot(FLOAT_CHIP_R0_KEY, 'cn', '600519.SH', noHoldings, noActiveBuy, undefined, fTrue)
    // Then live 与 retryable 状态正确
    expect(s1.live).toBe(false)
    expect(s1.retryable).toBeUndefined()
    expect(s2.live).toBe(true)
    expect(s2.retryable).toBeUndefined()
  })

  it('用户遇到指数不适用与上市历史不足两种 unavailable 时给不同专属文案且不重试', async () => {
    // Given 两种 reason 的 fetcher
    const fU1: FloatChipFetcher = async (_m, s) => unavailableHistory(s, 'unsupported-symbol')
    const fU2: FloatChipFetcher = async (_m, s) => unavailableHistory(s, 'no-valid-history')
    // When 取快照
    const s1 = await loadAuxSeriesSnapshot(FLOAT_CHIP_MAIN_KEY, 'cn', '000300.SH', noHoldings, noActiveBuy, undefined, fU1)
    const s2 = await loadAuxSeriesSnapshot(FLOAT_CHIP_MAIN_KEY, 'cn', '001382.SZ', noHoldings, noActiveBuy, undefined, fU2)
    // Then 文案键不同、均无 retryable
    expect(s1.emptyNoticeKey).toBe('indicator.auxEmpty.cnFloatChipUnsupported')
    expect(s2.emptyNoticeKey).toBe('indicator.auxEmpty.cnFloatChipNoData')
    expect(s1.retryable).toBeUndefined()
    expect(s2.retryable).toBeUndefined()
  })

  it('用户遇到 fetcher 抛错、返回 undefined 或未注入 fetcher 时都给可重试失败快照', async () => {
    // Given 三种失败来源
    const fThrow: FloatChipFetcher = async () => { throw new Error('net') }
    const fUndef: FloatChipFetcher = async () => undefined
    // When 取快照
    const a = await loadAuxSeriesSnapshot(FLOAT_CHIP_MAIN_KEY, 'cn', '600519.SH', noHoldings, noActiveBuy, undefined, fThrow)
    const b = await loadAuxSeriesSnapshot(FLOAT_CHIP_R0_KEY, 'cn', '600519.SH', noHoldings, noActiveBuy, undefined, fUndef)
    const c = await loadAuxSeriesSnapshot(FLOAT_CHIP_MAIN_KEY, 'cn', '600519.SH', noHoldings, noActiveBuy, undefined, undefined)
    // Then 三者都是 retryable:true + 失败文案键
    for (const s of [a, b, c]) {
      expect(s.retryable).toBe(true)
      expect(s.emptyNoticeKey).toBe('indicator.auxEmpty.cnFloatChipFetchFailed')
      expect(s.points).toBeUndefined()
    }
  })

  it('用户在同一标的旧曲线已有值后收到空快照时清除旧序列和 live 徽标而存量键不受影响', () => {
    // Given 旧状态含本指标两键与非本指标键的 series 和 liveKeys
    const prev: AuxSeriesState = {
      request: 'cn:600519.SH',
      keys: FLOAT_CHIP_AUX_KEYS,
      series: {
        [FLOAT_CHIP_MAIN_KEY]: [{ date: D1, value: 0.2 }],
        [CN_ETF_RESCUE_DEPTH_KEY]: [{ date: D1, value: 3.3 }],
      },
      liveKeys: [FLOAT_CHIP_MAIN_KEY, CN_ETF_RESCUE_DEPTH_KEY],
    }
    // When 合入空失败快照与非本指标空快照
    const next = mergeAuxSeriesState(prev, 'cn:600519.SH', FLOAT_CHIP_AUX_KEYS, [
      [FLOAT_CHIP_MAIN_KEY, { points: undefined, live: false, retryable: true, emptyNoticeKey: 'indicator.auxEmpty.cnFloatChipFetchFailed' }],
      [CN_ETF_RESCUE_DEPTH_KEY, { points: undefined, live: false }],
    ])
    // Then 本指标旧 series/live 被清，非本指标旧 series/live 按存量惯例保留
    expect(next.series[FLOAT_CHIP_MAIN_KEY]).toBeUndefined()
    expect(next.liveKeys).toEqual([CN_ETF_RESCUE_DEPTH_KEY])
    expect(next.series[CN_ETF_RESCUE_DEPTH_KEY]).toBeDefined()
    expect(next.retryableKeys).toEqual([FLOAT_CHIP_MAIN_KEY])
  })
})

describe('轮询纯函数与加载期兜底文案', () => {
  it('用户重试中返回 30 秒间隔与不受交易窗限制的刷新许可', () => {
    // Given 周六非交易时段 nowMs
    const sat = Date.parse('2026-10-17T14:00:00+08:00')
    const interval = nextFloatChipAwarePollIntervalMs({ market: 'cn', keys: FC_KEYS, floatChipRetrying: true, floatChipLive: false, nowMs: sat })
    const allowed = shouldRefreshFloatChipOnPoll({ market: 'cn', keys: FC_KEYS, floatChipRetrying: true, floatChipLive: false, covered: true, nowMs: sat })
    const notCovered = shouldRefreshFloatChipOnPoll({ market: 'cn', keys: FC_KEYS, floatChipRetrying: true, floatChipLive: false, covered: false, nowMs: sat })
    // Then 30000、true、false
    expect(interval).toBe(FLOAT_CHIP_RETRY_POLL_INTERVAL_MS)
    expect(allowed).toBe(true)
    expect(notCovered).toBe(false)
  })

  it('用户盘中 live 时返回 5 分钟间隔且只在 A 股交易窗口内刷新', () => {
    // Given 周一 10:30（窗口内）与周六（窗口外）
    const inW = Date.parse('2026-12-21T10:30:00+08:00')
    const outW = Date.parse('2026-10-17T10:30:00+08:00')
    const interval = nextFloatChipAwarePollIntervalMs({ market: 'cn', keys: FC_KEYS, floatChipRetrying: false, floatChipLive: true, nowMs: inW })
    const aIn = shouldRefreshFloatChipOnPoll({ market: 'cn', keys: FC_KEYS, floatChipRetrying: false, floatChipLive: true, covered: true, nowMs: inW })
    const aOut = shouldRefreshFloatChipOnPoll({ market: 'cn', keys: FC_KEYS, floatChipRetrying: false, floatChipLive: true, covered: true, nowMs: outW })
    const nonLiveInWide = nextFloatChipAwarePollIntervalMs({ market: 'cn', keys: FC_KEYS, floatChipRetrying: false, floatChipLive: false, nowMs: inW })
    const nonLiveOutWide = nextFloatChipAwarePollIntervalMs({ market: 'cn', keys: FC_KEYS, floatChipRetrying: false, floatChipLive: false, nowMs: outW })
    const preSessionTick = shouldRefreshFloatChipOnPoll({ market: 'cn', keys: FC_KEYS, floatChipRetrying: false, floatChipLive: false, covered: true, nowMs: Date.parse('2026-12-21T09:05:00+08:00') })
    // Then 会话窗内 5 分钟、会话内 true、周末 false；宽窗（盘前）挂 5 分钟定时器但 09:15 前不发请求，宽窗外为 null
    expect(interval).toBe(FLOAT_CHIP_LIVE_POLL_INTERVAL_MS)
    expect(aIn).toBe(true)
    expect(aOut).toBe(false)
    expect(nonLiveInWide).toBe(FLOAT_CHIP_LIVE_POLL_INTERVAL_MS)
    expect(preSessionTick).toBe(false)
    expect(nonLiveOutWide).toBeNull()
  })

  it('用户在无快照或主动买盘组合下保持原主动买盘轮询规则不变', () => {
    // Given 主动买盘键单独与混合存在
    const onlyAb = nextFloatChipAwarePollIntervalMs({ market: 'cn', keys: [CN_ACTIVE_BUY_KEY], floatChipRetrying: false, floatChipLive: false, nowMs: 0 })
    const onlyFc = nextFloatChipAwarePollIntervalMs({ market: 'cn', keys: FC_KEYS, floatChipRetrying: false, floatChipLive: false, nowMs: 0 })
    // Then 主动买盘仍为 300000，普通本指标非 live 为 null
    expect(onlyAb).toBe(300_000)
    expect(onlyFc).toBeNull()
  })

  it('用户切换标的在途时静态空态键落到专属读取中提示而非通用无记录', () => {
    // Given 两键与未知键
    const k = FC_KEYS.map(key => auxEmptyNoticeKey(key))
    // When / Then
    expect(k).toEqual(['indicator.auxEmpty.cnFloatChipLoading', 'indicator.auxEmpty.cnFloatChipLoading'])
    expect(auxEmptyNoticeKey('some-legacy-unknown')).toBe('indicator.auxEmpty.generic')
  })

  it('用户查看四条新文案时中英词典逐字匹配且中文互不相同', () => {
    // Given 四个键
    const keys = ['cnFloatChipUnsupported', 'cnFloatChipNoData', 'cnFloatChipLoading', 'cnFloatChipFetchFailed'] as const
    const zhVals = keys.map(k => zh['indicator.auxEmpty.' + k])
    const enVals = keys.map(k => en['indicator.auxEmpty.' + k])
    // When / Then
    expect(zhVals[0]).toBe('仅适用于沪深 A 股个股与场内 ETF，指数、LOF 及其他品种不适用')
    expect(zhVals[3]).toContain('每 30 秒自动重试')
    expect(new Set(zhVals).size).toBe(4)
    expect(enVals.every(v => v.length > 10)).toBe(true)
  })
})

describe('useAuxSeries hook 自动重试、live 轮询与终态停止', () => {
  it('用户取数失败后等待 30 秒无需手动刷新即自动恢复两条序列并停止重试', async () => {
    // Given 周六 fake timers，先失败后 ready
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-10-17T02:00:00+08:00'))
    let mode: 'fail' | 'ok' = 'fail'
    let calls = 0
    const fetcher: FloatChipFetcher = async (_m, s) => { calls += 1; return mode === 'fail' ? undefined : readyHistory(s) }
    const { result } = renderHook(() => useAuxSeries('cn', '600519.SH', FLOAT_CHIP_AUX_KEYS, noHoldings, noActiveBuy, undefined, fetcher))
    await flushMicrotasks()
    // When 切为 ready 并推进 30s
    expect(result.current.retryableKeys).toEqual(FLOAT_CHIP_AUX_KEYS)
    mode = 'ok'
    const c0 = calls
    await act(async () => { await vi.advanceTimersByTimeAsync(FLOAT_CHIP_RETRY_POLL_INTERVAL_MS) })
    await flushMicrotasks()
    // Then 自动恢复且重试清空，再推进 60s 不再多发
    expect(result.current.series[FLOAT_CHIP_MAIN_KEY]).toHaveLength(2)
    expect(result.current.retryableKeys).toEqual([])
    expect(result.current.emptyNoticeKeys).toEqual({})
    expect(calls).toBe(c0 + 1)
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    await flushMicrotasks()
    expect(calls).toBe(c0 + 1)
  })

  it('用户处于盘中 live 状态时推进 5 分钟会自动刷新一次当日数据', async () => {
    // Given 周一 10:00 交易窗口内
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-12-21T10:00:00+08:00'))
    let calls = 0
    const fetcher: FloatChipFetcher = async (_m, s) => { calls += 1; return readyHistory(s, true) }
    const { result } = renderHook(() => useAuxSeries('cn', '600519.SH', FLOAT_CHIP_AUX_KEYS, noHoldings, noActiveBuy, undefined, fetcher))
    await flushMicrotasks()
    // When 初始 live 就绪后推进 5 分钟
    expect(result.current.liveKeys).toEqual(FLOAT_CHIP_AUX_KEYS)
    const c0 = calls
    await act(async () => { await vi.advanceTimersByTimeAsync(FLOAT_CHIP_LIVE_POLL_INTERVAL_MS) })
    await flushMicrotasks()
    // Then 触发了一次新拉取
    expect(calls).toBe(c0 + 1)
  })

  it('用户标的属于不适用终态时推进 120 秒也不会自动重试', async () => {
    // Given 周六 fake timers
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-10-17T10:00:00+08:00'))
    let calls = 0
    const fetcher: FloatChipFetcher = async (_m, s) => { calls += 1; return unavailableHistory(s, 'unsupported-symbol') }
    const { result } = renderHook(() => useAuxSeries('cn', '000300.SH', FLOAT_CHIP_AUX_KEYS, noHoldings, noActiveBuy, undefined, fetcher))
    await flushMicrotasks()
    const c0 = calls
    // When 推进 120s
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
    await flushMicrotasks()
    // Then 请求数不变且无重试标记
    expect(c0).toBe(1)
    expect(calls).toBe(c0)
    expect(result.current.retryableKeys).toEqual([])
    expect(result.current.emptyNoticeKeys?.[FLOAT_CHIP_MAIN_KEY]).toBe('indicator.auxEmpty.cnFloatChipUnsupported')
  })
})
describe('复核 M2 live 状态机边界', () => {
  it('用户盘前 09:00 打开页面时没有盘中徽标但保留定时器并在进入盘中时段后自动拉到今日 live 数据', async () => {
    // Given fake timers 在周一 09:00 盘前，初始源只有上周五末点
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-12-21T09:00:00+08:00'))
    let todayLive = false
    const fetcher: FloatChipFetcher = async (_m, s) => {
      if (todayLive) return readyHistory(s, true)
      return { symbol: s, status: 'ready', source: 'fixture', live: false, points: [{ date: Date.UTC(2026, 11, 18), mainFloatPct: 0.2, r0FloatPct: 0.1 }] }
    }
    const { result } = renderHook(() => useAuxSeries('cn', '600519.SH', FLOAT_CHIP_AUX_KEYS, noHoldings, noActiveBuy, undefined, fetcher))
    await flushMicrotasks()
    // When 初始无徽标，然后数据源切为今日 live 并推进 20 分钟跨过 09:15 会话开启
    expect(result.current.liveKeys).toEqual([])
    todayLive = true
    await act(async () => { await vi.advanceTimersByTimeAsync(20 * 60_000) })
    await flushMicrotasks()
    // Then 09:20 自动拉到了今天末点数据且盘中徽标自动亮起
    const mainSeries = result.current.series[FLOAT_CHIP_MAIN_KEY] ?? []
    expect(mainSeries[mainSeries.length - 1]?.date).toBe(D2)
    expect(result.current.liveKeys).toEqual(FLOAT_CHIP_AUX_KEYS)
  })

  it('用户跨过 15:30 会话结束点后即使响应仍带旧 live 标志盘中徽标也在一分钟内自动收敛消失', async () => {
    // Given fake timers 在周一 15:26，数据端始终给今天末点 live:true
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-12-21T15:26:00+08:00'))
    const fetcher: FloatChipFetcher = async (_m, s) => readyHistory(s, true)
    const { result } = renderHook(() => useAuxSeries('cn', '600519.SH', FLOAT_CHIP_AUX_KEYS, noHoldings, noActiveBuy, undefined, fetcher))
    await flushMicrotasks()
    // When 初始徽标在，然后推进 5 分钟跨到 15:31（经过 15:30 窗口关闭）
    expect(result.current.liveKeys).toEqual(FLOAT_CHIP_AUX_KEYS)
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000) })
    await flushMicrotasks()
    // Then 本地派生强制徽标清空（且非空曲线数据不被清掉）
    expect(result.current.liveKeys).toEqual([])
    expect(result.current.series[FLOAT_CHIP_MAIN_KEY]).toBeDefined()
  })
})

