/**
 * DV-ZScore 主图策略指标组件级 UI harness（scripts/ui-component-check.mjs 装载）。
 *
 * 验证完整前端渲染链：
 * 1. 真实预置名册中 `dv-zscore` 默认不激活；
 * 2. 激活后计算并经 dispatchIndicatorGroups + TvChart + readoutItems + MarkerTooltip 渲染：
 *    - 4 条主图价格线（均价锚、虚线低吸线+左轴价签、点线深跌线、实线建仓均价+左轴价签）；
 *    - 顶部读数行显示 均价锚 / 低吸线 / 建仓均价 / Z / VSI / 已投%，跳过 深跌线（hideReadout），Z/VSI/已投% 不进价格轴（readoutOnly）；
 *    - 买点箭头标记（T1..T4）与真实 MarkerTooltip 悬停归因卡片；
 *    - 参数编辑器支持自定义总建仓金额、建仓周期、基准份数、起始日与连续加码开关（120px 等宽对齐，标题单行）。
 */
import { createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../../dsh-i18n/src/ui/tokens.css'
import type { IndicatorInstance, Kline } from '@dshtrading/indicators'
import { DV_ZSCORE_ID, createIndicatorRegistry, presetDefinitions } from '@dshtrading/indicators'
import { TvChart, collectChartMarkers, toBar } from '../src/client/TvChart.tsx'
import { MarkerTooltip } from '../src/client/MarkerTooltip.tsx'
import { IndicatorPicker } from '../src/client/QuoteStage.tsx'
import { dispatchIndicatorGroups } from '../src/client/indicator-dispatch.ts'
import { readoutItems } from '../src/client/indicator-readout.ts'
import { indicators } from '../src/client/indicator-registry.ts'
import { zh } from '../src/client/locales.ts'
import type { MarketLocaleKey } from '../src/client/contract.ts'
import css from '../src/client/quote-stage.module.css'

const t = (key: MarketLocaleKey, params?: Record<string, unknown>): string => {
  const template = zh[key] as string
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m))
}

for (const definition of presetDefinitions()) indicators.register(definition)

const registry = createIndicatorRegistry()
for (const definition of presetDefinitions()) registry.register(definition)

const DAY = 86_400_000
const START_MS = Date.UTC(2025, 0, 2)

/** 255 根日 K：前 130 根震荡预热，后 125 根多轮宽幅下探 + V 型反抽，覆盖 T1~T4 各档买点。 */
const bars: Kline[] = Array.from({ length: 255 }, (_, i) => {
  let close: number
  if (i < 130) {
    close = 100 + Math.sin(i / 6) * 3.5
  } else {
    const k = i - 130
    if (k < 32) close = 100 - Math.sin((k / 32) * Math.PI) * 11
    else if (k < 64) close = 100 - Math.sin(((k - 32) / 32) * Math.PI) * 16
    else if (k < 95) close = 100 - Math.sin(((k - 64) / 31) * Math.PI) * 22
    else close = 96 + ((k - 95) / 30) * 6 + Math.sin(k / 3) * 1.8
  }
  const prev = i === 0 ? close : close + Math.cos(i) * 0.4
  const open = prev
  return {
    openTime: START_MS + i * DAY,
    closeTime: START_MS + i * DAY + DAY - 1,
    open,
    high: Math.max(open, close) + 0.9,
    low: Math.max(0.1, Math.min(open, close) - 0.9),
    close,
    volume: 12_000 + (i % 7) * 900,
  }
})

const tvBars = bars.map(toBar)

function DvZScoreHarnessApp() {
  const [instances, setInstances] = useState<IndicatorInstance[]>([
    {
      id: DV_ZSCORE_ID,
      params: { side: 0, triggerMode: 1, budget: 100_000, cycle: 120, baseUnits: 0, startDay: 0, continuous: 0 },
    },
  ])
  const [editing, setEditing] = useState<string | null>(null)
  const [pickerDefaultsCheck] = useState(() => {
    const def = registry.get(DV_ZSCORE_ID)
    return def !== undefined && def.defaultActive === undefined
  })

  const groups = dispatchIndicatorGroups({
    klines: bars,
    instances,
    market: 'cn',
    symbol: '600519.SH',
    aux: {},
    deps: {
      getDefinition: id => registry.get(id),
      clampParams: (entry, params) => registry.clampParams(entry, params),
      instanceKey: instance => registry.instanceKey(instance),
    },
  })

  const mainOverlays = groups.filter(g => g.pane === 'main').map(g => ({
    key: g.key,
    title: g.title,
    outputs: g.outputs,
  }))
  const readoutIndex = bars.length - 1
  const readouts = readoutItems(mainOverlays, readoutIndex)

  const collected = collectChartMarkers({ bars: tvBars, mainOverlays, dark: false })
  const lastIndicatorMeta = [...collected.meta].reverse().find(m => m.indicator !== undefined)?.indicator
  const dvOverlay = mainOverlays.find(g => g.outputs.some(o => o.key === '均价锚'))
  const dvInstance = instances.find(i => i.id === DV_ZSCORE_ID)

  return (
    <div style={{ display: 'flex', gap: 16, padding: 16, width: '1248px', height: '740px', boxSizing: 'border-box', background: '#f8fafc', fontFamily: 'system-ui, -apple-system, sans-serif' }}>
      {/* 左栏：主图读数行 + TvChart + 真实买点 MarkerTooltip */}
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6, background: '#ffffff', border: '1px solid #e3e6ea', borderRadius: 8, padding: 12 }}>
        <div className={css.indicatorReadout} data-testid="readout-row" data-dv-instance={JSON.stringify(dvInstance ?? null)} data-dv-before-start-empty={String(dvOverlay !== undefined && dvOverlay.outputs.every(o => o.values.slice(0, 135).every(v => v === undefined)) && typeof dvOverlay.outputs[0]?.values[135] === 'number')}>
          {readouts.map(item => (
            <span key={item.key} style={{ color: item.color, fontWeight: 500 }}>
              {item.title} {item.label}:{' '}
              <span className={css.readoutValue} style={{ minWidth: `${item.width}ch` }}>{item.text}</span>
            </span>
          ))}
        </div>
        <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
          <TvChart
            bars={tvBars}
            dataKey="cn:600519.SH:1d"
            intraday={false}
            mainOverlays={mainOverlays}
            subIndicators={[]}
            readoutIndex={readoutIndex}
            onHoverIndex={() => undefined}
          />
          {lastIndicatorMeta !== undefined && (
            <MarkerTooltip
              x={490}
              y={260}
              containerWidth={860}
              containerHeight={660}
              t={t}
              indicator={{
                indicatorTitle: lastIndicatorMeta.indicatorTitle,
                color: lastIndicatorMeta.color,
                text: lastIndicatorMeta.text,
                title: lastIndicatorMeta.title,
                rows: lastIndicatorMeta.rows,
              }}
            />
          )}
        </div>
      </div>

      {/* 右栏：真实 IndicatorPicker（含 DV-ZScore 行与参数编辑器） */}
      <div style={{ width: 320, flex: 'none', position: 'relative', height: 24 }}>
        <div style={{ fontSize: 12, fontWeight: 600, color: '#5f6672' }} data-default-inactive={String(pickerDefaultsCheck)}>
          策略指标面板
        </div>
        <IndicatorPicker
          t={t}
          market="cn"
          instances={instances}
          activeInstances={instances}
          editingIndicator={editing}
          scopeKey="cn:600519.SH"
          symbolLabel="贵州茅台"
          loadFailure={null}
          onRetryLoad={() => undefined}
          onToggle={(id) => {
            setInstances(prev => prev.some(i => i.id === id)
              ? prev.filter(i => i.id !== id)
              : [...prev, registry.defaultInstance(id)!])
            setEditing(null)
          }}
          onEdit={(id) => setEditing(cur => (cur === id ? null : id))}
          onSetScope={() => undefined}
          onApply={(id, params, onlyCurrentSymbol) => {
            setInstances(prev => prev.map((inst) => {
              if (inst.id !== id) return inst
              if (onlyCurrentSymbol) {
                return { ...inst, symbolParams: { ...(inst.symbolParams ?? {}), 'cn:600519.SH': params } }
              }
              const nextSymbolParams = { ...(inst.symbolParams ?? {}) }
              delete nextSymbolParams['cn:600519.SH']
              const next: IndicatorInstance = { ...inst, params }
              if (Object.keys(nextSymbolParams).length > 0) next.symbolParams = nextSymbolParams
              else delete next.symbolParams
              return next
            }))
            setEditing(null)
          }}
          onResetSymbol={(id) => {
            setInstances(prev => prev.map((inst) => {
              if (inst.id !== id || inst.symbolParams === undefined) return inst
              const nextSymbolParams = { ...inst.symbolParams }
              delete nextSymbolParams['cn:600519.SH']
              const next = { ...inst }
              if (Object.keys(nextSymbolParams).length > 0) next.symbolParams = nextSymbolParams
              else delete next.symbolParams
              return next
            }))
            setEditing(null)
          }}
          onRemoveGlobal={(id) => setInstances(prev => prev.filter(i => i.id !== id))}
          onDelete={() => undefined}
          onClose={() => undefined}
        />
      </div>
    </div>
  )
}

const host = document.getElementById('root') as HTMLElement
host.style.margin = '0'
createRoot(host).render(createElement(DvZScoreHarnessApp))

const spanTexts = (): string[] => [...document.querySelectorAll('span')].map(el => el.textContent ?? '')

const dvColorPixels = (target: readonly [number, number, number]): number => {
  let count = 0
  for (const canvas of [...document.querySelectorAll('canvas')]) {
    const context = canvas.getContext('2d')
    if (context === null || canvas.width <= 0 || canvas.height <= 0) continue
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height)
    for (let i = 0; i < data.length; i += 4) {
      if ((data[i + 3] ?? 0) < 128) continue
      if (Math.abs((data[i] ?? 0) - target[0]) > 28) continue
      if (Math.abs((data[i + 1] ?? 0) - target[1]) > 28) continue
      if (Math.abs((data[i + 2] ?? 0) - target[2]) > 28) continue
      count += 1
    }
  }
  return count
}

const openDvParams = (): void => {
  const label = [...document.querySelectorAll('label')].find(el => (el.textContent ?? '').includes('DV-ZScore'))
  const row = label?.parentElement
  const paramBtn = [...(row?.querySelectorAll('button') ?? [])].find(b => b.textContent === '参数')
  paramBtn?.click()
}

const applyPerSymbolBudget300 = (): void => {
  const budgetInput = [...document.querySelectorAll('label')].find(el => (el.textContent ?? '').includes('总建仓金额'))?.querySelector('input')
  if (budgetInput) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(budgetInput, '300')
    budgetInput.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const applyBtn = [...document.querySelectorAll('button')].find(b => b.textContent === '应用')
  applyBtn?.click()
}

const switchToShortAndApply = (): void => {
  const budgetInput = [...document.querySelectorAll('label')].find(el => (el.textContent ?? '').includes('总建仓金额'))?.querySelector('input')
  if (budgetInput) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(budgetInput, '100000')
    budgetInput.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const select = [...document.querySelectorAll('label')].find(el => (el.textContent ?? '').includes('建仓方向'))?.querySelector('select') as HTMLSelectElement | null | undefined
  if (select) {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
    setter?.call(select, '1')
    select.dispatchEvent(new Event('change', { bubbles: true }))
  }
  const applyBtn = [...document.querySelectorAll('button')].find(b => b.textContent === '应用')
  applyBtn?.click()
}

const controlWidths = (): number[] => [
  ...document.querySelectorAll('input[type="number"]'),
  ...document.querySelectorAll('select'),
].map(el => Math.round(el.getBoundingClientRect().width * 10) / 10)

const scopeCheckboxChecked = (): boolean => {
  const label = [...document.querySelectorAll('label')].find(el => (el.textContent ?? '').includes('仅应用于 贵州茅台'))
  const box = label?.querySelector('input[type="checkbox"]') as HTMLInputElement | null | undefined
  return box?.checked === true
}

const dvInstanceState = (): IndicatorInstance | null => {
  const raw = document.querySelector('[data-testid="readout-row"]')?.getAttribute('data-dv-instance')
  return raw ? JSON.parse(raw) as IndicatorInstance : null
}

const beforeStartEmpty = (): boolean =>
  document.querySelector('[data-testid="readout-row"]')?.getAttribute('data-dv-before-start-empty') === 'true'

window.__h = { spanTexts, dvColorPixels, openDvParams, applyPerSymbolBudget300, switchToShortAndApply, controlWidths, scopeCheckboxChecked, dvInstanceState, beforeStartEmpty }

window.__uiHarness = {
  ready: (async () => {
    await new Promise(resolve => setTimeout(resolve, 450))
    return true
  })(),
  steps: [
    {
      name: 'dv-zscore-main-chart',
      run: "(() => { document.getElementById('root').scrollIntoView(); })()",
      expect: `(() => {
        const texts = __h.spanTexts().join('|');
        const hasReadouts = texts.includes('DV-ZScore 均价锚:') && texts.includes('DV-ZScore 低吸线:') && texts.includes('DV-ZScore 建仓均价:') && texts.includes('DV-ZScore Z:') && texts.includes('DV-ZScore VSI:') && texts.includes('DV-ZScore 已投%:');
        const hidesDeep = !texts.includes('DV-ZScore 深跌线:');
        const hasTooltip = texts.includes('累计已投') && texts.includes('对比周定投') && texts.includes('(盘中)') && texts.includes('股 ·') && texts.includes('K=10(自动)');
        const startEmpty = __h.beforeStartEmpty();
        const amber = __h.dvColorPixels([217, 119, 6]);
        const blue = __h.dvColorPixels([37, 99, 235]);
        const teal = __h.dvColorPixels([13, 148, 136]);
        return {
          ok: hasReadouts && hidesDeep && hasTooltip && startEmpty && amber > 200 && blue > 200 && teal > 100,
          detail: '读数=' + hasReadouts + ' 隐深跌=' + hidesDeep + ' 起始日前空=' + startEmpty + ' 卡片含盘中自动份数与整手=' + hasTooltip + ' 像素(锚/低吸/成本)=' + amber + '/' + blue + '/' + teal,
        };
      })()`,
    },
    {
      name: 'dv-zscore-param-editor',
      run: "(() => { __h.openDvParams(); })()",
      expect: `(() => {
        const widths = __h.controlWidths();
        const aligned = widths.length === 7 && widths.every(w => Math.abs(w - widths[0]) < 0.5);
        const texts = __h.spanTexts().join('|');
        const hasFields = texts.includes('建仓方向') && texts.includes('触发时机') && texts.includes('总建仓金额') && texts.includes('建仓周期(日)') && texts.includes('基准份数(0自动)');
        const checked = __h.scopeCheckboxChecked();
        return {
          ok: aligned && hasFields && checked,
          detail: '控件宽度=' + widths.join('/') + 'px，含方向/触发时机/金额/周期/基准份数(0自动)=' + hasFields + '，默认单标的=' + checked,
        };
      })()`,
    },
    {
      name: 'dv-zscore-per-symbol-apply',
      run: "(async () => { __h.applyPerSymbolBudget300(); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); __h.openDvParams(); })()",
      expect: `(() => {
        const inst = __h.dvInstanceState();
        const scopedBudget = inst?.symbolParams?.['cn:600519.SH']?.budget;
        const globalBudget = inst?.params?.budget;
        const hasReset = [...document.querySelectorAll('button')].some(b => b.textContent === '恢复全局');
        const texts = __h.spanTexts().join('|');
        const noFakeLotFill = !texts.includes('累计已投') && texts.includes('DV-ZScore 建仓均价:') && texts.includes('DV-ZScore 已投%:') && texts.includes('0.0');
        return {
          ok: scopedBudget === 300 && globalBudget === 100000 && hasReset && noFakeLotFill,
          detail: '单标的预算=' + scopedBudget + '，全局预算=' + globalBudget + '，恢复全局按钮=' + hasReset + '，A股300元零假单=' + noFakeLotFill,
        };
      })()`,
    },
    {
      name: 'dv-zscore-short-mode',
      run: "(() => { __h.switchToShortAndApply(); })()",
      expect: `(() => {
        const texts = __h.spanTexts().join('|');
        const hasShortReadout = texts.includes('DV-ZScore 均价锚:') && texts.includes('DV-ZScore 高空线:') && texts.includes('DV-ZScore 做空均价:') && texts.includes('DV-ZScore Z:');
        const hidesExtreme = !texts.includes('DV-ZScore 极涨线:');
        const hasShortTooltip = texts.includes('做空均价') && texts.includes('对比周定空') && texts.includes('(盘中)') && texts.includes('股 ·') && texts.includes('K=10(自动)');
        const inst = __h.dvInstanceState();
        const shortSide = inst?.symbolParams?.['cn:600519.SH']?.side;
        const rose = __h.dvColorPixels([225, 29, 72]);
        return {
          ok: hasShortReadout && hidesExtreme && hasShortTooltip && shortSide === 1 && rose > 150,
          detail: '做空读数=' + hasShortReadout + ' 隐极涨=' + hidesExtreme + ' 做空卡片含自动份数与整手=' + hasShortTooltip + ' side=' + shortSide + ' 玫红高空像素=' + rose,
        };
      })()`,
    },
  ],
}
