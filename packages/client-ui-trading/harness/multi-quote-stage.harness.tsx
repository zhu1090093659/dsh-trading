/**
 * 多股同列组件级 UI 验收 harness（scripts/ui-component-check.mjs 装载）。
 *
 * 复现参考截图跨市场 3×2 实时分时网格，并覆盖：
 * 1. 亮色 3×2 分时图（蓝色分时线 + 琥珀均价线 + 昨收虚线 + 0.00% 居中双轴 + 未来时段留白 + 成交量副图）；
 * 2. 格 1 切日 K + MA + MACD，验证其余 5 格零漂移；
 * 3. 格 0 打开换股搜索弹层；
 * 4. 切 2×2 网格；
 * 5. 单格放大与还原网格；
 * 6. 深色模式 3×2 主题热切换与对比度。
 */
import { useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { presetDefinitions } from '@dshtrading/indicators'
import { MultiQuoteStage } from '../src/client/MultiQuoteStage.tsx'
import { createMultiQuoteStore } from '../src/client/multi-quote-store.ts'
import { indicators } from '../src/client/indicator-registry.ts'
import { createObservable, type SelectionState, type WatchlistGroupsState, type Watchlists } from '../src/client/store.ts'
import { zh } from '../src/client/locales.ts'
import type { MarketLocaleKey } from '../src/client/contract.ts'
import type { Instrument, Kline, MarketId, Ticker } from '../src/client/types.ts'
import '../../dsh-i18n/src/ui/tokens.css'

const t = (key: MarketLocaleKey, params?: Record<string, unknown>): string => {
  const template = zh[key] as string
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m))
}

for (const def of presetDefinitions()) {
  if (indicators.get(def.id) === undefined) indicators.register(def)
}

interface MockSpec {
  instrument: Instrument
  prevClose: number
  lastPrice: number
  startHourUtc: number
  startMinute: number
  barsCount: number
  amp: number
  drift: number
  volBase: number
}

const SPECS: readonly MockSpec[] = [
  {
    instrument: { market: 'cn', symbol: '001201.SZ', name: '东瑞股份' },
    prevClose: 17.56,
    lastPrice: 17.58,
    startHourUtc: 1, // 09:30 CST
    startMinute: 30,
    barsCount: 95,
    amp: 0.04,
    drift: 0.02,
    volBase: 1600,
  },
  {
    instrument: { market: 'cn', symbol: '002714.SZ', name: '牧原股份' },
    prevClose: 42.70,
    lastPrice: 42.49,
    startHourUtc: 1,
    startMinute: 30,
    barsCount: 95,
    amp: 0.14,
    drift: -0.21,
    volBase: 2800,
  },
  {
    instrument: { market: 'hk', symbol: '02714.HK', name: '牧原股份' },
    prevClose: 38.40,
    lastPrice: 38.42,
    startHourUtc: 1,
    startMinute: 30,
    barsCount: 95,
    amp: 0.12,
    drift: 0.02,
    volBase: 2100,
  },
  {
    instrument: { market: 'hk', symbol: '00700.HK', name: '腾讯控股' },
    prevClose: 350.00,
    lastPrice: 347.20,
    startHourUtc: 1,
    startMinute: 30,
    barsCount: 95,
    amp: 1.4,
    drift: -2.8,
    volBase: 9500,
  },
  {
    instrument: { market: 'cn', symbol: '000688.SH', name: '科创50' },
    prevClose: 1371.68,
    lastPrice: 1385.94,
    startHourUtc: 1,
    startMinute: 30,
    barsCount: 95,
    amp: 6.2,
    drift: 14.26,
    volBase: 14000,
  },
  {
    instrument: { market: 'futures', symbol: 'LH2709', name: '生猪2709' },
    prevClose: 12715,
    lastPrice: 12675,
    startHourUtc: 1, // 09:00 CST
    startMinute: 0,
    barsCount: 48,
    amp: 28,
    drift: -40,
    volBase: 110,
  },
  {
    instrument: { market: 'us', symbol: 'AAPL', name: '苹果' },
    prevClose: 229.5,
    lastPrice: 232.1,
    startHourUtc: 14, // 09:30 NY
    startMinute: 30,
    barsCount: 80,
    amp: 0.7,
    drift: 2.6,
    volBase: 18000,
  },
  {
    instrument: { market: 'crypto', symbol: 'BTC/USDT', name: 'Bitcoin' },
    prevClose: 95400,
    lastPrice: 96280,
    startHourUtc: 1,
    startMinute: 0,
    barsCount: 90,
    amp: 260,
    drift: 880,
    volBase: 420,
  },
]

function buildIntradayKlines(spec: MockSpec, seedIdx: number): Kline[] {
  const baseMs = Date.UTC(2026, 11, 2, spec.startHourUtc, spec.startMinute, 0)
  const out: Kline[] = []
  let price = spec.prevClose
  for (let i = 0; i < spec.barsCount; i++) {
    const progress = i / Math.max(1, spec.barsCount - 1)
    const wave = Math.sin((i + seedIdx * 4) / 6.5) * spec.amp + Math.cos(i / 2.7) * (spec.amp * 0.35)
    const target = spec.prevClose + spec.drift * progress + wave
    const close = i === spec.barsCount - 1 ? spec.lastPrice : target
    const open = price
    const high = Math.max(open, close) + spec.amp * 0.15
    const low = Math.min(open, close) - spec.amp * 0.15
    const openTime = baseMs + i * 60_000
    out.push({
      openTime,
      closeTime: openTime + 59_999,
      open,
      high,
      low,
      close,
      volume: Math.round(spec.volBase * (0.4 + Math.abs(Math.sin(i * 0.8 + seedIdx)) * 1.4)),
    })
    price = close
  }
  return out
}

function buildDailyKlines(spec: MockSpec, seedIdx: number): Kline[] {
  const startMs = Date.UTC(2026, 8, 1)
  const dayMs = 86_400_000
  const out: Kline[] = []
  let prev = spec.prevClose * 0.92
  for (let i = 0; i < 65; i++) {
    const progress = i / 64
    const close = i === 64
      ? spec.lastPrice
      : spec.prevClose * (0.92 + 0.08 * progress) + Math.sin((i + seedIdx) / 4.2) * spec.amp * 6
    const open = prev
    const high = Math.max(open, close) + spec.amp * 1.8
    const low = Math.max(0.01, Math.min(open, close) - spec.amp * 1.8)
    const openTime = startMs + i * dayMs
    out.push({
      openTime,
      closeTime: openTime + dayMs - 1,
      open,
      high,
      low,
      close,
      volume: Math.round(spec.volBase * 32 * (0.5 + Math.abs(Math.cos(i * 0.6 + seedIdx)))),
    })
    prev = close
  }
  return out
}

const SPEC_MAP = new Map<string, { spec: MockSpec; idx: number }>()
SPECS.forEach((spec, idx) => {
  SPEC_MAP.set(`${spec.instrument.market}:${spec.instrument.symbol}`, { spec, idx })
})

const nowTs = Date.UTC(2026, 11, 2, 3, 5, 0)

function makeTicker(spec: MockSpec): Ticker {
  return {
    symbol: spec.instrument.symbol,
    price: spec.lastPrice,
    prevClose: spec.prevClose,
    changePercent: Number(((spec.lastPrice - spec.prevClose) / spec.prevClose * 100).toFixed(2)),
    volume: spec.volBase * 85,
    timestamp: nowTs,
  }
}

window.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
  const url = typeof input === 'string' ? input : input.toString()
  if (url.startsWith('/dshtrading/api/markets')) {
    return new Response(JSON.stringify({
      markets: [
        { id: 'cn', klineCapabilities: [{ interval: '1m', maxBars: 2500 }, { interval: '1d', maxBars: 750 }] },
        { id: 'hk', klineCapabilities: [{ interval: '1m', maxBars: 2500 }, { interval: '1d', maxBars: 750 }] },
        { id: 'us', klineCapabilities: [{ interval: '1m', maxBars: 2500 }, { interval: '1d', maxBars: 750 }] },
        { id: 'futures', klineCapabilities: [{ interval: '1d', maxBars: 500 }] },
        { id: 'crypto', klineCapabilities: [{ interval: '1d', maxBars: 300 }] },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (url.startsWith('/dshtrading/api/tickers')) {
    const parsed = new URL(url, 'http://localhost')
    const market = parsed.searchParams.get('market') ?? ''
    const symbols = (parsed.searchParams.get('symbols') ?? '').split(',').filter(Boolean)
    const tickers: Record<string, { ok: true; ticker: Ticker }> = {}
    for (const sym of symbols) {
      const hit = SPEC_MAP.get(`${market}:${sym}`)
      if (hit !== undefined) {
        tickers[sym] = { ok: true, ticker: makeTicker(hit.spec) }
      }
    }
    return new Response(JSON.stringify({ ok: true, tickers }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (url.startsWith('/dshtrading/api/klines')) {
    const parsed = new URL(url, 'http://localhost')
    const market = parsed.searchParams.get('market') ?? ''
    const symbol = parsed.searchParams.get('symbol') ?? ''
    const interval = parsed.searchParams.get('interval') ?? '1d'
    const hit = SPEC_MAP.get(`${market}:${symbol}`)
    const klines = hit === undefined
      ? []
      : interval === '1m' || interval === '5m'
        ? buildIntradayKlines(hit.spec, hit.idx)
        : buildDailyKlines(hit.spec, hit.idx)
    return new Response(JSON.stringify({ ok: true, klines }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (url.startsWith('/dshtrading/api/symbols')) {
    return new Response(JSON.stringify({ symbols: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
}) as typeof fetch

localStorage.removeItem('dshtrading.multiquote.v1')
const initialCells = Array.from({ length: 9 }, (_, i) => ({
  id: `slot-${i}`,
  instrument: SPECS[i]?.instrument ?? null,
  interval: 'intraday',
  mainIndicators: [] as string[],
  subIndicator: 'vol' as string | null,
}))
const store = createMultiQuoteStore(initialCells)
const selection = createObservable<SelectionState>({ instrument: SPECS[0]!.instrument })
const watchlists = createObservable<Watchlists>({
  cn: [SPECS[0]!.instrument, SPECS[1]!.instrument, SPECS[4]!.instrument],
  hk: [SPECS[2]!.instrument, SPECS[3]!.instrument],
  futures: [SPECS[5]!.instrument],
  us: [SPECS[6]!.instrument],
  crypto: [SPECS[7]!.instrument],
})
const groups = createObservable<WatchlistGroupsState>({
  groups: [{ id: 'g1', name: '养殖与权重', createdAt: 1 }],
  activeGroupId: null,
  pinned: ['cn:001201.SZ', 'hk:00700.HK'],
})

function useSel<TSelected>(selector: (s: SelectionState) => TSelected): TSelected {
  const snap = useSyncExternalStore(selection.subscribe, selection.getSnapshot)
  return selector(snap)
}
function useWl<TSelected>(selector: (s: Watchlists) => TSelected): TSelected {
  const snap = useSyncExternalStore(watchlists.subscribe, watchlists.getSnapshot)
  return selector(snap)
}
function useWg<TSelected>(selector: (s: WatchlistGroupsState) => TSelected): TSelected {
  const snap = useSyncExternalStore(groups.subscribe, groups.getSnapshot)
  return selector(snap)
}

function HarnessApp() {
  return (
    <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column' }}>
      <MultiQuoteStage
        t={t}
        store={store}
        useSelection={useSel}
        useWatchlists={useWl}
        useWatchlistGroups={useWg}
        onOpenSingleQuote={() => {}}
      />
    </div>
  )
}

const rootEl = document.getElementById('root') as HTMLElement
createRoot(rootEl).render(<HarnessApp />)

function cellRects(): Array<{ id: string; x: number; y: number; w: number; h: number }> {
  return [...document.querySelectorAll('[data-dshtrading-mq-cell]')].map((el) => {
    const r = el.getBoundingClientRect()
    return { id: el.getAttribute('data-dshtrading-mq-cell') ?? '', x: r.left, y: r.top, w: r.width, h: r.height }
  })
}

declare global {
  interface Window {
    __mqH: Record<string, unknown>
    __uiHarness: {
      ready: Promise<boolean>
      steps: Array<{ name: string; run?: string; expect?: string; shot?: boolean }>
    }
  }
}

window.__mqH = {
  cellRects,
  baselineRects: [] as Array<{ id: string; x: number; y: number; w: number; h: number }>,
}

window.__uiHarness = {
  ready: (async () => {
    await new Promise(resolve => setTimeout(resolve, 650))
    return true
  })(),
  steps: [
    {
      name: 'light-3x2-intraday',
      run: '(() => { window.__mqH.baselineRects = window.__mqH.cellRects(); })()',
      expect: `(() => {
        const rects = window.__mqH.cellRects();
        if (rects.length !== 6) return { ok: false, detail: 'expected 6 cells, got ' + rects.length };
        const row0Y = rects.slice(0, 3).every(r => Math.abs(r.y - rects[0].y) <= 1);
        const row1Y = rects.slice(3, 6).every(r => Math.abs(r.y - rects[3].y) <= 1);
        const col0X = Math.abs(rects[0].x - rects[3].x) <= 1;
        const col1X = Math.abs(rects[1].x - rects[4].x) <= 1;
        const col2X = Math.abs(rects[2].x - rects[5].x) <= 1;
        const noHorzOverflow = document.documentElement.scrollWidth <= document.documentElement.clientWidth;
        const canvases = [...document.querySelectorAll('[data-dshtrading-mq-cell] canvas')].filter(c => c.getBoundingClientRect().width > 50 && c.getBoundingClientRect().height > 20);
        const colorTicks = document.querySelectorAll('[data-dshtrading-mq-color-tick]').length;
        const breaks = document.querySelectorAll('[data-dshtrading-mq-break]').length;
        const readouts = document.querySelectorAll('[data-dshtrading-mq-readout]').length;
        const pagerText = document.querySelector('[data-mq-pager]')?.textContent || '';
        const syncPressed = document.querySelector('[data-sync-crosshair-btn]')?.getAttribute('aria-pressed') === 'true';
        return {
          ok: row0Y && row1Y && col0X && col1X && col2X && noHorzOverflow && canvases.length >= 6 && colorTicks >= 6 && breaks >= 6 && readouts === 6 && pagerText.includes('1-6 / 8') && syncPressed,
          detail: 'cells=' + rects.length + ' aligned=' + (row0Y && row1Y && col0X && col1X && col2X) + ' noOverflow=' + noHorzOverflow + ' colorTicks=' + colorTicks + ' breaks=' + breaks + ' readouts=' + readouts + ' pager=' + pagerText + ' sync=' + syncPressed,
        };
      })()`,
    },
    {
      name: 'kline-and-macd',
      run: `(async () => {
        const cell1 = document.querySelector('[data-dshtrading-mq-cell="slot-1"]');
        const dailyBtn = [...cell1.querySelectorAll('[role="tab"]')].find(b => b.textContent === '日K');
        dailyBtn?.click();
        await new Promise(r => setTimeout(r, 250));
        const maBtn = [...cell1.querySelectorAll('button')].find(b => b.textContent === 'MA');
        maBtn?.click();
        const macdBtn = [...cell1.querySelectorAll('button')].find(b => b.textContent === 'MACD');
        macdBtn?.click();
        await new Promise(r => setTimeout(r, 350));
      })()`,
      expect: `(() => {
        const before = window.__mqH.baselineRects;
        const after = window.__mqH.cellRects();
        const unchanged = [0, 2, 3, 4, 5].every(i =>
          Math.abs(before[i].x - after[i].x) <= 1
          && Math.abs(before[i].y - after[i].y) <= 1
          && Math.abs(before[i].w - after[i].w) <= 1
          && Math.abs(before[i].h - after[i].h) <= 1,
        );
        const cell1 = document.querySelector('[data-dshtrading-mq-cell="slot-1"]');
        const canvases = cell1.querySelectorAll('canvas').length;
        const hasMacdText = (cell1.textContent || '').includes('MACD');
        return {
          ok: unchanged && canvases >= 2 && hasMacdText,
          detail: 'other5Stable=' + unchanged + ' cell1Canvases=' + canvases + ' macd=' + hasMacdText,
        };
      })()`,
    },
    {
      name: 'symbol-picker',
      run: `(async () => {
        const cell0 = document.querySelector('[data-dshtrading-mq-cell="slot-0"]');
        cell0.querySelector('button[aria-label="更换标的"]')?.click();
        await new Promise(r => setTimeout(r, 150));
        const input = document.querySelector('[data-dshtrading-mq-picker] input');
        if (input) {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
          setter?.call(input, '腾讯');
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        await new Promise(r => setTimeout(r, 150));
      })()`,
      expect: `(() => {
        const picker = document.querySelector('[data-dshtrading-mq-picker]');
        if (!picker) return { ok: false, detail: 'picker not found' };
        const r = picker.getBoundingClientRect();
        const inViewport = r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight;
        const hasOption = (picker.textContent || '').includes('00700.HK');
        return { ok: inViewport && hasOption, detail: 'inViewport=' + inViewport + ' has00700=' + hasOption };
      })()`,
    },
    {
      name: 'layout-2x2',
      run: `(async () => {
        document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        await new Promise(r => setTimeout(r, 100));
        document.querySelector('[data-layout-btn="2x2"]')?.click();
        await new Promise(r => setTimeout(r, 200));
        document.querySelector('[data-mq-pager] button[aria-label="下一页"]')?.click();
        await new Promise(r => setTimeout(r, 350));
      })()`,
      expect: `(() => {
        const rects = window.__mqH.cellRects();
        const aligned = rects.length === 4
          && Math.abs(rects[0].y - rects[1].y) <= 1
          && Math.abs(rects[2].y - rects[3].y) <= 1
          && Math.abs(rects[0].x - rects[2].x) <= 1
          && Math.abs(rects[1].x - rects[3].x) <= 1;
        const pagerText = document.querySelector('[data-mq-pager]')?.textContent || '';
        const text = document.body.textContent || '';
        const hasPage2 = pagerText.includes('5-8 / 8') && text.includes('AAPL') && text.includes('BTC/USDT');
        return { ok: aligned && hasPage2, detail: 'cells=' + rects.length + ' aligned2x2=' + aligned + ' pager=' + pagerText };
      })()`,
    },
    {
      name: 'maximized-cell',
      run: `(async () => {
        document.querySelector('[data-mq-pager] button[aria-label="上一页"]')?.click();
        await new Promise(r => setTimeout(r, 250));
        const cell0 = document.querySelector('[data-dshtrading-mq-cell="slot-0"]');
        cell0.querySelector('button[aria-label="放大窗口"]')?.click();
        await new Promise(r => setTimeout(r, 250));
      })()`,
      expect: `(() => {
        const rects = window.__mqH.cellRects();
        const restoreBtn = [...document.querySelectorAll('button')].some(b => (b.textContent || '').includes('还原网格'));
        const wideEnough = rects.length === 1 && rects[0].w > window.innerWidth * 0.9;
        return { ok: rects.length === 1 && restoreBtn && wideEnough, detail: 'cells=' + rects.length + ' restoreBtn=' + restoreBtn + ' width=' + Math.round(rects[0]?.w ?? 0) };
      })()`,
    },
    {
      name: 'dark-3x2-intraday',
      run: `(async () => {
        const restoreBtn = [...document.querySelectorAll('button')].find(b => (b.textContent || '').includes('还原网格'));
        restoreBtn?.click();
        await new Promise(r => setTimeout(r, 150));
        document.querySelector('[data-layout-btn="3x2"]')?.click();
        document.body.setAttribute('data-ds-dark-theme', '');
        await new Promise(r => setTimeout(r, 400));
      })()`,
      expect: `(() => {
        const rects = window.__mqH.cellRects();
        const stage = document.querySelector('[data-dshtrading-multi-quote]');
        const bg = stage ? getComputedStyle(stage).backgroundColor : '';
        const isDark = bg === 'rgb(19, 23, 34)';
        return { ok: rects.length === 6 && isDark, detail: 'cells=' + rects.length + ' bg=' + bg };
      })()`,
    },
  ],
}
