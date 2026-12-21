/**
 * 桥 /holder-float-concentration 用例（真实 TradingBridge + 真实 createBridgeHost，无 mock 库）：
 * 非 cn 内联拒绝、cn 成功与 unavailable 包装、host 注入缝、5 分钟缓存与 in-flight 合流、
 * 路由参数解析、缺参 400 与上游失败原样上报。
 */
import { describe, expect, it } from 'vitest'
import type { HolderFloatConcentrationHistory } from '@dshtrading/api'
import {
  BridgeProtocolError,
  HOLDER_FLOAT_CACHE_MAX,
  HOLDER_FLOAT_CACHE_TTL_MS,
  TradingBridge,
  createBridgeHost,
  dispatchBridgeRequest,
  type HolderFloatConcentrationFetcher,
} from '../src/bridge.ts'

const POINT_DATE = Date.UTC(2026, 10, 2)

function readyHistory(symbol: string): HolderFloatConcentrationHistory {
  return {
    symbol,
    status: 'ready',
    source: 'eastmoney-f10-registry',
    latestReportDate: '2026-09-30',
    latestNoticeDate: '2026-10-24',
    points: [{ date: POINT_DATE, instFloatPct: 7.5, baseFloatPct: 55.2, freeInstPct: 16.74, northFloatPct: 9.8 }],
  }
}

function unavailableHistory(symbol: string): HolderFloatConcentrationHistory {
  return {
    symbol,
    status: 'unavailable',
    reason: 'no-disclosed-holders',
    source: 'eastmoney-f10-registry',
    points: [],
  }
}

function countingFetcher(
  resolve: (symbol: string) => HolderFloatConcentrationHistory,
): { fetcher: HolderFloatConcentrationFetcher; calls: string[] } {
  const calls: string[] = []
  return {
    fetcher: async (symbol) => {
      calls.push(symbol)
      return resolve(symbol)
    },
    calls,
  }
}

function makeBridge(fetcher?: HolderFloatConcentrationFetcher): TradingBridge {
  return new TradingBridge(createBridgeHost({
    legacy: () => undefined,
    ...(fetcher === undefined ? {} : { fetchHolderFloatConcentration: fetcher }),
  }))
}

function request(bridge: TradingBridge, query: Record<string, string>) {
  return dispatchBridgeRequest(bridge, 'GET', '/holder-float-concentration', new URLSearchParams(query))
}

describe('桥 /holder-float-concentration', () => {
  it('运营请求 cn 的 ready 历史时拿到 HTTP 200 与逐字透传的 holderFloatConcentration', async () => {
    // Given 注入返回 ready 历史的计数取数缝
    const { fetcher, calls } = countingFetcher(readyHistory)
    // When 请求 /holder-float-concentration?market=cn&symbol=600519.SH
    const { status, payload } = await request(makeBridge(fetcher), { market: 'cn', symbol: '600519.SH' })
    // Then 200 + ok:true + 字段逐字透传，fetcher 收到规范标的
    expect(status).toBe(200)
    expect(payload).toEqual({ ok: true, holderFloatConcentration: readyHistory('600519.SH') })
    expect(calls).toEqual(['600519.SH'])
  })

  it('运营请求 cn 的 unavailable 历史时仍返回 HTTP 200 与 ok:true 原样透传', async () => {
    // Given 取数缝返回 no-disclosed-holders 的 unavailable 历史
    const { fetcher } = countingFetcher(unavailableHistory)
    // When 请求 600519.SH
    const { status, payload } = await request(makeBridge(fetcher), { market: 'cn', symbol: '600519.SH' })
    // Then 仍为 200 成功信封，status/reason/空 points 逐字透传（空 ≠ 0）
    expect(status).toBe(200)
    expect(payload).toEqual({ ok: true, holderFloatConcentration: unavailableHistory('600519.SH') })
  })

  it('运营在非 cn 市场请求时回 HTTP 200 内联 ok:false 且取数缝零调用', async () => {
    // Given 会计数的取数缝
    const { fetcher, calls } = countingFetcher(readyHistory)
    const bridge = makeBridge(fetcher)
    // When 分别请求 us 与 hk
    const us = await request(bridge, { market: 'us', symbol: 'AAPL' })
    const hk = await request(bridge, { market: 'hk', symbol: '00700.HK' })
    // Then 两个市场都是 200 内联 TRADING_UNSUPPORTED_SYMBOL，上游一次未打
    expect(us.status).toBe(200)
    expect(us.payload).toMatchObject({ ok: false, code: 'TRADING_UNSUPPORTED_SYMBOL' })
    expect(hk.status).toBe(200)
    expect(hk.payload).toMatchObject({ ok: false, code: 'TRADING_UNSUPPORTED_SYMBOL' })
    expect(calls).toEqual([])
  })

  it('运营通过 host 注入缝 fetchHolderFloatConcentration 时桥直接调用该实现', async () => {
    // Given 计数取数缝经 createBridgeHost 透传进 host
    const { fetcher, calls } = countingFetcher(readyHistory)
    const host = createBridgeHost({ legacy: () => undefined, fetchHolderFloatConcentration: fetcher })
    const bridge = new TradingBridge(host)
    // When 直接调用 bridge.holderFloatConcentration
    const wire = await bridge.holderFloatConcentration('cn', '000001.SZ')
    // Then host 字段正是注入缝，返回 ready 历史且 fetcher 收到 000001.SZ
    expect(host.fetchHolderFloatConcentration).toBe(fetcher)
    expect(wire).toEqual({ ok: true, holderFloatConcentration: readyHistory('000001.SZ') })
    expect(calls).toEqual(['000001.SZ'])
  })

  it('运营并发与随后重复请求同一标的时只打一轮上游（5 分钟 TTL + in-flight 合流）', async () => {
    // Given 计数取数缝与 5 分钟 TTL/64 容量常量
    expect(HOLDER_FLOAT_CACHE_TTL_MS).toBe(5 * 60 * 1000)
    expect(HOLDER_FLOAT_CACHE_MAX).toBe(64)
    const { fetcher, calls } = countingFetcher(readyHistory)
    const bridge = makeBridge(fetcher)
    // When 并发两发后再来一发（同 market/symbol）
    const [first, second] = await Promise.all([
      request(bridge, { market: 'cn', symbol: '600519.SH' }),
      request(bridge, { market: 'cn', symbol: '600519.SH' }),
    ])
    const third = await request(bridge, { market: 'cn', symbol: '600519.SH' })
    // Then 三发同形、上游只被打一次
    expect(first.payload).toEqual(second.payload)
    expect(third.payload).toEqual(first.payload)
    expect(calls).toEqual(['600519.SH'])
  })

  it('运营通过 /holder-float-concentration 路由传参时正确解析并 trim 标的与市场', async () => {
    // Given 注入计数取数缝的桥
    const { fetcher, calls } = countingFetcher(readyHistory)
    const bridge = makeBridge(fetcher)
    // When 用带空白的 symbol 走 GET 路由，并用 us 市场再走一次
    const cn = await request(bridge, { market: 'cn', symbol: '  600519.SH  ' })
    const us = await request(bridge, { market: 'us', symbol: 'AAPL' })
    // Then cn 路由把 trim 后的 600519.SH 交给 fetcher，us 内联拒绝且不再加调用
    expect(cn.status).toBe(200)
    expect(cn.payload).toEqual({ ok: true, holderFloatConcentration: readyHistory('600519.SH') })
    expect(us.payload).toMatchObject({ ok: false, code: 'TRADING_UNSUPPORTED_SYMBOL' })
    expect(calls).toEqual(['600519.SH'])
  })

  it('运营用非法市场或缺 symbol 请求时拿到 400 协议错误且上游零调用', async () => {
    // Given 正常取数缝（参数校验必须先于取数发生）
    const { fetcher, calls } = countingFetcher(readyHistory)
    const bridge = makeBridge(fetcher)
    // When 分别用非法市场、空白 symbol、缺 symbol 请求
    const badMarket = request(bridge, { market: 'jp', symbol: '600519.SH' })
    const blankSymbol = request(bridge, { market: 'cn', symbol: '   ' })
    const missingSymbol = request(bridge, { market: 'cn' })
    // Then 三个都是 400 协议错误且 fetcher 零调用
    await expect(badMarket).rejects.toMatchObject({ status: 400 })
    await expect(blankSymbol).rejects.toBeInstanceOf(BridgeProtocolError)
    await expect(missingSymbol).rejects.toMatchObject({ status: 400 })
    expect(calls).toEqual([])
  })

  it('运营看到上游失败时错误原样上报，桥不吞成 ok:false 或空序列', async () => {
    // Given 取数缝内部抛 TRADING_UPSTREAM_ERROR
    const failing: HolderFloatConcentrationFetcher = async () => {
      throw Object.assign(new Error('holder float: HTTP 502'), { code: 'TRADING_UPSTREAM_ERROR' })
    }
    // When 通过路由请求
    const pending = request(makeBridge(failing), { market: 'cn', symbol: '600519.SH' })
    // Then 错误原样抛给上层 HTTP 错误信封
    await expect(pending).rejects.toMatchObject({ code: 'TRADING_UPSTREAM_ERROR' })
  })
})
