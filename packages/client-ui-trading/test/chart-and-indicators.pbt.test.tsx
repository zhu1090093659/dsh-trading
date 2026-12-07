/**
 * Deterministic property-based regression tests for A-BATCH-06-CLIENT-UI-TRADING (Part 2/3: Chart, Markers & Indicators).
 * Covers 16 historical bugs: BUG-015, BUG-046, BUG-058, BUG-066, BUG-067, BUG-069, BUG-127,
 * BUG-165, BUG-176, BUG-239, BUG-248, BUG-270, BUG-277, BUG-284, BUG-293, BUG-344.
 *
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Coordinate, IChartApi, ISeriesApi, SeriesType, UTCTimestamp } from 'lightweight-charts'
import { createIndicatorRegistry, type AuxSeriesKey, type IndicatorDefinition, type IndicatorInstance, type IndicatorOutput } from '@dshtrading/indicators'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import { createChartStateStore } from '../src/client/chart-state.ts'
import { aggregateKnowledgeMarkers, resolveReadoutPrevClose } from '../src/client/QuoteStage.tsx'
import { FundamentalsStage } from '../src/client/FundamentalsStage.tsx'
import {
  TIME_SCALE_GEOMETRY,
  collectChartMarkers,
  computePaneTops,
  findHoveredMarkerMeta,
  getChartThemeOptions,
  getChartThemeVisualOptions,
  syncIndicators,
  type TvBar,
  type TvIndicatorGroup,
} from '../src/client/TvChart.tsx'
import { MetricTable, ModalShell, readBoolFlag, writeBoolFlag } from '../src/client/ui-kit.tsx'
import { readoutItems } from '../src/client/indicator-readout.ts'
import {
  KDAS_ACTION_ADD,
  KDAS_SLOTS,
  addKdasDay,
  kdasDayFromActionId,
  kdasMenuActions,
  kdasRemoveDayActionId,
  removeKdasDay,
} from '../src/client/kdas-menu.ts'
import { MarkerTooltip } from '../src/client/MarkerTooltip.tsx'
import { normalizeMarketScope, selectApplicableInstances } from '../src/client/indicator-scope.ts'
import { isCnPollingWindow } from '../src/client/aux-series.ts'
import {
  fiveDayDayStarts,
  fiveDayDisplayRange,
  toFiveDayBars,
  viewportResetStrategy,
} from '../src/client/five-day-series.ts'
import { visibleDayMarkXs } from '../src/client/chart-coordinate.ts'
import { dispatchIndicatorGroups } from '../src/client/indicator-dispatch.ts'
import type { ClientNewsItem } from '../src/client/api.ts'
import type { Kline, MarketId } from '../src/client/types.ts'

const storageBacking = new Map<string, string>()
const memoryStorage: Storage = {
  get length() { return storageBacking.size },
  clear() { storageBacking.clear() },
  getItem(key: string) { return storageBacking.get(key) ?? null },
  key(index: number) { return [...storageBacking.keys()][index] ?? null },
  removeItem(key: string) { storageBacking.delete(key) },
  setItem(key: string, value: string) { storageBacking.set(key, String(value)) },
}

beforeEach(() => {
  storageBacking.clear()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: memoryStorage })
  Object.defineProperty(window, 'localStorage', { configurable: true, value: memoryStorage })
})

afterEach(() => {
  cleanup()
})

describe('A-BATCH-06 PBT: chart, markers and indicators', () => {
  it('user booting chart-state before plugin indicator registration preserves all persisted indicator ids untouched (BUG-015)', () => {
    // Given arbitrary persisted active indicator instances in localStorage and an empty deferred registry
    const instArb = gen.record({
      id: gen.string({ minLength: 2, maxLength: 12, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789_-' }),
      n1: gen.int(2, 250),
    })
    const listArb = gen.array(instArb, { minLength: 1, maxLength: 8 })

    // When constructing createChartStateStore against an empty registry
    // Then every persisted indicator instance and param is preserved without stripping unknown ids
    assertProperty(
      listArb,
      (rawList) => {
        const persisted: IndicatorInstance[] = rawList.map(item => ({ id: item.id, params: { n1: item.n1 } }))
        localStorage.setItem('dshtrading.chart.v1', JSON.stringify(persisted))
        const emptyRegistry = createIndicatorRegistry()
        const store = createChartStateStore(emptyRegistry)
        expect(store.getSnapshot().instances).toEqual(persisted)
      },
      { seed: 0x6015, runs: 60, label: 'BUG-015 deferred registry boot preserves persisted indicators' },
    )
  })

  it('user hovering historical candles sees prevClose equal to prior bar close while latest or unhovered uses official prevClose (BUG-046)', () => {
    // Given kline arrays of length >= 2, an official prevClose anchor, and arbitrary hover indices
    const caseArb = gen.record({
      bars: gen.ohlcvBars({ minBars: 2, maxBars: 30 }),
      officialPrevClose: gen.float(1, 10_000),
      hoverOffset: gen.int(-1, 32),
    })

    // When resolving readout prevClose via QuoteStage.resolveReadoutPrevClose
    // Then index 0 -> undefined, 1..n-2 -> bars[i-1].close, null or >= n-1 -> officialPrevClose
    assertProperty(
      caseArb,
      ({ bars, officialPrevClose, hoverOffset }) => {
        const klines: Kline[] = bars.map(b => ({
          openTime: b.openTime, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, closeTime: b.closeTime,
        }))
        expect(resolveReadoutPrevClose(klines, null, officialPrevClose)).toBe(officialPrevClose)
        expect(resolveReadoutPrevClose(klines, 0, officialPrevClose)).toBeUndefined()
        expect(resolveReadoutPrevClose(klines, klines.length - 1, officialPrevClose)).toBe(officialPrevClose)
        if (klines.length >= 3) {
          const histIdx = 1 + (Math.abs(hoverOffset) % (klines.length - 2))
          expect(resolveReadoutPrevClose(klines, histIdx, officialPrevClose)).toBe(klines[histIdx - 1]!.close)
        }
      },
      { seed: 0x6046, runs: 80, label: 'BUG-046 historical hover prevClose alignment' },
    )
  })

  it('user switching from a loaded symbol to a failing symbol never sees stale fundamentals from the first symbol (BUG-058)', async () => {
    // Given symbol pairs (symbolA -> succeeds with unique company name, symbolB -> fetch fails with 500)
    const pairArb = gen.tuple(
      gen.constantFrom('600519.SH', '000001.SZ', '300750.SZ'),
      gen.constantFrom('999999.SH', '888888.SZ', '777777.SH'),
    )

    // When rendering FundamentalsStage on symbolA and rerendering onto failing symbolB
    // Then symbolA's loaded marker text is immediately cleared and never attributed to symbolB
    const prevFetch = globalThis.fetch
    try {
      await assertAsyncProperty(
        pairArb,
        async ([symA, symB]) => {
          const sentinel = `UNIQUE_CO_${symA}`
          globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = String(input)
            if (url.includes(encodeURIComponent(symA)) || url.includes(symA)) {
              return new Response(JSON.stringify({
                fundamentals: {
                  stock: { symbol: symA, name: sentinel, pe: 20, pb: 5 },
                  profile: { companyName: sentinel },
                  matrix: {
                    periods: ['2025Q1'],
                    groups: [{
                      id: 'profitability',
                      title: 'Profitability',
                      rows: [{ id: 'bps', label: sentinel, values: [12.34], yoy: [5.5] }],
                    }],
                  },
                },
              }), { status: 200, headers: { 'content-type': 'application/json' } })
            }
            return new Response('upstream error', { status: 500 })
          }) as typeof fetch

          let current = { market: 'cn' as const, symbol: symA, name: symA }
          const useSelection = <T,>(sel: (s: { instrument: typeof current }) => T): T => sel({ instrument: current })
          const t = (key: string): string => (key === 'fundamentals.scale' ? '万' : key)

          const view = render(<FundamentalsStage t={t as never} useSelection={useSelection as never} />)
          await waitFor(() => {
            expect(view.container.textContent).toContain(sentinel)
          })

          current = { market: 'cn' as const, symbol: symB, name: symB }
          view.rerender(<FundamentalsStage t={t as never} useSelection={useSelection as never} />)

          await waitFor(() => {
            expect(view.container.textContent).not.toContain(sentinel)
          })
          view.unmount()
        },
        { seed: 0x6058, runs: 6, label: 'BUG-058 fundamentals stale data clear on switch error' },
      )
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  it('user viewing chart markers always receives markers sorted in non-decreasing finite unix-second order regardless of input order (BUG-066)', () => {
    // Given arbitrary unsorted signal, indicator, and knowledge markers mixing ms and unix-second timestamps
    const caseArb = gen.record({
      barCount: gen.int(3, 15),
      signalTimes: gen.array(gen.int(0, 14), { minLength: 0, maxLength: 10 }),
      knowledgeTimes: gen.array(gen.int(0, 14), { minLength: 0, maxLength: 10 }),
      asMs: gen.bool(),
      dark: gen.bool(),
    })

    // When preparing markers via collectChartMarkers
    // Then every emitted marker has a finite numeric unix-second timestamp and times are non-decreasing
    assertProperty(
      caseArb,
      ({ barCount, signalTimes, knowledgeTimes, asMs, dark }) => {
        const baseSec = 1_735_689_600
        const bars: TvBar[] = Array.from({ length: barCount }, (_, i) => ({
          time: (baseSec + i * 86400) as UTCTimestamp,
          open: 100, high: 105, low: 95, close: 102, volume: 1000,
        }))
        const toTs = (idx: number) => {
          const sec = baseSec + (idx % barCount) * 86400
          return asMs ? sec * 1000 : sec
        }
        const signalMarkers = signalTimes.map((idx, k) => ({
          time: toTs(idx),
          action: (k % 2 === 0 ? 'entry' : 'exit') as 'entry' | 'exit',
          price: 100,
          reason: `r-${k}`,
        }))
        const knowledgeMarkers = knowledgeTimes.map((idx, k) => ({
          time: toTs(idx),
          title: `doc-${k}`,
          cardId: `c-${k}`,
          credibility: 'high' as const,
        }))
        const mainOverlays: TvIndicatorGroup[] = [{
          key: 'ind-1',
          title: 'Ind',
          outputs: [{
            key: 'sig',
            kind: 'line',
            color: '#ff0000',
            values: bars.map(() => 100),
            markers: [
              { barIndex: barCount - 1, position: 'aboveBar', shape: 'circle', color: '#f00', text: 'A' },
              { barIndex: 0, position: 'belowBar', shape: 'square', color: '#0f0', text: 'B' },
              { barIndex: barCount + 99, position: 'aboveBar', shape: 'circle', color: '#00f', text: 'OOB' },
            ],
          }],
        }]

        const { markers } = collectChartMarkers({ bars, signalMarkers, mainOverlays, knowledgeMarkers, dark })
        expect(markers.length).toBe(signalMarkers.length + knowledgeMarkers.length + 2)
        for (let i = 0; i < markers.length; i++) {
          const t = Number(markers[i]!.time)
          expect(Number.isFinite(t)).toBe(true)
          expect(t).toBeLessThan(1e11)
          if (i > 0) expect(t).toBeGreaterThanOrEqual(Number(markers[i - 1]!.time))
        }
      },
      { seed: 0x6066, runs: 80, label: 'BUG-066 ascending finite chart markers' },
    )
  })

  it('user viewing multi-timeframe announcement markers sees at most one aggregated marker per bar within the bar domain (BUG-067)', () => {
    // Given sorted bars and arbitrary dense clusters of announcements and non-announcement news items
    const caseArb = gen.record({
      barCount: gen.int(2, 12),
      stepDays: gen.constantFrom(1, 7, 30),
      events: gen.array(gen.record({
        offsetHours: gen.int(-200, 3000),
        isAnn: gen.bool(),
        title: gen.string({ minLength: 1, maxLength: 12 }),
      }), { minLength: 0, maxLength: 20 }),
    })

    // When aggregating announcement news onto bars via aggregateKnowledgeMarkers
    // Then each bar timestamp appears at most once and every marker time is a member of bars
    assertProperty(
      caseArb,
      ({ barCount, stepDays, events }) => {
        const baseSec = 1_704_067_200
        const stepSec = stepDays * 86400
        const bars: TvBar[] = Array.from({ length: barCount }, (_, i) => ({
          time: (baseSec + i * stepSec) as UTCTimestamp,
          open: 10, high: 11, low: 9, close: 10, volume: 100,
        }))
        const barTimeSet = new Set(bars.map(b => b.time as number))
        const news: ClientNewsItem[] = events.map((e, i) => ({
          title: e.title,
          source: e.isAnn ? '巨潮公告' : 'Reuters',
          url: `https://example.test/${i}`,
          publishedAt: new Date((baseSec + e.offsetHours * 3600) * 1000).toISOString(),
        }))
        const t = (key: string, params?: Record<string, unknown>) =>
          params ? `${key}:${String(params.count ?? '')}` : key
        const result = aggregateKnowledgeMarkers(news, bars, t as never) ?? []
        const seen = new Set<number>()
        for (const m of result) {
          const ts = Number(m.time)
          expect(barTimeSet.has(ts)).toBe(true)
          expect(seen.has(ts)).toBe(false)
          seen.add(ts)
        }
        expect(result.length).toBeLessThanOrEqual(bars.length)
      },
      { seed: 0x6067, runs: 80, label: 'BUG-067 same-bar marker aggregation deduplication' },
    )
  })

  it('user hovering chart markers receives exact matching metadata with signal > indicator > knowledge priority or undefined on miss (BUG-069)', () => {
    // Given arbitrary marker metadata sets across bar indices and query indices
    const caseArb = gen.record({
      hasSignal: gen.bool(),
      hasIndicator: gen.bool(),
      hasKnowledge: gen.bool(),
      targetIndex: gen.int(0, 20),
      probeIndex: gen.int(0, 25),
    })

    // When resolving hovered marker metadata via findHoveredMarkerMeta
    // Then hits respect strict signal > indicator > knowledge priority and misses return undefined
    assertProperty(
      caseArb,
      ({ hasSignal, hasIndicator, hasKnowledge, targetIndex, probeIndex }) => {
        const meta: Array<{
          index: number
          signal?: { time: number; action: 'entry' | 'exit'; price: number; reason: string }
          indicator?: { indicatorTitle: string; time: number; price: number; color: string; position: 'aboveBar' | 'belowBar' | 'inBar'; text: string }
          knowledge?: { time: number; title: string; cardId: string; credibility: 'high' | 'medium' | 'low' }
        }> = []
        if (hasKnowledge) meta.push({ index: targetIndex, knowledge: { time: 1000, title: 'k', cardId: 'k1', credibility: 'high' } })
        if (hasIndicator) meta.push({ index: targetIndex, indicator: { indicatorTitle: 'ind', time: 1000, price: 10, color: '#fff', position: 'aboveBar', text: 'x' } })
        if (hasSignal) meta.push({ index: targetIndex, signal: { time: 1000, action: 'entry', price: 10, reason: 'go' } })

        const hit = findHoveredMarkerMeta(meta, probeIndex)
        if (probeIndex !== targetIndex || meta.length === 0) {
          expect(hit).toBeUndefined()
        } else if (hasSignal) {
          expect(hit?.signal).toBeDefined()
        } else if (hasIndicator) {
          expect(hit?.indicator).toBeDefined()
        } else if (hasKnowledge) {
          expect(hit?.knowledge).toBeDefined()
        }
      },
      { seed: 0x6069, runs: 80, label: 'BUG-069 marker hover hit detection' },
    )
  })

  it('user opening QuoteStage defaults orderbook to closed on unset or garbage storage and restores open only when explicitly persisted (BUG-127)', () => {
    // Given arbitrary persisted localStorage values for dshtrading.orderbook.open
    const rawArb = gen.option(
      gen.oneOf(
        gen.constantFrom('', '0', 'false', 'true', 'yes', 'on', 'garbage'),
        gen.filter(gen.string({ minLength: 0, maxLength: 16 }), s => s !== '1'),
      ),
      0.2,
    )
    const key = 'dshtrading.orderbook.open'

    // When reading via readBoolFlag and toggling via writeBoolFlag
    // Then unset/non-'1' values always default to false, while explicit writeBoolFlag(..., true) restores true
    assertProperty(
      rawArb,
      (raw) => {
        if (raw === undefined) localStorage.removeItem(key)
        else localStorage.setItem(key, raw)
        expect(readBoolFlag(key)).toBe(false)

        writeBoolFlag(key, true)
        expect(readBoolFlag(key)).toBe(true)

        writeBoolFlag(key, false)
        expect(readBoolFlag(key)).toBe(false)
      },
      { seed: 0x6127, runs: 80, label: 'BUG-127 orderbook default closed preference' },
    )
  })

  it('user hovering across warm-up and populated bars sees constant indicator readout count and constant column width without layout jitter (BUG-165)', () => {
    // Given indicator outputs containing arbitrary undefined/NaN warm-up gaps and finite values
    const barCount = 12
    const valArb = gen.oneOf(
      gen.constant<number | undefined>(undefined),
      gen.constant<number | undefined>(Number.NaN),
      gen.float(-5000, 5000),
    )
    const groupArb = gen.record({
      o1: gen.array(valArb, { minLength: barCount, maxLength: barCount }),
      o2: gen.array(valArb, { minLength: barCount, maxLength: barCount }),
      hideSecond: gen.bool(),
    })

    // When evaluating readoutItems at every bar index 0..barCount-1
    // Then item count and each item's ch width stay identical across all indices, with missing values rendered as '—'
    assertProperty(
      groupArb,
      ({ o1, o2, hideSecond }) => {
        const groups = [{
          key: 'ma:default',
          title: 'MA',
          outputs: [
            { key: 'MA5', kind: 'line' as const, color: '#f59e0b', precision: 2, values: o1 },
            { key: 'MA10', kind: 'line' as const, color: '#3b82f6', precision: 2, values: o2, ...(hideSecond ? { hideReadout: true } : {}) },
          ] as IndicatorOutput[],
        }]
        expect(readoutItems(groups, null)).toEqual([])
        const first = readoutItems(groups, 0)
        const expectedCount = hideSecond ? 1 : 2
        expect(first).toHaveLength(expectedCount)
        const expectedWidths = first.map(item => item.width)

        for (let idx = 0; idx < barCount; idx++) {
          const items = readoutItems(groups, idx)
          expect(items).toHaveLength(expectedCount)
          expect(items.map(item => item.width)).toEqual(expectedWidths)
          const v0 = o1[idx]
          if (v0 === undefined || !Number.isFinite(v0)) {
            expect(items[0]!.text).toBe('—')
          } else {
            expect(items[0]!.text).toBe(v0.toFixed(2))
          }
        }
      },
      { seed: 0x6165, runs: 80, label: 'BUG-165 constant indicator readout count and width' },
    )
  })

  it('user viewing sub-pane legends sees paneTops bounded within containerHeight minus timeAxisHeight with zero downward drift (BUG-176)', () => {
    // Given 1..5 positive pane heights, positive timeAxisHeight, and container height >= sum(heights) + timeAxisHeight
    const caseArb = gen.record({
      heights: gen.array(gen.float(40, 300), { minLength: 1, maxLength: 5 }),
      timeAxisHeight: gen.float(16, 48),
      extraGap: gen.float(0, 40),
    })

    // When computing paneTops via TvChart.computePaneTops
    // Then tops[0] === 0, tops is strictly increasing, and last pane bottom fits strictly within containerHeight - timeAxisHeight
    assertProperty(
      caseArb,
      ({ heights, timeAxisHeight, extraGap }) => {
        const sumH = heights.reduce((acc, h) => acc + h, 0)
        const containerHeight = sumH + timeAxisHeight + extraGap
        const tops = computePaneTops(heights, containerHeight, timeAxisHeight)
        expect(tops).toHaveLength(heights.length)
        expect(tops[0]).toBe(0)
        for (let i = 1; i < tops.length; i++) {
          expect(tops[i]!).toBeGreaterThan(tops[i - 1]!)
        }
        const lastBottom = tops[tops.length - 1]! + heights[heights.length - 1]!
        expect(lastBottom).toBeLessThanOrEqual(containerHeight - timeAxisHeight + 1e-6)
      },
      { seed: 0x6176, runs: 100, label: 'BUG-176 sub-pane tops subtract timeAxisHeight' },
    )
  })

  it('user invoking KDAS key-day actions and chart tooltips stays bounded within 8 slots and non-negative clamped container coords (BUG-239)', () => {
    // Given arbitrary valid KDAS days (YYYYMMDD) and tooltip anchor coordinates inside container bounds
    const dayArb = gen.map(gen.tuple(gen.int(2020, 2026), gen.int(1, 12), gen.int(1, 28)), ([y, m, d]) => y * 10000 + m * 100 + d)
    const caseArb = gen.record({
      days: gen.array(dayArb, { minLength: 1, maxLength: 12 }),
      x: gen.float(0, 900),
      y: gen.float(0, 600),
      cw: gen.float(320, 1200),
      ch: gen.float(260, 900),
    })

    // When adding/removing KDAS days, resolving context actions, and rendering MarkerTooltip at container edges
    // Then slot count never exceeds KDAS_SLOTS (8), duplicates/overflow are rejected, action ids round-trip, and tooltip stays >= 0
    assertProperty(
      caseArb,
      ({ days, x, y, cw, ch }) => {
        let params: Record<string, number> = {}
        const unique = new Set<number>()
        for (const kd of days) {
          const res = addKdasDay(params, kd)
          if (unique.has(kd)) {
            expect(res.ok).toBe(false)
          } else if (unique.size >= KDAS_SLOTS) {
            expect(res).toEqual({ ok: false, reason: 'full' })
          } else {
            expect(res.ok).toBe(true)
            if (res.ok) {
              params = res.params
              unique.add(kd)
              expect(kdasDayFromActionId(kdasRemoveDayActionId(kd))).toBe(kd)
            }
          }
        }
        const storedDays = [...unique].map(kd => ({ kd, color: '#ff0000' }))
        const actions = kdasMenuActions(
          { market: 'cn', symbol: '600519.SH', barDay: 20291201, anchorDay: null, mounted: true, days: storedDays },
          key => key,
        )
        const addAction = actions.find(a => a.id === KDAS_ACTION_ADD)
        expect(addAction).toBeDefined()
        expect(addAction?.disabled === true).toBe(unique.size >= KDAS_SLOTS)

        const firstDay = [...unique][0]
        if (firstDay !== undefined) {
          const rem = removeKdasDay(params, firstDay)
          expect(rem.ok).toBe(true)
        }

        const view = render(
          <MarkerTooltip
            x={x}
            y={y}
            containerWidth={cw}
            containerHeight={ch}
            knowledge={{ title: 'Note', credibility: 'high', cardId: 'c1' }}
            t={key => key}
          />,
        )
        const el = view.container.firstElementChild as HTMLElement | null
        expect(el).not.toBeNull()
        expect(Number.parseFloat(el!.style.left)).toBeGreaterThanOrEqual(0)
        expect(Number.parseFloat(el!.style.top)).toBeGreaterThanOrEqual(0)
        view.unmount()
      },
      { seed: 0x6239, runs: 40, label: 'BUG-239 KDAS menu bounds and tooltip clamp' },
    )

    let closedCount = 0
    const modalView = render(
      <ModalShell titleId="pbt-modal" title="Title" closeLabel="Close" onClose={() => { closedCount += 1 }} footer={<span>Foot</span>}>
        <MetricTable
          rows={[{ id: 'r1', label: 'PE', val: 12.5 }]}
          columns={[{ key: 'l', header: 'Metric', format: r => r.label }, { key: 'v', header: 'Val', align: 'right', format: r => String(r.val) }]}
          keyOf={r => r.id}
        />
      </ModalShell>,
    )
    fireEvent.keyDown(modalView.container.firstElementChild!, { key: 'Escape' })
    fireEvent.click(modalView.container.firstElementChild!)
    expect(closedCount).toBe(2)
    modalView.unmount()
  })

  it('user configuring indicator market/interval applyScope only activates indicators satisfying both enabled market and selected interval (BUG-248)', () => {
    // Given supported intervals, market enabled flag, subset of selected intervals, and probed active interval
    const allIntervals = ['1m', '5m', '15m', '1h', '1d', '1w'] as const
    const caseArb = gen.record({
      enabled: gen.bool(),
      mask: gen.array(gen.bool(), { minLength: allIntervals.length, maxLength: allIntervals.length }),
      activeInterval: gen.constantFrom(...allIntervals),
      market: gen.constantFrom<MarketId>('cn', 'hk', 'us', 'crypto'),
    })

    // When normalizing scope and filtering via selectApplicableInstances
    // Then all-selected enabled -> undefined; empty intervals NEVER -> undefined; applicability matches enabled && includes(activeInterval)
    assertProperty(
      caseArb,
      ({ enabled, mask, activeInterval, market }) => {
        const selected = allIntervals.filter((_, i) => mask[i] === true)
        const normalized = normalizeMarketScope({ enabled, intervals: selected }, allIntervals)
        if (enabled && selected.length === allIntervals.length) {
          expect(normalized).toBeUndefined()
        } else {
          expect(normalized).toEqual({ enabled, intervals: selected })
        }
        const instance: IndicatorInstance = {
          id: 'kdas',
          params: {},
          ...(normalized !== undefined ? { applyScope: { [market]: normalized } } : {}),
        }
        const applicable = selectApplicableInstances([instance], market, activeInterval)
        const shouldApply = enabled && selected.includes(activeInterval)
        expect(applicable.length === 1).toBe(shouldApply)
      },
      { seed: 0x6248, runs: 100, label: 'BUG-248 indicator applyScope gating' },
    )
  })

  it('operator polling CN active-buy stays active through 15:12 Asia/Shanghai close settlement and stops after 15:12 or on weekends (BUG-270)', () => {
    // Given arbitrary day-of-week (0=Sun..6=Sat), hour (0..23), and minute (0..59) in Asia/Shanghai (UTC+8)
    const clockArb = gen.record({
      dayOfWeek: gen.int(0, 6),
      hour: gen.int(0, 23),
      minute: gen.int(0, 59),
    })

    // When evaluating isCnPollingWindow on the corresponding UTC epoch ms
    // Then Mon..Fri 09:25..11:32 and 12:58..15:12 are active (including 15:00..15:12), and all other times are inactive
    assertProperty(
      clockArb,
      ({ dayOfWeek, hour, minute }) => {
        // 2026-01-04 is Sunday (UTC day 0)
        const shanghaiUtcMs = Date.UTC(2026, 0, 4 + dayOfWeek, hour, minute, 0)
        const nowMs = shanghaiUtcMs - 8 * 60 * 60 * 1000
        const mins = hour * 60 + minute
        const expected = dayOfWeek >= 1 && dayOfWeek <= 5
          && ((mins >= 9 * 60 + 25 && mins <= 11 * 60 + 32) || (mins >= 12 * 60 + 58 && mins <= 15 * 60 + 12))
        expect(isCnPollingWindow(nowMs)).toBe(expected)
      },
      { seed: 0x6270, runs: 140, label: 'BUG-270 CN active-buy 15:12 close polling window' },
    )
  })

  it('user viewing five-day mode gets fit-window strategy, exact session boundary transitions, and dividers filtered strictly inside pane bounds (BUG-277)', () => {
    // Given 1..5 trading days of 1m bars, a requested display window N in 1..5, and a viewport width
    const caseArb = gen.record({
      totalDays: gen.int(1, 5),
      displayDays: gen.int(1, 5),
      barsPerDay: gen.int(3, 12),
      containerWidth: gen.float(200, 1200),
      paneOffset: gen.float(0, 120),
    })

    // When building five-day bars, slicing display range, extracting day starts, and clipping visible X coords
    // Then strategy is 'fit-window', dayStarts count equals Math.min(totalDays, displayDays) - 1, and dividers lie in [0, cw]
    expect(viewportResetStrategy(true)).toBe('fit-window')
    expect(viewportResetStrategy(false)).toBe('recent-edge')
    assertProperty(
      caseArb,
      ({ totalDays, displayDays, barsPerDay, containerWidth, paneOffset }) => {
        const klines: Kline[] = []
        for (let d = 0; d < totalDays; d++) {
          // Mon..Fri Jan 5..9 2026 09:30 Asia/Shanghai = 01:30 UTC
          const dayStartMs = Date.UTC(2026, 0, 5 + d, 1, 30, 0)
          for (let b = 0; b < barsPerDay; b++) {
            const openTime = dayStartMs + b * 60_000
            klines.push({ openTime, open: 100, high: 102, low: 99, close: 101, volume: 100 + b * 10, closeTime: openTime + 59_999 })
          }
        }
        const fiveDay = toFiveDayBars('cn', klines)
        const range = fiveDayDisplayRange(fiveDay, displayDays)
        const windowBars = fiveDay.slice(range.start, range.end)
        const starts = fiveDayDayStarts(windowBars)
        const expectedDays = Math.min(totalDays, displayDays)
        expect(starts).toHaveLength(Math.max(0, expectedDays - 1))
        for (let i = 1; i < starts.length; i++) {
          expect(starts[i]!).toBeGreaterThan(starts[i - 1]!)
        }
        const fakeCoords: Array<Coordinate | null> = starts.map((_, i) => ((i % 2 === 0 ? i * 150 : -500) as Coordinate))
        const visible = visibleDayMarkXs(fakeCoords, paneOffset, containerWidth)
        for (const x of visible) {
          expect(x).toBeGreaterThanOrEqual(0)
          expect(x).toBeLessThanOrEqual(Math.ceil(containerWidth))
        }
      },
      { seed: 0x6277, runs: 80, label: 'BUG-277 five-day fit-window and boundary divider filter' },
    )
  })

  it('user toggling dark/light theme applies visual-only options containing zero timeScale geometry keys and no autoSize (BUG-284)', () => {
    // Given dark/light theme booleans and the full set of TIME_SCALE_GEOMETRY keys
    const geometryKeys = Object.keys(TIME_SCALE_GEOMETRY)

    // When generating hot-swap visual options vs creation-time full options
    // Then visual options never include any TIME_SCALE_GEOMETRY key or autoSize, while full options include both
    assertProperty(
      gen.bool(),
      (dark) => {
        const visual = getChartThemeVisualOptions(dark)
        const full = getChartThemeOptions(dark)
        const visualTimeScale = visual.timeScale as Record<string, unknown>
        for (const key of geometryKeys) {
          expect(key in visualTimeScale).toBe(false)
          expect(key in (full.timeScale as Record<string, unknown>)).toBe(true)
        }
        expect('autoSize' in visual).toBe(false)
        expect(full.autoSize).toBe(true)
      },
      { seed: 0x6284, runs: 20, label: 'BUG-284 theme hot-swap excludes timeScale geometry' },
    )
  })

  it('user enabling an aux sub-pane indicator with empty aux data sees an honest placeholder group with auxEmptyKey instead of silent disappearance (BUG-293)', () => {
    // Given an aux-declaring indicator definition with computeAux and empty aux maps
    const auxKeyArb = gen.constantFrom<AuxSeriesKey>(
      'hk-connect-holding',
      'cn-active-buy',
      'cn-etf-rescue-depth',
      'cn-etf-rescue-breadth',
    )
    const caseArb = gen.record({
      auxKey: auxKeyArb,
      emptyArrayEntry: gen.bool(),
      bars: gen.ohlcvBars({ minBars: 2, maxBars: 10 }),
    })

    // When dispatching indicator groups with missing or empty aux arrays
    // Then a placeholder group with outputs=[] and auxEmptyKey=auxKey is emitted and computeAux is never invoked
    assertProperty(
      caseArb,
      ({ auxKey, emptyArrayEntry, bars }) => {
        let computeAuxCalls = 0
        const def: IndicatorDefinition = {
          id: 'aux-test',
          title: 'Aux Test',
          pane: 'sub',
          params: [],
          aux: [auxKey],
          compute: () => [],
          computeAux: () => {
            computeAuxCalls += 1
            return [{ key: 'v', kind: 'line', color: '#fff', values: bars.map(() => 0) }]
          },
        }
        const klines: Kline[] = bars.map(b => ({
          openTime: b.openTime, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, closeTime: b.closeTime,
        }))
        const aux = emptyArrayEntry ? { [auxKey]: [] } : {}
        const groups = dispatchIndicatorGroups({
          klines,
          instances: [{ id: 'aux-test', params: {} }],
          market: 'cn',
          symbol: '600519.SH',
          aux,
          deps: {
            getDefinition: id => (id === 'aux-test' ? def : undefined),
            clampParams: (_d, p) => p,
            instanceKey: i => i.id,
          },
        })
        expect(computeAuxCalls).toBe(0)
        expect(groups).toHaveLength(1)
        expect(groups[0]!.outputs).toEqual([])
        expect(groups[0]!.auxEmptyKey).toBe(auxKey)
      },
      { seed: 0x6293, runs: 60, label: 'BUG-293 empty aux emits honest placeholder pane' },
    )
  })

  it('user adding or removing dynamic main-overlay outputs reconciles created, removed, and updated series by exact key diff (BUG-344)', () => {
    // Given consecutive pairs of output key sets under the same instanceKey plus optional readoutOnly outputs
    const keyPool = ['k1', 'k2', 'k3', 'k4', 'k5', 'k6'] as const
    const maskArb = gen.array(gen.bool(), { minLength: keyPool.length, maxLength: keyPool.length })

    // When running syncIndicators twice with recreateAll=false for prevKeys then nextKeys
    // Then second sync creates exactly (next \ prev), removes exactly (prev \ next), updates (prev ∩ next), and skips readoutOnly
    assertProperty(
      gen.tuple(maskArb, maskArb, gen.bool()),
      ([prevMask, nextMask, includeReadoutOnly]) => {
        const prevKeys = keyPool.filter((_, i) => prevMask[i] === true)
        const nextKeys = keyPool.filter((_, i) => nextMask[i] === true)
        const timeAxis = [1700000000, 1700086400] as UTCTimestamp[]

        let addedCount = 0
        let removedCount = 0
        const liveSeries = new Set<object>()
        const setDataCalls = new Map<object, number>()

        const fakeChart = {
          addSeries(_def: unknown, opts: Record<string, unknown>) {
            addedCount += 1
            let currentOpts = { ...opts }
            const handle = {
              options: () => currentOpts,
              applyOptions: (patch: Record<string, unknown>) => { currentOpts = { ...currentOpts, ...patch } },
              setData: () => { setDataCalls.set(handle, (setDataCalls.get(handle) ?? 0) + 1) },
            }
            liveSeries.add(handle)
            return handle as unknown as ISeriesApi<SeriesType>
          },
          removeSeries(series: ISeriesApi<SeriesType>) {
            removedCount += 1
            liveSeries.delete(series as unknown as object)
          },
        } as unknown as IChartApi

        const makeOutputs = (keys: readonly string[]): IndicatorOutput[] => [
          ...keys.map(k => ({ key: k, kind: 'line' as const, color: '#3b82f6', values: [10, 11] })),
          ...(includeReadoutOnly ? [{ key: 'ro_only', kind: 'line' as const, color: '#999', readoutOnly: true, values: [1, 2] }] : []),
        ]

        const refs = new Map<string, Map<string, ISeriesApi<SeriesType>>>()
        syncIndicators(fakeChart, refs, [{ key: 'kdas:1', title: 'KDAS', outputs: makeOutputs(prevKeys) }], timeAxis, false, 0, false)
        expect(addedCount).toBe(prevKeys.length)
        expect(liveSeries.size).toBe(prevKeys.length)

        addedCount = 0
        removedCount = 0
        syncIndicators(fakeChart, refs, [{ key: 'kdas:1', title: 'KDAS', outputs: makeOutputs(nextKeys) }], timeAxis, false, 0, false)

        const prevSet = new Set(prevKeys)
        const nextSet = new Set(nextKeys)
        const expectedAdded = nextKeys.filter(k => !prevSet.has(k)).length
        const expectedRemoved = prevKeys.filter(k => !nextSet.has(k)).length

        expect(addedCount).toBe(expectedAdded)
        expect(removedCount).toBe(expectedRemoved)
        expect(liveSeries.size).toBe(nextKeys.length)
        const groupMap = refs.get('kdas:1')
        expect(groupMap?.has('ro_only') ?? false).toBe(false)
        expect([...(groupMap?.keys() ?? [])].sort()).toEqual([...nextKeys].sort())
      },
      { seed: 0x6344, runs: 80, label: 'BUG-344 main-overlay output key diff reconciler' },
    )
  })
})
