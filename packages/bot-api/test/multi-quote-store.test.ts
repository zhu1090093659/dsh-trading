/**
 * 宿主多股同列布局持久化 Store 与 /multi-quote 桥端点 BDD 单测。
 * 全程使用真实临时目录与内存桥，零 mock、零 sleep。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  TradingBridge,
  createBridgeHost,
  createFileMultiQuoteStore,
  createMemoryMultiQuoteStore,
  dispatchBridgeRequest,
  type MultiQuoteRecord,
} from '../src/bridge.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mq-store-'))
  tempDirs.push(dir)
  return dir
}

function makeSampleRecord(overrides: Partial<MultiQuoteRecord> = {}): MultiQuoteRecord {
  const cells = Array.from({ length: 9 }, (_, index) => ({
    id: `slot-${index}`,
    instrument: index === 0
      ? { market: 'cn', symbol: '002714.SZ', name: '牧原股份' }
      : index === 1
        ? { market: 'hk', symbol: '00700.HK', name: '腾讯控股' }
        : null,
    interval: index === 1 ? '1d' : 'intraday',
    mainIndicators: index === 1 ? ['ma', 'ema'] : [],
    subIndicator: index === 1 ? 'macd' : 'vol',
  }))
  return {
    layout: '2x2',
    focusedIndex: 1,
    syncCrosshair: false,
    cells,
    ...overrides,
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('createFileMultiQuoteStore（多股同列宿主持久化）', () => {
  it('用户首次启动文件缺失时返回 null，写入后新建 Store 实例可原样读回完整布局与槽位', async () => {
    // Given 全新临时目录下的 multi-quote.json 路径
    const filePath = path.join(makeTempDir(), 'multi-quote.json')
    const store = createFileMultiQuoteStore(filePath)

    // When 首次读取，再写入用户排列后的 2x2 布局并重启打开新实例读取
    expect(await store.get()).toBeNull()
    const sample = makeSampleRecord()
    await store.set(sample)
    const reopened = createFileMultiQuoteStore(filePath)
    const loaded = await reopened.get()

    // Then 布局、聚焦索引、联动十字线与 9 格槽位配置全部精确保留
    expect(loaded).toEqual(sample)
  })

  it('用户遇到损坏的 multi-quote.json 时降级返回 null 而不抛异常', async () => {
    // Given 磁盘上写入非法 JSON 文本
    const filePath = path.join(makeTempDir(), 'multi-quote.json')
    fs.writeFileSync(filePath, '{corrupted json', 'utf8')
    const store = createFileMultiQuoteStore(filePath)

    // When 读取多股同列状态
    const loaded = await store.get()

    // Then 静默降级为 null，不阻塞界面启动
    expect(loaded).toBeNull()
  })

  it('用户在并发连续多次写入多股同列状态时串行落盘且文件始终为合法 JSON', async () => {
    // Given 两个不同阶段的布局变更准备并发提交
    const filePath = path.join(makeTempDir(), 'multi-quote.json')
    const store = createFileMultiQuoteStore(filePath)
    const first = makeSampleRecord({ layout: '1x2', focusedIndex: 0 })
    const second = makeSampleRecord({ layout: '3x3', focusedIndex: 7, syncCrosshair: true })

    // When 并发触发两次 set
    await Promise.all([store.set(first), store.set(second)])

    // Then 最终磁盘 JSON 合法且后写入的 3x3 状态完整留存
    const rawText = fs.readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(rawText) as MultiQuoteRecord
    expect(parsed.layout).toBe('3x3')
    expect(parsed.focusedIndex).toBe(7)
    expect(await store.get()).toEqual(second)
  })
})

describe('TradingBridge GET/PUT /multi-quote', () => {
  it('用户经 HTTP 桥保存并重读多股同列布局，并对畸形请求返回 400 协议拒绝', async () => {
    // Given 挂载了内存 multiQuoteStore 的 TradingBridge
    const bridge = new TradingBridge(createBridgeHost({
      legacy: () => undefined,
      multiQuoteStore: createMemoryMultiQuoteStore(),
    }))

    // When 先读取初始空态，再 PUT 保存合法布局并重读，随后发一条非法 layout 请求
    const emptyRes = await dispatchBridgeRequest(bridge, 'GET', '/multi-quote', new URLSearchParams())
    const sample = makeSampleRecord()
    const putRes = await dispatchBridgeRequest(bridge, 'PUT', '/multi-quote', new URLSearchParams(), sample)
    const getRes = await dispatchBridgeRequest(bridge, 'GET', '/multi-quote', new URLSearchParams())

    // Then 初始返回 null，保存后重读精确一致，非法 payload 抛出 400 协议错误
    expect(emptyRes).toEqual({ status: 200, payload: { ok: true, state: null } })
    expect(putRes.status).toBe(200)
    expect((putRes.payload as { state: MultiQuoteRecord }).state).toEqual(sample)
    expect(getRes).toEqual({ status: 200, payload: { ok: true, state: sample } })

    await expect(
      dispatchBridgeRequest(bridge, 'PUT', '/multi-quote', new URLSearchParams(), { layout: '9x9', cells: [] }),
    ).rejects.toMatchObject({ status: 400 })
  })
})
