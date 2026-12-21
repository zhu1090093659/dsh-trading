/**
 * 「流通市值筹码集中度」副图的组件级真实 Chrome harness（scripts/ui-component-check.mjs 装载）。
 *
 * 数据面自桩不依赖网络，但预置直接引用 @dshtrading/indicators 的生产 holderFloatConcentrationIndicatorDefinition
 * （不本地复写 computeAux）；客户端链路全部走生产实现：真实 useAuxSeries、dispatchIndicatorGroups、
 * TvChart 与 zh 词典。K 线采用真实连接器形态：腾讯日 K openTime 为 UTC 交易日零点，东财日 K 为
 * UTC 交易日零点 - 8h，周/月 K openTime 为该周期最后一个交易日的 openTime（周 closeTime = open + 7d - 1）。
 * 所有 DOM 查询限定在 #root 内（避开 runner 内联脚本源码），detail 为单行字符串。
 */
import { createElement, useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../../dsh-i18n/src/ui/tokens.css'
import type { HolderFloatConcentrationHistory, HolderFloatConcentrationPoint } from '@dshtrading/api'
import { createIndicatorRegistry, holderFloatConcentrationIndicatorDefinition } from '@dshtrading/indicators'
import type { IndicatorDefinition, IndicatorInstance, Kline } from '@dshtrading/indicators'
import { TvChart, toBar } from '../src/client/TvChart.tsx'
import { dispatchIndicatorGroups } from '../src/client/indicator-dispatch.ts'
import { auxEmptyNoticeKey, requiredAuxKeys } from '../src/client/aux-series.ts'
import type { HolderFloatFetcher } from '../src/client/aux-series.ts'
import { useAuxSeries } from '../src/client/useAuxSeries.ts'
import { zh } from '../src/client/locales.ts'
import type { MarketLocaleKey } from '../src/client/contract.ts'

const HOLDER_ID = 'holder-float-concentration'
const DAY = 86_400_000
const SHANGHAI_OFFSET = 8 * 3_600_000
const STOCK_SYMBOL = '600519.SH'
const OTHER_STOCK_SYMBOL = '000001.SZ'
const EASTMONEY_SYMBOL = '600036.SH'

type ScenarioMode = 'ready' | 'not-stock' | 'no-holders' | 'fetch-failed'
type ChartInterval = '1d' | '1w' | '1M'
type SourceStyle = 'tencent' | 'eastmoney'
type HolderField = 'instFloatPct' | 'baseFloatPct' | 'freeInstPct' | 'northFloatPct'

interface ScenarioState {
  readonly symbol: string
  readonly interval: ChartInterval
  readonly mode: ScenarioMode
  readonly sourceStyle: SourceStyle
}

let config: ScenarioState = { symbol: STOCK_SYMBOL, interval: '1d', mode: 'ready', sourceStyle: 'tencent' }
let scenarioSetter: ((next: ScenarioState) => void) | null = null

if (holderFloatConcentrationIndicatorDefinition.id !== HOLDER_ID) throw new Error('holder definition id mismatch')
const registry = createIndicatorRegistry()
registry.register(holderFloatConcentrationIndicatorDefinition)
const getDefinition = (id: string): IndicatorDefinition | undefined => registry.get(id)
const clampParams = (entry: IndicatorDefinition, params: Record<string, number>): Record<string, number> => registry.clampParams(entry, params)
const instanceKey = (instance: IndicatorInstance): string => registry.instanceKey(instance)
const deps = { getDefinition, clampParams, instanceKey }
const t = (key: MarketLocaleKey): string => zh[key]

/** 120 个交易日（2026-07-01 起跳过周末，UTC 零点）的原始日 K，作为日/周/月 K 与参考对齐的事实源。 */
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

/** 8 个公告生效日所在的交易日下标（覆盖 120 个交易日区间，首点前 10 根与各点间均有历史柱）。 */
const POINT_BARS: readonly number[] = [10, 24, 38, 52, 66, 80, 94, 108]

interface HolderStep { readonly inst: number; readonly base: number; readonly free: number; readonly north: number }
const HOLDER_STEPS: readonly HolderStep[] = [
  { inst: 11.2, base: 21.4, free: 8.6, north: 2.7 },
  { inst: 12.6, base: 22.1, free: 9.9, north: 2.9 },
  { inst: 13.4, base: 23.3, free: 10.8, north: 3.1 },
  { inst: 14.8, base: 24.0, free: 11.6, north: 3.4 },
  { inst: 15.3, base: 25.2, free: 12.7, north: 3.8 },
  { inst: 16.1, base: 26.5, free: 13.5, north: 4.0 },
  { inst: 17.4, base: 27.1, free: 14.2, north: 4.3 },
  { inst: 18.2, base: 28.6, free: 15.4, north: 4.6 },
]

function shiftOf(symbol: string): number {
  if (symbol === STOCK_SYMBOL) return 0
  if (symbol === OTHER_STOCK_SYMBOL) return 5
  if (symbol === EASTMONEY_SYMBOL) return 2
  return 1
}

/** 符合冻结类型的 ready 历史：8 个公告生效日阶梯点（UTC 00:00 ms），相邻点四值均不同。 */
function holderHistoryOf(symbol: string): HolderFloatConcentrationHistory {
  const shift = shiftOf(symbol)
  return {
    symbol,
    status: 'ready',
    source: 'harness-fixture',
    latestReportDate: '2026-06-30',
    latestNoticeDate: '2026-08-25',
    points: POINT_BARS.map((barIndex, stepIndex) => {
      const step = HOLDER_STEPS[stepIndex] as HolderStep
      const bar = DAILY_BARS[barIndex] as Kline
      return {
        date: bar.openTime,
        instFloatPct: Number((step.inst + shift).toFixed(4)),
        baseFloatPct: Number((step.base + shift).toFixed(4)),
        freeInstPct: Number((step.free + shift).toFixed(4)),
        northFloatPct: Number((step.north + shift).toFixed(4)),
      }
    }),
  }
}

function rawPoint(symbol: string, stepIndex: number, field: HolderField): number | null {
  const point = holderHistoryOf(symbol).points[stepIndex]
  if (point === undefined) return null
  const value = point[field]
  return Number.isFinite(value) ? value : null
}

/** 按连接器时间戳形态构造 K 线：腾讯日 K openTime 为 UTC 交易日零点，东财为减 8h；周/月取组内最后交易日 openTime。 */
function aggregateBars(interval: ChartInterval, sourceStyle: SourceStyle): Kline[] {
  const offset = sourceStyle === 'eastmoney' ? SHANGHAI_OFFSET : 0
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

/** K 线所属上海交易日（UTC 00:00）：先加 8h 再向下取日，兼容腾讯零点与东财 -8h 两种形态。 */
function barDayOf(bar: Kline): number {
  return Math.floor((bar.openTime + SHANGHAI_OFFSET) / DAY) * DAY
}

/** 独立参考对齐：取最后一个 point.date <= barDay 的阶梯点字段值（不调用生产 computeAux / alignAuxToBars）。 */
function expectedAtBar(interval: ChartInterval, sourceStyle: SourceStyle, symbol: string, barIndex: number, field: HolderField): { value: number } | null {
  const bars = aggregateBars(interval, sourceStyle)
  const bar = bars[barIndex]
  if (bar === undefined) return null
  const day = barDayOf(bar)
  let hit: HolderFloatConcentrationPoint | null = null
  for (const point of holderHistoryOf(symbol).points) {
    if (point.date <= day) hit = point
  }
  return hit === null ? null : { value: hit[field] }
}

function findWeeklySensitiveIndex(symbol: string): { index: number; cur: number; next: number; barDay: number; futurePointDate: number } | null {
  const bars = aggregateBars('1w', 'tencent')
  const points = holderHistoryOf(symbol).points
  for (let m = 1; m < bars.length - 1; m += 1) {
    const bar = bars[m]
    if (bar === undefined) continue
    const day = barDayOf(bar)
    const cur = expectedAtBar('1w', 'tencent', symbol, m, 'instFloatPct')
    const next = expectedAtBar('1w', 'tencent', symbol, m + 1, 'instFloatPct')
    const future = points.find(point => point.date > day)
    if (cur === null || next === null || future === undefined) continue
    if (Math.abs(cur.value - next.value) < 1e-6) continue
    return { index: m, cur: cur.value, next: next.value, barDay: day, futurePointDate: future.date }
  }
  return null
}

const fetchHolder: HolderFloatFetcher = async (_market, symbol) => {
  if (config.mode === 'fetch-failed') return undefined
  if (config.mode === 'not-stock') {
    return { symbol, status: 'unavailable', reason: 'not-a-share-stock', source: 'harness-fixture', points: [] }
  }
  if (config.mode === 'no-holders') {
    return { symbol, status: 'unavailable', reason: 'no-disclosed-holders', source: 'harness-fixture', points: [] }
  }
  return holderHistoryOf(symbol)
}
const noHoldings = async () => undefined
const noActiveBuy = async () => undefined

interface RenderSnapshot {
  readonly title: string
  readonly groupCount: number
  readonly outputs: Array<{ key: string; values: Array<number | undefined>; readoutOnly: boolean }>
  readonly subOutputCount: number
  readonly barCount: number
  readonly request: string
  readonly symbol: string
  readonly interval: string
  readonly sourceStyle: string
  readonly retryableKeys: readonly string[]
  readonly emptyNoticeKeys: Readonly<Record<string, string>>
  readonly hasEmptyNotice: boolean
  readonly seriesKeys: readonly string[]
}
let lastSnapshot: RenderSnapshot | null = null

interface FailedSnapshot {
  readonly seen: boolean
  readonly notice: boolean
  readonly legendCount: number
  readonly outputs: number
  readonly retryable: number
}
let failedSnapshot: FailedSnapshot | null = null

function HolderHarnessApp() {
  const [scenario, setScenarioState] = useState<ScenarioState>(() => ({ ...config }))
  useEffect(() => {
    scenarioSetter = next => setScenarioState({ ...next })
    return () => { scenarioSetter = null }
  }, [])

  const bars = useMemo(() => aggregateBars(scenario.interval, scenario.sourceStyle), [scenario.interval, scenario.sourceStyle])
  const tvBars = useMemo(() => bars.map(toBar), [bars])
  const instances = useMemo<readonly IndicatorInstance[]>(() => [{ id: HOLDER_ID, params: {} }], [])
  const auxKeys = useMemo(() => requiredAuxKeys(instances, 'cn', getDefinition), [instances])
  const auxState = useAuxSeries('cn', scenario.symbol, auxKeys, noHoldings, noActiveBuy, undefined, fetchHolder)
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
      const dynamicKey = g.auxEmptyKey !== undefined ? auxState.emptyNoticeKeys?.[g.auxEmptyKey] : undefined
      const noticeKey = g.auxEmptyKey !== undefined ? (dynamicKey ?? auxEmptyNoticeKey(g.auxEmptyKey)) : undefined
      return {
        key: g.key,
        title: g.title,
        outputs: g.outputs.filter(o => o.readoutOnly !== true),
        ...(g.live !== undefined ? { live: g.live } : {}),
        ...(noticeKey !== undefined ? { emptyNotice: t(noticeKey) } : {}),
      }
    }), [groups, auxState.emptyNoticeKeys])

  const subGroups = groups.filter(g => g.pane === 'sub')
  const firstGroup = subGroups[0]
  lastSnapshot = {
    title: firstGroup?.title ?? '',
    groupCount: subGroups.length,
    outputs: subGroups.flatMap(g => g.outputs.map(o => ({ key: o.key, values: [...o.values], readoutOnly: o.readoutOnly === true }))),
    subOutputCount: subIndicators.reduce((acc, g) => acc + g.outputs.length, 0),
    barCount: bars.length,
    request: auxState.request,
    symbol: scenario.symbol,
    interval: scenario.interval,
    sourceStyle: scenario.sourceStyle,
    retryableKeys: [...(auxState.retryableKeys ?? [])],
    emptyNoticeKeys: { ...(auxState.emptyNoticeKeys ?? {}) },
    hasEmptyNotice: subIndicators.some(g => g.emptyNotice !== undefined),
    seriesKeys: Object.keys(auxState.series),
  }

  const label = scenario.sourceStyle + ' · ' + scenario.symbol + ' · ' + scenario.interval + ' · ' + scenario.mode
  return (
    <div style={{ width: '1120px', height: '740px', padding: 12, boxSizing: 'border-box', background: '#ffffff', fontFamily: 'system-ui, sans-serif' }}>
      <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6, color: '#334155' }}>{'流通市值筹码集中度 · ' + label}</div>
      <div style={{ width: '1096px', height: '700px' }}>
        <TvChart
          bars={tvBars}
          dataKey={'cn:' + scenario.sourceStyle + ':' + scenario.symbol + ':' + scenario.interval}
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
createRoot(host).render(createElement(HolderHarnessApp))

const rootEl = (): HTMLElement => document.getElementById('root') as HTMLElement
const spanWithPrefix = (prefix: string): Element | undefined => Array.from(rootEl().querySelectorAll('span')).find(el => (el.textContent ?? '').startsWith(prefix))
const spanPrefixCount = (prefix: string): number => Array.from(rootEl().querySelectorAll('span')).filter(el => (el.textContent ?? '').startsWith(prefix)).length
const pageText = (): string => rootEl().textContent ?? ''
const hasHolderLegends = (): boolean => spanWithPrefix('前十机构流通市值%:') !== undefined && spanWithPrefix('前十底仓流通市值%:') !== undefined && spanWithPrefix('浮筹前十机构占比%:') !== undefined
const hasNotStockNotice = (): boolean => pageText().includes(zh['indicator.auxEmpty.holdMvNotStock'])
const hasNoDataNotice = (): boolean => pageText().includes(zh['indicator.auxEmpty.holdMvNoData'])
const hasFetchFailedNotice = (): boolean => pageText().includes(zh['indicator.auxEmpty.holdMvFetchFailed'])
const hasAnyEmptyNotice = (): boolean => hasNotStockNotice() || hasNoDataNotice() || hasFetchFailedNotice()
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
const pointBarIndexes = (): readonly number[] => [...POINT_BARS]
const barOpenTime = (interval: ChartInterval, sourceStyle: SourceStyle, barIndex: number): number | null => aggregateBars(interval, sourceStyle)[barIndex]?.openTime ?? null
const setFailedState = (next: FailedSnapshot): void => { failedSnapshot = next }
const getFailedState = (): FailedSnapshot | null => failedSnapshot

const harnessWindow = window as unknown as Record<string, unknown>
harnessWindow.__h = {
  spanWithPrefix, spanPrefixCount, pageText, hasHolderLegends,
  hasNotStockNotice, hasNoDataNotice, hasFetchFailedNotice, hasAnyEmptyNotice,
  applyScenario, triggerPoll, settleUntil, expectedAtBar, findWeeklySensitiveIndex,
  pointBarIndexes, barOpenTime, rawPoint, setFailedState, failedState: getFailedState,
  info: () => lastSnapshot,
}

const step1Expect = `(() => {
  const info = __h.info();
  const out = Object.fromEntries(info.outputs.map(o => [o.key, o]));
  const inst = out['前十机构流通市值%'], base = out['前十底仓流通市值%'], free = out['浮筹前十机构占比%'], north = out['北向托管流通市值%'];
  const last = info.barCount - 1, mid = 60;
  const fields = [['前十机构流通市值%', inst, 'instFloatPct'], ['前十底仓流通市值%', base, 'baseFloatPct'], ['浮筹前十机构占比%', free, 'freeInstPct'], ['北向托管流通市值%', north, 'northFloatPct']];
  let match = inst !== undefined && base !== undefined && free !== undefined && north !== undefined;
  let detailVals = '';
  for (const [key, output, field] of fields) {
    if (!match) break;
    const el = __h.expectedAtBar('1d', 'tencent', '600519.SH', last, field);
    const em = __h.expectedAtBar('1d', 'tencent', '600519.SH', mid, field);
    const vl = output.values[last], vm = output.values[mid];
    const okField = el !== null && em !== null && typeof vl === 'number' && typeof vm === 'number' && Math.abs(vl - el.value) < 1e-9 && Math.abs(vm - em.value) < 1e-9;
    detailVals += (detailVals ? ';' : '') + key + '=' + vl + '/' + vm + ' 期望=' + (el ? el.value : 'null') + '/' + (em ? em.value : 'null');
    if (!okField) match = false;
  }
  const lInst = __h.spanWithPrefix('前十机构流通市值%:'), lBase = __h.spanWithPrefix('前十底仓流通市值%:'), lFree = __h.spanWithPrefix('浮筹前十机构占比%:');
  const northLegendCount = __h.spanPrefixCount('北向托管流通市值%:');
  const legendOk = lInst !== undefined && lBase !== undefined && lFree !== undefined && northLegendCount === 0 && info.subOutputCount === 3;
  const outputsOk = info.outputs.length === 4 && north !== undefined && north.readoutOnly === true && inst !== undefined && inst.readoutOnly !== true;
  const lengthsOk = info.barCount === 120 && info.outputs.every(o => o.values.length === info.barCount);
  const firstPoint = __h.rawPoint('600519.SH', 0, 'instFloatPct');
  const preStart = inst !== undefined && inst.values[0] === undefined && inst.values[9] === undefined && inst.values[10] === firstPoint;
  const noNotice = !__h.hasAnyEmptyNotice();
  const metaOk = info.title === '流通市值筹码集中度' && info.groupCount === 1;
  return {
    ok: legendOk && outputsOk && lengthsOk && match && preStart && noNotice && metaOk,
    detail: '图例=' + (lInst ? lInst.textContent : '缺') + '|' + (lBase ? lBase.textContent : '缺') + '|' + (lFree ? lFree.textContent : '缺') + ' 北向图例=' + northLegendCount + ' subOutputs=' + info.subOutputCount + ' outputs=' + info.outputs.length + ' 值=' + detailVals + ' 首日前空=' + (inst ? inst.values[0] : 'missing') + '/' + (inst ? inst.values[9] : 'missing') + ' 首点=' + (inst ? inst.values[10] : 'missing') + ' 期望首点=' + firstPoint,
  };
})()`

const step2Expect = `(() => {
  const info = __h.info();
  const notStock = __h.hasNotStockNotice();
  const noData = __h.hasNoDataNotice();
  const failed = __h.hasFetchFailedNotice();
  const legendCount = __h.spanPrefixCount('前十机构流通市值%:') + __h.spanPrefixCount('前十底仓流通市值%:') + __h.spanPrefixCount('浮筹前十机构占比%:') + __h.spanPrefixCount('北向托管流通市值%:');
  const cleared = info.outputs.length === 0 && info.seriesKeys.length === 0 && info.subOutputCount === 0;
  return {
    ok: notStock && !noData && !failed && legendCount === 0 && cleared && info.request === 'cn:510300.SH',
    detail: '不适用=' + notStock + ' 无披露=' + noData + ' 失败=' + failed + ' 图例数=' + legendCount + ' outputs=' + info.outputs.length + ' series=' + JSON.stringify(info.seriesKeys) + ' 占位=' + info.hasEmptyNotice,
  };
})()`

const step3Expect = `(() => {
  const info = __h.info();
  const noData = __h.hasNoDataNotice();
  const notStock = __h.hasNotStockNotice();
  const failed = __h.hasFetchFailedNotice();
  const legendCount = __h.spanPrefixCount('前十机构流通市值%:') + __h.spanPrefixCount('前十底仓流通市值%:') + __h.spanPrefixCount('浮筹前十机构占比%:') + __h.spanPrefixCount('北向托管流通市值%:');
  return {
    ok: noData && !notStock && !failed && legendCount === 0 && info.outputs.length === 0 && info.request === 'cn:688999.SH' && info.emptyNoticeKeys['holder-mv-inst-pct'] === 'indicator.auxEmpty.holdMvNoData',
    detail: '无披露=' + noData + ' 不适用=' + notStock + ' 失败=' + failed + ' 图例数=' + legendCount + ' outputs=' + info.outputs.length + ' 空态键=' + info.emptyNoticeKeys['holder-mv-inst-pct'],
  };
})()`

const step4aRun = `(async () => {
  __h.applyScenario({ symbol: '000001.SZ', interval: '1d', mode: 'fetch-failed', sourceStyle: 'tencent' });
  const seen = await __h.settleUntil(() => __h.hasFetchFailedNotice() && __h.info().request === 'cn:000001.SZ' && __h.info().outputs.length === 0, 200);
  __h.setFailedState({
    seen,
    notice: __h.hasFetchFailedNotice(),
    legendCount: __h.spanPrefixCount('前十机构流通市值%:') + __h.spanPrefixCount('前十底仓流通市值%:') + __h.spanPrefixCount('浮筹前十机构占比%:') + __h.spanPrefixCount('北向托管流通市值%:'),
    outputs: __h.info().outputs.length,
    retryable: __h.info().retryableKeys.length,
  });
})()`

const step4aExpect = `(() => {
  const info = __h.info();
  const fs = __h.failedState();
  const ok = fs !== null && fs.seen === true && fs.notice === true && fs.legendCount === 0 && fs.outputs === 0 && fs.retryable === 4 && __h.hasFetchFailedNotice() && info.outputs.length === 0 && info.retryableKeys.length === 4;
  return { ok, detail: '失败态实测=' + JSON.stringify(fs) + ' 当前retryable=' + info.retryableKeys.length + ' 无残留outputs=' + (info.outputs.length === 0) };
})()`

const step4bRun = `(async () => {
  __h.applyScenario({ mode: 'ready' });
  __h.triggerPoll();
  await __h.settleUntil(() => __h.hasHolderLegends() && !__h.hasFetchFailedNotice() && __h.info().request === 'cn:000001.SZ' && __h.info().outputs.length === 4, 200);
})()`

const step4bExpect = `(() => {
  const info = __h.info();
  const fs = __h.failedState();
  const out = Object.fromEntries(info.outputs.map(o => [o.key, o]));
  const inst = out['前十机构流通市值%'];
  const last = info.barCount - 1;
  const exp = __h.expectedAtBar('1d', 'tencent', '000001.SZ', last, 'instFloatPct');
  const v = inst ? inst.values[last] : undefined;
  const recoveredOk = __h.hasHolderLegends() && __h.spanPrefixCount('北向托管流通市值%:') === 0 && !__h.hasFetchFailedNotice() && !__h.hasNotStockNotice() && !__h.hasNoDataNotice() && info.outputs.length === 4 && info.retryableKeys.length === 0 && inst !== undefined && exp !== null && typeof v === 'number' && Math.abs(v - exp.value) < 1e-9;
  const ok = recoveredOk && fs !== null && fs.seen === true;
  return { ok, detail: '轮询后恢复 outputs=' + info.outputs.length + ' retryable=' + info.retryableKeys.length + ' 末值=' + v + ' 期望=' + (exp ? exp.value : 'null') + ' 北向图例=' + __h.spanPrefixCount('北向托管流通市值%:') };
})()`

const step5Expect = `(() => {
  const info = __h.info();
  const m = __h.findWeeklySensitiveIndex('600519.SH');
  const out = Object.fromEntries(info.outputs.map(o => [o.key, o]));
  const inst = out['前十机构流通市值%'], base = out['前十底仓流通市值%'], free = out['浮筹前十机构占比%'], north = out['北向托管流通市值%'];
  const v = inst && m ? inst.values[m.index] : undefined;
  const matchesCur = m !== null && typeof v === 'number' && Math.abs(v - m.cur) < 1e-9;
  const distinctNext = m !== null && Math.abs(m.cur - m.next) > 1e-6;
  const noFuture = m !== null && typeof v === 'number' && Math.abs(v - m.next) > 1e-6;
  const beforeNextPoint = m !== null && m.barDay < m.futurePointDate;
  const eb = m !== null ? __h.expectedAtBar('1w', 'tencent', '600519.SH', m.index, 'baseFloatPct') : null;
  const ef = m !== null ? __h.expectedAtBar('1w', 'tencent', '600519.SH', m.index, 'freeInstPct') : null;
  const en = m !== null ? __h.expectedAtBar('1w', 'tencent', '600519.SH', m.index, 'northFloatPct') : null;
  const otherFields = m !== null && base !== undefined && free !== undefined && north !== undefined && eb !== null && ef !== null && en !== null && typeof base.values[m.index] === 'number' && typeof free.values[m.index] === 'number' && typeof north.values[m.index] === 'number' && Math.abs(base.values[m.index] - eb.value) < 1e-9 && Math.abs(free.values[m.index] - ef.value) < 1e-9 && Math.abs(north.values[m.index] - en.value) < 1e-9;
  const lengthsOk = info.outputs.every(o => o.values.length === info.barCount) && info.groupCount === 1 && info.barCount > 10;
  return {
    ok: m !== null && matchesCur && distinctNext && noFuture && beforeNextPoint && otherFields && lengthsOk,
    detail: '周柱m=' + (m ? m.index : -1) + ' 实际=' + v + ' 当周期望=' + (m ? m.cur : 'null') + ' 后周期望=' + (m ? m.next : 'null') + ' 周末交易日=' + (m ? m.barDay : 'null') + ' 未来生效日=' + (m ? m.futurePointDate : 'null'),
  };
})()`

const step6Expect = `(() => {
  const info = __h.info();
  const out = Object.fromEntries(info.outputs.map(o => [o.key, o]));
  const inst = out['前十机构流通市值%'];
  const idxs = __h.pointBarIndexes();
  const effIdx = idxs[3], prevIdx = effIdx - 1, firstIdx = idxs[0], beforeFirstIdx = firstIdx - 1;
  const vPrev = inst ? inst.values[prevIdx] : undefined;
  const vEff = inst ? inst.values[effIdx] : undefined;
  const vBeforeFirst = inst ? inst.values[beforeFirstIdx] : undefined;
  const vFirst = inst ? inst.values[firstIdx] : undefined;
  const expPrev = __h.expectedAtBar('1d', 'eastmoney', '600036.SH', prevIdx, 'instFloatPct');
  const expEff = __h.expectedAtBar('1d', 'eastmoney', '600036.SH', effIdx, 'instFloatPct');
  const expFirst = __h.rawPoint('600036.SH', 0, 'instFloatPct');
  const rawOpen = __h.barOpenTime('1d', 'eastmoney', effIdx);
  const offsetOk = rawOpen !== null && (rawOpen + 8 * 3600000) % 86400000 === 0 && rawOpen % 86400000 !== 0;
  const prevOk = expPrev !== null && typeof vPrev === 'number' && Math.abs(vPrev - expPrev.value) < 1e-9;
  const effOk = expEff !== null && typeof vEff === 'number' && Math.abs(vEff - expEff.value) < 1e-9 && typeof vPrev === 'number' && Math.abs(vEff - vPrev) > 1e-6;
  const preOk = vBeforeFirst === undefined && vFirst === expFirst;
  return {
    ok: offsetOk && prevOk && effOk && preOk && info.outputs.every(o => o.values.length === info.barCount),
    detail: '生效日idx=' + effIdx + ' 前一根=' + vPrev + '(期望' + (expPrev ? expPrev.value : 'null') + ') 生效日=' + vEff + '(期望' + (expEff ? expEff.value : 'null') + ') 首日前=' + vBeforeFirst + ' 首点=' + vFirst + ' 原始openTime=' + rawOpen,
  };
})()`

const step7Expect = `(() => {
  const info = __h.info();
  const out = Object.fromEntries(info.outputs.map(o => [o.key, o]));
  const inst = out['前十机构流通市值%'], base = out['前十底仓流通市值%'], free = out['浮筹前十机构占比%'], north = out['北向托管流通市值%'];
  const last = info.barCount - 1;
  const v = inst ? inst.values[last] : undefined;
  const expNew = __h.expectedAtBar('1M', 'tencent', '000001.SZ', last, 'instFloatPct');
  const expOld = __h.expectedAtBar('1d', 'tencent', '600519.SH', 119, 'instFloatPct');
  const legends = __h.hasHolderLegends() && __h.spanPrefixCount('北向托管流通市值%:') === 0 && info.subOutputCount === 3;
  const noNotice = !__h.hasFetchFailedNotice() && !__h.hasNotStockNotice() && !__h.hasNoDataNotice();
  const matchNew = expNew !== null && typeof v === 'number' && Math.abs(v - expNew.value) < 1e-9;
  const distinctOld = expOld !== null && typeof v === 'number' && Math.abs(v - expOld.value) > 1;
  const outputsOk = info.outputs.length === 4 && info.outputs.every(o => o.values.length === info.barCount) && base !== undefined && free !== undefined && north !== undefined;
  const metaOk = info.barCount >= 4 && info.request === 'cn:000001.SZ' && info.interval === '1M';
  return {
    ok: legends && noNotice && matchNew && distinctOld && outputsOk && metaOk,
    detail: '1M末值=' + v + ' 新标的期望=' + (expNew ? expNew.value : 'null') + ' 旧标的末值=' + (expOld ? expOld.value : 'null') + ' 图例=' + legends + ' 无空态=' + noNotice + ' outputs=' + info.outputs.length + ' bars=' + info.barCount,
  };
})()`

harnessWindow.__uiHarness = {
  ready: (async () => {
    await settleUntil(() => hasHolderLegends() && lastSnapshot?.outputs.length === 4, 220)
    return true
  })(),
  steps: [
    {
      name: 'holder-stock-1d-tencent-three-lines-readout-only',
      run: "(async () => { __h.applyScenario({ symbol: '600519.SH', interval: '1d', mode: 'ready', sourceStyle: 'tencent' }); await __h.settleUntil(() => __h.hasHolderLegends() && __h.info().outputs.length === 4, 200); document.getElementById('root').scrollIntoView(); })()",
      expect: step1Expect,
    },
    {
      name: 'holder-etf-not-applicable',
      run: "(async () => { __h.applyScenario({ symbol: '510300.SH', interval: '1d', mode: 'not-stock', sourceStyle: 'tencent' }); await __h.settleUntil(() => __h.hasNotStockNotice() && __h.info().request === 'cn:510300.SH', 200); })()",
      expect: step2Expect,
    },
    {
      name: 'holder-new-stock-no-disclosed-holders',
      run: "(async () => { __h.applyScenario({ symbol: '688999.SH', interval: '1d', mode: 'no-holders', sourceStyle: 'tencent' }); await __h.settleUntil(() => __h.hasNoDataNotice() && __h.info().request === 'cn:688999.SH', 200); })()",
      expect: step3Expect,
    },
    {
      name: 'holder-fetch-failed-notice',
      run: step4aRun,
      expect: step4aExpect,
    },
    {
      name: 'holder-fetch-failed-poll-recovers',
      run: step4bRun,
      expect: step4bExpect,
    },
    {
      name: 'holder-weekly-history-no-future',
      run: "(async () => { __h.applyScenario({ symbol: '600519.SH', interval: '1w', mode: 'ready', sourceStyle: 'tencent' }); await __h.settleUntil(() => __h.hasHolderLegends() && __h.info().interval === '1w' && __h.info().symbol === '600519.SH' && __h.info().outputs.length === 4, 200); })()",
      expect: step5Expect,
    },
    {
      name: 'holder-eastmoney-1d-exact-trading-day',
      run: "(async () => { __h.applyScenario({ symbol: '600036.SH', interval: '1d', mode: 'ready', sourceStyle: 'eastmoney' }); await __h.settleUntil(() => __h.hasHolderLegends() && __h.info().sourceStyle === 'eastmoney' && __h.info().symbol === '600036.SH' && __h.info().outputs.length === 4, 200); })()",
      expect: step6Expect,
    },
    {
      name: 'holder-monthly-symbol-switch-no-crosstalk',
      run: "(async () => { __h.applyScenario({ symbol: '000001.SZ', interval: '1M', mode: 'ready', sourceStyle: 'tencent' }); await __h.settleUntil(() => __h.hasHolderLegends() && __h.info().interval === '1M' && __h.info().symbol === '000001.SZ' && __h.info().outputs.length === 4, 200); })()",
      expect: step7Expect,
    },
  ],
}
