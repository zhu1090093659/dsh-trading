/**
 * 「流通市值筹码集中度」（日频净吸筹口径）副图的组件级真实 Chrome harness。
 * 预置直接引用生产 floatChipConcentrationIndicatorDefinition（不本地复写 computeAux），
 * 前端链路走真实 useAuxSeries、dispatchIndicatorGroups、TvChart 与 zh 词典。
 * K 线用真实连接器时间戳形态（腾讯日 K UTC 零点、东财日 K UTC 零点 - 8h、周/月取周期末交易日 openTime）。
 * DOM 查询全部限定在 #root 内，所有 run/expect 字符串均以立即执行函数调用结尾。
 */
import { createElement, useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../../dsh-i18n/src/ui/tokens.css'
import type { FloatChipConcentrationHistory } from '@dshtrading/api'
import { createIndicatorRegistry, floatChipConcentrationIndicatorDefinition } from '@dshtrading/indicators'
import type { IndicatorDefinition, IndicatorInstance, Kline } from '@dshtrading/indicators'
import { TvChart, toBar } from '../src/client/TvChart.tsx'
import { dispatchIndicatorGroups } from '../src/client/indicator-dispatch.ts'
import { auxEmptyNoticeKey, requiredAuxKeys } from '../src/client/aux-series.ts'
import type { FloatChipFetcher } from '../src/client/aux-series.ts'
import { useAuxSeries } from '../src/client/useAuxSeries.ts'
import { zh } from '../src/client/locales.ts'
import type { MarketLocaleKey } from '../src/client/contract.ts'

const FC_ID = 'float-chip-concentration'
const DAY = 86_400_000
const SH8 = 8 * 3_600_000
const WINDOW = 5

type ScenarioMode = 'ready' | 'unsupported' | 'no-data' | 'fetch-failed'
type ChartInterval = '1d' | '1w' | '1M'
type SourceStyle = 'tencent' | 'eastmoney'
type FieldName = 'mainFloatPct' | 'r0FloatPct'

interface ScenarioState {
  readonly symbol: string
  readonly interval: ChartInterval
  readonly mode: ScenarioMode
  readonly sourceStyle: SourceStyle
  readonly live?: boolean
}

let config: ScenarioState = { symbol: '600519.SH', interval: '1d', mode: 'ready', sourceStyle: 'tencent', live: false }
const NATIVE_NOW = Date.now.bind(Date)
let simNowMs: number | null = null
Date.now = () => (simNowMs !== null ? simNowMs : NATIVE_NOW())
const LIVE_SHIFT_MS = 6 * 86_400_000
let scenarioSetter: ((next: ScenarioState) => void) | null = null

if (floatChipConcentrationIndicatorDefinition.id !== FC_ID) throw new Error('definition id mismatch')
const registry = createIndicatorRegistry()
registry.register(floatChipConcentrationIndicatorDefinition)
const getDefinition = (id: string): IndicatorDefinition | undefined => registry.get(id)
const clampParams = (entry: IndicatorDefinition, params: Record<string, number>): Record<string, number> => registry.clampParams(entry, params)
const instanceKey = (instance: IndicatorInstance): string => registry.instanceKey(instance)
const deps = { getDefinition, clampParams, instanceKey }
const t = (key: MarketLocaleKey): string => zh[key]

const DAILY_BARS: Kline[] = (() => {
  const out: Kline[] = []
  for (let cursor = Date.UTC(2026, 6, 1); out.length < 120; cursor += DAY) {
    const dow = new Date(cursor).getUTCDay()
    if (dow === 0 || dow === 6) continue
    const i = out.length
    const open = 100 + Math.sin(i / 7) * 2 + i * 0.04
    const close = open + Math.cos(i / 5) * 0.4
    out.push({ openTime: cursor, closeTime: cursor + DAY - 1, open, high: Math.max(open, close) + 0.3, low: Math.min(open, close) - 0.3, close, volume: 10000 + i * 50 })
  }
  return out
})()

function shiftOf(symbol: string): number {
  if (symbol === '600519.SH') return 0
  if (symbol === '000001.SZ') return 0.25
  if (symbol === '600036.SH') return -0.1
  if (symbol === '510300.SH') return 0.12
  return 0.05
}

/** 每个交易日都有日频基础点（含正负交替的正弦形态，滚动窗口和跨 0 轴）。 */
function dailyRatiosOf(symbol: string, live = false): { date: number; mainFloatPct: number; r0FloatPct: number }[] {
  const shift = shiftOf(symbol)
  return DAILY_BARS.map((b, i) => ({
    date: b.openTime + (live ? LIVE_SHIFT_MS : 0),
    mainFloatPct: Number((Math.sin(i / 4) * 0.45 + shift).toFixed(6)),
    r0FloatPct: Number((Math.cos(i / 5) * 0.3 + shift * 0.5).toFixed(6)),
  }))
}

function historyOf(symbol: string, live = false): FloatChipConcentrationHistory {
  return {
    symbol,
    status: 'ready',
    source: 'harness-fixture',
    live,
    points: dailyRatiosOf(symbol, live),
  }
}

function aggregateBars(interval: ChartInterval, sourceStyle: SourceStyle, shiftMs = 0): Kline[] {
  const offset = sourceStyle === 'eastmoney' ? SH8 : 0
  const daily: Kline[] = DAILY_BARS.map(bar => ({
    ...bar,
    openTime: bar.openTime + shiftMs - offset,
    closeTime: bar.openTime + shiftMs - offset + DAY - 1,
  }))
  if (interval === '1d') return daily
  const groups = new Map<number, Kline[]>()
  for (let i = 0; i < DAILY_BARS.length; i += 1) {
    const orig = DAILY_BARS[i] as Kline
    const bar = daily[i] as Kline
    const d = new Date(orig.openTime)
    const baseDay = orig.openTime + shiftMs
    const key = interval === '1w' ? baseDay - ((d.getUTCDay() + 6) % 7) * DAY : Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)
    const list = groups.get(key)
    if (list === undefined) groups.set(key, [bar])
    else list.push(bar)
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

function barDayOf(bar: Kline): number {
  return Math.floor((bar.openTime + SH8) / DAY) * DAY
}

/** 独立参考：日 K 精确匹配日频点，周/月取 <= barDay 最后点；然后对 bars 轴做严格 WINDOW 日滚动和。 */
function expectedWindowAt(interval: ChartInterval, sourceStyle: SourceStyle, symbol: string, barIndex: number, field: FieldName): number | null {
  const shiftMs = config.live === true ? LIVE_SHIFT_MS : 0
  const bars = aggregateBars(interval, sourceStyle, shiftMs)
  const pts = dailyRatiosOf(symbol, config.live === true)
  const aligned: Array<number | null> = bars.map(bar => {
    const day = barDayOf(bar)
    if (interval === '1d') {
      const hit = pts.find(p => p.date === day)
      return hit === undefined ? null : hit[field]
    }
    let v: number | null = null
    for (const p of pts) if (p.date <= day) v = p[field]
    return v
  })
  if (barIndex < WINDOW - 1 || barIndex >= aligned.length) return null
  let sum = 0
  for (let j = barIndex - WINDOW + 1; j <= barIndex; j += 1) {
    const v = aligned[j]
    if (v === null) return null
    sum += v
  }
  return sum
}

const fetchFloatChip: FloatChipFetcher = async (_market, symbol) => {
  if (config.mode === 'fetch-failed') return undefined
  if (config.mode === 'unsupported') return { symbol, status: 'unavailable', reason: 'unsupported-symbol', source: 'harness-fixture', points: [] }
  if (config.mode === 'no-data') return { symbol, status: 'unavailable', reason: 'no-valid-history', source: 'harness-fixture', points: [] }
  return historyOf(symbol, config.live === true)
}
const noHoldings = async () => undefined
const noActiveBuy = async () => undefined

interface RenderSnapshot {
  readonly outputs: Array<{ key: string; values: Array<number | undefined> }>
  readonly barCount: number
  readonly request: string
  readonly symbol: string
  readonly interval: string
  readonly sourceStyle: string
  readonly retryableKeys: readonly string[]
  readonly liveKeys: readonly string[]
  readonly liveProps: number
  readonly groupCount: number
}
let lastSnapshot: RenderSnapshot | null = null

function FcHarnessApp() {
  const [scenario, setScenarioState] = useState<ScenarioState>(() => ({ ...config }))
  useEffect(() => {
    scenarioSetter = next => setScenarioState({ ...next })
    return () => { scenarioSetter = null }
  }, [])
  const bars = useMemo(() => aggregateBars(scenario.interval, scenario.sourceStyle, scenario.live === true ? LIVE_SHIFT_MS : 0), [scenario.interval, scenario.sourceStyle, scenario.live])
  const tvBars = useMemo(() => bars.map(toBar), [bars])
  const instances = useMemo<readonly IndicatorInstance[]>(() => [{ id: FC_ID, params: { window: WINDOW, smooth: 1 } }], [])
  const auxKeys = useMemo(() => requiredAuxKeys(instances, 'cn', getDefinition), [instances])
  const auxState = useAuxSeries('cn', scenario.symbol, auxKeys, noHoldings, noActiveBuy, undefined, fetchFloatChip)
  const groups = useMemo(() => dispatchIndicatorGroups({
    klines: bars,
    instances,
    market: 'cn',
    symbol: scenario.symbol,
    aux: auxState.series,
    liveKeys: auxState.liveKeys,
    deps,
  }), [bars, instances, scenario.symbol, auxState.series, auxState.liveKeys])
  const subIndicators = useMemo(() => groups
    .filter(g => g.pane === 'sub')
    .map(g => {
      const noticeKey = g.auxEmptyKey !== undefined ? (auxState.emptyNoticeKeys?.[g.auxEmptyKey] ?? auxEmptyNoticeKey(g.auxEmptyKey)) : undefined
      return {
        key: g.key,
        title: g.title,
        outputs: g.outputs,
        ...(g.live !== undefined ? { live: g.live } : {}),
        ...(noticeKey !== undefined ? { emptyNotice: t(noticeKey) } : {}),
      }
    }), [groups, auxState.emptyNoticeKeys])

  const subGroups = groups.filter(g => g.pane === 'sub')
  lastSnapshot = {
    outputs: subGroups.flatMap(g => g.outputs.map(o => ({ key: o.key, values: [...o.values] }))),
    barCount: bars.length,
    request: auxState.request,
    symbol: scenario.symbol,
    interval: scenario.interval,
    sourceStyle: scenario.sourceStyle,
    retryableKeys: [...(auxState.retryableKeys ?? [])],
    liveKeys: [...auxState.liveKeys],
    liveProps: subIndicators.filter(g => g.live === true).length,
    groupCount: subGroups.length,
  }

  return (
    <div style={{ width: '1120px', height: '740px', padding: 12, boxSizing: 'border-box', background: '#ffffff', fontFamily: 'system-ui, sans-serif' }}>
      <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6, color: '#334155' }}>{'流通市值筹码集中度 · ' + scenario.sourceStyle + ' · ' + scenario.symbol + ' · ' + scenario.interval + ' · ' + scenario.mode}</div>
      <div style={{ width: '1096px', height: '700px' }}>
        <TvChart
          bars={tvBars}
          dataKey={'cn:' + scenario.sourceStyle + ':' + scenario.symbol + ':' + scenario.interval + ':' + scenario.mode}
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
createRoot(host).render(createElement(FcHarnessApp))

const rootEl = (): HTMLElement => document.getElementById('root') as HTMLElement
const spanWithPrefix = (prefix: string): Element | undefined => Array.from(rootEl().querySelectorAll('span')).find(el => (el.textContent ?? '').startsWith(prefix))
const spanPrefixCount = (prefix: string): number => Array.from(rootEl().querySelectorAll('span')).filter(el => (el.textContent ?? '').startsWith(prefix)).length
const pageText = (): string => rootEl().textContent ?? ''
const hasLegends = (): boolean => spanWithPrefix('主力净吸筹流通市值%:') !== undefined && spanWithPrefix('超大单净吸筹流通市值%:') !== undefined
const legendCount = (): number => spanPrefixCount('主力净吸筹流通市值%:') + spanPrefixCount('超大单净吸筹流通市值%:')
const hasUnsupported = (): boolean => pageText().includes(zh['indicator.auxEmpty.cnFloatChipUnsupported'])
const hasNoData = (): boolean => pageText().includes(zh['indicator.auxEmpty.cnFloatChipNoData'])
const hasFetchFailed = (): boolean => pageText().includes(zh['indicator.auxEmpty.cnFloatChipFetchFailed'])
const anyNotice = (): boolean => hasUnsupported() || hasNoData() || hasFetchFailed()
const applyScenario = (patch: Partial<ScenarioState>): void => { config = { ...config, ...patch }; scenarioSetter?.(config) }
const setSimNow = (value: number | null): void => { simNowMs = value }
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

const harnessWindow = window as unknown as Record<string, unknown>
harnessWindow.__h = {
  spanWithPrefix, spanPrefixCount, pageText, hasLegends, legendCount,
  hasUnsupported, hasNoData, hasFetchFailed, anyNotice,
  applyScenario, setSimNow, triggerPoll, settleUntil, expectedWindowAt,
  info: () => lastSnapshot,
}

const step1Run = [
  "(() => {",
  "  __h.applyScenario({ symbol: '600519.SH', interval: '1d', mode: 'ready', sourceStyle: 'tencent', live: false });",
  "  return __h.settleUntil(() => __h.hasLegends() && __h.info().outputs.length === 2, 200).then(() => undefined);",
  "})()",
].join('\n')
const step1Expect = [
  "(() => {",
  "  const info = __h.info();",
  "  const out = Object.fromEntries(info.outputs.map(o => [o.key, o]));",
  "  const m = out['主力净吸筹流通市值%'], r = out['超大单净吸筹流通市值%'];",
  "  if (!m || !r) return { ok: false, detail: 'missing outputs' };",
  "  const warm = [0, 1, 2, 3].every(i => m.values[i] === undefined);",
  "  const last = info.barCount - 1, mid = 80;",
  "  const em = __h.expectedWindowAt('1d', 'tencent', '600519.SH', last, 'mainFloatPct');",
  "  const er = __h.expectedWindowAt('1d', 'tencent', '600519.SH', mid, 'r0FloatPct');",
  "  const pos = m.values.some(v => typeof v === 'number' && v > 0);",
  "  const neg = m.values.some(v => typeof v === 'number' && v < 0);",
  "  const ok = __h.legendCount() === 2 && info.outputs.length === 2 && info.outputs.every(o => o.values.length === info.barCount) && warm && pos && neg && em !== null && er !== null && Math.abs((m.values[last] ?? NaN) - em) < 1e-9 && Math.abs((r.values[mid] ?? NaN) - er) < 1e-9;",
  "  return { ok, detail: '末值=' + m.values[last] + ' 期望=' + em + ' 含正负=' + (pos && neg) + ' 预热空=' + warm + ' 图例数=' + __h.legendCount() };",
  "})()",
].join('\n')

const steps = [
  { name: 'fc-stock-1d-two-lines-cross-zero', run: step1Run, expect: step1Expect },
  {
    name: 'fc-etf-ready-live-flag',
    run: "(() => { __h.setSimNow(Date.parse('2026-12-21T10:30:00+08:00')); __h.applyScenario({ symbol: '510300.SH', interval: '1d', mode: 'ready', sourceStyle: 'tencent', live: true }); __h.triggerPoll(); return __h.settleUntil(() => __h.hasLegends() && __h.info().symbol === '510300.SH' && __h.info().liveKeys.length === 2, 200).then(() => undefined); })()",
    expect: "(() => { const info = __h.info(); const m = info.outputs[0]; const em = __h.expectedWindowAt('1d', 'tencent', '510300.SH', info.barCount - 1, 'mainFloatPct'); return { ok: __h.legendCount() === 2 && info.liveKeys.length === 2 && info.liveProps === 1 && info.groupCount === 1 && em !== null && m !== undefined && Math.abs((m.values[info.barCount - 1] ?? NaN) - em) < 1e-9 && !__h.anyNotice(), detail: 'ETF双线与live属性 liveKeys=' + info.liveKeys.length + ' liveProps=' + info.liveProps }; })()",
  },
  {
    name: 'fc-index-unsupported-notice',
    run: "(() => { __h.setSimNow(null); __h.applyScenario({ symbol: '000300.SH', interval: '1d', mode: 'unsupported', sourceStyle: 'tencent', live: false }); return __h.settleUntil(() => __h.hasUnsupported() && __h.info().request === 'cn:000300.SH', 200).then(() => undefined); })()",
    expect: "(() => { const info = __h.info(); return { ok: __h.hasUnsupported() && !__h.hasNoData() && !__h.hasFetchFailed() && __h.legendCount() === 0 && info.outputs.length === 0 && info.groupCount === 1, detail: '指数不适用文案=true 图例=' + __h.legendCount() + ' 输出=' + info.outputs.length }; })()",
  },
  {
    name: 'fc-short-history-no-data-notice',
    run: "(() => { __h.applyScenario({ symbol: '001382.SZ', interval: '1d', mode: 'no-data', sourceStyle: 'tencent', live: false }); return __h.settleUntil(() => __h.hasNoData() && __h.info().request === 'cn:001382.SZ', 200).then(() => undefined); })()",
    expect: "(() => { const info = __h.info(); return { ok: __h.hasNoData() && !__h.hasUnsupported() && !__h.hasFetchFailed() && __h.legendCount() === 0 && info.outputs.length === 0, detail: '历史不足文案=true 无其它文案混入 图例=' + __h.legendCount() }; })()",
  },
  {
    name: 'fc-fetch-failed-notice',
    run: "(() => { __h.applyScenario({ symbol: '000001.SZ', interval: '1d', mode: 'fetch-failed', sourceStyle: 'tencent', live: false }); return __h.settleUntil(() => __h.hasFetchFailed() && __h.info().request === 'cn:000001.SZ' && __h.info().retryableKeys.length === 2, 200).then(() => undefined); })()",
    expect: "(() => { const info = __h.info(); return { ok: __h.hasFetchFailed() && __h.legendCount() === 0 && info.outputs.length === 0 && info.retryableKeys.length === 2, detail: '失败文案与30s重试状态 retryable=' + info.retryableKeys.length + ' 残留图例=' + __h.legendCount() }; })()",
  },
  {
    name: 'fc-fetch-failed-poll-recovers',
    run: "(() => { __h.applyScenario({ mode: 'ready', live: false }); __h.triggerPoll(); return __h.settleUntil(() => __h.hasLegends() && !__h.hasFetchFailed() && __h.info().retryableKeys.length === 0, 200).then(() => undefined); })()",
    expect: "(() => { const info = __h.info(); const m = info.outputs[0]; const em = __h.expectedWindowAt('1d', 'tencent', '000001.SZ', info.barCount - 1, 'mainFloatPct'); return { ok: __h.legendCount() === 2 && info.outputs.length === 2 && info.retryableKeys.length === 0 && !__h.anyNotice() && m !== undefined && em !== null && Math.abs((m.values[info.barCount - 1] ?? NaN) - em) < 1e-9, detail: '恢复后图例=2 末值=' + (m ? m.values[info.barCount - 1] : null) + ' 期望=' + em }; })()",
  },
  {
    name: 'fc-eastmoney-1d-exact-trading-day',
    run: "(() => { __h.applyScenario({ symbol: '600036.SH', interval: '1d', mode: 'ready', sourceStyle: 'eastmoney', live: false }); return __h.settleUntil(() => __h.hasLegends() && __h.info().sourceStyle === 'eastmoney' && __h.info().symbol === '600036.SH', 200).then(() => undefined); })()",
    expect: "(() => { const info = __h.info(); const m = info.outputs[0]; const a = __h.expectedWindowAt('1d', 'eastmoney', '600036.SH', 30, 'mainFloatPct'); const b = __h.expectedWindowAt('1d', 'eastmoney', '600036.SH', 90, 'mainFloatPct'); return { ok: m !== undefined && m.values.length === info.barCount && a !== null && b !== null && Math.abs((m.values[30] ?? NaN) - a) < 1e-9 && Math.abs((m.values[90] ?? NaN) - b) < 1e-9, detail: '东财16:00Z日K对齐 柱30=' + (m ? m.values[30] : null) + ' 期望=' + a }; })()",
  },
  {
    name: 'fc-weekly-then-monthly-symbol-switch',
    run: "(() => { __h.applyScenario({ symbol: '600519.SH', interval: '1w', mode: 'ready', sourceStyle: 'tencent' }); return __h.settleUntil(() => __h.hasLegends() && __h.info().interval === '1w' && __h.info().symbol === '600519.SH', 200).then(() => undefined); })()",
    expect: "(() => { const info = __h.info(); const m = info.outputs[0]; const mid = 15; const e = __h.expectedWindowAt('1w', 'tencent', '600519.SH', mid, 'mainFloatPct'); return { ok: info.interval === '1w' && m !== undefined && e !== null && Math.abs((m.values[mid] ?? NaN) - e) < 1e-9, detail: '周线W=5滚动柱15=' + (m ? m.values[mid] : null) + ' 期望=' + e }; })()",
  },
]

// Step 8 replaced by two chained checks inside final monthly step: run weekly expect first then switch monthly via an extra step (9 steps total is fine, keep 9 clear steps)
const weeklyStep = steps.pop() as { name: string; run: string; expect: string }
steps.push(weeklyStep)
steps.push({
  name: 'fc-monthly-symbol-switch-no-crosstalk',
  run: "(() => { __h.applyScenario({ symbol: '000001.SZ', interval: '1M', mode: 'ready', sourceStyle: 'tencent' }); return __h.settleUntil(() => __h.hasLegends() && __h.info().interval === '1M' && __h.info().symbol === '000001.SZ', 200).then(() => undefined); })()",
  expect: "(() => { const info = __h.info(); const m = info.outputs[0]; const eNew = __h.expectedWindowAt('1M', 'tencent', '000001.SZ', info.barCount - 1, 'mainFloatPct'); const eOld = __h.expectedWindowAt('1w', 'tencent', '600519.SH', info.barCount - 1, 'mainFloatPct'); return { ok: info.interval === '1M' && __h.legendCount() === 2 && !__h.anyNotice() && m !== undefined && eNew !== null && Math.abs((m.values[info.barCount - 1] ?? NaN) - eNew) < 1e-9, detail: '月线换标末值=' + (m ? m.values[info.barCount - 1] : null) + ' 新标期望=' + eNew + ' 参考旧=' + eOld }; })()",
})

harnessWindow.__uiHarness = {
  ready: (async () => {
    await settleUntil(() => hasLegends() && lastSnapshot?.outputs.length === 2, 220)
    return true
  })(),
  steps,
}
