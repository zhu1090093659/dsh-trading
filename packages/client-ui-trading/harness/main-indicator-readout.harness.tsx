/**
 * 主图指标分层读数区（MainIndicatorReadout）真实 Chrome 组件 harness：
 * 验证 EMA + KDAS + BOLL 三个主图指标独占一行、CSS Grid/Subgrid 两列对齐、
 * 无重复指标名前缀、跨 KDAS 锚点悬停 0px 高度抖动、窄屏折行悬挂缩进、
 * 深色主题配色与行尾「?」说明浮层。
 */
import { createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../../dsh-i18n/src/ui/tokens.css'
import { presetDefinitions } from '@dshtrading/indicators'
import type { IndicatorOutput, Kline } from '@dshtrading/indicators'
import { TvChart, toBar } from '../src/client/TvChart.tsx'
import { MainIndicatorReadout } from '../src/client/MainIndicatorReadout.tsx'
import { buildIndicatorHelpContent, type IndicatorHelpContent } from '../src/client/IndicatorHelpButton.tsx'
import type { IndicatorReadoutGroup } from '../src/client/indicator-readout.ts'
import { zh } from '../src/client/locales.ts'

const DAY = 86_400_000
const bars: Kline[] = Array.from({ length: 90 }, (_, i) => {
  const openTime = Date.UTC(2026, 5, 1) + i * DAY
  const base = 17 + Math.sin(i / 7) * 2.2 + i * 0.035
  return {
    openTime,
    closeTime: openTime + DAY - 1,
    open: base,
    high: base + 0.55,
    low: base - 0.45,
    close: base + 0.18,
    volume: 12000 + i * 120,
  }
})
const tvBars = bars.map(toBar)

const labels = {
  button: zh['indicator.helpButton'],
  heading: zh['indicator.helpHeading'],
  params: zh['indicator.helpParams'],
  defaultWord: zh['indicator.helpDefaultValue'],
  rangeWord: zh['indicator.helpRange'],
  close: zh['manager.close'],
}

function helpFor(id: string, currentParams: Record<string, number>, fallbackTitle?: string): IndicatorHelpContent {
  const def = presetDefinitions().find(d => d.id === id)
  return buildIndicatorHelpContent({
    title: def?.title ?? fallbackTitle ?? id,
    description: def?.description,
    fallbackUsage: '关键日锚点加权平均成本线，用于观察支撑与阻力位。',
    paramSpecs: def?.params ?? [],
    currentParams,
    labels,
  })
}

const kdasLine = (key: string, color: string, start: number, offset: number): IndicatorOutput => ({
  key,
  kind: 'line',
  color,
  precision: 3,
  values: bars.map((b, i) => (i < start ? undefined : Number((b.close - 0.8 + offset).toFixed(3)))),
})

const emaOutputs: IndicatorOutput[] = [
  { key: 'EMA5', kind: 'line', color: '#e6b800', values: bars.map(b => Number((b.close + 0.1).toFixed(2))) },
  { key: 'EMA20', kind: 'line', color: '#c05fd8', values: bars.map(b => Number((b.close - 0.2).toFixed(2))) },
  { key: 'EMA60', kind: 'line', color: '#f97316', values: bars.map(b => Number((b.close - 0.6).toFixed(2))) },
  { key: 'EMA120', kind: 'line', color: '#0ea5e9', values: bars.map(b => Number((b.close - 1.1).toFixed(2))) },
]

const kdasOutputs: IndicatorOutput[] = [
  kdasLine('KDAS_26-06-29', '#e6b800', 30, 0.0),
  kdasLine('KDAS_26-08-10', '#f87171', 35, 0.35),
  kdasLine('KDAS_26-09-04', '#2dd4bf', 40, 0.72),
  kdasLine('KDAS_26-11-02', '#38bdf8', 45, 1.18),
  kdasLine('KDAS_26-11-30', '#4ade80', 50, 1.64),
]

const bollOutputs: IndicatorOutput[] = [
  {
    key: 'MID',
    kind: 'line',
    color: '#64748b',
    themeColor: { light: '#475569', dark: '#cbd5e1' },
    values: bars.map(b => Number(b.close.toFixed(2))),
  } as IndicatorOutput,
  { key: 'UP', kind: 'line', color: '#4a90e2', values: bars.map(b => Number((b.close + 1.4).toFixed(2))) },
  { key: 'LOW', kind: 'line', color: '#4a90e2', values: bars.map(b => Number((b.close - 1.4).toFixed(2))) },
]

const mainOverlays: IndicatorReadoutGroup[] = [
  { key: 'ema:default', title: 'EMA', outputs: emaOutputs },
  { key: 'kdas:anchor', title: 'KDAS', outputs: kdasOutputs },
  { key: 'boll:default', title: 'BOLL', outputs: bollOutputs },
]

const helpMap = new Map<string, IndicatorHelpContent>([
  ['ema:default', helpFor('ema', { n1: 5, n2: 10, n3: 20, n4: 30, n5: 60, n6: 120 })],
  ['kdas:anchor', helpFor('kdas', {}, 'KDAS')],
  ['boll:default', helpFor('boll', { n: 20, k: 2 })],
])

interface HarnessState {
  readoutIndex: number
  width: number
  dark: boolean
}

let setHarnessState: ((next: Partial<HarnessState>) => void) | null = null

function App() {
  const [state, setState] = useState<HarnessState>({ readoutIndex: 80, width: 1220, dark: false })
  setHarnessState = (next) => {
    setState(prev => ({ ...prev, ...next }))
  }
  const bg = state.dark ? '#111827' : 'var(--dsw-futu-bg-base, #ffffff)'
  const border = state.dark ? '#334155' : 'var(--dsw-futu-border-subtle, #e2e8f0)'
  return (
    <div
      data-harness-shell=""
      style={{
        width: `${state.width}px`,
        height: '760px',
        padding: '10px 14px',
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        gap: '6px',
        background: bg,
        fontFamily: 'system-ui, -apple-system, sans-serif',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '6px',
          padding: '2px 0 6px',
          borderBottom: `1px solid ${border}`,
          fontSize: '11.5px',
          color: state.dark ? '#94a3b8' : '#475569',
          flex: 'none',
        }}
      >
        <span>5分</span>
        <span>30分</span>
        <span style={{ background: state.dark ? '#e2e8f0' : '#0f172a', color: state.dark ? '#0f172a' : '#ffffff', padding: '2px 8px', borderRadius: '999px', fontWeight: 600 }}>日K</span>
        <span>五日</span>
        <span>周K</span>
        <span>月K</span>
      </div>
      <MainIndicatorReadout
        groups={mainOverlays}
        readoutIndex={state.readoutIndex}
        dark={state.dark}
        helpMap={helpMap}
      />
      <div data-harness-chart-wrap="" style={{ flex: 1, minHeight: 0, position: 'relative' }}>
        <TvChart
          bars={tvBars}
          dataKey="main-readout-demo"
          intraday={false}
          mainOverlays={mainOverlays}
          subIndicators={[]}
          readoutIndex={state.readoutIndex}
          onHoverIndex={() => undefined}
          liveText={zh['indicator.live']}
        />
      </div>
    </div>
  )
}

Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
const host = document.getElementById('root') as HTMLElement
host.style.margin = '0'
createRoot(host).render(createElement(App))

const waitFrames = async (n = 8): Promise<void> => {
  for (let i = 0; i < n; i += 1) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
}
const getRows = (): HTMLElement[] => Array.from(document.querySelectorAll<HTMLElement>('[data-dshtrading-readout-row]'))
const getReadoutBox = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-dshtrading-main-readout]')
const getChartWrap = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-harness-chart-wrap]')
const getHelpBtns = (): HTMLButtonElement[] => Array.from(document.querySelectorAll<HTMLButtonElement>('[data-dshtrading-indicator-help]'))
const getPopups = (): HTMLElement[] => Array.from(document.body.querySelectorAll<HTMLElement>('[data-dshtrading-indicator-help-pop]'))

const measureLayout = () => {
  const box = getReadoutBox()?.getBoundingClientRect()
  const chart = getChartWrap()?.getBoundingClientRect()
  return {
    readoutHeight: box ? box.height : -1,
    chartTop: chart ? chart.top : -1,
    chartHeight: chart ? chart.height : -1,
  }
}

const harnessWindow = window as unknown as Record<string, unknown>
let beforeAnchorMetrics: ReturnType<typeof measureLayout> | null = null

harnessWindow.__h = {
  waitFrames,
  getRows,
  getReadoutBox,
  getChartWrap,
  getHelpBtns,
  getPopups,
  measureLayout,
  setState: async (next: Partial<HarnessState>) => {
    setHarnessState?.(next)
    await waitFrames(12)
  },
  recordBeforeAnchor: async () => {
    setHarnessState?.({ readoutIndex: 10, width: 1220, dark: false })
    await waitFrames(12)
    beforeAnchorMetrics = measureLayout()
  },
  getBeforeAnchorMetrics: () => beforeAnchorMetrics,
  enableDarkAndOpenEmaHelp: async () => {
    document.body.setAttribute('data-ds-dark-theme', 'true')
    setHarnessState?.({ readoutIndex: 80, width: 1220, dark: true })
    await waitFrames(12)
    const emaBtn = getHelpBtns()[0]
    emaBtn?.click()
    await waitFrames(10)
  },
}

harnessWindow.__uiHarness = {
  ready: (async () => {
    await waitFrames(20)
    return getRows().length === 3 && getHelpBtns().length === 3
  })(),
  steps: [
    {
      name: 'wide-multi-indicator-rows',
      run: '(async () => { await __h.waitFrames(8); })()',
      expect: `(() => {
        const rows = __h.getRows();
        if (rows.length !== 3) return { ok: false, detail: 'rows=' + rows.length };
        const rects = rows.map(r => r.getBoundingClientRect());
        const noOverlap = rects[1].top >= rects[0].bottom - 0.5 && rects[2].top >= rects[1].bottom - 0.5;
        const firstItemLefts = rows.map(r => r.querySelector(':scope > div > span').getBoundingClientRect().left);
        const subgridAligned = Math.max(...firstItemLefts) - Math.min(...firstItemLefts) < 1;
        const text = __h.getReadoutBox().textContent || '';
        const noDupPrefix = !text.includes('EMA EMA5:') && !text.includes('KDAS KDAS_');
        const btns = __h.getHelpBtns();
        const btnsOk = btns.length === 3 && btns.every(b => b.getBoundingClientRect().height <= 15);
        return {
          ok: noOverlap && subgridAligned && noDupPrefix && btnsOk,
          detail: '不重叠=' + noOverlap + ' 三行左对齐=' + subgridAligned + '(' + firstItemLefts.map(n => n.toFixed(1)).join('/') + ') 无重复前缀=' + noDupPrefix + ' 问号按钮=' + btnsOk,
        };
      })()`,
    },
    {
      name: 'hover-across-kdas-anchor-stability',
      run: '(async () => { await __h.recordBeforeAnchor(); await __h.setState({ readoutIndex: 80 }); })()',
      expect: `(() => {
        const before = __h.getBeforeAnchorMetrics();
        const after = __h.measureLayout();
        const dH = Math.abs(after.readoutHeight - before.readoutHeight);
        const dTop = Math.abs(after.chartTop - before.chartTop);
        const dChartH = Math.abs(after.chartHeight - before.chartHeight);
        return {
          ok: before !== null && dH === 0 && dTop === 0 && dChartH === 0,
          detail: '锚点前/后读数高=' + before?.readoutHeight.toFixed(1) + '/' + after.readoutHeight.toFixed(1) + ' 图表top差=' + dTop + ' 图表height差=' + dChartH,
        };
      })()`,
    },
    {
      name: 'narrow-wrap-hanging-indent',
      run: '(async () => { await __h.setState({ width: 560, readoutIndex: 80, dark: false }); })()',
      expect: `(() => {
        const rows = __h.getRows();
        const kdasRow = rows[1];
        const bollRow = rows[2];
        const itemsWrap = kdasRow.querySelector('div');
        const wrapLeft = itemsWrap.getBoundingClientRect().left;
        const itemRects = Array.from(itemsWrap.children).map(el => el.getBoundingClientRect());
        const distinctTops = new Set(itemRects.map(r => Math.round(r.top))).size;
        const hangingIndentOk = itemRects.every(r => r.left >= wrapLeft - 1);
        const bollBelow = bollRow.getBoundingClientRect().top >= kdasRow.getBoundingClientRect().bottom - 0.5;
        return {
          ok: distinctTops >= 2 && hangingIndentOk && bollBelow,
          detail: 'KDAS折行数=' + distinctTops + ' 悬挂缩进未侵入标题列=' + hangingIndentOk + ' BOLL在下方不重叠=' + bollBelow,
        };
      })()`,
    },
    {
      name: 'dark-theme-and-help-popover',
      run: '(async () => { await __h.enableDarkAndOpenEmaHelp(); })()',
      expect: `(() => {
        const pops = __h.getPopups();
        const bollMid = __h.getRows()[2].querySelector(':scope > div > span');
        const midColor = bollMid ? getComputedStyle(bollMid).color : '';
        const popRect = pops[0]?.getBoundingClientRect();
        const inView = popRect !== undefined && popRect.left >= 0 && popRect.top >= 0 && popRect.right <= window.innerWidth + 1 && popRect.bottom <= window.innerHeight + 1;
        return {
          ok: pops.length === 1 && midColor === 'rgb(203, 213, 225)' && inView && pops[0].getAttribute('data-dshtrading-help-title') === 'EMA',
          detail: '浮层数=' + pops.length + ' 深色BOLL MID色=' + midColor + ' 浮层在视口内=' + inView,
        };
      })()`,
    },
  ],
}
