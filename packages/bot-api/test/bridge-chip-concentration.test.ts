/**
 * 桥 /chip-concentration 端点单测：真实 TradingBridge + createBridgeHost，
 * 取数源经 host.fetchChipConcentration 注入缝给普通闭包假件（零 mock 库、零定时器）。
 */
import { describe, expect, it } from 'vitest'
import type { ChipConcentrationHistory } from '@dshtrading/api'
import {
  BridgeProtocolError, TradingBridge, createBridgeHost, dispatchBridgeRequest,
  type ChipConcentrationFetcher, type MarketDataRegistryLike,
} from '../src/bridge.ts'

const DAY = Date.UTC(2026, 11, 18)

function history(symbol: string, overrides: Partial<ChipConcentrationHistory> = {}): ChipConcentrationHistory {
  return {
    symbol, mode: 'stock', algorithmVersion: 1, source: 'tencent', status: 'ready',
    points: [{ date: DAY, conc90: 18.25, conc70: 9.5 }],
    ...overrides,
  }
}

function backfilling(symbol: string, done: number, total: number): ChipConcentrationHistory {
  return {
    symbol, mode: 'etf', algorithmVersion: 1, source: 'eastmoney', status: 'backfilling',
    progress: { done, total }, points: [],
  }
}

function makeBridge(fetcher?: ChipConcentrationFetcher, registry?: MarketDataRegistryLike): TradingBridge {
  return new TradingBridge(createBridgeHost({
    ...(registry === undefined ? {} : { registry }),
    legacy: () => undefined,
    ...(fetcher === undefined ? {} : { fetchChipConcentration: fetcher }),
  }))
}

function request(bridge: TradingBridge, query: Record<string, string>) {
  return dispatchBridgeRequest(bridge, 'GET', '/chip-concentration', new URLSearchParams(query))
}

describe('桥 /chip-concentration 端点', () => {
  it('用户请求 cn 标的时拿到 HTTP 200 与 chipConcentration 信封字段逐字透传', async () => {
    // Given 注入了 fetchChipConcentration 取数缝的桥
    const seen: string[] = []
    const fetcher: ChipConcentrationFetcher = async (symbol) => {
      seen.push(symbol)
      return history(symbol, { live: true })
    }
    const bridge = makeBridge(fetcher)
    // When 请求 /chip-concentration?market=cn&symbol=600519.SH
    const { status, payload } = await request(bridge, { market: 'cn', symbol: '600519.SH' })
    // Then 200 + ok:true + chipConcentration 原样透传，symbol 透传给取数缝
    expect(status).toBe(200)
    expect(payload).toEqual({ ok: true, chipConcentration: history('600519.SH', { live: true }) })
    expect(seen).toEqual(['600519.SH'])
  })

  it('用户在非 cn 市场请求时拿到 HTTP 200 内联 TRADING_UNSUPPORTED_SYMBOL 且不打取数缝', async () => {
    // Given 会计数调用的取数缝
    let calls = 0
    const fetcher: ChipConcentrationFetcher = async (symbol) => { calls += 1; return history(symbol) }
    const bridge = makeBridge(fetcher)
    // When 分别请求 us / hk / crypto
    const us = await request(bridge, { market: 'us', symbol: 'AAPL' })
    const hk = await request(bridge, { market: 'hk', symbol: '00700.HK' })
    const crypto = await request(bridge, { market: 'crypto', symbol: 'BTCUSDT' })
    // Then 三个市场全部 HTTP 200 内联拒绝（不走异常状态码），取数缝零调用
    for (const res of [us, hk, crypto]) {
      expect(res.status).toBe(200)
      const body = res.payload as { ok: boolean; code: string; message: string }
      expect(body.ok).toBe(false)
      expect(body.code).toBe('TRADING_UNSUPPORTED_SYMBOL')
      expect(typeof body.message).toBe('string')
      expect(body.message.length).toBeGreaterThan(0)
    }
    expect(calls).toBe(0)
  })

  it('用户请求 ready 结果时走 60s TTL 缓存并合流并发请求，不同标的互不串缓存', async () => {
    // Given 返回 ready 的计数取数缝
    let calls = 0
    const fetcher: ChipConcentrationFetcher = async (symbol) => { calls += 1; return history(symbol) }
    const bridge = makeBridge(fetcher)
    // When 并发 3 个同标的请求 + 随后 1 个同标的请求 + 1 个另一只标的请求
    const [r1, r2, r3] = await Promise.all([
      request(bridge, { market: 'cn', symbol: '600519.SH' }),
      request(bridge, { market: 'cn', symbol: '600519.SH' }),
      request(bridge, { market: 'cn', symbol: '600519.SH' }),
    ])
    const r4 = await request(bridge, { market: 'cn', symbol: '600519.SH' })
    await request(bridge, { market: 'cn', symbol: '000001.SZ' })
    // Then 前 4 个同标的请求只打 1 次取数缝，另一只标的再计 1 次（总 2 次）
    expect(r1.payload).toEqual(r2.payload)
    expect(r3.payload).toEqual(r4.payload)
    expect(calls).toBe(2)
  })

  it('用户拿到 backfilling 结果时桥不写 60s 缓存（轮询进度持续推进），但并发在途请求共享同一 Promise', async () => {
    // Given 支持外部手动放行 Promise 的取数缝与逐步递增的 done
    let calls = 0
    let release: ((value: ChipConcentrationHistory) => void) | undefined
    let mode: 'deferred' | 'immediate' = 'deferred'
    let step = 0
    const fetcher: ChipConcentrationFetcher = (symbol) => {
      calls += 1
      const current = step++
      if (mode === 'deferred') {
        return new Promise<ChipConcentrationHistory>((resolve) => {
          release = resolve
        }).then(() => backfilling(symbol, current, 100))
      }
      return Promise.resolve(backfilling(symbol, current, 100))
    }
    const bridge = makeBridge(fetcher)
    // When 在途未放行时并发发 3 个请求，等微任务推进后放行
    const q1 = request(bridge, { market: 'cn', symbol: '510300.SH' })
    const q2 = request(bridge, { market: 'cn', symbol: '510300.SH' })
    const q3 = request(bridge, { market: 'cn', symbol: '510300.SH' })
    await Promise.resolve()
    const callsWhileInflight = calls
    release?.(history('510300.SH'))
    const inflightResults = await Promise.all([q1, q2, q3])
    // 放行后连续两次轮询
    mode = 'immediate'
    const seq1 = await request(bridge, { market: 'cn', symbol: '510300.SH' })
    const seq2 = await request(bridge, { market: 'cn', symbol: '510300.SH' })
    // Then 在途 3 个请求只触发 1 次 fetcher 且结果一致；backfilling 不写缓存故随后两次各自重新取数
    expect(callsWhileInflight).toBe(1)
    expect(inflightResults[0]?.payload).toEqual(inflightResults[1]?.payload)
    expect(calls).toBe(3)
    expect((seq1.payload as { chipConcentration: ChipConcentrationHistory }).chipConcentration.status).toBe('backfilling')
    const p1 = (seq1.payload as { chipConcentration: ChipConcentrationHistory }).chipConcentration.progress
    const p2 = (seq2.payload as { chipConcentration: ChipConcentrationHistory }).chipConcentration.progress
    expect(p1?.done).not.toBe(p2?.done)
  })

  it('用户在 backfilling 后转为 ready 时，桥开始缓存 ready 且保留 progress 透传语义', async () => {
    // Given 第一次回 backfilling，其后回 ready 的取数缝
    let calls = 0
    const fetcher: ChipConcentrationFetcher = async (symbol) => {
      calls += 1
      return calls === 1 ? backfilling(symbol, 10, 100) : history(symbol, { mode: 'etf', live: false })
    }
    const bridge = makeBridge(fetcher)
    // When 连续发三次请求
    const r1 = await request(bridge, { market: 'cn', symbol: '510300.SH' })
    const r2 = await request(bridge, { market: 'cn', symbol: '510300.SH' })
    const r3 = await request(bridge, { market: 'cn', symbol: '510300.SH' })
    // Then 第 1 次 backfilling 不缓存，第 2 次重新取到 ready 并缓存，第 3 次命中缓存（总调用 2 次）
    expect(calls).toBe(2)
    expect((r1.payload as { chipConcentration: ChipConcentrationHistory }).chipConcentration.status).toBe('backfilling')
    expect(r2.payload).toEqual(r3.payload)
    expect((r2.payload as { chipConcentration: ChipConcentrationHistory }).chipConcentration.status).toBe('ready')
  })

  it('用户拿到 pendingTail:true 的前缀 ready 时桥不写 60s 缓存（继续推进），普通 ready 才进缓存且并发仍合流', async () => {
    // Given 先返回 pendingTail:true 的 ready 前缀、随后返回完整 ready 的计数取数缝
    let calls = 0
    let tailPending = true
    const fetcher: ChipConcentrationFetcher = async (symbol) => {
      calls += 1
      if (tailPending) {
        return history(symbol, { mode: 'etf', live: false, pendingTail: true })
      }
      return history(symbol, { mode: 'etf', live: false })
    }
    const bridge = makeBridge(fetcher)
    // When pendingTail 连续请求两次，随后切到完整 ready 连续请求两次
    const p1 = await request(bridge, { market: 'cn', symbol: '510300.SH' })
    const p2 = await request(bridge, { market: 'cn', symbol: '510300.SH' })
    tailPending = false
    const r1 = await request(bridge, { market: 'cn', symbol: '510300.SH' })
    const r2 = await request(bridge, { market: 'cn', symbol: '510300.SH' })
    // Then 前两次 pendingTail 各打一次上游（共 2 次，均未写缓存），后两次完整 ready 只打一次上游（总 3 次）
    expect(calls).toBe(3)
    expect((p1.payload as { chipConcentration: ChipConcentrationHistory }).chipConcentration.pendingTail).toBe(true)
    expect(p2.payload).toEqual(p1.payload)
    expect(r1.payload).toEqual(r2.payload)
    expect((r2.payload as { chipConcentration: ChipConcentrationHistory }).chipConcentration.pendingTail).toBeUndefined()
  })

  it('用户请求不支持标的的空 ready 结果时，空 points 原样返回且按 ready 进缓存', async () => {
    // Given 返回 mode 省略、空 points 的 ready 结果
    let calls = 0
    const fetcher: ChipConcentrationFetcher = async (symbol) => {
      calls += 1
      return { symbol, algorithmVersion: 1, source: '', status: 'ready', points: [] }
    }
    const bridge = makeBridge(fetcher)
    // When 连续请求两次 000300.SH 指数
    const r1 = await request(bridge, { market: 'cn', symbol: '000300.SH' })
    const r2 = await request(bridge, { market: 'cn', symbol: '000300.SH' })
    // Then 两次 HTTP 200、ok:true、空 points，且第二次命中缓存（空 != 0，但不反复查）
    expect(r1.status).toBe(200)
    expect(r1.payload).toEqual(r2.payload)
    expect(calls).toBe(1)
  })

  it('用户的数据不经行情注册表路由：即使 cn 行情服务在册也不参与取数', async () => {
    // Given registry 提供 cn 行情服务，取数缝独立返回结果
    let registryHits = 0
    const registry: MarketDataRegistryLike = {
      active: () => {
        registryHits += 1
        throw new Error('chipConcentration 不该走行情路由')
      },
      list: () => [],
    }
    const bridge = makeBridge(async symbol => history(symbol, { source: 'injected' }), registry)
    // When 请求端点
    const { payload } = await request(bridge, { market: 'cn', symbol: '600519.SH' })
    // Then 数据来自注入缝，registry 零访问
    expect(payload).toEqual({ ok: true, chipConcentration: history('600519.SH', { source: 'injected' }) })
    expect(registryHits).toBe(0)
  })

  it('用户遇到上游抛错时桥不吞成空序列也不写缓存，原样抛出带错误码的异常供错误信封处理', async () => {
    // Given 抛 TRADING_UPSTREAM_ERROR 的取数缝
    let calls = 0
    const failing: ChipConcentrationFetcher = async () => {
      calls += 1
      throw Object.assign(new Error('chip 份额上游失败'), { code: 'TRADING_UPSTREAM_ERROR' })
    }
    const bridge = makeBridge(failing)
    // When 连续两次请求
    const first = request(bridge, { market: 'cn', symbol: '510300.SH' })
    await expect(first).rejects.toMatchObject({ code: 'TRADING_UPSTREAM_ERROR' })
    await expect(request(bridge, { market: 'cn', symbol: '510300.SH' })).rejects.toMatchObject({ code: 'TRADING_UPSTREAM_ERROR' })
    // Then 两次都原样抛出且两次都重新调用了取数缝（失败结果不缓存）
    expect(calls).toBe(2)
  })

  it('用户传非法市场或空白 symbol 时拿到 400 协议错误且取数缝零调用', async () => {
    // Given 正常取数缝
    let calls = 0
    const bridge = makeBridge(async (symbol) => { calls += 1; return history(symbol) })
    // When 传未知市场、空白 symbol、缺失 symbol
    await expect(request(bridge, { market: 'jp', symbol: '600519' })).rejects.toMatchObject({ status: 400 })
    await expect(request(bridge, { market: 'cn', symbol: '   ' })).rejects.toBeInstanceOf(BridgeProtocolError)
    await expect(request(bridge, { market: 'cn' })).rejects.toMatchObject({ status: 400 })
    // Then 参数校验先于一切取数发生
    expect(calls).toBe(0)
  })
})
