/**
 * host-chart-signal-sync 同步与 SSE 失效刷新单测（纯手写 fetch/EventSource 契约假件，零 mock）。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { EMPTY_CHART_SIGNAL_CONFIG, type ChartSignalConfig } from '@dshtrading/strategies'
import { createChartSignalStateStore } from '../src/client/chart-signal-state.ts'
import { wireHostChartSignalSync } from '../src/client/host-chart-signal-sync.ts'

class FakeEventSource {
  static instances: FakeEventSource[] = []
  private readonly listeners = new Map<string, Array<(ev: unknown) => void>>()
  onerror: (() => void) | null = null
  closed = false

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this)
  }

  addEventListener(type: string, cb: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? []
    arr.push(cb)
    this.listeners.set(type, arr)
  }

  emit(type: string, data: unknown): void {
    for (const cb of this.listeners.get(type) ?? []) cb({ data: JSON.stringify(data) })
  }

  close(): void {
    this.closed = true
  }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

describe('wireHostChartSignalSync', () => {
  const origFetch = globalThis.fetch
  const origEventSource = (globalThis as { EventSource?: unknown }).EventSource
  const origWindow = (globalThis as { window?: unknown }).window

  afterEach(() => {
    globalThis.fetch = origFetch
    if (origEventSource === undefined) delete (globalThis as { EventSource?: unknown }).EventSource
    else (globalThis as { EventSource?: unknown }).EventSource = origEventSource
    if (origWindow === undefined) delete (globalThis as { window?: unknown }).window
    else (globalThis as { window?: unknown }).window = origWindow
    FakeEventSource.instances = []
  })

  it('用户启动终端、修改策略绑定并接收 Agent SSE chart 失效时实时对齐宿主真源', async () => {
    // Given 一个维护服务端权威配置的 fetch 桩与 FakeEventSource
    let serverConfig: ChartSignalConfig = {
      global: { enabled: true, strategyId: 'donchian-breakout', params: { lookbackEntry: 20, lookbackExit: 10 } },
    }
    const calls: Array<{ method: string; url: string; body?: unknown }> = []
    globalThis.fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body !== undefined ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
      calls.push({ method, url, body })
      if (url.endsWith('/dshtrading/api/chart/signals') && method === 'GET') {
        return new Response(JSON.stringify({ ok: true, config: serverConfig }), { status: 200 })
      }
      if (url.endsWith('/dshtrading/api/chart/signals') && method === 'PUT') {
        if (body?.clearSymbol === true) {
          serverConfig = { global: serverConfig.global }
        } else if (typeof body?.market === 'string' && typeof body?.symbol === 'string') {
          serverConfig = {
            global: serverConfig.global,
            symbolBindings: {
              ...serverConfig.symbolBindings,
              [`${body.market}:${body.symbol}`]: {
                enabled: body.enabled === true,
                strategyId: (body.strategyId as string | null) ?? null,
                params: (body.params as Record<string, number>) ?? {},
              },
            },
          }
        } else {
          serverConfig = {
            ...serverConfig,
            global: {
              enabled: body?.enabled === true,
              strategyId: (body?.strategyId as string | null) ?? null,
              params: (body?.params as Record<string, number>) ?? {},
            },
          }
        }
        return new Response(JSON.stringify({ ok: true, config: serverConfig }), { status: 200 })
      }
      if (url.includes('/dshtrading/api/chart/signals') && method === 'DELETE') {
        serverConfig = EMPTY_CHART_SIGNAL_CONFIG
        return new Response(JSON.stringify({ ok: true, config: serverConfig }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch
    ;(globalThis as { window?: unknown }).window = {}
    ;(globalThis as { EventSource?: unknown }).EventSource = FakeEventSource

    const store = createChartSignalStateStore()
    const dispose = wireHostChartSignalSync({ chartSignals: store })

    // When 首拉完成
    await flushMicrotasks()
    // Then 本地镜像覆盖为宿主权威值
    expect(store.getSnapshot().config).toEqual(serverConfig)

    // When 用户先写按标的覆盖，再改全局，再清除标的覆盖，再全清
    store.setSymbol('cn', '002714.SZ', { enabled: true, strategyId: 'bollinger-reversion', params: { period: 20, multiplier: 2.5 } })
    await flushMicrotasks()
    expect(store.getSnapshot().config.symbolBindings?.['cn:002714.SZ']?.params).toEqual({ period: 20, multiplier: 2.5 })

    store.setGlobal({ enabled: true, strategyId: 'ema-crossover', params: { fastPeriod: 12, slowPeriod: 26 } })
    await flushMicrotasks()
    expect(store.getSnapshot().config.global.strategyId).toBe('ema-crossover')

    store.clearSymbol('cn', '002714.SZ')
    await flushMicrotasks()
    expect(store.getSnapshot().config.symbolBindings).toBeUndefined()

    store.clearAll()
    await flushMicrotasks()
    expect(store.getSnapshot().config).toEqual(EMPTY_CHART_SIGNAL_CONFIG)

    // When Agent 端写入新策略并推送 SSE 'chart' 失效事件
    serverConfig = {
      global: { enabled: true, strategyId: 'rsi-reversion', params: { rsiPeriod: 2, entryThreshold: 10, exitThreshold: 70 } },
    }
    FakeEventSource.instances[0]!.emit('store.changed', { store: 'chart', revision: 7 })
    await flushMicrotasks()

    // Then 客户端重拉并自动对齐到 rsi-reversion
    expect(store.getSnapshot().config.global.strategyId).toBe('rsi-reversion')
    expect(calls.some(c => c.method === 'DELETE')).toBe(true)

    dispose()
    expect(FakeEventSource.instances[0]?.closed).toBe(true)
  })
})
