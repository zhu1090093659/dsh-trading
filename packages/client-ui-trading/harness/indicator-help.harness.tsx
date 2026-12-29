/**
 * 指标使用说明「?」按钮真实 Chrome 组件 harness：
 * 挂载真实 TvChart 两个副图（流通市值筹码集中度、净吸筹diff）与主图指标读数行（MA），
 * help 内容直接由生产 presetDefinitions() 的真实 description/params 构建，labels 取生产 zh 词典。
 */
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import '../../dsh-i18n/src/ui/tokens.css'
import { presetDefinitions } from '@dshtrading/indicators'
import type { IndicatorOutput, Kline } from '@dshtrading/indicators'
import { TvChart, toBar } from '../src/client/TvChart.tsx'
import type { TvIndicatorGroup } from '../src/client/TvChart.tsx'
import { MainIndicatorReadout } from '../src/client/MainIndicatorReadout.tsx'
import { buildIndicatorHelpContent, type IndicatorHelpContent } from '../src/client/IndicatorHelpButton.tsx'
import type { IndicatorReadoutGroup } from '../src/client/indicator-readout.ts'
import { zh } from '../src/client/locales.ts'
import type { MarketLocaleKey } from '../src/client/contract.ts'

const DAY = 86_400_000
const bars: Kline[] = Array.from({ length: 90 }, (_, i) => {
  const openTime = Date.UTC(2026, 8, 1) + i * DAY
  const base = 18 + Math.sin(i / 6) * 2 + i * 0.04
  return { openTime, closeTime: openTime + DAY - 1, open: base, high: base + 0.5, low: base - 0.4, close: base + 0.15, volume: 10000 + i * 100 }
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

function helpFor(id: string, currentParams: Record<string, number>) {
  const def = presetDefinitions().find(d => d.id === id)
  if (def === undefined) throw new Error('preset missing ' + id)
  return buildIndicatorHelpContent({
    title: def.title,
    description: def.description,
    fallbackUsage: zh['indicator.helpNoDescription'],
    paramSpecs: def.params,
    currentParams,
    labels,
  })
}

const mkLine = (key: string, color: string, amp: number, phase: number): IndicatorOutput => ({
  key, kind: 'line', color, precision: 3,
  values: bars.map((_, i) => Number((Math.sin(i / 9 + phase) * amp).toFixed(4))),
})

const subGroups: TvIndicatorGroup[] = [
  {
    key: 'conc', title: '流通市值筹码集中度',
    outputs: [mkLine('主力20', '#3b82f6', 0.08, 0), mkLine('超大20', '#e6a23c', 0.1, 1), mkLine('主短5', '#3b82f6', 0.06, 2), mkLine('超短5', '#e6a23c', 0.05, 3)],
    help: helpFor('float-chip-concentration', { window: 20, shortWindow: 5, smooth: 1 }),
  },
  {
    key: 'diff', title: '净吸筹diff',
    outputs: [mkLine('主力diff', '#3b82f6', 0.04, 0), mkLine('超大diff', '#e6a23c', 0.05, 1)],
    help: helpFor('float-chip-diff', { window: 20, shortWindow: 5, smooth: 1 }),
  },
]
const maHelp = helpFor('ma', { n1: 5, n2: 10, n3: 20, n4: 30, n5: 60, n6: 120 })
const maLineOut: IndicatorOutput[] = [
  { key: 'MA5', kind: 'line', color: '#e6b800', values: bars.map(b => b.close) },
  { key: 'MA10', kind: 'line', color: '#4a90e2', values: bars.map(b => b.close + 0.2) },
]

const maGroups: IndicatorReadoutGroup[] = [{ key: 'ma:default', title: 'MA', outputs: maLineOut }]
const maHelpMap = new Map<string, IndicatorHelpContent>([['ma:default', maHelp]])

function App() {
  return (
    <div style={{ width: '1120px', height: '820px', padding: 12, boxSizing: 'border-box', background: 'var(--dsw-futu-bg-base, #ffffff)', fontFamily: 'system-ui, sans-serif' }}>
      <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6, color: '#334155' }}>指标使用说明 ? 按钮演示（主图 MA + 副图集中度 / 净吸筹diff）</div>
      <div style={{ marginBottom: 4 }}>
        <MainIndicatorReadout groups={maGroups} readoutIndex={89} helpMap={maHelpMap} />
      </div>
      <div style={{ width: '1096px', height: '770px' }}>
        <TvChart
          bars={tvBars}
          dataKey="help-demo"
          intraday={false}
          mainOverlays={[]}
          subIndicators={subGroups}
          readoutIndex={89}
          onHoverIndex={() => undefined}
          liveText={zh['indicator.live']}
        />
      </div>
    </div>
  )
}

Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
const host = document.getElementById('root') as HTMLElement
host.style.width = '1120px'
host.style.height = '820px'
host.style.margin = '0'
createRoot(host).render(createElement(App))

const qBtns = (): HTMLButtonElement[] => Array.from(document.querySelectorAll<HTMLButtonElement>('#root [data-dshtrading-indicator-help]'))
const pops = (): HTMLElement[] => Array.from(document.body.querySelectorAll<HTMLElement>('[data-dshtrading-indicator-help-pop]'))
const fireOver = (el: Element): void => {
  el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }))
  el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false, cancelable: true }))
}
const fireOut = (el: Element): void => {
  el.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, cancelable: true, relatedTarget: document.body }))
  el.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false, cancelable: true, relatedTarget: document.body }))
}
const waitFrames = async (n: number): Promise<void> => {
  for (let i = 0; i < n; i += 1) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
}
const settleUntil = async (predicate: () => boolean, maxFrames = 150): Promise<boolean> => {
  for (let i = 0; i < maxFrames; i += 1) {
    if (predicate()) {
      await waitFrames(6)
      return true
    }
    await waitFrames(1)
  }
  return predicate()
}
const popInViewport = (el: HTMLElement): boolean => {
  const r = el.getBoundingClientRect()
  return r.left >= 0 && r.top >= 0 && r.right <= (window.innerWidth || 1120) + 1 && r.bottom <= (window.innerHeight || 820) + 1
}

const hObj = {
  qBtns, pops, fireOver, fireOut, waitFrames, settleUntil, popInViewport,
}
const harnessWindow = window as unknown as Record<string, unknown>
harnessWindow.__h = hObj

harnessWindow.__uiHarness = {
  ready: settleUntil(() => qBtns().length === 3 && pops().length === 0, 200),
  steps: [
    {
      name: 'help-question-buttons-at-text-end',
      run: "(async () => { await __h.settleUntil(() => __h.qBtns().length === 3, 100); })()",
      expect: "(() => { const bs = __h.qBtns(); const sizesOk = bs.every(b => b.getBoundingClientRect().height <= 15); const peOk = bs.every(b => getComputedStyle(b.parentElement).pointerEvents === 'auto'); const concBtn = bs[1]; const row = concBtn.closest('div'); const isLastChild = row.lastElementChild === concBtn.parentElement; return { ok: bs.length === 3 && sizesOk && peOk && isLastChild && __h.pops().length === 0, detail: '问号按钮数=' + bs.length + ' 高度<=15px=' + sizesOk + ' 可点击pointerEvents=' + peOk + ' 紧跟图例文字末尾=' + isLastChild }; })()",
    },
    {
      name: 'help-hover-opens-conc-usage',
      run: "(async () => { __h.fireOver(__h.qBtns()[1]); await __h.settleUntil(() => __h.pops().length === 1, 120); })()",
      expect: "(() => { const ps = __h.pops(); if (ps.length !== 1) return { ok: false, detail: '浮层数=' + ps.length }; const p = ps[0]; const txt = p.textContent || ''; const vis = __h.popInViewport(p); const bg = getComputedStyle(p).backgroundColor; return { ok: p.getAttribute('data-dshtrading-help-title') === '流通市值筹码集中度' && txt.includes('滚动日均值') && txt.includes('参数说明') && txt.includes('5–120') && vis, detail: '标题与用法参数齐全=true 位置在屏幕内=' + vis + ' 底色=' + bg }; })()",
    },
    {
      name: 'help-leave-hides-unpinned-popup',
      run: "(async () => { __h.fireOut(__h.qBtns()[1].parentElement); await __h.waitFrames(14); })()",
      expect: "(() => ({ ok: __h.pops().length === 0, detail: '未固定浮层移开鼠标后已收起，剩余浮层=' + __h.pops().length }))()",
    },
    {
      name: 'help-click-pins-diff-popup-after-leave',
      run: "(async () => { const b = __h.qBtns()[2]; b.click(); __h.fireOut(b.parentElement); await __h.waitFrames(14); })()",
      expect: "(() => { const ps = __h.pops(); if (ps.length !== 1) return { ok: false, detail: '点击固定后浮层数=' + ps.length }; const p = ps[0]; const txt = p.textContent || ''; return { ok: p.getAttribute('data-dshtrading-help-title') === '净吸筹diff' && txt.includes('主力diff') && txt.includes('边际') && __h.popInViewport(p), detail: '点击固定移开鼠标仍展开=true 内容为净吸筹diff专属说明=true' }; })()",
    },
    {
      name: 'help-escape-closes-then-main-ma-popup',
      run: "(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await __h.waitFrames(4); __h.qBtns()[0].click(); await __h.settleUntil(() => __h.pops().length === 1, 120); })()",
      expect: "(() => { const ps = __h.pops(); if (ps.length !== 1) return { ok: false, detail: 'Esc后重开MA浮层失败 数量=' + ps.length }; const p = ps[0]; const txt = p.textContent || ''; return { ok: p.getAttribute('data-dshtrading-help-title') === 'MA' && txt.includes('金叉') && txt.includes('周期1') && __h.popInViewport(p), detail: 'Esc成功关闭上一浮层且主图MA弹出新说明=true 含金叉与周期参数=true' }; })()",
    },
  ],
}