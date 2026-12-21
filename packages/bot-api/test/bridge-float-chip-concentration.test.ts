/**
 * 桥 /float-chip-concentration 用例（真实 TradingBridge + createBridgeHost，无 mock 库）：
 * 非 cn 内联拒绝、cn ready/unavailable 透传、host 注入缝、60 秒缓存与合流、路由解析与 400/上游错误。
 */
import { describe, expect, it } from 'vitest'
import type { FloatChipConcentrationHistory } from '@dshtrading/api'
import {
  BridgeProtocolError,
  FLOAT_CHIP_CACHE_MAX,
  FLOAT_CHIP_CACHE_TTL_MS,
  TradingBridge,
  createBridgeHost,
  dispatchBridgeRequest,
  type FloatChipConcentrationFetcher,
} from '../src/bridge.ts'

const D1 = Date.UTC(2026, 11, 18)
const D2 = Date.UTC(2026, 11, 21)

function readyHistory(symbol: string): FloatChipConcentrationHistory {
  return {
    symbol,
    status: 'ready',
    source: 'test-source',
    live: true,
    points: [
      { date: D1, mainFloatPct: -0.31, r0FloatPct: -0.12 },
      { date: D2, mainFloatPct: 0.42, r0FloatPct: 0.27 },
    ],
  }
}

function unavailableHistory(symbol: string): FloatChipConcentrationHistory {
  return { symbol, status: 'unavailable', reason: 'unsupported-symbol', source: 'test-source', points: [] }
}

function countingFetcher(resolve: (symbol: string) => FloatChipConcentrationHistory): { fetcher: FloatChipConcentrationFetcher; calls: string[] } {
  const calls: string[] = []
  return {
    fetcher: async (symbol) => { calls.push(symbol); return resolve(symbol) },
    calls,
  }
}

function makeBridge(fetcher?: FloatChipConcentrationFetcher): TradingBridge {
  return new TradingBridge(createBridgeHost({
    legacy: () => undefined,
    ...(fetcher === undefined ? {} : { fetchFloatChipConcentration: fetcher }),
  }))
}

function request(bridge: TradingBridge, query: Record<string, string>) {
  return dispatchBridgeRequest(bridge, 'GET', '/float-chip-concentration', new URLSearchParams(query))
}

describe('桥 /float-chip-concentration', () => {
  it('运营请求 cn 的 ready 历史时拿到 200 与负值和 live 标志完整透传', async () => {
    // Given 注入 ready 取数缝
    const { fetcher, calls } = countingFetcher(readyHistory)
    // When 请求路由
    const { status, payload } = await request(makeBridge(fetcher), { market: 'cn', symbol: '600519.SH' })
    // Then 200 且字段透传（负值不丢、live 保留）
    expect(status).toBe(200)
    expect(payload).toEqual({ ok: true, floatChipConcentration: readyHistory('600519.SH') })
    expect(calls).toEqual(['600519.SH'])
  })

  it('运营请求 cn 的 unavailable 历史时仍返回 200 且原样给出原因码', async () => {
    // Given 返回 unsupported-symbol 的取数缝
    const { fetcher } = countingFetcher(unavailableHistory)
    // When 请求
    const { status, payload } = await request(makeBridge(fetcher), { market: 'cn', symbol: '000300.SH' })
    // Then 200 且 status/reason 透传
    expect(status).toBe(200)
    expect(payload).toEqual({ ok: true, floatChipConcentration: unavailableHistory('000300.SH') })
  })

  it('运营请求非 cn 市场时内联返回 TRADING_UNSUPPORTED_SYMBOL 且不调用上游', async () => {
    // Given 计数取数缝
    const { fetcher, calls } = countingFetcher(readyHistory)
    // When 请求 us 与 crypto
    const us = await request(makeBridge(fetcher), { market: 'us', symbol: 'AAPL' })
    const crypto = await request(makeBridge(fetcher), { market: 'crypto', symbol: 'BTCUSDT' })
    // Then 均 ok:false code=TRADING_UNSUPPORTED_SYMBOL 且 fetcher 零调用
    expect(us.payload).toMatchObject({ ok: false, code: 'TRADING_UNSUPPORTED_SYMBOL' })
    expect(crypto.payload).toMatchObject({ ok: false, code: 'TRADING_UNSUPPORTED_SYMBOL' })
    expect(calls).toEqual([])
  })

  it('运营并发与随后重复请求时只打一轮上游（60s TTL 与 in-flight 合流）', async () => {
    // Given 常量核对与计数 fetcher
    expect(FLOAT_CHIP_CACHE_TTL_MS).toBe(60 * 1000)
    expect(FLOAT_CHIP_CACHE_MAX).toBeGreaterThan(0)
    const { fetcher, calls } = countingFetcher(readyHistory)
    const bridge = makeBridge(fetcher)
    // When 并发 2 发再补 1 发
    const [a, b] = await Promise.all([
      request(bridge, { market: 'cn', symbol: '600519.SH' }),
      request(bridge, { market: 'cn', symbol: '600519.SH' }),
    ])
    const c = await request(bridge, { market: 'cn', symbol: '600519.SH' })
    // Then 上游仅 1 次
    expect(a.payload).toEqual(b.payload)
    expect(c.payload).toEqual(a.payload)
    expect(calls).toEqual(['600519.SH'])
  })

  it('运营在路由中传带空白标的与非法参数时 trim 生效且非法参数抛 400 协议错误', async () => {
    // Given 正常桥
    const { fetcher, calls } = countingFetcher(readyHistory)
    const bridge = makeBridge(fetcher)
    // When 正常 trim 请求与 3 种坏参数请求
    const ok = await request(bridge, { market: 'cn', symbol: '  600519.SH  ' })
    const badM = request(bridge, { market: 'jp', symbol: '600519.SH' })
    const blank = request(bridge, { market: 'cn', symbol: '   ' })
    const missing = request(bridge, { market: 'cn' })
    // Then 正常成功，坏参数均 400 且未增加上游调用
    expect(ok.payload).toEqual({ ok: true, floatChipConcentration: readyHistory('600519.SH') })
    await expect(badM).rejects.toMatchObject({ status: 400 })
    await expect(blank).rejects.toBeInstanceOf(BridgeProtocolError)
    await expect(missing).rejects.toMatchObject({ status: 400 })
    expect(calls).toEqual(['600519.SH'])
  })

  it('运营看到上游抛错时错误原样透传不被吞成空结果', async () => {
    // Given 抛 TRADING_UPSTREAM_ERROR 的 fetcher
    const failing: FloatChipConcentrationFetcher = async () => { throw Object.assign(new Error('flow 502'), { code: 'TRADING_UPSTREAM_ERROR' }) }
    // When 通过路由调用
    const pending = request(makeBridge(failing), { market: 'cn', symbol: '600519.SH' })
    // Then rejects 原错误码
    await expect(pending).rejects.toMatchObject({ code: 'TRADING_UPSTREAM_ERROR' })
    expect(typeof request).toBe('function')
  })
})
