/**
 * 「流通市值筹码集中度」（日频净吸筹口径，20/5 双窗口 + 双 diff 六线版）真实 Chrome harness。
 * 预置直接引用生产 floatChipConcentrationIndicatorDefinition（默认 window=20、shortWindow=5、smooth=1），
 * 前端链路走真实 useAuxSeries、dispatchIndicatorGroups、TvChart 与 zh 词典。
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
const LONG_W = 20
const SHORT_W = 5

type ScenarioMode = 'ready' | 'unsupported' | 'no-data' | 'fetch-failed'
type ChartInterval = '1d' | '1w' | '1M'
type SourceStyle = 'tencent' | 'eastmoney'
type FieldName = 'mainFloatPct' | 'r0FloatPct'
type SeriesTag = 'long' | 'short' | 'diff'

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
  for (let cursor = Date.UTC(2024, 9, 1); out.length < 540; cursor += DAY) {
    const dow = new Date(cursor).getUTCDay()
    if (dow === 0 || dow === 6) continue
    const i = out.length
    const open = 100 + Math.sin(i / 9) * 3 + i * 0.01
    const close = open + Math.cos(i / 5) * 0.5
    out.push({ openTime: cursor, closeTime: cursor + DAY - 1, open, high: Math.max(open, close) + 0.3, low: Math.min(open, close) - 0.3, close, volume: 10000 + i * 20 })
  }
  return out
})()

const LIVE_TARGET_DAY_MS = Date.parse('2026-12-21T00:00:00Z')
const LIVE_SHIFT_MS = LIVE_TARGET_DAY_MS - (DAILY_BARS[DAILY_BARS.length - 1]?.openTime ?? LIVE_TARGET_DAY_MS)

function shiftOf(symbol: string): number {
  if (symbol === '600519.SH') return 0
  if (symbol === '000001.SZ') return 0.05
  if (symbol === '600036.SH') return -0.03
  if (symbol === '510300.SH') return 0.04
  return 0.02
}

/** 多频叠加日频基础比例：让 20 日长窗口与 5 日短窗口都围绕 0 轴起伏并频繁交叉。 */
function dailyRatiosOf(symbol: string, live = false): { date: number; mainFloatPct: number; r0FloatPct: number }[] {
  const shift = shiftOf(symbol)
  return DAILY_BARS.map((b, i) => ({
    date: b.openTime + (live ? LIVE_SHIFT_MS : 0),
    mainFloatPct: Number((Math.sin(i / 7) * 0.08 + Math.cos(i / 2.6) * 0.14 + (i % 11 < 5 ? 0.03 : -0.03) + shift).toFixed(6)),
    r0FloatPct: Number((Math.cos(i / 8) * 0.06 + Math.sin(i / 3.1) * 0.11 + (i % 7 < 3 ? 0.02 : -0.02) + shift * 0.6).toFixed(6)),
  }))
}

function historyOf(symbol: string, live = false): FloatChipConcentrationHistory {
  return { symbol, status: 'ready', source: 'harness-fixture', live, points: dailyRatiosOf(symbol, live) }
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
    const d = new Date(orig.openTime + shiftMs)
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
      openTime: last.openTime, closeTime: last.openTime + duration - 1,
      open: first.open, high: Math.max(...list.map(b => b.high)), low: Math.min(...list.map(b => b.low)),
      close: last.close, volume: list.reduce((acc, b) => acc + b.volume, 0),
    }
  })
}

function barDayOf(bar: Kline): number {
  return Math.floor((bar.openTime + SH8) / DAY) * DAY
}

/** 独立参考：在 bars 轴先对齐日值再做窗口求和；tag='diff' 时返回短窗口滚动和减长窗口滚动和（smooth=1）。 */
function expectedWindowAt(interval: ChartInterval, sourceStyle: SourceStyle, symbol: string, barIndex: number, field: FieldName, tag: SeriesTag): number | null {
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
  const rollAt = (w: number): number | null => {
    if (barIndex < w - 1 || barIndex >= aligned.length) return null
    let sum = 0
    for (let j = barIndex - w + 1; j <= barIndex; j += 1) {
      const v = aligned[j]
      if (v === null) return null
      sum += v
    }
    return sum
  }
  const longV = rollAt(LONG_W)
  const shortV = rollAt(SHORT_W)
  if (tag === 'long') return longV
  if (tag === 'short') return shortV
  return shortV !== null && longV !== null ? shortV - longV : null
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
  const instances = useMemo<readonly IndicatorInstance[]>(() => [{ id: FC_ID, params: { window: LONG_W, shortWindow: SHORT_W, smooth: 1 } }], [])
  const auxKeys = useMemo(() => requiredAuxKeys(instances, 'cn', getDefinition), [instances])
  const auxState = useAuxSeries('cn', scenario.symbol, auxKeys, noHoldings, noActiveBuy, undefined, fetchFloatChip)
  const groups = useMemo(() => dispatchIndicatorGroups({
    klines: bars, instances, market: 'cn', symbol: scenario.symbol,
    aux: auxState.series, liveKeys: auxState.liveKeys, deps,
  }), [bars, instances, scenario.symbol, auxState.series, auxState.liveKeys])
  const subIndicators = useMemo(() => groups
    .filter(g => g.pane === 'sub')
    .map(g => {
      const noticeKey = g.auxEmptyKey !== undefined ? (auxState.emptyNoticeKeys?.[g.auxEmptyKey] ?? auxEmptyNoticeKey(g.auxEmptyKey)) : undefined
      return {
        key: g.key, title: g.title, outputs: g.outputs,
        ...(g.live !== undefined ? { live: g.live } : {}),
        ...(noticeKey !== undefined ? { emptyNotice: t(noticeKey) } : {}),
      }
    }), [groups, auxState.emptyNoticeKeys])

  const subGroups = groups.filter(g => g.pane === 'sub')
  lastSnapshot = {
    outputs: subGroups.flatMap(g => g.outputs.map(o => ({ key: o.key, values: [...o.values] }))),
    barCount: bars.length, request: auxState.request, symbol: scenario.symbol,
    interval: scenario.interval, sourceStyle: scenario.sourceStyle,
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
const LEGEND_PREFIXES = ['主力20:', '超大20:', '主短5:', '超短5:', '主力diff:', '超大diff:']
const legendCount = (): number => LEGEND_PREFIXES.reduce((s, p) => s + spanPrefixCount(p), 0)
const hasLegends = (): boolean => legendCount() === 6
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

const sixLineExpect = [
  "(interval, style, symbol, liveKeysExpected, tagName) => {",
  "  const info = __h.info();",
  "  if (info.outputs.length !== 6) return { ok: false, detail: tagName + ' 输出数=' + info.outputs.length };",
  "  const expectKeys = ['主力20', '超大20', '主短5', '超短5', '主力diff', '超大diff'];",
  "  const keysOk = info.outputs.every((o, i) => o.key === expectKeys[i]);",
  "  const specs = [['主力20', 'mainFloatPct', 'long'], ['超大20', 'r0FloatPct', 'long'], ['主短5', 'mainFloatPct', 'short'], ['超短5', 'r0FloatPct', 'short'], ['主力diff', 'mainFloatPct', 'diff'], ['超大diff', 'r0FloatPct', 'diff']];",
  "  const last = info.barCount - 1, mid = interval === '1M' ? Math.max(19, info.barCount - 3) : Math.floor(info.barCount * 0.6);",
  "  let valsOk = true; let detailVals = '';",
  "  for (let k = 0; k < 6; k += 1) {",
  "    const out = info.outputs[k];",
  "    const sp = specs[k];",
  "    const eLast = __h.expectedWindowAt(interval, style, symbol, last, sp[1], sp[2]);",
  "    const eMid = __h.expectedWindowAt(interval, style, symbol, mid, sp[1], sp[2]);",
  "    const vLast = out.values[last], vMid = out.values[mid];",
  "    const ok1 = eLast !== null && typeof vLast === 'number' && Math.abs(vLast - eLast) < 1e-9;",
  "    const ok2 = eMid !== null && typeof vMid === 'number' && Math.abs(vMid - eMid) < 1e-9;",
  "    if (!ok1 || !ok2) { valsOk = false; detailVals = sp[0] + ' 末=' + vLast + ' 期=' + eLast + ' 中=' + vMid + ' 期中=' + eMid; break; }",
  "  }",
  "  const diffId = info.outputs.every((o, k) => k < 4 || o.values.every((v, i) => {",
  "    const s = info.outputs[k - 2].values[i], l = info.outputs[k - 4].values[i];",
  "    if (s === undefined || l === undefined) return v === undefined;",
  "    return typeof v === 'number' && Math.abs(v - (s - l)) < 1e-9;",
  "  }));",
  "  return { ok: keysOk && valsOk && diffId && __h.legendCount() === 6 && info.liveKeys.length === liveKeysExpected, detail: tagName + ' keysOk=' + keysOk + ' 参考误差ok=' + valsOk + ' diff恒等=' + diffId + ' 图例数=' + __h.legendCount() + (detailVals ? ' ' + detailVals : '') };",
  "}",
].join('\n')

const wrapExpect = (argExpr: string): string => '(() => (' + sixLineExpect + ')(' + argExpr + '))()'

const steps = [
  {
    name: 'fc-stock-1d-six-lines-defaults-diff-cross-zero',
    run: "(() => { __h.applyScenario({ symbol: '600519.SH', interval: '1d', mode: 'ready', sourceStyle: 'tencent', live: false }); return __h.settleUntil(() => __h.hasLegends() && __h.info().outputs.length === 6, 200).then(() => undefined); })()",
    expect: wrapExpect("'1d', 'tencent', '600519.SH', 0, '1d默认20与5六线'"),
  },
  {
    name: 'fc-etf-ready-live-flag-six-lines',
    run: "(() => { __h.setSimNow(Date.parse('2026-12-21T10:30:00+08:00')); __h.applyScenario({ symbol: '510300.SH', interval: '1d', mode: 'ready', sourceStyle: 'tencent', live: true }); __h.triggerPoll(); return __h.settleUntil(() => __h.hasLegends() && __h.info().symbol === '510300.SH' && __h.info().liveKeys.length === 2, 200).then(() => undefined); })()",
    expect: "(() => { const r = (" + sixLineExpect + ")('1d', 'tencent', '510300.SH', 2, 'ETF与盘中徽标六线'); const info = __h.info(); return { ok: r.ok && info.liveProps === 1 && info.groupCount === 1, detail: r.detail + ' liveProps=' + info.liveProps }; })()",
  },
  {
    name: 'fc-index-unsupported-notice',
    run: "(() => { __h.setSimNow(null); __h.applyScenario({ symbol: '000300.SH', interval: '1d', mode: 'unsupported', sourceStyle: 'tencent', live: false }); return __h.settleUntil(() => __h.hasUnsupported() && __h.info().request === 'cn:000300.SH', 200).then(() => undefined); })()",
    expect: "(() => { const info = __h.info(); return { ok: __h.hasUnsupported() && !__h.hasNoData() && !__h.hasFetchFailed() && __h.legendCount() === 0 && info.outputs.length === 0 && info.groupCount === 1, detail: '指数不适用文案=true 图例=' + __h.legendCount() + ' 输出=' + info.outputs.length }; })()",
  },
  {
    name: 'fc-short-history-no-data-notice',
    run: "(() => { __h.applyScenario({ symbol: '001382.SZ', interval: '1d', mode: 'no-data', sourceStyle: 'tencent', live: false }); return __h.settleUntil(() => __h.hasNoData() && __h.info().request === 'cn:001382.SZ', 200).then(() => undefined); })()",
    expect: "(() => { const info = __h.info(); return { ok: __h.hasNoData() && !__h.hasUnsupported() && !__h.hasFetchFailed() && __h.legendCount() === 0 && info.outputs.length === 0, detail: '历史不足文案=true 图例=' + __h.legendCount() }; })()",
  },
  {
    name: 'fc-fetch-failed-notice',
    run: "(() => { __h.applyScenario({ symbol: '000001.SZ', interval: '1d', mode: 'fetch-failed', sourceStyle: 'tencent', live: false }); return __h.settleUntil(() => __h.hasFetchFailed() && __h.info().request === 'cn:000001.SZ' && __h.info().retryableKeys.length === 2, 200).then(() => undefined); })()",
    expect: "(() => { const info = __h.info(); return { ok: __h.hasFetchFailed() && __h.legendCount() === 0 && info.outputs.length === 0 && info.retryableKeys.length === 2, detail: '失败文案与30s重试状态 retryable=' + info.retryableKeys.length + ' 残留图例=' + __h.legendCount() }; })()",
  },
  {
    name: 'fc-fetch-failed-poll-recovers-six-lines',
    run: "(() => { __h.applyScenario({ mode: 'ready', live: false }); __h.triggerPoll(); return __h.settleUntil(() => __h.hasLegends() && !__h.hasFetchFailed() && __h.info().retryableKeys.length === 0, 200).then(() => undefined); })()",
    expect: wrapExpect("'1d', 'tencent', '000001.SZ', 0, '失败恢复后六线'"),
  },
  {
    name: 'fc-eastmoney-1d-exact-trading-day-six-lines',
    run: "(() => { __h.applyScenario({ symbol: '600036.SH', interval: '1d', mode: 'ready', sourceStyle: 'eastmoney', live: false }); return __h.settleUntil(() => __h.hasLegends() && __h.info().sourceStyle === 'eastmoney' && __h.info().symbol === '600036.SH', 200).then(() => undefined); })()",
    expect: wrapExpect("'1d', 'eastmoney', '600036.SH', 0, '东财日K六线对齐'"),
  },
  {
    name: 'fc-weekly-six-lines-no-future',
    run: "(() => { __h.applyScenario({ symbol: '600519.SH', interval: '1w', mode: 'ready', sourceStyle: 'tencent' }); return __h.settleUntil(() => __h.hasLegends() && __h.info().interval === '1w' && __h.info().symbol === '600519.SH', 200).then(() => undefined); })()",
    expect: wrapExpect("'1w', 'tencent', '600519.SH', 0, '周线六线20与5'"),
  },
  {
    name: 'fc-monthly-symbol-switch-no-crosstalk',
    run: "(() => { __h.applyScenario({ symbol: '000001.SZ', interval: '1M', mode: 'ready', sourceStyle: 'tencent' }); return __h.settleUntil(() => __h.hasLegends() && __h.info().interval === '1M' && __h.info().symbol === '000001.SZ', 200).then(() => undefined); })()",
    expect: wrapExpect("'1M', 'tencent', '000001.SZ', 0, '月线换标六线无串图'"),
  },
]

harnessWindow.__uiHarness = {
  ready: (async () => {
    await settleUntil(() => hasLegends() && lastSnapshot?.outputs.length === 6, 220)
    return true
  })(),
  steps,
}
