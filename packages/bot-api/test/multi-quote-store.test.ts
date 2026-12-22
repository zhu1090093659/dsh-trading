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
import { MAX_MULTI_QUOTE_SLOTS } from '../src/multi-quote-store.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mq-store-'))
  tempDirs.push(dir)
  return dir
}

function makeSampleRecord(overrides: Partial<MultiQuoteRecord> = {}): MultiQuoteRecord {
  const cells = Array.from({ length: MAX_MULTI_QUOTE_SLOTS }, (_, index) => ({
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

    // Then 布局、聚焦索引、联动十字线与 36 格槽位配置全部精确保留
    expect(loaded).toEqual(sample)
  })

  it('用户读取旧版 9 槽 multi-quote.json 时自动补齐为 36 槽并保留原槽位数据', async () => {
    // Given 磁盘写入仅含 9 个槽位的旧版合法 JSON
    const filePath = path.join(makeTempDir(), 'multi-quote.json')
    const legacy = {
      layout: '6x4',
      focusedIndex: 21,
      syncCrosshair: true,
      cells: Array.from({ length: 9 }, (_, index) => ({
        id: `slot-${index}`,
        instrument: index === 8 ? { market: 'us', symbol: 'MSFT', name: '微软' } : null,
        interval: 'intraday', mainIndicators: [], subIndicator: 'vol',
      })),
    }
    fs.writeFileSync(filePath, JSON.stringify(legacy), 'utf8')
    const store = createFileMultiQuoteStore(filePath)

    // When 首次读取旧文件，再写入 6x6 第 36 槽标的并用新实例重读
    const loaded = await store.get()
    if (loaded === null) throw new Error('expected non-null legacy record')
    await store.set({
      ...loaded,
      layout: '6x6',
      focusedIndex: 35,
      cells: loaded.cells.map((c, i) => (i === 35 ? { ...c, instrument: { market: 'us', symbol: 'NVDA' } } : c)),
    })
    const reopened = await createFileMultiQuoteStore(filePath).get()

    // Then 旧文件读回 36 槽与 6x4 聚焦下标，重开后 6x6 第 36 槽标的一致
    expect(loaded.layout).toBe('6x4')
    expect(loaded.focusedIndex).toBe(21)
    expect(loaded.cells).toHaveLength(36)
    expect(loaded.cells[8]?.instrument?.symbol).toBe('MSFT')
    expect(reopened?.cells).toHaveLength(36)
    expect(reopened?.layout).toBe('6x6')
    expect(reopened?.cells[35]?.instrument?.symbol).toBe('NVDA')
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

  it('用户经 HTTP 桥保存 6x6 共 36 槽布局并对超出 6 行或 6 列的请求返回 400', async () => {
    // Given 挂载内存 multiQuoteStore 的桥与 6x6 共 36 槽样本
    const bridge = new TradingBridge(createBridgeHost({
      legacy: () => undefined,
      multiQuoteStore: createMemoryMultiQuoteStore(),
    }))
    const base = makeSampleRecord({ layout: '6x6', focusedIndex: 35 })

    // When PUT 合法 6x6 布局并重读，随后分别发送 7x1、1x7、0x2 与 37 槽请求
    const put6x6 = await dispatchBridgeRequest(bridge, 'PUT', '/multi-quote', new URLSearchParams(), base)
    const get6x6 = await dispatchBridgeRequest(bridge, 'GET', '/multi-quote', new URLSearchParams())
    await expect(dispatchBridgeRequest(bridge, 'PUT', '/multi-quote', new URLSearchParams(), { ...base, layout: '7x1' })).rejects.toMatchObject({ status: 400 })
    await expect(dispatchBridgeRequest(bridge, 'PUT', '/multi-quote', new URLSearchParams(), { ...base, layout: '1x7' })).rejects.toMatchObject({ status: 400 })
    await expect(dispatchBridgeRequest(bridge, 'PUT', '/multi-quote', new URLSearchParams(), { ...base, layout: '0x2' })).rejects.toMatchObject({ status: 400 })
    await expect(dispatchBridgeRequest(bridge, 'PUT', '/multi-quote', new URLSearchParams(), { ...base, cells: [...base.cells, base.cells[0]] })).rejects.toMatchObject({ status: 400 })

    // Then 6x6 精确往返 36 槽，全部越界请求以 400 拒绝且已有存档不被覆盖
    expect(put6x6.status).toBe(200)
    expect(get6x6).toEqual({ status: 200, payload: { ok: true, state: base } })
    expect((await bridge.multiQuote()).state?.layout).toBe('6x6')
  })
})
