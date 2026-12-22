/**
 * 多股同列组件交互与网络轮询冒烟测试（jsdom）：
 * - 集中按市场分组批量轮询 /tickers（global 市场遵守 0 常驻预算，不挂 5s 定时器）；
 * - 分时模式遇到 TRADING_UNSUPPORTED_INTERVAL 时 1m → 5m 自动降级；
 * - 矩阵选择布局与槽位状态保留、换股搜索弹层、侧栏点击联动聚焦格、单格放大与 Esc 还原、详情跳转、底部指标切换。
 *
 * @vitest-environment jsdom
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { presetDefinitions } from '@dshtrading/indicators'
import type { MarketLocaleKey } from '../src/client/contract.ts'
import { indicators } from '../src/client/indicator-registry.ts'
import { MultiQuoteStage } from '../src/client/MultiQuoteStage.tsx'
import { createMultiQuoteStore } from '../src/client/multi-quote-store.ts'
import { createObservable, type SelectionState, type WatchlistGroupsState, type Watchlists } from '../src/client/store.ts'
import type { Instrument } from '../src/client/types.ts'

const t = (key: MarketLocaleKey): string => key
const originalFetch = globalThis.fetch

function ensurePresetsRegistered(): void {
  for (const def of presetDefinitions()) {
    if (indicators.get(def.id) === undefined) indicators.register(def)
  }
}

// React useSyncExternalStore 版真实测试 hook（触发重渲染）
import { useSyncExternalStore } from 'react'
function useObservableSelector<T, TSelected>(
  observable: { getSnapshot(): T; subscribe(fn: () => void): () => void },
  selector: (state: T) => TSelected,
): TSelected {
  const snap = useSyncExternalStore(observable.subscribe, observable.getSnapshot)
  return selector(snap)
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

beforeEach(() => {
  ensurePresetsRegistered()
})

afterEach(() => {
  cleanup()
  globalThis.fetch = originalFetch
  vi.useRealTimers()
})

describe('MultiQuoteStage 交互与批量轮询', () => {
  it('用户在多股同列挂载跨市场标的时按市场批量轮询 tickers，且 global 市场只按需取一次不挂定时器', async () => {
    // Given 包含 2 只 A 股、1 只港股与 1 只 global 标的的 2x2 网格，及记录请求的 fetch 替身
    vi.useFakeTimers()
    const requests: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === 'string' ? input : input.toString()
      requests.push(url)
      if (url.startsWith('/dshtrading/api/markets')) {
        return jsonResponse({ markets: [{ id: 'cn' }, { id: 'hk' }, { id: 'global' }] })
      }
      if (url.startsWith('/dshtrading/api/tickers')) {
        return jsonResponse({ ok: true, tickers: {} })
      }
      if (url.startsWith('/dshtrading/api/klines')) {
        return jsonResponse({ ok: true, klines: [] })
      }
      return jsonResponse({})
    }) as typeof fetch

    const store = createMultiQuoteStore([
      { id: 'slot-0', instrument: { market: 'cn', symbol: '001201.SZ', name: '东瑞股份' }, interval: 'intraday', mainIndicators: [], subIndicator: 'vol' },
      { id: 'slot-1', instrument: { market: 'cn', symbol: '002714.SZ', name: '牧原股份' }, interval: 'intraday', mainIndicators: [], subIndicator: 'vol' },
      { id: 'slot-2', instrument: { market: 'hk', symbol: '00700.HK', name: '腾讯控股' }, interval: 'intraday', mainIndicators: [], subIndicator: 'vol' },
      { id: 'slot-3', instrument: { market: 'global', symbol: 'XAUUSD', name: '现货黄金' }, interval: 'intraday', mainIndicators: [], subIndicator: 'vol' },
    ])
    store.setLayout('2x2')

    const selection = createObservable<SelectionState>({ instrument: { market: 'cn', symbol: '001201.SZ' } })
    const watchlists = createObservable<Watchlists>({})
    const groups = createObservable<WatchlistGroupsState>({ groups: [], activeGroupId: null, pinned: [] })

    // When 挂载并推进 10 秒（两轮 5s 常驻轮询）
    render(
      <MultiQuoteStage
        t={t}
        store={store}
        useSelection={sel => useObservableSelector(selection, sel)}
        useWatchlists={sel => useObservableSelector(watchlists, sel)}
        useWatchlistGroups={sel => useObservableSelector(groups, sel)}
        onOpenSingleQuote={() => {}}
      />,
    )
    await act(async () => { await Promise.resolve(); await vi.advanceTimersByTimeAsync(10_500) })

    // Then A 股两只标的合并在同一个批量 tickers 请求内发出（3 轮共 3 次），而 global 仅首帧拉 1 次
    const cnTickerReqs = requests.filter(r => r.includes('/dshtrading/api/tickers') && r.includes('market=cn'))
    const hkTickerReqs = requests.filter(r => r.includes('/dshtrading/api/tickers') && r.includes('market=hk'))
    const globalTickerReqs = requests.filter(r => r.includes('/dshtrading/api/tickers') && r.includes('market=global'))
    const globalKlineReqs = requests.filter(r => r.includes('/dshtrading/api/klines') && r.includes('market=global'))

    expect(cnTickerReqs.length).toBe(3)
    expect(cnTickerReqs[0]).toContain('001201.SZ')
    expect(cnTickerReqs[0]).toContain('002714.SZ')
    expect(hkTickerReqs.length).toBe(3)
    expect(globalTickerReqs.length).toBe(1)
    expect(globalKlineReqs.length).toBe(1)
  })

  it('用户在分时模式遇到数据源不支持 1m 时自动降级请求 5m 序列', async () => {
    // Given A 股分时 1m 返回 TRADING_UNSUPPORTED_INTERVAL、5m 返回空数组的接口
    const klineCalls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.startsWith('/dshtrading/api/klines')) {
        klineCalls.push(url)
        if (url.includes('interval=1m')) {
          return jsonResponse({ ok: false, code: 'TRADING_UNSUPPORTED_INTERVAL', message: '1m unsupported' }, 400)
        }
        return jsonResponse({ ok: true, klines: [] })
      }
      if (url.startsWith('/dshtrading/api/markets')) {
        return jsonResponse({ markets: [{ id: 'cn' }] })
      }
      return jsonResponse({ ok: true, tickers: {} })
    }) as typeof fetch

    const store = createMultiQuoteStore([
      { id: 'slot-0', instrument: { market: 'cn', symbol: '001201.SZ', name: '东瑞股份' }, interval: 'intraday', mainIndicators: [], subIndicator: 'vol' },
    ])
    store.setLayout('1x2')
    store.setCellInstrument(1, null)

    const selection = createObservable<SelectionState>({ instrument: null })

    // When 挂载多股同列
    render(
      <MultiQuoteStage
        t={t}
        store={store}
        useSelection={sel => useObservableSelector(selection, sel)}
        onOpenSingleQuote={() => {}}
      />,
    )

    // Then 先试 interval=1m，随后自动退回 interval=5m
    await waitFor(() => {
      expect(klineCalls.some(u => u.includes('interval=1m'))).toBe(true)
      expect(klineCalls.some(u => u.includes('interval=5m'))).toBe(true)
    })
  })

  it('用户在左侧自选点击标的时更新当前聚焦格，但初始挂载不会覆盖第 0 格', async () => {
    // Given 第 0 格是 001201.SZ、第 1 格聚焦且为 AAPL，初始 selection 却是 BTCUSDT
    globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.startsWith('/dshtrading/api/markets')) return jsonResponse({ markets: [{ id: 'cn' }, { id: 'us' }, { id: 'crypto' }] })
      return jsonResponse({ ok: true, tickers: {}, klines: [] })
    }) as typeof fetch

    const store = createMultiQuoteStore([
      { id: 'slot-0', instrument: { market: 'cn', symbol: '001201.SZ', name: '东瑞股份' }, interval: 'intraday', mainIndicators: [], subIndicator: 'vol' },
      { id: 'slot-1', instrument: { market: 'us', symbol: 'AAPL', name: '苹果' }, interval: 'intraday', mainIndicators: [], subIndicator: 'vol' },
    ])
    store.setLayout('1x2')
    store.setFocusedIndex(1)

    const selection = createObservable<SelectionState>({ instrument: { market: 'crypto', symbol: 'BTCUSDT', name: 'Bitcoin' } })

    // When 挂载后再把 selection 切为 NVDA
    render(
      <MultiQuoteStage
        t={t}
        store={store}
        useSelection={sel => useObservableSelector(selection, sel)}
        onOpenSingleQuote={() => {}}
      />,
    )
    expect(store.getSnapshot().cells[0]?.instrument?.symbol).toBe('001201.SZ')
    expect(store.getSnapshot().cells[1]?.instrument?.symbol).toBe('AAPL')

    await act(async () => {
      selection.set({ instrument: { market: 'us', symbol: 'NVDA', name: '英伟达' } })
    })

    // Then 第 0 格保持不变，聚焦的第 1 格更新为 NVDA
    expect(store.getSnapshot().cells[0]?.instrument?.symbol).toBe('001201.SZ')
    expect(store.getSnapshot().cells[1]?.instrument?.symbol).toBe('NVDA')
  })

  it('用户可切换布局、打开换股搜索弹层、放大与 Esc 还原并点击详情跳入单股视图', async () => {
    // Given 2 格多股同列 + 跳转记录数组
    globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.startsWith('/dshtrading/api/markets')) return jsonResponse({ markets: [{ id: 'cn' }, { id: 'hk' }, { id: 'us' }] })
      return jsonResponse({ ok: true, tickers: {}, klines: [] })
    }) as typeof fetch

    const store = createMultiQuoteStore([
      { id: 'slot-0', instrument: { market: 'cn', symbol: '001201.SZ', name: '东瑞股份' }, interval: 'intraday', mainIndicators: [], subIndicator: 'vol' },
      { id: 'slot-1', instrument: { market: 'hk', symbol: '00700.HK', name: '腾讯控股' }, interval: 'intraday', mainIndicators: [], subIndicator: 'vol' },
    ])
    store.setLayout('1x2')

    const selection = createObservable<SelectionState>({ instrument: null })
    const opened: Instrument[] = []

    const { container } = render(
      <MultiQuoteStage
        t={t}
        store={store}
        useSelection={sel => useObservableSelector(selection, sel)}
        onOpenSingleQuote={inst => { opened.push(inst) }}
      />,
    )

    // When 切 2x2 布局、打开第 0 格换股弹层选 AAPL、放大第 0 格后按 Esc 还原、再点详情
    fireEvent.click(container.querySelector('[data-layout-picker-trigger]')!)
    fireEvent.click(container.querySelector('[data-layout-btn="2x2"]')!)
    expect(container.querySelectorAll('[data-dshtrading-mq-cell]').length).toBe(4)

    const cell0 = container.querySelector('[data-dshtrading-mq-cell="slot-0"]')!
    const switchBtn = cell0.querySelector('button[aria-label="multiQuote.cell.switchSymbol"]')!
    fireEvent.click(switchBtn)
    const searchInput = screen.getByPlaceholderText('multiQuote.picker.placeholder')
    fireEvent.change(searchInput, { target: { value: 'AAPL' } })
    fireEvent.keyDown(searchInput, { key: 'Enter' })
    expect(store.getSnapshot().cells[0]?.instrument?.symbol).toBe('AAPL')

    const maxBtn = cell0.querySelector('button[aria-label="multiQuote.cell.maximize"]')!
    fireEvent.click(maxBtn)
    expect(container.querySelectorAll('[data-dshtrading-mq-cell]').length).toBe(1)

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(container.querySelectorAll('[data-dshtrading-mq-cell]').length).toBe(4)

    const detailBtn = cell0.querySelector('button')!
    void detailBtn
    const detailButtons = screen.getAllByText('multiQuote.cell.detail')
    fireEvent.click(detailButtons[0]!)

    // Then 成功打开 AAPL 单股详情
    expect(opened.map(i => i.symbol)).toEqual(['AAPL'])
  })

  it('用户可在底部指标条切换副图与主图指标并一键同步全部格周期', async () => {
    // Given 2 格日 K 配置
    globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.startsWith('/dshtrading/api/markets')) return jsonResponse({ markets: [{ id: 'cn' }, { id: 'us' }] })
      return jsonResponse({ ok: true, tickers: {}, klines: [] })
    }) as typeof fetch

    const store = createMultiQuoteStore([
      { id: 'slot-0', instrument: { market: 'cn', symbol: '600519.SH', name: '贵州茅台' }, interval: '1d', mainIndicators: [], subIndicator: 'vol' },
      { id: 'slot-1', instrument: { market: 'us', symbol: 'AAPL', name: '苹果' }, interval: 'intraday', mainIndicators: [], subIndicator: 'vol' },
    ])
    store.setLayout('1x2')
    const selection = createObservable<SelectionState>({ instrument: null })

    render(
      <MultiQuoteStage
        t={t}
        store={store}
        useSelection={sel => useObservableSelector(selection, sel)}
        onOpenSingleQuote={() => {}}
      />,
    )

    // When 切换第 0 格主图 MA、副图 MACD，并通过顶部「统一周期」切为周 K
    fireEvent.click(screen.getAllByRole('button', { name: 'MA' })[0]!)
    fireEvent.click(screen.getAllByRole('button', { name: 'MACD' })[0]!)
    expect(store.getSnapshot().cells[0]?.mainIndicators).toEqual(['ma'])
    expect(store.getSnapshot().cells[0]?.subIndicator).toBe('macd')

    fireEvent.click(screen.getByRole('button', { name: 'multiQuote.syncInterval' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'interval.1w' }))

    // Then 两个已填格都切为 1w
    expect(store.getSnapshot().cells[0]?.interval).toBe('1w')
    expect(store.getSnapshot().cells[1]?.interval).toBe('1w')
  })

  it('用户可在自选翻页器切下一页、切换十字线联动、拖拽格头互换并手动刷新 global 格', async () => {
    // Given 8 只跨市场自选股、初始 3x2 载入前 6 只且第 0 格为 global 标的
    const requests: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === 'string' ? input : input.toString()
      requests.push(url)
      if (url.startsWith('/dshtrading/api/markets')) {
        return jsonResponse({ markets: [{ id: 'global' }, { id: 'cn' }, { id: 'us' }] })
      }
      return jsonResponse({ ok: true, tickers: {}, klines: [] })
    }) as typeof fetch

    const store = createMultiQuoteStore()
    const selection = createObservable<SelectionState>({
      instrument: { market: 'global', symbol: 'XAUUSD', name: '现货黄金' },
    })
    const watchlists = createObservable<Watchlists>({
      global: [{ market: 'global', symbol: 'XAUUSD', name: '现货黄金' }],
      cn: [
        { market: 'cn', symbol: '001201.SZ', name: '东瑞股份' },
        { market: 'cn', symbol: '002714.SZ', name: '牧原股份' },
        { market: 'cn', symbol: '600519.SH', name: '贵州茅台' },
        { market: 'cn', symbol: '000688.SH', name: '科创50' },
        { market: 'cn', symbol: '300750.SZ', name: '宁德时代' },
      ],
      us: [
        { market: 'us', symbol: 'AAPL', name: '苹果' },
        { market: 'us', symbol: 'NVDA', name: '英伟达' },
      ],
    })
    const groups = createObservable<WatchlistGroupsState>({ groups: [], activeGroupId: null, pinned: [] })

    const { container } = render(
      <MultiQuoteStage
        t={t}
        store={store}
        useSelection={sel => useObservableSelector(selection, sel)}
        useWatchlists={sel => useObservableSelector(watchlists, sel)}
        useWatchlistGroups={sel => useObservableSelector(groups, sel)}
        onOpenSingleQuote={() => {}}
      />,
    )

    await waitFor(() => {
      expect(container.querySelector('[data-mq-pager]')).not.toBeNull()
      expect(requests.some(r => r.includes('/dshtrading/api/tickers') && r.includes('market=global'))).toBe(true)
    })

    // When 1) 点击第 0 格（global）手动刷新按钮；2) 关闭再开启十字线联动；3) 拖拽格 0 与格 1 互换；4) 翻到自选下一页
    const refreshBtn = container.querySelector('[data-dshtrading-mq-cell="slot-0"] button[aria-label="multiQuote.cell.refresh"]')!
    const beforeGlobalTickers = requests.filter(r => r.includes('/dshtrading/api/tickers') && r.includes('market=global')).length
    fireEvent.click(refreshBtn)
    await waitFor(() => {
      const afterGlobalTickers = requests.filter(r => r.includes('/dshtrading/api/tickers') && r.includes('market=global')).length
      expect(afterGlobalTickers).toBe(beforeGlobalTickers + 1)
    })

    const syncBtn = container.querySelector('[data-sync-crosshair-btn]')!
    expect(syncBtn.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(syncBtn)
    expect(store.getSnapshot().syncCrosshair).toBe(false)
    fireEvent.click(syncBtn)
    expect(store.getSnapshot().syncCrosshair).toBe(true)

    const head0 = container.querySelector('[data-dshtrading-mq-cell="slot-0"] [data-draggable="true"]')!
    const cell1 = container.querySelector('[data-dshtrading-mq-cell="slot-1"]')!
    fireEvent.dragStart(head0)
    fireEvent.dragOver(cell1)
    fireEvent.drop(cell1)
    fireEvent.dragEnd(head0)
    expect(store.getSnapshot().cells[0]?.instrument?.symbol).toBe('001201.SZ')
    expect(store.getSnapshot().cells[1]?.instrument?.symbol).toBe('XAUUSD')

    const nextBtn = container.querySelector('[data-mq-pager] button[aria-label="multiQuote.pager.next"]')!
    fireEvent.click(nextBtn)

    // Then 下一页填满后 2 只自选（AAPL、NVDA）并清空余下可视格
    expect(store.getSnapshot().cells[0]?.instrument?.symbol).toBe('AAPL')
    expect(store.getSnapshot().cells[1]?.instrument?.symbol).toBe('NVDA')
    expect(store.getSnapshot().cells[2]?.instrument).toBeNull()
  })

  it('用户在分时 1m 遇到上游运行时取数失败时自动退回 5m，且 60 秒内换股直接复用 5m', async () => {
    // Given A 股分时 1m 返回 HTTP 200 业务错 TRADING_UNKNOWN: fetch failed，5m 正常返回
    const klineCalls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.startsWith('/dshtrading/api/markets')) {
        return jsonResponse({ markets: [{ id: 'cn' }] })
      }
      if (url.startsWith('/dshtrading/api/klines')) {
        klineCalls.push(url)
        if (url.includes('interval=1m')) {
          return jsonResponse({ ok: false, code: 'TRADING_UNKNOWN', message: 'fetch failed' }, 200)
        }
        return jsonResponse({ ok: true, klines: [] })
      }
      return jsonResponse({ ok: true, tickers: {} })
    }) as typeof fetch

    const store = createMultiQuoteStore([
      { id: 'slot-0', instrument: { market: 'cn', symbol: '002714.SZ', name: '牧原股份' }, interval: 'intraday', mainIndicators: [], subIndicator: 'vol' },
    ])
    store.setLayout('1x2')
    store.setCellInstrument(1, null)

    const selection = createObservable<SelectionState>({ instrument: null })

    const { container } = render(
      <MultiQuoteStage
        t={t}
        store={store}
        useSelection={sel => useObservableSelector(selection, sel)}
        onOpenSingleQuote={() => {}}
      />,
    )

    // When 首帧请求 1m 失败后退回 5m 并清掉错误，随后在 60s 内将同一格换股为 001201.SZ
    await waitFor(() => {
      expect(klineCalls.some(u => u.includes('002714.SZ') && u.includes('interval=1m'))).toBe(true)
      expect(klineCalls.some(u => u.includes('002714.SZ') && u.includes('interval=5m'))).toBe(true)
      const cell0Text = container.querySelector('[data-dshtrading-mq-cell="slot-0"]')?.textContent ?? ''
      expect(cell0Text).toContain('multiQuote.cell.noData')
      expect(cell0Text).not.toContain('quote.loadFailedColon')
    })

    await act(async () => {
      store.setCellInstrument(0, { market: 'cn', symbol: '001201.SZ', name: '东瑞股份' })
    })

    // Then 换股后的新标的直接在舞台 60s 缓存窗口内复用 5m，不再重复请求 1m
    await waitFor(() => {
      expect(klineCalls.some(u => u.includes('001201.SZ') && u.includes('interval=5m'))).toBe(true)
    })
    expect(klineCalls.some(u => u.includes('001201.SZ') && u.includes('interval=1m'))).toBe(false)
  })

  it('用户在分时 1m 遇到 TRADING_SYMBOL_NOT_FOUND 等终止性错误时不退回 5m 并直接展示报错', async () => {
    // Given A 股分时 1m 返回 TRADING_SYMBOL_NOT_FOUND（即便 5m 桩可响应也不应被调用）
    const klineCalls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.startsWith('/dshtrading/api/markets')) {
        return jsonResponse({ markets: [{ id: 'cn' }] })
      }
      if (url.startsWith('/dshtrading/api/klines')) {
        klineCalls.push(url)
        if (url.includes('interval=1m')) {
          return jsonResponse({ ok: false, code: 'TRADING_SYMBOL_NOT_FOUND', message: 'not found' }, 200)
        }
        return jsonResponse({ ok: true, klines: [] })
      }
      return jsonResponse({ ok: true, tickers: {} })
    }) as typeof fetch

    const store = createMultiQuoteStore([
      { id: 'slot-0', instrument: { market: 'cn', symbol: '999999.SZ', name: '无效代码' }, interval: 'intraday', mainIndicators: [], subIndicator: 'vol' },
    ])
    store.setLayout('1x2')
    store.setCellInstrument(1, null)

    const selection = createObservable<SelectionState>({ instrument: null })

    // When 挂载多股同列
    const { container } = render(
      <MultiQuoteStage
        t={t}
        store={store}
        useSelection={sel => useObservableSelector(selection, sel)}
        onOpenSingleQuote={() => {}}
      />,
    )

    // Then 单元格直接显示加载失败报错，且未尝试 5m
    await waitFor(() => {
      const cell0Text = container.querySelector('[data-dshtrading-mq-cell="slot-0"]')?.textContent ?? ''
      expect(cell0Text).toContain('quote.loadFailedColon')
    })
    expect(klineCalls.some(u => u.includes('interval=1m'))).toBe(true)
    expect(klineCalls.some(u => u.includes('interval=5m'))).toBe(false)
  })

function installMemoryStorage(initialEntries: Array<[string, string]> = []): () => void {
  const storageMap = new Map<string, string>(initialEntries)
  const originalDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      get length() { return storageMap.size },
      clear() { storageMap.clear() },
      getItem(k: string) { return storageMap.get(k) ?? null },
      key(i: number) { return Array.from(storageMap.keys())[i] ?? null },
      removeItem(k: string) { storageMap.delete(k) },
      setItem(k: string, v: string) { storageMap.set(k, String(v)) },
    } as Storage,
  })
  return () => {
    if (originalDesc !== undefined) {
      Object.defineProperty(globalThis, 'localStorage', originalDesc)
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage')
    }
  }
}

  it('用户重新挂载空 localStorage 舞台时从宿主恢复已保存布局与格序且恢复期间不回写，后续操作立即保存', async () => {
    // Given 空 localStorage，但宿主 GET /multi-quote 返回用户保存过的 2x2 布局、格序与联动开关
    const restoreStorage = installMemoryStorage()
    try {
      const putBodies: Array<Record<string, unknown>> = []
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url === '/dshtrading/api/multi-quote' && (!init?.method || init.method === 'GET')) {
          return jsonResponse({
            ok: true,
            state: {
              layout: '2x2',
              focusedIndex: 1,
              syncCrosshair: false,
              cells: [
                { id: 'slot-0', instrument: { market: 'hk', symbol: '00700.HK', name: '腾讯控股' }, interval: '1d', mainIndicators: ['ma'], subIndicator: 'macd' },
                { id: 'slot-1', instrument: { market: 'cn', symbol: '002714.SZ', name: '牧原股份' }, interval: 'intraday', mainIndicators: [], subIndicator: 'vol' },
              ],
            },
          })
        }
        if (url === '/dshtrading/api/multi-quote' && init?.method === 'PUT') {
          putBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
          return jsonResponse({ ok: true })
        }
        if (url.startsWith('/dshtrading/api/markets')) {
          return jsonResponse({ markets: [{ id: 'cn' }, { id: 'hk' }, { id: 'us' }] })
        }
        return jsonResponse({ ok: true, tickers: {}, klines: [] })
      }) as typeof fetch

      const store = createMultiQuoteStore()
      const selection = createObservable<SelectionState>({ instrument: null })
      const watchlists = createObservable<Watchlists>({
        cn: [{ market: 'cn', symbol: '600519.SH', name: '贵州茅台' }],
      })
      const groups = createObservable<WatchlistGroupsState>({ groups: [], activeGroupId: null, pinned: [] })

      // When 挂载舞台等待宿主水合完成，再点击切换为 3x3 布局
      const { container } = render(
        <MultiQuoteStage
          t={t}
          store={store}
          useSelection={sel => useObservableSelector(selection, sel)}
          useWatchlists={sel => useObservableSelector(watchlists, sel)}
          useWatchlistGroups={sel => useObservableSelector(groups, sel)}
          onOpenSingleQuote={() => {}}
        />,
      )

      await waitFor(() => {
        expect(store.getSnapshot().layout).toBe('2x2')
        expect(store.getSnapshot().cells[0]?.instrument?.symbol).toBe('00700.HK')
        expect(store.getSnapshot().syncCrosshair).toBe(false)
      })
      expect(putBodies).toHaveLength(0)

      fireEvent.click(container.querySelector('[data-layout-picker-trigger]')!)
      fireEvent.click(container.querySelector('[data-layout-btn="3x3"]')!)

      // Then 恢复期间未触发 PUT 回写也未被自选种子覆盖，用户改 3x3 后立即向宿主 PUT 新布局
      await waitFor(() => {
        expect(putBodies).toHaveLength(1)
      })
      expect(putBodies[0]?.layout).toBe('3x3')
      expect(putBodies[0]?.syncCrosshair).toBe(false)
      const cells = putBodies[0]?.cells as Array<{ instrument?: { symbol?: string } | null }>
      expect(cells[0]?.instrument?.symbol).toBe('00700.HK')
    } finally {
      restoreStorage()
    }
  })

  it('用户在宿主尚无 multi-quote 存档但本地已有初始化配置时自动执行一次性迁移上传', async () => {
    // Given 本地 localStorage 存有已初始化的多股布局，宿主 GET /multi-quote 返回 null
    const restoreStorage = installMemoryStorage([
      ['dshtrading.multiquote.v1', JSON.stringify({
        initialized: true,
        layout: '1x2',
        focusedIndex: 0,
        maximizedCellId: null,
        syncCrosshair: true,
        cells: [
          { id: 'slot-0', instrument: { market: 'cn', symbol: '001201.SZ', name: '东瑞股份' }, interval: 'intraday', mainIndicators: [], subIndicator: 'vol' },
          { id: 'slot-1', instrument: { market: 'cn', symbol: '002714.SZ', name: '牧原股份' }, interval: '1d', mainIndicators: ['ma'], subIndicator: 'vol' },
        ],
      })],
    ])
    try {
      const putBodies: Array<Record<string, unknown>> = []
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url === '/dshtrading/api/multi-quote' && (!init?.method || init.method === 'GET')) {
          return jsonResponse({ ok: true, state: null })
        }
        if (url === '/dshtrading/api/multi-quote' && init?.method === 'PUT') {
          putBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
          return jsonResponse({ ok: true })
        }
        if (url.startsWith('/dshtrading/api/markets')) {
          return jsonResponse({ markets: [{ id: 'cn' }] })
        }
        return jsonResponse({ ok: true, tickers: {}, klines: [] })
      }) as typeof fetch

      const store = createMultiQuoteStore()
      const selection = createObservable<SelectionState>({ instrument: null })

      // When 挂载多股同列舞台
      render(
        <MultiQuoteStage
          t={t}
          store={store}
          useSelection={sel => useObservableSelector(selection, sel)}
          onOpenSingleQuote={() => {}}
        />,
      )

      // Then 自动将既有 1x2 配置一次性 PUT 迁移到宿主
      await waitFor(() => {
        expect(putBodies).toHaveLength(1)
      })
      expect(putBodies[0]?.layout).toBe('1x2')
      const cells = putBodies[0]?.cells as Array<{ instrument?: { symbol?: string } | null }>
      expect(cells[1]?.instrument?.symbol).toBe('002714.SZ')
    } finally {
      restoreStorage()
    }
  })

  it('用户通过矩阵选择器悬停预览行列块且仅在点击后提交布局，Esc 关闭不改动', async () => {
    // Given 初始 3x2 布局与隔离的本地存储
    const restoreStorage = installMemoryStorage()
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url === '/dshtrading/api/multi-quote' && (!init?.method || init.method === 'GET')) {
          return jsonResponse({ ok: true, state: null })
        }
        if (url.startsWith('/dshtrading/api/markets')) return jsonResponse({ markets: [{ id: 'cn' }] })
        return jsonResponse({ ok: true, tickers: {}, klines: [] })
      }) as typeof fetch

      const store = createMultiQuoteStore()
      store.setLayout('3x2')
      const selection = createObservable<SelectionState>({ instrument: null })
      const tMatrix = (key: MarketLocaleKey, params?: Record<string, unknown>): string =>
        params === undefined ? key : `${key}:${String(params.rows ?? '')}x${String(params.cols ?? '')}`

      const { container } = render(
        <MultiQuoteStage
          t={tMatrix}
          store={store}
          useSelection={sel => useObservableSelector(selection, sel)}
          onOpenSingleQuote={() => {}}
        />,
      )

      // When 打开选择器并悬停第 3 行第 4 列格子，再移出矩阵后重新悬停点击，最后重开按 Esc
      expect(container.querySelector('[data-layout-popover]')).toBeNull()
      fireEvent.click(container.querySelector('[data-layout-picker-trigger]')!)
      const readout = (): string => container.querySelector('[data-layout-readout]')?.textContent ?? ''
      const cellAt = (cols: number, rows: number): HTMLElement =>
        container.querySelector(`[data-matrix-cols="${cols}"][data-matrix-rows="${rows}"]`) as HTMLElement
      const activeCount = (): number => container.querySelectorAll('[data-layout-btn][data-active="true"]').length

      expect(container.querySelectorAll('[data-layout-btn]')).toHaveLength(36)
      expect(readout()).toBe('multiQuote.layout.display:2x3')
      expect(activeCount()).toBe(6)
      expect(container.querySelector('[data-layout-popover]')?.contains(document.activeElement)).toBe(true)
      expect(container.querySelectorAll('[data-layout-btn][tabindex="0"]')).toHaveLength(1)

      fireEvent.mouseOver(cellAt(4, 3), { relatedTarget: document.body })
      expect(readout()).toBe('multiQuote.layout.display:3x4')
      expect(activeCount()).toBe(12)
      expect(store.getSnapshot().layout).toBe('3x2')
      expect(container.querySelectorAll('[data-dshtrading-mq-cell]')).toHaveLength(6)

      fireEvent.mouseOut(cellAt(4, 3), { relatedTarget: document.body })
      expect(readout()).toBe('multiQuote.layout.display:2x3')
      expect(activeCount()).toBe(6)

      act(() => { cellAt(5, 4).focus() })
      expect(readout()).toBe('multiQuote.layout.display:4x5')
      act(() => { (container.querySelector('[data-layout-picker-trigger]') as HTMLButtonElement).focus() })
      expect(readout()).toBe('multiQuote.layout.display:2x3')

      act(() => { cellAt(1, 1).focus() })
      fireEvent.keyDown(cellAt(1, 1), { key: 'ArrowRight' })
      expect(document.activeElement).toBe(cellAt(2, 1))

      fireEvent.mouseOver(cellAt(4, 3), { relatedTarget: document.body })
      fireEvent.click(cellAt(4, 3))
      expect(store.getSnapshot().layout).toBe('4x3')
      expect(container.querySelector('[data-layout-popover]')).toBeNull()
      expect(container.querySelectorAll('[data-dshtrading-mq-cell]')).toHaveLength(12)

      fireEvent.click(container.querySelector('[data-layout-picker-trigger]')!)
      expect(container.querySelector('[data-layout-popover]')).not.toBeNull()
      fireEvent.keyDown(window, { key: 'Escape' })

      // Then 4x3 点击生效并关闭弹层，Esc 仅关闭弹层且布局不变
      expect(container.querySelector('[data-layout-popover]')).toBeNull()
      expect(store.getSnapshot().layout).toBe('4x3')
      expect(document.activeElement).toBe(container.querySelector('[data-layout-picker-trigger]'))
    } finally {
      restoreStorage()
    }
  })

  it('用户在单格放大态打开矩阵弹层按 Esc 仅关闭弹层并保持最大化，关闭弹层后再按 Esc 才退出最大化', () => {
    // Given 2x2 布局且第 0 格已处于放大态
    const restoreStorage = installMemoryStorage()
    try {
      globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url === '/dshtrading/api/multi-quote') return jsonResponse({ ok: true, state: null })
        if (url.startsWith('/dshtrading/api/markets')) return jsonResponse({ markets: [{ id: 'cn' }] })
        return jsonResponse({ ok: true, tickers: {}, klines: [] })
      }) as typeof fetch
      const store = createMultiQuoteStore()
      store.setLayout('2x2')
      store.toggleMaximized('slot-0')
      const selection = createObservable<SelectionState>({ instrument: null })
      const { container } = render(
        <MultiQuoteStage
          t={t}
          store={store}
          useSelection={sel => useObservableSelector(selection, sel)}
          onOpenSingleQuote={() => {}}
        />,
      )

      // When 在放大态打开矩阵弹层，分别对矩阵内元素与 window 派发 Esc，最后再按一次 Esc
      expect(container.querySelectorAll('[data-dshtrading-mq-cell]')).toHaveLength(1)
      fireEvent.click(container.querySelector('[data-layout-picker-trigger]')!)
      const matrixBtn = container.querySelector('[data-matrix-cols="4"][data-matrix-rows="3"]') as HTMLElement
      fireEvent.keyDown(matrixBtn, { key: 'Escape' })
      const afterMatrixEsc = {
        popoverOpen: container.querySelector('[data-layout-popover]') !== null,
        maximized: store.getSnapshot().maximizedCellId,
        cellCount: container.querySelectorAll('[data-dshtrading-mq-cell]').length,
      }

      fireEvent.click(container.querySelector('[data-layout-picker-trigger]')!)
      fireEvent.keyDown(window, { key: 'Escape' })
      const afterWindowEsc = {
        popoverOpen: container.querySelector('[data-layout-popover]') !== null,
        maximized: store.getSnapshot().maximizedCellId,
      }

      fireEvent.keyDown(window, { key: 'Escape' })

      // Then 弹层内 Esc 与弹层打开时 window Esc 都只关弹层保留最大化，最后独立 Esc 退出最大化
      expect(afterMatrixEsc).toEqual({ popoverOpen: false, maximized: 'slot-0', cellCount: 1 })
      expect(afterWindowEsc).toEqual({ popoverOpen: false, maximized: 'slot-0' })
      expect(store.getSnapshot().maximizedCellId).toBeNull()
      expect(container.querySelectorAll('[data-dshtrading-mq-cell]')).toHaveLength(4)
    } finally {
      restoreStorage()
    }
  })

  it('用户选择 6x6 矩阵后渲染 36 格并向宿主 PUT 36 槽布局', async () => {
    // Given 隔离本地存储与记录 PUT 请求体的宿主接口
    const restoreStorage = installMemoryStorage()
    try {
      const putBodies: Array<Record<string, unknown>> = []
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url === '/dshtrading/api/multi-quote' && init?.method === 'PUT') {
          putBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
          return jsonResponse({ ok: true })
        }
        if (url === '/dshtrading/api/multi-quote') return jsonResponse({ ok: true, state: null })
        if (url.startsWith('/dshtrading/api/markets')) return jsonResponse({ markets: [{ id: 'cn' }] })
        return jsonResponse({ ok: true, tickers: {}, klines: [] })
      }) as typeof fetch

      const store = createMultiQuoteStore()
      store.setLayout('3x2')
      const selection = createObservable<SelectionState>({ instrument: null })

      // When 挂载舞台并从矩阵选择器点选右下角 6x6
      const { container } = render(
        <MultiQuoteStage
          t={t}
          store={store}
          useSelection={sel => useObservableSelector(selection, sel)}
          onOpenSingleQuote={() => {}}
        />,
      )
      fireEvent.click(container.querySelector('[data-layout-picker-trigger]')!)
      fireEvent.click(container.querySelector('[data-layout-btn="6x6"]')!)

      // Then 网格渲染 36 格且 CSS 变量为 6 列 6 行，宿主最终收到 layout=6x6 与 36 槽
      expect(store.getSnapshot().layout).toBe('6x6')
      expect(container.querySelectorAll('[data-dshtrading-mq-cell]')).toHaveLength(36)
      expect(container.querySelector('[data-dshtrading-mq-cell="slot-35"]')).not.toBeNull()
      const grid = container.querySelector('[data-layout="6x6"]') as HTMLElement
      expect(grid.getAttribute('data-dense')).toBe('true')
      expect(grid.getAttribute('style')).toContain('--mq-cols: 6')
      expect(grid.getAttribute('style')).toContain('--mq-rows: 6')
      await waitFor(() => {
        expect(putBodies.some(b => b.layout === '6x6')).toBe(true)
      })
      const last6x6 = [...putBodies].reverse().find(b => b.layout === '6x6')
      expect((last6x6?.cells as unknown[]).length).toBe(36)
    } finally {
      restoreStorage()
    }
  })
})
