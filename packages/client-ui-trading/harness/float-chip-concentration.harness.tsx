/**
 * 「流通市值筹码集中度」双副图（上方 4 条均值线副图 + 独立下方 2 条 diff 副图）真实 Chrome harness。
 * 两个生产预置同时挂载、声明同一组 aux 键，验证共享一次底层取数；
 * step 1 截图单独呈现原预置（用户升级后未新增按钮时的直接画面），step 2 起呈现上下双副图组合。
 */
import { createElement, useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../../dsh-i18n/src/ui/tokens.css'
import type { FloatChipConcentrationHistory } from '@dshtrading/api'
import { createIndicatorRegistry, floatChipConcentrationIndicatorDefinition, floatChipDiffIndicatorDefinition } from '@dshtrading/indicators'
import type { IndicatorDefinition, IndicatorInstance, Kline } from '@dshtrading/indicators'
import { TvChart, toBar } from '../src/client/TvChart.tsx'
import { dispatchIndicatorGroups } from '../src/client/indicator-dispatch.ts'
import { auxEmptyNoticeKey, requiredAuxKeys } from '../src/client/aux-series.ts'
import type { FloatChipFetcher } from '../src/client/aux-series.ts'
import { useAuxSeries } from '../src/client/useAuxSeries.ts'
import { zh } from '../src/client/locales.ts'
import type { MarketLocaleKey } from '../src/client/contract.ts'

const CONC_ID = 'float-chip-concentration'
const DIFF_ID = 'float-chip-diff'
const DAY = 86_400_000
const SH8 = 8 * 3_600_000
const LONG_W = 20
const SHORT_W = 5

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
  readonly bothPanes?: boolean
}

let config: ScenarioState = { symbol: '001201.SZ', interval: '1d', mode: 'ready', sourceStyle: 'tencent', live: false, bothPanes: false }
const NATIVE_NOW = Date.now.bind(Date)
let simNowMs: number | null = null
Date.now = () => (simNowMs !== null ? simNowMs : NATIVE_NOW())
let scenarioSetter: ((next: ScenarioState) => void) | null = null

const registry = createIndicatorRegistry()
registry.register(floatChipConcentrationIndicatorDefinition)
registry.register(floatChipDiffIndicatorDefinition)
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
  if (symbol === '001201.SZ') return 0
  if (symbol === '600519.SH') return 0.02
  if (symbol === '000001.SZ') return -0.02
  if (symbol === '510300.SH') return 0.015
  return 0.01
}

/** 分段吸筹/派发 regime + 少量日内噪声：均值线平滑呈现趋势切换与金叉死叉，贴近真实资金流均值形态。 */
function dailyRatiosOf(symbol: string, live = false): { date: number; mainFloatPct: number; r0FloatPct: number }[] {
  const shift = shiftOf(symbol)
  return DAILY_BARS.map((b, i) => {
    const regimeM = Math.sin(i / 22) * 0.14 + Math.sin(i / 7.5) * 0.03
    const regimeR = Math.cos(i / 26) * 0.12 + Math.cos(i / 9.2) * 0.025
    return {
      date: b.openTime + (live ? LIVE_SHIFT_MS : 0),
      mainFloatPct: Number((regimeM + ((i % 5) - 2) * 0.012 + shift).toFixed(6)),
      r0FloatPct: Number((regimeR + ((i % 4) - 1.5) * 0.01 + shift * 0.6).toFixed(6)),
    }
  })
}

function historyOf(symbol: string, live = false): FloatChipConcentrationHistory {
  return { symbol, status: 'ready', source: 'harness-fixture', live, points: dailyRatiosOf(symbol, live) }
}

function aggregateBars(interval: ChartInterval, sourceStyle: SourceStyle, shiftMs = 0): Kline[] {
  const offset = sourceStyle === 'eastmoney' ? SH8 : 0
  const daily: Kline[] = DAILY_BARS.map(bar => ({ ...bar, openTime: bar.openTime + shiftMs - offset, closeTime: bar.openTime + shiftMs - offset + DAY - 1 }))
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
    return { openTime: last.openTime, closeTime: last.openTime + duration - 1, open: first.open, high: Math.max(...list.map(b => b.high)), low: Math.min(...list.map(b => b.low)), close: last.close, volume: list.reduce((acc, b) => acc + b.volume, 0) }
  })
}

function barDayOf(bar: Kline): number { return Math.floor((bar.openTime + SH8) / DAY) * DAY }

/** 独立参考：窗口均值（rolling mean）与 5均值 − 20均值（kind: longMean / shortMean / diff）。 */
function expectedMeanAt(interval: ChartInterval, sourceStyle: SourceStyle, symbol: string, barIndex: number, field: FieldName, kind: 'longMean' | 'shortMean' | 'diff'): number | null {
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
  const meanAt = (w: number): number | null => {
    if (barIndex < w - 1 || barIndex >= aligned.length) return null
    let s = 0
    for (let j = barIndex - w + 1; j <= barIndex; j += 1) {
      const v = aligned[j]
      if (v === null) return null
      s += v
    }
    return s / w
  }
  const lm = meanAt(LONG_W), sm = meanAt(SHORT_W)
  if (kind === 'longMean') return lm
  if (kind === 'shortMean') return sm
  return lm !== null && sm !== null ? sm - lm : null
}

const fetchCallsBySymbol: Record<string, number> = {}
const fetchFloatChip: FloatChipFetcher = async (_market, symbol) => {
  fetchCallsBySymbol[symbol] = (fetchCallsBySymbol[symbol] ?? 0) + 1
  if (config.mode === 'fetch-failed') return undefined
  if (config.mode === 'unsupported') return { symbol, status: 'unavailable', reason: 'unsupported-symbol', source: 'harness-fixture', points: [] }
  if (config.mode === 'no-data') return { symbol, status: 'unavailable', reason: 'no-valid-history', source: 'harness-fixture', points: [] }
  return historyOf(symbol, config.live === true)
}
const noHoldings = async () => undefined
const noActiveBuy = async () => undefined

interface RenderSnapshot {
  readonly groups: Array<{ id: string; title: string; outputs: Array<{ key: string; values: Array<number | undefined> }> }>
  readonly barCount: number
  readonly request: string
  readonly symbol: string
  readonly interval: string
  readonly sourceStyle: string
  readonly retryableKeys: readonly string[]
  readonly liveKeys: readonly string[]
  readonly liveProps: number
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
  const instances = useMemo<readonly IndicatorInstance[]>(() => {
    const mainInst: IndicatorInstance = { id: CONC_ID, params: { window: LONG_W, shortWindow: SHORT_W, smooth: 1 } }
    const diffInst: IndicatorInstance = { id: DIFF_ID, params: { window: LONG_W, shortWindow: SHORT_W, smooth: 1 } }
    return scenario.bothPanes === false ? [mainInst] : [mainInst, diffInst]
  }, [scenario.bothPanes])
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
    groups: subGroups.map(g => ({ id: g.id, title: g.title, outputs: g.outputs.map(o => ({ key: o.key, values: [...o.values] })) })),
    barCount: bars.length, request: auxState.request, symbol: scenario.symbol,
    interval: scenario.interval, sourceStyle: scenario.sourceStyle,
    retryableKeys: [...(auxState.retryableKeys ?? [])], liveKeys: [...auxState.liveKeys],
    liveProps: subIndicators.filter(g => g.live === true).length,
  }

  return (
    <div style={{ width: '1120px', height: '860px', padding: 12, boxSizing: 'border-box', background: '#ffffff', fontFamily: 'system-ui, sans-serif' }}>
      <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6, color: '#334155' }}>{'双副图展示 · ' + scenario.sourceStyle + ' · ' + scenario.symbol + ' · ' + scenario.interval + ' · ' + (scenario.bothPanes === false ? '仅集中度副图' : '集中度 + 净吸筹diff') + ' · ' + scenario.mode}</div>
      <div style={{ width: '1096px', height: '820px' }}>
        <TvChart
          bars={tvBars}
          dataKey={'cn:' + scenario.sourceStyle + ':' + scenario.symbol + ':' + scenario.interval + ':' + String(scenario.bothPanes) + ':' + scenario.mode}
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
host.style.height = '860px'
host.style.margin = '0'
createRoot(host).render(createElement(FcHarnessApp))

const rootEl = (): HTMLElement => document.getElementById('root') as HTMLElement
const spanPrefixCount = (prefix: string): number => Array.from(rootEl().querySelectorAll('span')).filter(el => (el.textContent ?? '').startsWith(prefix)).length
const pageText = (): string => rootEl().textContent ?? ''
const concLegendCount = (): number => ['主力20:', '超大20:', '主短5:', '超短5:'].reduce((s, p) => s + spanPrefixCount(p), 0)
const diffLegendCount = (): number => ['主力diff:', '超大diff:'].reduce((s, p) => s + spanPrefixCount(p), 0)
const hasConcLegends = (): boolean => concLegendCount() === 4
const hasBothLegends = (): boolean => concLegendCount() === 4 && diffLegendCount() === 2
const hasUnsupported = (): boolean => pageText().includes(zh['indicator.auxEmpty.cnFloatChipUnsupported'])
const hasNoData = (): boolean => pageText().includes(zh['indicator.auxEmpty.cnFloatChipNoData'])
const hasFetchFailed = (): boolean => pageText().includes(zh['indicator.auxEmpty.cnFloatChipFetchFailed'])
const anyNotice = (): boolean => hasUnsupported() || hasNoData() || hasFetchFailed()
const applyScenario = (patch: Partial<ScenarioState>): void => { config = { ...config, ...patch }; scenarioSetter?.(config) }
const setSimNow = (value: number | null): void => { simNowMs = value }
const triggerPoll = (): void => { document.dispatchEvent(new Event('visibilitychange')) }
const fetchCallsOf = (symbol: string): number => fetchCallsBySymbol[symbol] ?? 0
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

interface CheckResult { ok: boolean; detail: string }

function checkDual(interval: ChartInterval, style: SourceStyle, symbol: string, expectBoth: boolean, expectFetchCallsOnce: boolean, tag: string): CheckResult {
  const info = lastSnapshot
  if (info === null) return { ok: false, detail: tag + ' snapshot 为空' }
  const expGroupCount = expectBoth ? 2 : 1
  if (info.groups.length !== expGroupCount) return { ok: false, detail: tag + ' 副图组数=' + String(info.groups.length) + ' 预期=' + String(expGroupCount) }
  const g0 = info.groups[0]
  const g1 = info.groups[1]
  if (g0 === undefined || g0.id !== CONC_ID || (expectBoth && (g1 === undefined || g1.id !== DIFF_ID))) {
    return { ok: false, detail: tag + ' 组id顺序不对 ' + info.groups.map(g => g.id).join(',') }
  }
  const wantKeys0 = ['主力20', '超大20', '主短5', '超短5']
  const keys0 = g0.outputs.length === 4 && g0.outputs.every((o, i) => o.key === wantKeys0[i])
  const keys1 = !expectBoth || (g1 !== undefined && g1.outputs.length === 2 && g1.outputs[0]?.key === '主力diff' && g1.outputs[1]?.key === '超大diff')
  const last = info.barCount - 1
  const mid = interval === '1M' ? Math.max(19, info.barCount - 3) : Math.floor(info.barCount * 0.6)
  const specs0: Array<[string, FieldName, 'longMean' | 'shortMean']> = [['主力20', 'mainFloatPct', 'longMean'], ['超大20', 'r0FloatPct', 'longMean'], ['主短5', 'mainFloatPct', 'shortMean'], ['超短5', 'r0FloatPct', 'shortMean']]
  let valsOk = keys0 && keys1
  let why = ''
  for (let k = 0; k < 4 && valsOk; k += 1) {
    const out = g0.outputs[k]
    const sp = specs0[k]
    if (out === undefined || sp === undefined) { valsOk = false; why = '输出缺失@' + String(k); break }
    const eL = expectedMeanAt(interval, style, symbol, last, sp[1], sp[2])
    const eM = expectedMeanAt(interval, style, symbol, mid, sp[1], sp[2])
    const vL = out.values[last]
    const vM = out.values[mid]
    if (!(eL !== null && typeof vL === 'number' && Math.abs(vL - eL) < 1e-9 && eM !== null && typeof vM === 'number' && Math.abs(vM - eM) < 1e-9)) {
      valsOk = false; why = sp[0] + ' 末=' + String(vL) + ' 期=' + String(eL) + ' 中=' + String(vM) + ' 期中=' + String(eM)
    }
  }
  let diffOk = true
  if (expectBoth && g1 !== undefined) {
    for (let k = 0; k < 2 && diffOk; k += 1) {
      const field: FieldName = k === 0 ? 'mainFloatPct' : 'r0FloatPct'
      const dOut = g1.outputs[k]
      if (dOut === undefined) { diffOk = false; break }
      for (let i = 0; i < info.barCount; i += 1) {
        const sv = g0.outputs[k + 2]?.values[i]
        const lv = g0.outputs[k]?.values[i]
        const dv = dOut.values[i]
        if (sv === undefined || lv === undefined) {
          if (dv !== undefined) { diffOk = false; why = '预热不同步@' + String(i); break }
          continue
        }
        const ref = expectedMeanAt(interval, style, symbol, i, field, 'diff')
        if (dv === undefined || ref === null || Math.abs(dv - ref) >= 1e-9 || Math.abs(dv - (sv - lv)) > 1e-9) {
          diffOk = false; why = 'diff不等@' + String(i) + ' val=' + String(dv) + ' ref=' + String(ref); break
        }
      }
    }
  }
  const legendsOk = expectBoth ? (concLegendCount() === 4 && diffLegendCount() === 2) : (concLegendCount() === 4 && diffLegendCount() === 0)
  const fcOk = !expectFetchCallsOnce || fetchCallsOf(symbol) === 1
  return { ok: valsOk && diffOk && legendsOk && fcOk && !anyNotice(), detail: tag + ' 组数=' + String(info.groups.length) + ' 均值参考ok=' + String(valsOk) + ' 跨副图diff恒等=' + String(diffOk) + ' 上下图例=' + String(concLegendCount()) + '+' + String(diffLegendCount()) + ' 底层请求次数=' + String(fetchCallsOf(symbol)) + (why !== '' ? ' ' + why : '') }
}
const harnessWindow = window as unknown as Record<string, unknown>
harnessWindow.__h = {
  spanPrefixCount, pageText, concLegendCount, diffLegendCount, hasConcLegends, hasBothLegends,
  hasUnsupported, hasNoData, hasFetchFailed, anyNotice,
  applyScenario, setSimNow, triggerPoll, settleUntil, expectedMeanAt, fetchCallsOf, checkDual,
  info: () => lastSnapshot,
}

const steps = [
  {
    name: 'fc-main-only-four-smooth-mean-lines',
    run: "(() => { __h.applyScenario({ symbol: '001201.SZ', interval: '1d', mode: 'ready', sourceStyle: 'tencent', live: false, bothPanes: false }); return __h.settleUntil(() => __h.hasConcLegends() && __h.info().groups.length === 1, 200).then(() => undefined); })()",
    expect: "(() => __h.checkDual('1d', 'tencent', '001201.SZ', false, true, '仅集中度四均值线'))()",
  },
  {
    name: 'fc-stacked-dual-panes-share-one-fetch',
    run: "(() => { __h.applyScenario({ symbol: '600519.SH', interval: '1d', mode: 'ready', sourceStyle: 'tencent', live: false, bothPanes: true }); return __h.settleUntil(() => __h.hasBothLegends() && __h.info().symbol === '600519.SH' && __h.info().groups.length === 2, 200).then(() => undefined); })()",
    expect: "(() => __h.checkDual('1d', 'tencent', '600519.SH', true, true, '上下双副图共享单次取数'))()",
  },
  {
    name: 'fc-stacked-etf-live-badges',
    run: "(() => { __h.setSimNow(Date.parse('2026-12-21T10:30:00+08:00')); __h.applyScenario({ symbol: '510300.SH', interval: '1d', mode: 'ready', sourceStyle: 'tencent', live: true, bothPanes: true }); __h.triggerPoll(); return __h.settleUntil(() => __h.hasBothLegends() && __h.info().symbol === '510300.SH' && __h.info().liveKeys.length === 2, 200).then(() => undefined); })()",
        expect: "(() => { const r = __h.checkDual('1d', 'tencent', '510300.SH', true, false, '双副图盘中徽标'); return { ok: r.ok && __h.info().liveProps === 2, detail: r.detail + ' live副图数=' + __h.info().liveProps }; })()",
  },
  {
    name: 'fc-stacked-index-unsupported-both-panes-clean',
    run: "(() => { __h.setSimNow(null); __h.applyScenario({ symbol: '000300.SH', interval: '1d', mode: 'unsupported', sourceStyle: 'tencent', live: false, bothPanes: true }); return __h.settleUntil(() => __h.hasUnsupported() && __h.info().request === 'cn:000300.SH', 200).then(() => undefined); })()",
    expect: "(() => { const info = __h.info(); return { ok: __h.hasUnsupported() && info.groups.length === 2 && info.groups.every(g => g.outputs.length === 0) && __h.concLegendCount() === 0 && __h.diffLegendCount() === 0, detail: '双副图均显示不适用且无曲线 组数=' + info.groups.length }; })()",
  },
  {
    name: 'fc-stacked-no-data-notice',
    run: "(() => { __h.applyScenario({ symbol: '001382.SZ', interval: '1d', mode: 'no-data', sourceStyle: 'tencent', live: false, bothPanes: true }); return __h.settleUntil(() => __h.hasNoData() && __h.info().request === 'cn:001382.SZ', 200).then(() => undefined); })()",
    expect: "(() => { const info = __h.info(); return { ok: __h.hasNoData() && !__h.hasUnsupported() && __h.concLegendCount() === 0 && __h.diffLegendCount() === 0, detail: '双副图历史不足文案正常 组数=' + info.groups.length }; })()",
  },
  {
    name: 'fc-stacked-fetch-failed-notice',
    run: "(() => { __h.applyScenario({ symbol: '000001.SZ', interval: '1d', mode: 'fetch-failed', sourceStyle: 'tencent', live: false, bothPanes: true }); return __h.settleUntil(() => __h.hasFetchFailed() && __h.info().request === 'cn:000001.SZ' && __h.info().retryableKeys.length === 2, 200).then(() => undefined); })()",
    expect: "(() => { const info = __h.info(); return { ok: __h.hasFetchFailed() && info.groups.every(g => g.outputs.length === 0) && info.retryableKeys.length === 2, detail: '双副图失败文案+30s重试状态正常 retryable=' + info.retryableKeys.length }; })()",
  },
  {
    name: 'fc-stacked-failed-poll-recovers',
    run: "(() => { __h.applyScenario({ symbol: '600519.SH', mode: 'ready', live: false }); __h.triggerPoll(); return __h.settleUntil(() => __h.hasBothLegends() && !__h.hasFetchFailed() && __h.info().retryableKeys.length === 0, 200).then(() => undefined); })()",
    expect: "(() => __h.checkDual('1d', 'tencent', '600519.SH', true, false, '轮询恢复双副图'))()",
  },
  {
    name: 'fc-stacked-eastmoney-1d-exact',
    run: "(() => { __h.applyScenario({ symbol: '600036.SH', interval: '1d', mode: 'ready', sourceStyle: 'eastmoney', live: false }); return __h.settleUntil(() => __h.hasBothLegends() && __h.info().sourceStyle === 'eastmoney' && __h.info().symbol === '600036.SH', 200).then(() => undefined); })()",
    expect: "(() => __h.checkDual('1d', 'eastmoney', '600036.SH', true, true, '东财时间戳双副图'))()",
  },
  {
    name: 'fc-stacked-weekly-and-monthly',
    run: "(() => { __h.applyScenario({ symbol: '600519.SH', interval: '1w', mode: 'ready', sourceStyle: 'tencent' }); return __h.settleUntil(() => __h.hasBothLegends() && __h.info().interval === '1w', 200).then(() => undefined); })()",
    expect: "(() => __h.checkDual('1w', 'tencent', '600519.SH', true, false, '周线双副图'))()",
  },
  {
    name: 'fc-stacked-monthly-switch-clean',
    run: "(() => { __h.applyScenario({ symbol: '002594.SZ', interval: '1M', mode: 'ready', sourceStyle: 'tencent' }); return __h.settleUntil(() => __h.hasBothLegends() && __h.info().interval === '1M' && __h.info().symbol === '002594.SZ', 200).then(() => undefined); })()",
    expect: "(() => __h.checkDual('1M', 'tencent', '002594.SZ', true, true, '月线换标双副图'))()",
  },
]

harnessWindow.__uiHarness = {
  ready: (async () => {
    await settleUntil(() => hasConcLegends() && lastSnapshot?.groups.length === 1, 220)
    return true
  })(),
  steps,
}
