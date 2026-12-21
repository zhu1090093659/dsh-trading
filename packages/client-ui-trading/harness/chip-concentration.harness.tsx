/**
 * 「筹码集中度」副图的组件级真实 Chrome harness（scripts/ui-component-check.mjs 装载）。
 *
 * 数据面自桩不依赖网络，但预置直接引用 @dshtrading/indicators 的生产 chipConcentrationDefinition
 * （不本地复写 computeAux / SMA / 对齐），K 线采用真实连接器 openTime/closeTime 形态（腾讯 UTC 零点、
 * 东财前一日 16:00Z，周/月 openTime 为周期末交易日，closeTime = openTime + 7d/30d - 1）。客户端链路
 * 全部走生产实现：真实 useAuxSeries、dispatchIndicatorGroups、TvChart 与 zh 词典。步进只等条件满足
 * 与 requestAnimationFrame，不靠固定 sleep 猜时序；DOM 查询全部限定在 #root 内避开内联脚本源码。
 */
import { createElement, useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../../dsh-i18n/src/ui/tokens.css'
import type { ChipConcentrationHistory } from '@dshtrading/api'
import { chipConcentrationDefinition, createIndicatorRegistry } from '@dshtrading/indicators'
import type { IndicatorDefinition, IndicatorInstance } from '@dshtrading/indicators'
import type { Kline } from '../src/client/types.ts'
import { TvChart, toBar } from '../src/client/TvChart.tsx'
import { dispatchIndicatorGroups } from '../src/client/indicator-dispatch.ts'
import { auxEmptyNoticeKey, requiredAuxKeys } from '../src/client/aux-series.ts'
import type { ChipConcentrationFetcher } from '../src/client/aux-series.ts'
import { useAuxSeries } from '../src/client/useAuxSeries.ts'
import { zh } from '../src/client/locales.ts'
import type { MarketLocaleKey } from '../src/client/contract.ts'

const CHIP_ID = 'chip-concentration'
const DAY = 86_400_000
const STOCK_SYMBOL = '600519.SH'
const ETF_SYMBOL = '510300.SH'
const OTHER_STOCK_SYMBOL = '000001.SZ'

type ScenarioMode = 'stock' | 'etf-backfilling' | 'etf-ready' | 'unsupported' | 'fetch-failed'
type ChartInterval = '1d' | '1w' | '1M'
type SourceStyle = 'tencent' | 'eastmoney'
interface ScenarioState {
  readonly symbol: string
  readonly interval: ChartInterval
  readonly mode: ScenarioMode
  readonly live: boolean
  readonly smooth: number
  readonly sourceStyle: SourceStyle
}

let config: ScenarioState = { symbol: STOCK_SYMBOL, interval: '1d', mode: 'stock', live: false, smooth: 1, sourceStyle: 'tencent' }
let scenarioSetter: ((next: ScenarioState) => void) | null = null

const registry = createIndicatorRegistry()
registry.register(chipConcentrationDefinition)
const getDefinition = (id: string): IndicatorDefinition | undefined => registry.get(id)
const clampParams = (entry: IndicatorDefinition, params: Record<string, number>): Record<string, number> => registry.clampParams(entry, params)
const instanceKey = (instance: IndicatorInstance): string => registry.instanceKey(instance)
const t = (key: MarketLocaleKey): string => zh[key]

/** 120 个交易日（2026-07-01 起，UTC 零点 openTime）自桩原始日 K，也是周/月聚合与期望值的事实源。 */
const DAILY_BARS: Kline[] = (() => {
  const out: Kline[] = []
  for (let cursor = Date.UTC(2026, 6, 1); out.length < 120; cursor += DAY) {
    const day = new Date(cursor).getUTCDay()
    if (day === 0 || day === 6) continue
    const index = out.length
    const open = 100 + Math.sin(index / 7) * 2 + index * 0.05
    const close = open + Math.cos(index / 5) * 0.4
    out.push({ openTime: cursor, closeTime: cursor + DAY - 1, open, high: Math.max(open, close) + 0.3, low: Math.min(open, close) - 0.3, close, volume: 10000 + index * 50 })
  }
  return out
})()

/** 按真实连接器形态构造 K 线：日 K 取交易日 openTime（东财减 8h），周/月 openTime 取组内最后交易日 openTime。 */
function aggregateBars(interval: ChartInterval, sourceStyle: SourceStyle): Kline[] {
  const offset = sourceStyle === 'eastmoney' ? 8 * 3_600_000 : 0
  const daily: Kline[] = DAILY_BARS.map(bar => ({
    ...bar,
    openTime: bar.openTime - offset,
    closeTime: bar.openTime - offset + DAY - 1,
  }))
  if (interval === '1d') return daily
  const groups = new Map<number, Kline[]>()
  for (let i = 0; i < DAILY_BARS.length; i += 1) {
    const orig = DAILY_BARS[i] as Kline
    const bar = daily[i] as Kline
    const d = new Date(orig.openTime)
    const key = interval === '1w'
      ? orig.openTime - ((d.getUTCDay() + 6) % 7) * DAY
      : Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)
    const bucket = groups.get(key)
    if (bucket === undefined) groups.set(key, [bar])
    else bucket.push(bar)
  }
  const duration = interval === '1w' ? 7 * DAY : 30 * DAY
  return [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([, list]) => {
    const first = list[0] as Kline
    const last = list[list.length - 1] as Kline
    return {
      openTime: last.openTime,
      closeTime: last.openTime + duration - 1,
      open: first.open,
      high: Math.max(...list.map(b => b.high)),
      low: Math.min(...list.map(b => b.low)),
      close: last.close,
      volume: list.reduce((acc, b) => acc + b.volume, 0),
    }
  })
}

function baseOf(symbol: string): { base: number; slope: number } {
  if (symbol === STOCK_SYMBOL) return { base: 14, slope: 0.08 }
  if (symbol === OTHER_STOCK_SYMBOL) return { base: 5, slope: 0.03 }
  if (symbol === ETF_SYMBOL) return { base: 8, slope: 0.05 }
  return { base: 10, slope: 0.04 }
}

function dailyHistory(symbol: string, live: boolean): ChipConcentrationHistory {
  const { base, slope } = baseOf(symbol)
  return {
    symbol,
    mode: symbol.startsWith('51') ? 'etf' : 'stock',
    algorithmVersion: 1,
    source: 'harness-fixture',
    status: 'ready',
    ...(live ? { live: true } : {}),
    points: DAILY_BARS.map((bar, i) => ({
      date: bar.openTime,
      conc90: Number((base + i * slope).toFixed(4)),
      conc70: Number((base * 0.6 + i * slope * 0.6).toFixed(4)),
    })),
  }
}

function backfillingHistory(symbol: string): ChipConcentrationHistory {
  return { symbol, mode: 'etf', algorithmVersion: 1, source: 'harness-fixture', status: 'backfilling', progress: { done: 120, total: 700 }, points: [] }
}

const fetchChip: ChipConcentrationFetcher = async (_market, symbol) => {
  if (config.mode === 'fetch-failed') return undefined
  if (config.mode === 'etf-backfilling') return backfillingHistory(symbol)
  if (config.mode === 'unsupported') return { symbol, algorithmVersion: 1, source: 'harness-fixture', status: 'ready', points: [] }
  return dailyHistory(symbol, config.live)
}
const noHoldings = async () => undefined
const noActiveBuy = async () => undefined

interface RenderSnapshot {
  readonly title: string
  readonly groupCount: number
  readonly outputs: Array<{ key: string; values: Array<number | undefined> }>
  readonly barCount: number
  readonly backfillingCount: number
  readonly request: string
  readonly symbol: string
  readonly interval: string
}
let lastSnapshot: RenderSnapshot | null = null

function ChipHarnessApp() {
  const [scenario, setScenarioState] = useState<ScenarioState>(() => ({ ...config }))
  useEffect(() => {
    scenarioSetter = next => setScenarioState({ ...next })
    return () => { scenarioSetter = null }
  }, [])

  const bars = useMemo(() => aggregateBars(scenario.interval, scenario.sourceStyle), [scenario.interval, scenario.sourceStyle])
  const tvBars = useMemo(() => bars.map(toBar), [bars])
  const instances = useMemo<IndicatorInstance[]>(() => [{ id: CHIP_ID, params: { smooth: scenario.smooth } }], [scenario.smooth])
  const auxKeys = useMemo(() => requiredAuxKeys(instances, 'cn', getDefinition), [instances])
  const auxState = useAuxSeries('cn', scenario.symbol, auxKeys, noHoldings, noActiveBuy, undefined, fetchChip)

  const groups = useMemo(() => dispatchIndicatorGroups({
    klines: bars, instances, market: 'cn', symbol: scenario.symbol,
    aux: auxState.series, liveKeys: auxState.liveKeys,
    deps: { getDefinition, clampParams, instanceKey },
  }), [bars, instances, scenario.symbol, auxState.series, auxState.liveKeys])

  const subIndicators = useMemo(() => groups
    .filter(g => g.pane === 'sub')
    .map((g) => {
      const dynamicNoticeKey = g.auxEmptyKey !== undefined ? auxState.emptyNoticeKeys?.[g.auxEmptyKey] : undefined
      return {
        key: g.key,
        title: g.title,
        outputs: g.outputs,
        ...(g.live !== undefined ? { live: g.live } : {}),
        ...(g.auxEmptyKey !== undefined ? { emptyNotice: t(dynamicNoticeKey ?? auxEmptyNoticeKey(g.auxEmptyKey)) } : {}),
      }
    }), [groups, auxState.emptyNoticeKeys])

  const firstGroup = groups[0]
  lastSnapshot = {
    title: firstGroup?.title ?? '',
    groupCount: groups.filter(g => g.pane === 'sub').length,
    outputs: subIndicators.flatMap(g => g.outputs.map(o => ({ key: o.key, values: [...o.values] }))),
    barCount: bars.length,
    backfillingCount: (auxState.backfillingKeys ?? []).length,
    request: auxState.request,
    symbol: scenario.symbol,
    interval: scenario.interval,
  }

  return (
    <div style={{ width: '1120px', height: '740px', padding: 12, boxSizing: 'border-box', background: '#ffffff', fontFamily: 'system-ui, sans-serif' }}>
      <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6, color: '#334155' }}>
        {`筹码集中度 · ${scenario.sourceStyle} · ${scenario.symbol} · ${scenario.interval}`}
      </div>
      <div style={{ width: '1096px', height: '700px' }}>
        <TvChart
          bars={tvBars}
          dataKey={`cn:${scenario.sourceStyle}:${scenario.symbol}:${scenario.interval}`}
          intraday={false}
          mainOverlays={[]}
          subIndicators={subIndicators}
          readoutIndex={tvBars.length - 1}
          onHoverIndex={() => undefined}
          liveText={t('indicator.live')}
        />
      </div>
    </div>
  )
}

Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
const host = document.getElementById('root') as HTMLElement
host.style.width = '1120px'
host.style.height = '740px'
host.style.margin = '0'
createRoot(host).render(createElement(ChipHarnessApp))

const rootEl = (): HTMLElement => document.getElementById('root') as HTMLElement
const spanWithPrefix = (prefix: string): Element | undefined => Array.from(rootEl().querySelectorAll('span')).find(el => (el.textContent ?? '').startsWith(prefix))
const exactSpan = (text: string): Element | undefined => Array.from(rootEl().querySelectorAll('span')).find(el => (el.textContent ?? '') === text)
const pageText = (): string => rootEl().textContent ?? ''
const hasBackfillText = (): boolean => pageText().includes(zh['indicator.auxEmpty.cnChipBackfilling'])
const hasUnsupportedText = (): boolean => pageText().includes(zh['indicator.auxEmpty.cnChipUnsupported'])
const hasFetchFailedText = (): boolean => pageText().includes(zh['indicator.auxEmpty.cnChipFetchFailed'])
const hasConcLegend = (): boolean => spanWithPrefix('90集中度%:') !== undefined && spanWithPrefix('70集中度%:') !== undefined
const liveBadges = (): string[] => Array.from(rootEl().querySelectorAll('[role="status"]')).map(el => (el.textContent ?? '').trim())

const colorPixelsInSubPane = (target: readonly [number, number, number]): { count: number; spanY: number } => {
  const legend = spanWithPrefix('90集中度%:')
  const legendBox = legend?.parentElement?.getBoundingClientRect()
  if (legendBox === undefined) return { count: -1, spanY: -1 }
  let count = 0
  let minY = Number.POSITIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const canvas of Array.from(document.querySelectorAll('canvas'))) {
    const context = canvas.getContext('2d')
    if (context === null) continue
    const rect = canvas.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) continue
    const scaleY = rect.height / canvas.height
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height)
    for (let y = 0; y < canvas.height; y += 1) {
      const viewportY = rect.top + y * scaleY
      if (viewportY < legendBox.top) continue
      for (let x = 0; x < canvas.width; x += 1) {
        const i = (y * canvas.width + x) * 4
        if ((data[i + 3] ?? 0) < 128) continue
        if (Math.abs((data[i + 1] ?? 0) - target[1]) > 26) continue
        if (Math.abs((data[i] ?? 0) - target[0]) > 26) continue
        if (Math.abs((data[i + 2] ?? 0) - target[2]) > 26) continue
        count += 1
        if (viewportY < minY) minY = viewportY
        if (viewportY > maxY) maxY = viewportY
      }
    }
  }
  return { count, spanY: count === 0 ? 0 : Math.round(maxY - minY) }
}

const applyScenario = (patch: Partial<ScenarioState>): void => { config = { ...config, ...patch }; scenarioSetter?.(config) }
const triggerPoll = (): void => { document.dispatchEvent(new Event('visibilitychange')) }
const settleUntil = async (predicate: () => boolean, maxFrames = 150): Promise<boolean> => {
  for (let i = 0; i < maxFrames; i += 1) {
    if (predicate()) {
      for (let j = 0; j < 6; j += 1) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      return true
    }
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  }
  return predicate()
}

const barEndDay = (bar: Kline): number => Math.floor((bar.openTime + 8 * 3_600_000) / DAY) * DAY
/** 独立线性参考（不调生产 aligner）：日 K 精确当日，周/月取 (prevEndDay, curEndDay] 内最后一点。 */
const expectedAtBar = (interval: ChartInterval, symbol: string, barIndex: number): { conc90: number; conc70: number } | null => {
  const bars = aggregateBars(interval, config.sourceStyle)
  const bar = bars[barIndex]
  if (bar === undefined) return null
  const hi = barEndDay(bar)
  const span = (bar.closeTime ?? bar.openTime + DAY - 1) - bar.openTime
  const prev = bars[barIndex - 1]
  const loExclusive = prev !== undefined ? barEndDay(prev) : Number.NEGATIVE_INFINITY
  let last: { conc90: number; conc70: number } | null = null
  for (const p of dailyHistory(symbol, false).points) {
    const hit = span < 2 * DAY ? p.date === hi : p.date > loExclusive && p.date <= hi
    if (hit) last = { conc90: p.conc90, conc70: p.conc70 }
  }
  return last
}

const harnessWindow = window as unknown as { __h: unknown; __uiHarness: unknown }
harnessWindow.__h = {
  spanWithPrefix, exactSpan, pageText, colorPixelsInSubPane, liveBadges,
  hasBackfillText, hasUnsupportedText, hasFetchFailedText, hasConcLegend,
  applyScenario, triggerPoll, settleUntil, expectedAtBar,
  info: () => lastSnapshot,
  texts: { live: zh['indicator.live'] },
}

const step1Expect = `(() => {
  const info = __h.info();
  const l90 = __h.spanWithPrefix('90集中度%:'), l70 = __h.spanWithPrefix('70集中度%:');
  const blue = __h.colorPixelsInSubPane([59, 130, 246]), orange = __h.colorPixelsInSubPane([230, 162, 60]);
  const expLast = __h.expectedAtBar('1d', '600519.SH', info.barCount - 1), expMid = __h.expectedAtBar('1d', '600519.SH', info.barCount - 2);
  const i = info.barCount - 1, m = info.barCount - 2;
  const match = expLast !== null && expMid !== null && Math.abs(info.outputs[0].values[i] - expLast.conc90) < 1e-6 && Math.abs(info.outputs[1].values[i] - expLast.conc70) < 1e-6 && Math.abs(info.outputs[0].values[m] - expMid.conc90) < 1e-6;
  return { ok: l90 !== undefined && l70 !== undefined && info.title === '筹码集中度' && info.groupCount === 1 && match && !__h.hasBackfillText() && !__h.hasUnsupportedText() && !__h.hasFetchFailedText() && __h.liveBadges().length === 0 && blue.count > 300 && blue.spanY >= 15 && orange.count > 300 && orange.spanY >= 15, detail: '图例=' + (l90 ? l90.textContent : '缺') + '；蓝/橙像素=' + blue.count + '/' + orange.count + ' 对齐=' + match };
})()`

const step6Expect = `(() => {
  const info = __h.info();
  const m = info.barCount - 2, n = info.barCount - 1;
  const expMid = __h.expectedAtBar('1w', '600519.SH', m), expNext = __h.expectedAtBar('1w', '600519.SH', m + 1), expLast = __h.expectedAtBar('1w', '600519.SH', n);
  const vMid = info.outputs[0].values[m], vLast = info.outputs[0].values[n];
  const expDistinct = expMid !== null && expNext !== null && Math.abs(expNext.conc90 - expMid.conc90) > 1e-6;
  const aligned = expMid !== null && expLast !== null && Math.abs(vMid - expMid.conc90) < 1e-6 && Math.abs(vLast - expLast.conc90) < 1e-6 && Math.abs(vMid - expNext.conc90) > 1e-6;
  const badgeOk = __h.liveBadges().includes(__h.texts.live);
  return { ok: aligned && expDistinct && badgeOk && lastIdxValid(info) && info.barCount > 10 && !__h.hasBackfillText(), detail: '历史周K idx=' + m + ' 实值=' + vMid + ' 本周期望=' + JSON.stringify(expMid) + ' 下周值=' + JSON.stringify(expNext) + ' 徽标=' + JSON.stringify(__h.liveBadges()) };
  function lastIdxValid(i) { return i.outputs.length === 2 && i.outputs[0].values.length === i.barCount; }
})()`

const step8Expect = `(() => {
  const info = __h.info();
  const m = info.barCount - 2, n = info.barCount - 1;
  const expMid = __h.expectedAtBar('1d', '600036.SH', m), expLast = __h.expectedAtBar('1d', '600036.SH', n);
  const match = expMid !== null && expLast !== null && Math.abs(info.outputs[0].values[m] - expMid.conc90) < 1e-6 && Math.abs(info.outputs[0].values[n] - expLast.conc90) < 1e-6;
  const l90 = __h.spanWithPrefix('90集中度%:');
  const legendOk = l90 !== undefined && expLast !== null && l90.textContent.includes(expLast.conc90.toFixed(2));
  return { ok: match && legendOk && __h.liveBadges().length === 0 && !__h.hasBackfillText(), detail: '东财1d 中间/末日对齐=' + match + ' 图例=' + (l90 ? l90.textContent : '缺') };
})()`

const step9Expect = `(() => {
  const info = __h.info();
  const m = info.barCount - 2, n = info.barCount - 1;
  const expMid = __h.expectedAtBar('1w', '600036.SH', m), expNext = __h.expectedAtBar('1w', '600036.SH', m + 1), expLast = __h.expectedAtBar('1w', '600036.SH', n);
  const vMid = info.outputs[0].values[m], vLast = info.outputs[0].values[n];
  const expDistinct = expMid !== null && expNext !== null && Math.abs(expNext.conc90 - expMid.conc90) > 1e-6;
  const aligned = expMid !== null && expLast !== null && Math.abs(vMid - expMid.conc90) < 1e-6 && Math.abs(vLast - expLast.conc90) < 1e-6 && Math.abs(vMid - expNext.conc90) > 1e-6;
  return { ok: aligned && expDistinct && info.barCount > 10 && !__h.hasBackfillText(), detail: '东财1w 历史周 idx=' + m + ' 实值=' + vMid + ' 本周期望=' + JSON.stringify(expMid) + ' 下周值=' + JSON.stringify(expNext) };
})()`

harnessWindow.__uiHarness = {
  ready: (async () => settleUntil(() => hasConcLegend(), 200))(),
  steps: [
    { name: 'chip-stock-two-lines', run: "(async () => { await __h.settleUntil(() => __h.hasConcLegend(), 150); document.getElementById('root').scrollIntoView(); })()", expect: step1Expect },
    {
      name: 'chip-etf-backfilling-notice',
      run: "(async () => { __h.applyScenario({ symbol: '510300.SH', interval: '1d', mode: 'etf-backfilling', live: false }); await __h.settleUntil(() => __h.hasBackfillText(), 150); })()",
      expect: "(() => { const i = __h.info(); const ok = __h.hasBackfillText() && !__h.hasUnsupportedText() && !__h.hasFetchFailedText() && !__h.hasConcLegend() && i.outputs.length === 0 && i.backfillingCount === 2; return { ok, detail: '回填文案=' + __h.hasBackfillText() + ' backfillingKeys=' + i.backfillingCount + ' outputs=' + i.outputs.length  }; })()",
    },
    {
      name: 'chip-etf-poll-to-ready',
      run: "(async () => { __h.applyScenario({ mode: 'etf-ready', live: false }); __h.triggerPoll(); await __h.settleUntil(() => __h.hasConcLegend() && !__h.hasBackfillText(), 150); })()",
      expect: "(() => { const b = __h.colorPixelsInSubPane([59,130,246]), o = __h.colorPixelsInSubPane([230,162,60]); const ok = __h.hasConcLegend() && !__h.hasBackfillText() && __h.info().outputs.length === 2 && __h.info().backfillingCount === 0 && b.count > 300 && o.count > 300; return { ok, detail: '轮询后回填残留=' + __h.hasBackfillText() + ' 像素=' + b.count + '/' + o.count }; })()",
    },
    {
      name: 'chip-unsupported-symbol-notice',
      run: "(async () => { __h.applyScenario({ symbol: '000300.SH', interval: '1d', mode: 'unsupported', live: false }); await __h.settleUntil(() => __h.hasUnsupportedText(), 150); })()",
      expect: "(() => { const i = __h.info(); const ok = __h.hasUnsupportedText() && !__h.hasBackfillText() && !__h.hasFetchFailedText() && !__h.hasConcLegend() && i.outputs.length === 0; return { ok, detail: '不支持文案=' + __h.hasUnsupportedText() + ' outputs=' + i.outputs.length }; })()",
    },
    {
      name: 'chip-fetch-failed-notice',
      run: "(async () => { __h.applyScenario({ symbol: '600000.SH', interval: '1d', mode: 'fetch-failed', live: false }); await __h.settleUntil(() => __h.hasFetchFailedText(), 150); })()",
      expect: "(() => { const i = __h.info(); const ok = __h.hasFetchFailedText() && !__h.hasBackfillText() && !__h.hasUnsupportedText() && !__h.hasConcLegend() && i.request === 'cn:600000.SH'; return { ok, detail: '失败文案=' + __h.hasFetchFailedText() + ' request=' + i.request }; })()",
    },
    {
      name: 'chip-weekly-live-alignment',
      run: "(async () => { __h.applyScenario({ sourceStyle: 'tencent', symbol: '600519.SH', interval: '1w', mode: 'stock', live: true, smooth: 1 }); await __h.settleUntil(() => __h.hasConcLegend() && __h.liveBadges().length > 0, 150); })()",
      expect: step6Expect,
    },
    {
      name: 'chip-monthly-symbol-switch-no-crosstalk',
      run: "(async () => { __h.applyScenario({ sourceStyle: 'tencent', symbol: '000001.SZ', interval: '1M', mode: 'stock', live: false, smooth: 1 }); await __h.settleUntil(() => __h.hasConcLegend() && __h.info().request === 'cn:000001.SZ' && __h.liveBadges().length === 0, 150); })()",
      expect: "(() => { const i = __h.info(), last = i.barCount - 1; const expNew = __h.expectedAtBar('1M', '000001.SZ', last), expOld = __h.expectedAtBar('1d', '600519.SH', 119); const v = i.outputs[0].values[last]; const ok = expNew !== null && expOld !== null && Math.abs(v - expNew.conc90) < 1e-6 && Math.abs(v - expOld.conc90) > 5 && __h.liveBadges().length === 0; return { ok, detail: '新月末值=' + v + ' 期望=' + JSON.stringify(expNew) + ' 徽标=' + __h.liveBadges().length }; })()",
    },
    {
      name: 'chip-eastmoney-daily-exact-match',
      run: "(async () => { __h.applyScenario({ sourceStyle: 'eastmoney', symbol: '600036.SH', interval: '1d', mode: 'stock', live: false, smooth: 1 }); await __h.settleUntil(() => __h.hasConcLegend() && __h.info().symbol === '600036.SH', 150); })()",
      expect: step8Expect,
    },
    {
      name: 'chip-eastmoney-weekly-no-future',
      run: "(async () => { __h.applyScenario({ sourceStyle: 'eastmoney', interval: '1w', symbol: '600036.SH', mode: 'stock', live: false, smooth: 1 }); await __h.settleUntil(() => __h.hasConcLegend(), 150); })()",
      expect: step9Expect,
    },
  ],
}
