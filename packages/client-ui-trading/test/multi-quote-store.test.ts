/**
 * 多股同列状态 Store 与舞台视图注册表单元测试：
 * 布局切换、9 槽位配置持久化、自选首屏填充、批量载入、坏数据清洗、舞台内建视图保护。
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  MAX_MULTI_QUOTE_SLOTS,
  MULTI_QUOTE_LAYOUTS,
  MULTI_QUOTE_STORAGE_KEY,
  createMultiQuoteStore,
  multiQuoteLayoutOf,
  seedMultiQuoteCells,
} from '../src/client/multi-quote-store.ts'
import {
  MULTI_QUOTE_STAGE_VIEW_ID,
  RESERVED_STAGE_VIEW_ID,
  createStageViewRegistry,
} from '../src/client/stage-views.ts'
import type { Watchlists } from '../src/client/store.ts'

function createMemoryStorage(): Storage {
  const entries = new Map<string, string>()
  return {
    get length() { return entries.size },
    clear() { entries.clear() },
    getItem(key: string) { return entries.get(key) ?? null },
    key(index: number) { return Array.from(entries.keys())[index] ?? null },
    removeItem(key: string) { entries.delete(key) },
    setItem(key: string, value: string) { entries.set(key, String(value)) },
  }
}

const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
const memoryStorage = createMemoryStorage()
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  writable: true,
  value: memoryStorage,
})

beforeEach(() => { memoryStorage.clear() })

afterAll(() => {
  if (originalDescriptor !== undefined) {
    Object.defineProperty(globalThis, 'localStorage', originalDescriptor)
  } else {
    Reflect.deleteProperty(globalThis, 'localStorage')
  }
})

describe('multi-quote-store（多股同列网格状态与持久化）', () => {
  it('用户首次打开多股同列时默认采用 3x2 布局并从选中标的和自选跨市场填充前 6 格', () => {
    // Given 全新本地存储 + 当前选中标的与多市场自选列表
    const watchlists: Watchlists = {
      cn: [
        { market: 'cn', symbol: '600519', name: '贵州茅台' },
        { market: 'cn', symbol: '002714', name: '牧原股份' },
      ],
      hk: [
        { market: 'hk', symbol: '00700', name: '腾讯控股' },
      ],
      us: [
        { market: 'us', symbol: 'AAPL', name: '苹果' },
        { market: 'us', symbol: 'NVDA', name: '英伟达' },
      ],
      crypto: [
        { market: 'crypto', symbol: 'BTCUSDT', name: 'Bitcoin' },
      ],
    }
    const store = createMultiQuoteStore()

    // When 首次按当前自选初始化填充，再重复调用一次
    store.seedIfUninitialized(watchlists, { instrument: { market: 'us', symbol: 'AAPL', name: '苹果' } }, ['cn', 'hk', 'us', 'crypto'])
    store.setCellInstrument(0, { market: 'cn', symbol: '001201', name: '东瑞股份' })
    store.seedIfUninitialized(watchlists, { instrument: { market: 'us', symbol: 'NVDA' } }, ['cn', 'hk', 'us', 'crypto'])

    // Then 布局默认 3x2、首屏 6 格去重填满、二次调用不再覆盖用户定制
    const snap = store.getSnapshot()
    expect(snap.layout).toBe('3x2')
    expect(snap.cells).toHaveLength(MAX_MULTI_QUOTE_SLOTS)
    expect(snap.cells[0]?.instrument?.symbol).toBe('001201')
    expect(snap.cells.slice(1, 6).map(c => c.instrument?.symbol)).toEqual(['600519', '002714', '00700', 'NVDA', 'BTCUSDT'])
    expect(snap.cells[6]?.instrument).toBeNull()
  })

  it('用户在 3x3 与 1x2 布局之间切换时不丢失隐藏槽位配置，且正确钳位聚焦与放大态', () => {
    // Given 已在 3x3 填好第 7 格并聚焦/放大第 7 格
    const store = createMultiQuoteStore()
    store.setLayout('3x3')
    store.setCellInstrument(6, { market: 'futures', symbol: 'LH2709', name: '生猪2709' })
    store.setCellInterval(6, '1d')
    store.setFocusedIndex(6)
    store.toggleMaximized('slot-6')
    expect(store.getSnapshot().maximizedCellId).toBe('slot-6')

    // When 切回 1x2，再重新切回 3x3
    store.setLayout('1x2')
    expect(store.getSnapshot().focusedIndex).toBe(1)
    expect(store.getSnapshot().maximizedCellId).toBeNull()
    store.setLayout('3x3')

    // Then 第 7 格标的与周期配置完整保留
    expect(store.getSnapshot().cells[6]?.instrument?.symbol).toBe('LH2709')
    expect(store.getSnapshot().cells[6]?.interval).toBe('1d')
  })

  it('用户可在 1 至 6 列与 1 至 6 行的 36 种组合间切换并保留 36 个槽位配置', () => {
    // Given 新建多股 store 与全部 36 种合法行列组合
    const store = createMultiQuoteStore()
    for (let rows = 1; rows <= 6; rows++) {
      for (let cols = 1; cols <= 6; cols++) {
        const spec = multiQuoteLayoutOf(cols, rows)
        expect(spec).not.toBeNull()
        if (spec === null) continue
        store.setLayout(spec.id)
        const snap = store.getSnapshot()
        expect(snap.layout).toBe(spec.id)
        expect(MULTI_QUOTE_LAYOUTS[snap.layout].count).toBe(rows * cols)
        expect(MULTI_QUOTE_LAYOUTS[snap.layout].cols).toBe(cols)
        expect(MULTI_QUOTE_LAYOUTS[snap.layout].rows).toBe(rows)
      }
    }
    expect(Object.keys(MULTI_QUOTE_LAYOUTS)).toHaveLength(36)
    expect(MAX_MULTI_QUOTE_SLOTS).toBe(36)

    // When 在 6x6 填入第 36 槽并聚焦放大，再缩到 2x2 后切回 6x6
    store.setLayout('6x6')
    store.setCellInstrument(35, { market: 'us', symbol: 'NVDA', name: '英伟达' })
    store.setFocusedIndex(35)
    store.toggleMaximized('slot-35')
    store.setLayout('2x2')
    const shrunk = store.getSnapshot()
    store.setLayout('6x6')
    const restored = store.getSnapshot()

    // Then 2x2 下聚焦钳位到 3 且退出放大，切回 6x6 后第 36 槽标的仍在
    expect(shrunk.focusedIndex).toBe(3)
    expect(shrunk.maximizedCellId).toBeNull()
    expect(restored.cells).toHaveLength(36)
    expect(restored.cells[35]?.instrument?.symbol).toBe('NVDA')
  })

  it('用户读取旧版 9 槽本地存档时自动扩容为 36 槽且支持 4x3 等新矩阵布局', () => {
    // Given 写入仅含 9 个槽位与 4x3 布局的本地存储快照
    memoryStorage.setItem(MULTI_QUOTE_STORAGE_KEY, JSON.stringify({
      initialized: true,
      layout: '4x3',
      focusedIndex: 10,
      syncCrosshair: true,
      cells: Array.from({ length: 9 }, (_, i) => ({
        id: `slot-${i}`, instrument: { market: 'cn', symbol: `60000${i}.SH` }, interval: 'intraday', mainIndicators: [], subIndicator: 'vol',
      })),
    }))

    // When 构造 store 并尝试传入越界运行时布局 7x1
    const store = createMultiQuoteStore()
    const afterLoad = store.getSnapshot()
    store.setLayout('7x1' as MultiQuoteLayout)
    const afterInvalid = store.getSnapshot()

    // Then 槽位补齐到 36 且 4x3 布局与聚焦下标保留，非法 7x1 被忽略
    expect(afterLoad.layout).toBe('4x3')
    expect(afterLoad.cells).toHaveLength(36)
    expect(afterLoad.focusedIndex).toBe(10)
    expect(afterLoad.cells[8]?.instrument?.symbol).toBe('600008.SH')
    expect(afterLoad.cells[35]?.instrument).toBeNull()
    expect(afterInvalid.layout).toBe('4x3')
  })

  it('用户执行周期同步、指标切换、批量载入与清空操作后可跨重载精确恢复', () => {
    // Given 一个已填充多股的 store
    const seeded = seedMultiQuoteCells({ cn: [{ market: 'cn', symbol: '600519' }] }, null, 6, ['cn'])
    const store = createMultiQuoteStore(seeded)

    // When 批量载入两只标的、切换全部周期、开关主副图指标并重载新实例
    store.loadInstruments([
      { market: 'cn', symbol: '001201', name: '东瑞股份' },
      { market: 'hk', symbol: '00700', name: '腾讯控股' },
    ])
    store.setAllIntervals('1d')
    store.toggleCellMainIndicator(0, 'ma')
    store.setCellSubIndicator(0, 'macd')
    const reloaded = createMultiQuoteStore()

    // Then 持久化数据完整恢复且超出载入数的原可见槽位被清空
    const snap = reloaded.getSnapshot()
    expect(snap.cells[0]?.instrument?.symbol).toBe('001201')
    expect(snap.cells[0]?.interval).toBe('1d')
    expect(snap.cells[0]?.mainIndicators).toEqual(['ma'])
    expect(snap.cells[0]?.subIndicator).toBe('macd')
    expect(snap.cells[1]?.instrument?.symbol).toBe('00700')
    expect(snap.cells[2]?.instrument).toBeNull()
  })

  it('用户遇到损坏的 localStorage 快照时自动回落合法默认值而不崩溃', () => {
    // Given 本地存储写入非法 layout、非法 market 与越界聚焦下标
    memoryStorage.setItem(MULTI_QUOTE_STORAGE_KEY, JSON.stringify({
      initialized: true,
      layout: '9x9',
      focusedIndex: 99,
      maximizedCellId: 'slot-99',
      cells: [{ instrument: { market: 'mars', symbol: 'AAPL' }, interval: '', mainIndicators: [123, 'ma'] }],
    }))

    // When 构造 store
    const snap = createMultiQuoteStore().getSnapshot()

    // Then layout 回落 3x2，focusedIndex 钳位在 0..5，AAPL 自动纠偏为 us 市场
    expect(snap.layout).toBe('3x2')
    expect(snap.focusedIndex).toBe(5)
    expect(snap.maximizedCellId).toBeNull()
    expect(snap.cells[0]?.instrument).toEqual({ market: 'us', symbol: 'AAPL' })
    expect(snap.cells[0]?.interval).toBe('intraday')
    expect(snap.cells[0]?.mainIndicators).toEqual(['ma'])
  })

  it('用户拖拽互换格位或开关十字线联动时保持槽位 id 不变并持久化状态', () => {
    // Given 已初始化两只不同标的与周期的网格
    const store = createMultiQuoteStore([
      { id: 'slot-0', instrument: { market: 'cn', symbol: '001201.SZ', name: '东瑞股份' }, interval: 'intraday', mainIndicators: ['ma'], subIndicator: 'vol' },
      { id: 'slot-1', instrument: { market: 'hk', symbol: '00700.HK', name: '腾讯控股' }, interval: '1d', mainIndicators: ['ema'], subIndicator: 'macd' },
    ])
    expect(store.getSnapshot().syncCrosshair).toBe(true)

    // When 互换第 0 格与第 1 格并关闭十字线联动，再重建 store 实例
    store.swapCells(0, 1)
    store.toggleSyncCrosshair()
    const reloaded = createMultiQuoteStore().getSnapshot()

    // Then 槽位内容与偏好互换且 slot-0/slot-1 id 不变，syncCrosshair=false 持久化恢复
    expect(reloaded.cells[0]?.id).toBe('slot-0')
    expect(reloaded.cells[0]?.instrument?.symbol).toBe('00700.HK')
    expect(reloaded.cells[0]?.interval).toBe('1d')
    expect(reloaded.cells[0]?.subIndicator).toBe('macd')
    expect(reloaded.cells[1]?.id).toBe('slot-1')
    expect(reloaded.cells[1]?.instrument?.symbol).toBe('001201.SZ')
    expect(reloaded.cells[1]?.interval).toBe('intraday')
    expect(reloaded.focusedIndex).toBe(1)
    expect(reloaded.syncCrosshair).toBe(false)
  })

  it('用户恢复宿主状态与切换临时最大化态不触发宿主持久化回调，显式布局改动才触发', () => {
    // Given 带 onPersist 监听器的空 store
    const store = createMultiQuoteStore()
    const persistedLayouts: string[] = []
    const unsub = store.onPersist((next) => {
      persistedLayouts.push(next.layout)
    })

    // When 1) applyHost 恢复宿主 2x2；2) 临时最大化/退出与重复播种；3) 用户切换 3x3 并互换格位
    store.applyHost({
      layout: '2x2',
      focusedIndex: 1,
      syncCrosshair: false,
      cells: [
        { id: 'slot-0', instrument: { market: 'cn', symbol: '002714.SZ', name: '牧原股份' }, interval: 'intraday', mainIndicators: [], subIndicator: 'vol' },
        { id: 'slot-1', instrument: { market: 'us', symbol: 'AAPL', name: '苹果' }, interval: '1d', mainIndicators: ['ma'], subIndicator: 'macd' },
      ],
    })
    store.toggleMaximized('slot-0')
    store.exitMaximized()
    store.seedIfUninitialized({ cn: [{ market: 'cn', symbol: '600519.SH' }] })
    expect(persistedLayouts).toEqual([])

    store.setLayout('3x3')
    store.swapCells(0, 1)
    unsub()

    // Then applyHost 与临时 UI 态不触发回调且同步写入 localStorage 镜像，仅显式用户改动触发 2 次
    expect(persistedLayouts).toEqual(['3x3', '3x3'])
    const reloaded = createMultiQuoteStore().getSnapshot()
    expect(reloaded.layout).toBe('3x3')
    expect(reloaded.syncCrosshair).toBe(false)
    expect(reloaded.cells[0]?.instrument?.symbol).toBe('AAPL')
    expect(reloaded.cells[1]?.instrument?.symbol).toBe('002714.SZ')
  })
})

describe('stage-views（多股同列内建视图注册与保留 id 保护）', () => {
  it('用户在舞台注册表可见内建的行情与多股同列页签且拒绝第三方覆写保留 id', () => {
    // Given 新建的舞台注册表
    const registry = createStageViewRegistry()

    // When 查询已注册视图顺序并尝试注册保留 id multi-quote
    const ids = registry.list().map(v => v.id)
    const registerReserved = (): void => {
      registry.register({ id: MULTI_QUOTE_STAGE_VIEW_ID, titleKey: 'stage.quote', render: () => null })
    }

    // Then 默认包含 quote 与紧随其后的 multi-quote，第三方覆写抛出异常
    expect(ids).toEqual([RESERVED_STAGE_VIEW_ID, MULTI_QUOTE_STAGE_VIEW_ID])
    expect(registerReserved).toThrow()
  })
})
