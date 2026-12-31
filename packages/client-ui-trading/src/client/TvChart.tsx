/**
 * TradingView lightweight-charts v5 wrapper (pane 0 candles/area + main overlays; pane 1+ sub indicators).
 */
import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import {
  AreaSeries, CandlestickSeries, HistogramSeries, LineSeries, LineStyle, createChart, createSeriesMarkers,
} from 'lightweight-charts'
import type {
  AutoscaleInfo, BarPrice, Coordinate, IChartApi, IPriceLine, ISeriesApi, ISeriesMarkersPluginApi,
  Logical, LogicalRange, MouseEventParams, PriceFormatCustom, SeriesType, Time, UTCTimestamp,
} from 'lightweight-charts'
import { fmtAxis, fmtCompact, priceDigits, type CompactLocale } from './format.ts'
import {
  AXIS_FONT_SIZE, AXIS_SCALE_MARGIN, axisMinimumWidth,
  percentAxisRef, percentLabel, percentLabelCandidates,
} from './axis-width.ts'
import { TIME_SCALE_GEOMETRY, getChartThemeOptions, getChartThemeVisualOptions } from './chart-shared.ts'
import { getColorPalette, type ColorMode } from './color-mode.ts'
import { resolveHistogramBarColor, resolveOutputColor } from './indicator-color.ts'
import { isDarkTheme, useDarkTheme } from './theme-mode.ts'
import { chartXToContainerX, containerXToChartX, visibleDayMarkXs } from './chart-coordinate.ts'
import { fiveDayWheelStep, viewportResetStrategy } from './five-day-series.ts'
import { computeIntradayColorTicks, computeSymmetricBounds, intradayVisibleLogicalRange } from './multi-quote-intraday.ts'
import type { IndicatorOutput } from '@dshtrading/indicators'
import type { Kline } from './types.ts'
import { IndicatorHelpButton, type IndicatorHelpContent } from './IndicatorHelpButton.tsx'

export { isDarkTheme, TIME_SCALE_GEOMETRY, getChartThemeVisualOptions, getChartThemeOptions }

export interface TvBar {
  time: UTCTimestamp
  open: number
  high: number
  low: number
  close: number
}

export interface TvIndicatorGroup {
  key: string
  title?: string
  live?: true
  outputs: readonly IndicatorOutput[]
  emptyNotice?: string
  /** 指标使用说明帮助内容（传入时图例最右边显示 ? 按钮；未传入保持原样）。 */
  help?: IndicatorHelpContent | undefined
}

export function isPlaceholderGroup(group: TvIndicatorGroup): boolean {
  return group.emptyNotice !== undefined && group.outputs.length === 0
}

export interface ChartSignalMarkerInput {
  readonly time: number
  readonly action: 'entry' | 'exit'
  readonly price: number
  readonly reason: string
  readonly strategyName?: string | undefined
  readonly trade?: {
    readonly entryPrice: number
    readonly exitPrice: number
    readonly returnPercent: number
    readonly profit: number
    readonly holdingBars: number
  } | undefined
}

export interface ChartKnowledgeMarkerInput {
  readonly time: number
  readonly title: string
  readonly cardId: string
  readonly credibility: 'high' | 'medium' | 'low'
}

export interface ChartIndicatorMarkerInput {
  readonly indicatorTitle: string
  readonly time: number
  readonly price: number
  readonly color: string
  readonly position: 'belowBar' | 'aboveBar' | 'inBar'
  readonly text: string
  readonly title?: string | undefined
  readonly rows?: ReadonlyArray<{ readonly label: string; readonly value: string }> | undefined
}

export interface MarkerHoverInfo {
  x: number
  y: number
  containerWidth: number
  containerHeight: number
  signal?: ChartSignalMarkerInput
  indicator?: ChartIndicatorMarkerInput
  knowledge?: ChartKnowledgeMarkerInput
}

export interface TvChartProps {
  bars: readonly TvBar[]
  dataKey: string
  intraday: boolean
  percentRef?: number | undefined
  colorMode?: ColorMode
  mainOverlays: readonly TvIndicatorGroup[]
  subIndicators: readonly TvIndicatorGroup[]
  readoutIndex: number | null
  onHoverIndex: (index: number | null) => void
  rangeSelectionMode?: boolean | undefined
  onRangeSelect?: (range: { start: number; end: number } | null) => void
  selection?: { start: number; end: number } | null | undefined
  signalMarkers?: readonly ChartSignalMarkerInput[] | undefined
  knowledgeMarkers?: readonly ChartKnowledgeMarkerInput[] | undefined
  onMarkerHover?: (info: MarkerHoverInfo | null) => void
  markerTexts?: { entry: string; exit: string } | undefined
  liveText?: string | undefined
  onBarContextMenu?: (info: { index: number; x: number; y: number }) => boolean
  fiveDay?: { dayStarts: readonly number[] } | undefined
  onFiveDayWheel?: ((delta: -1 | 1) => void) | undefined
  chartType?: 'candles' | 'intraday' | undefined
  compact?: boolean | undefined
  mini?: boolean | undefined
  whitespaceTimes?: readonly UTCTimestamp[] | undefined
  topReadout?: ReactNode | undefined
  sessionBreakTimes?: readonly UTCTimestamp[] | undefined
  externalHoverIndex?: number | null | undefined
  volumeLocale?: CompactLocale | undefined
}

export function IndicatorPaneTitle(props: { title?: string | undefined; live?: true | undefined; liveText?: string | undefined }): React.JSX.Element {
  return (
    <span style={{ color: 'var(--dsw-futu-text-secondary)', fontWeight: 600, display: 'inline-flex', alignItems: 'baseline', gap: 8 }}>
      <span>{props.title}</span>
      {props.live === true && <span role="status" style={{ color: 'var(--dsw-futu-text-muted)', fontWeight: 500 }}>{props.liveText}</span>}
    </span>
  )
}

export function toBar(kline: Kline): TvBar {
  return {
    time: Math.floor(kline.openTime / 1000) as UTCTimestamp,
    open: kline.open,
    high: kline.high,
    low: kline.low,
    close: kline.close,
  }
}

export function subIndicatorPaneIndex(groupIndex: number): number {
  return 1 + groupIndex
}

function mirrorPercentFormat(refPriceRef: { current: number | null }): PriceFormatCustom {
  return { type: 'custom', minMove: 0.01, formatter: (price: BarPrice): string => percentLabel(Number(price), refPriceRef.current) }
}

const pad2 = (n: number): string => String(n).padStart(2, '0')
const localDate = (ms: number): string => { const d = new Date(ms); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` }
const localTime = (ms: number): string => { const d = new Date(ms); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}` }

function fiveDayTickLabel(ms: number, dayStartSet: ReadonlySet<number>, intraday: boolean): string {
  return intraday && dayStartSet.has(Math.floor(ms / 1000)) ? `${localDate(ms).slice(5)} ${localTime(ms)}` : fmtAxis(ms, intraday)
}

const AREA_THEME = {
  dark: { lineColor: '#60a5fa', topColor: 'rgba(96, 165, 250, 0.22)', bottomColor: 'rgba(96, 165, 250, 0.02)' },
  light: { lineColor: '#2563eb', topColor: 'rgba(37, 99, 235, 0.18)', bottomColor: 'rgba(37, 99, 235, 0.01)' },
} as const

const sameNums = (a: readonly number[], b: readonly number[]): boolean => a.length === b.length && a.every((v, i) => v === b[i])

function candlePaletteOptions(colorMode: ColorMode | undefined) {
  const p = getColorPalette(colorMode)
  return { upColor: p.upColor, downColor: p.downColor, borderUpColor: p.upColor, borderDownColor: p.downColor, wickUpColor: p.upColor, wickDownColor: p.downColor }
}

type IntradayAxisState = {
  leftWidth: number
  rightWidth: number
  pane0Height: number
  lastY: number | null
  ticks: Array<{ y: number; priceText: string; pctText: string; direction: 'up' | 'flat' | 'down' }>
}

function TvChartImpl(props: TvChartProps): React.JSX.Element {
  const { bars, dataKey, mainOverlays, subIndicators, readoutIndex } = props
  const isIntradayChart = props.chartType === 'intraday'
  const isCompact = props.compact === true
  const isMini = props.mini === true
  const dark = useDarkTheme()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const chartRef = useRef<IChartApi | null>(null)
  const candleRef = useRef<ISeriesApi<'Candlestick' | 'Area'> | null>(null)
  const prevCloseLineRef = useRef<IPriceLine | null>(null)
  const prevRef = useRef<{ key: string; bars: readonly TvBar[]; isIntradayChart: boolean } | null>(null)
  const markerPluginRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null)
  const markerMetaRef = useRef<MarkerMeta[]>([])
  const mirrorRefs = useRef<[ISeriesApi<'Line'>, ISeriesApi<'Line'>, ISeriesApi<'Line'>] | null>(null)
  const refPriceRef = useRef<number | null>(null)
  const fixedPercentRef = percentAxisRef(props.percentRef)
  const syncRefPriceRef = useRef<(() => void) | null>(null)
  const mirrorFormatRafRef = useRef(0)
  const rightAxisMinWidthRef = useRef(0)
  const mainRefs = useRef(new Map<string, Map<string, ISeriesApi<SeriesType>>>())
  const subRefs = useRef(new Map<string, Map<string, ISeriesApi<SeriesType>>>())
  const [paneTops, setPaneTops] = useState<number[]>([])
  const [paneAxes, setPaneAxes] = useState({ left: 0, right: 0, timeAxisHeight: 0 })
  const [breakXs, setBreakXs] = useState<number[]>([])
  const [intradayAxes, setIntradayAxes] = useState<IntradayAxisState | null>(null)
  const [localCrosshairY, setLocalCrosshairY] = useState<number | null>(null)
  const isLocalHoverRef = useRef(false)
  const propsRef = useRef(props)
  propsRef.current = props

  const dayStarts = props.fiveDay?.dayStarts
  const dayStartSet = useMemo(() => new Set(dayStarts ?? []), [dayStarts])
  const dayStartSetRef = useRef(dayStartSet)
  dayStartSetRef.current = dayStartSet
  const useColoredIntradayAxes = isIntradayChart && fixedPercentRef !== null && !isMini

  const scheduleMirrorFormatRefresh = (): void => {
    cancelAnimationFrame(mirrorFormatRafRef.current)
    mirrorFormatRafRef.current = requestAnimationFrame(() => {
      if (chartRef.current === null || mirrorRefs.current === null) return
      const priceFormat = mirrorPercentFormat(refPriceRef)
      for (const s of mirrorRefs.current) s.applyOptions({ priceFormat })
    })
  }

  const fitIntradaySession = (chart: IChartApi): void => {
    const total = propsRef.current.bars.length + (propsRef.current.whitespaceTimes?.length ?? 0)
    const cw = containerRef.current?.clientWidth ?? 400
    const miniNow = propsRef.current.mini === true
    const axesW = miniNow ? 0 : (chart.priceScale('left', 0).width() + chart.priceScale('right', 0).width() || 96)
    const rawRange = intradayVisibleLogicalRange(total, Math.max(120, cw - axesW))
    const range = rawRange !== null && miniNow ? { from: rawRange.from - 24, to: rawRange.to } : rawRange
    if (range !== null) chart.timeScale().setVisibleLogicalRange({ from: range.from as Logical, to: range.to as Logical })
  }

  useEffect(() => {
    const container = containerRef.current
    if (container === null) return
    const darkNow = isDarkTheme()
    const base = getChartThemeOptions(darkNow)
    const coloredInit = isIntradayChart && percentAxisRef(propsRef.current.percentRef) !== null
    const margins = isMini ? { top: 0.14, bottom: 0.08 } : isCompact ? { top: 0.14, bottom: 0.05 } : { top: AXIS_SCALE_MARGIN, bottom: AXIS_SCALE_MARGIN }
    const axisText = coloredInit || isMini ? 'rgba(0,0,0,0)' : base.layout.textColor
    const chart = createChart(container, {
      ...base,
      ...(isCompact ? { layout: { ...base.layout, fontSize: 10, attributionLogo: false } } : {}),
      leftPriceScale: { ...base.leftPriceScale, visible: !isMini, scaleMargins: margins, textColor: axisText, ...(isMini ? { minimumWidth: 0, borderVisible: false } : {}) },
      rightPriceScale: { ...base.rightPriceScale, visible: !isMini, scaleMargins: margins, textColor: axisText, ...(isMini ? { minimumWidth: 0, borderVisible: false } : {}) },
      ...(isMini ? { crosshair: { ...base.crosshair, horzLine: { ...base.crosshair.horzLine, labelVisible: false }, vertLine: { ...base.crosshair.vertLine, labelVisible: false } } } : {}),
      grid: { ...base.grid, horzLines: { ...base.grid.horzLines, visible: isMini ? false : !coloredInit } },
      localization: {
        timeFormatter: (time: Time): string => {
          const ms = Number(time) * 1000
          return propsRef.current.intraday ? `${localDate(ms)} ${localTime(ms)}` : localDate(ms)
        },
      },
      timeScale: {
        ...base.timeScale,
        ...(isMini ? { borderVisible: false } : {}),
        ...(isIntradayChart
          ? { rightOffset: 0, barSpacing: 6, minBarSpacing: 0.2, fixLeftEdge: !isMini, fixRightEdge: false }
          : isCompact ? { rightOffset: 2, barSpacing: 6, minBarSpacing: 0.2, fixLeftEdge: false, fixRightEdge: true } : {}),
        tickMarkFormatter: (time: Time): string => fiveDayTickLabel(Number(time) * 1000, dayStartSetRef.current, propsRef.current.intraday),
      },
    })
    chartRef.current = chart

    const mainSeries = isIntradayChart
      ? chart.addSeries(AreaSeries, {
          priceScaleId: 'left',
          ...(darkNow ? AREA_THEME.dark : AREA_THEME.light),
          lineWidth: 2,
          priceLineVisible: !isMini,
          priceLineWidth: 1,
          priceLineStyle: LineStyle.Dashed,
          lastValueVisible: !isMini,
          crosshairMarkerVisible: true,
          autoscaleInfoProvider: (original: () => AutoscaleInfo | null): AutoscaleInfo | null => {
            const o = original()
            const sym = computeSymmetricBounds(propsRef.current.bars, propsRef.current.mainOverlays, percentAxisRef(propsRef.current.percentRef))
            return sym === null ? o : { priceRange: { minValue: sym.minValue, maxValue: sym.maxValue }, ...(o?.margins !== undefined ? { margins: o.margins } : {}) }
          },
        })
      : chart.addSeries(CandlestickSeries, {
          priceScaleId: 'left',
          ...candlePaletteOptions(propsRef.current.colorMode),
          priceLineVisible: !isMini,
          priceLineWidth: 1,
          priceLineStyle: LineStyle.Dashed,
          lastValueVisible: !isMini,
        })
    candleRef.current = mainSeries

    const mkMirror = (lastValueVisible: boolean) => chart.addSeries(LineSeries, {
      color: 'rgba(0,0,0,0)',
      lineWidth: 1 as const,
      priceLineVisible: false,
      lastValueVisible,
      crosshairMarkerVisible: false,
      priceFormat: mirrorPercentFormat(refPriceRef),
    }, 0)
    mirrorRefs.current = [mkMirror(false), mkMirror(false), mkMirror(!isMini)]

    const syncRefPrice = (): void => {
      let next = percentAxisRef(propsRef.current.percentRef)
      if (next === null) {
        const barsNow = propsRef.current.bars
        const range: LogicalRange | null = chart.timeScale().getVisibleLogicalRange()
        if (barsNow.length > 0 && range !== null) {
          const close = barsNow[Math.min(barsNow.length - 1, Math.max(0, Math.ceil(range.from)))]?.close
          next = close !== undefined && Number.isFinite(close) && close > 0 ? close : null
        }
      }
      if (next === null || next === refPriceRef.current) return
      refPriceRef.current = next
      scheduleMirrorFormatRefresh()
    }
    syncRefPriceRef.current = syncRefPrice
    chart.timeScale().subscribeVisibleLogicalRangeChange(syncRefPrice)
    syncRefPrice()
    applyStretch(chart, isCompact)

    const onCrosshair = (param: MouseEventParams): void => {
      if (param.logical === undefined || param.time === undefined || param.logical < 0 || Math.round(param.logical) >= propsRef.current.bars.length) {
        isLocalHoverRef.current = false
        setLocalCrosshairY(prev => (prev === null ? prev : null))
        propsRef.current.onHoverIndex(null)
        propsRef.current.onMarkerHover?.(null)
        return
      }
      isLocalHoverRef.current = true
      if (isIntradayChart) {
        const nextY = param.point !== undefined && Number.isFinite(param.point.y) ? param.point.y : null
        setLocalCrosshairY(prev => (prev !== null && nextY !== null && Math.abs(prev - nextY) < 1 ? prev : nextY))
      }
      propsRef.current.onHoverIndex(param.logical)
      propsRef.current.onMarkerHover?.(hitTestMarker(param, propsRef, chart, mainSeries, container, markerMetaRef))
    }
    chart.subscribeCrosshairMove(onCrosshair)

    return () => {
      cancelAnimationFrame(mirrorFormatRafRef.current)
      isLocalHoverRef.current = false
      chart.unsubscribeCrosshairMove(onCrosshair)
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(syncRefPrice)
      markerPluginRef.current?.detach()
      markerPluginRef.current = null
      markerMetaRef.current = []
      mainRefs.current.clear()
      subRefs.current.clear()
      prevCloseLineRef.current = null
      prevRef.current = null
      rightAxisMinWidthRef.current = 0
      chart.remove()
      chartRef.current = null
      candleRef.current = null
      mirrorRefs.current = null
      refPriceRef.current = null
      syncRefPriceRef.current = null
    }
  }, [isIntradayChart, isCompact, isMini])

  useEffect(() => { syncRefPriceRef.current?.() }, [fixedPercentRef, isIntradayChart])

  useEffect(() => {
    const mainSeries = candleRef.current
    if (prevCloseLineRef.current !== null && mainSeries !== null) {
      mainSeries.removePriceLine(prevCloseLineRef.current)
      prevCloseLineRef.current = null
    }
    if (!isIntradayChart || mainSeries === null || fixedPercentRef === null) return
    prevCloseLineRef.current = mainSeries.createPriceLine({
      price: fixedPercentRef, color: dark ? '#64748b' : '#94a3b8', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: false, title: '',
    })
  }, [isIntradayChart, fixedPercentRef, dark, isMini])

  useEffect(() => {
    const chart = chartRef.current
    if (chart === null) return
    const visual = getChartThemeVisualOptions(dark)
    const margins = isMini ? { top: 0.14, bottom: 0.08 } : isCompact ? { top: 0.14, bottom: 0.05 } : { top: AXIS_SCALE_MARGIN, bottom: AXIS_SCALE_MARGIN }
    const axisText = isMini || useColoredIntradayAxes ? 'rgba(0,0,0,0)' : visual.layout.textColor
    chart.applyOptions({
      ...visual,
      ...(isCompact ? { layout: { ...visual.layout, fontSize: 10, attributionLogo: false } } : {}),
      grid: { ...visual.grid, horzLines: { ...visual.grid.horzLines, visible: isMini ? false : !useColoredIntradayAxes } },
      leftPriceScale: { ...visual.leftPriceScale, visible: !isMini, scaleMargins: margins, textColor: axisText, ...(isMini ? { minimumWidth: 0, borderVisible: false } : {}) },
      rightPriceScale: { ...visual.rightPriceScale, visible: !isMini, scaleMargins: margins, textColor: axisText, ...(isMini ? { minimumWidth: 0, borderVisible: false } : {}) },
      ...(isMini ? { crosshair: { ...visual.crosshair, horzLine: { ...visual.crosshair.horzLine, labelVisible: false }, vertLine: { ...visual.crosshair.vertLine, labelVisible: false } } } : {}),
    })
    if (isIntradayChart) (candleRef.current as ISeriesApi<'Area'> | null)?.applyOptions(dark ? AREA_THEME.dark : AREA_THEME.light)
  }, [dark, isIntradayChart, isCompact, useColoredIntradayAxes, isMini])

  useEffect(() => {
    if (!isIntradayChart) (candleRef.current as ISeriesApi<'Candlestick'> | null)?.applyOptions(candlePaletteOptions(props.colorMode))
  }, [props.colorMode, isIntradayChart])

  useEffect(() => {
    const mainSeries = candleRef.current
    const chart = chartRef.current
    if (mainSeries === null || chart === null) return
    const prev = prevRef.current
    prevRef.current = { key: dataKey, bars, isIntradayChart }
    const last = bars[bars.length - 1]
    const palette = getColorPalette(props.colorMode)
    const digits = priceDigits(last?.close)
    const priceFormat = { type: 'price' as const, precision: digits, minMove: 1 / 10 ** digits }

    if (isIntradayChart) {
      const refAnchor = fixedPercentRef ?? bars[0]?.close ?? last?.open
      const up = last !== undefined && refAnchor !== undefined ? last.close >= refAnchor : true
      const area = mainSeries as ISeriesApi<'Area'>
      area.applyOptions({ priceFormat, priceLineColor: up ? palette.upColor : palette.downColor })
      const areaData: Array<{ time: UTCTimestamp; value?: number }> = [
        ...bars.map(b => ({ time: b.time, value: b.close })),
        ...(props.whitespaceTimes ?? []).map(time => ({ time })),
      ]
      area.setData(areaData as Parameters<ISeriesApi<'Area'>['setData']>[0])
      if (prev === null || prev.key !== dataKey || prev.bars.length === 0 || !prev.isIntradayChart) fitIntradaySession(chart)
      return
    }

    const up = last !== undefined ? last.close >= last.open : true
    const candles = mainSeries as ISeriesApi<'Candlestick'>
    candles.applyOptions({ priceFormat, priceLineColor: up ? palette.upColor : palette.downColor })
    if (prev === null || prev.key !== dataKey || prev.isIntradayChart || bars.length < prev.bars.length || firstTimeDiffers(prev.bars, bars)) {
      candles.setData(bars as TvBar[])
      if (viewportResetStrategy(props.fiveDay !== undefined) === 'fit-window') chart.timeScale().fitContent()
      else { chart.timeScale().resetTimeScale(); chart.timeScale().scrollToRealTime() }
      return
    }
    for (let i = Math.max(prev.bars.length - 1, 0); i < bars.length; i++) candles.update(bars[i] as TvBar)
  }, [bars, dataKey, props.colorMode, props.fiveDay, props.whitespaceTimes, isIntradayChart, isCompact, isMini, fixedPercentRef])

  const [dayMarks, setDayMarks] = useState<number[]>([])
  const dayMarkRafRef = useRef(0)
  useEffect(() => {
    const chart = chartRef.current
    const starts = props.fiveDay?.dayStarts ?? []
    if (chart === null || starts.length === 0) { setDayMarks([]); return }
    const container = containerRef.current
    const measure = (): void => {
      if (chartRef.current !== chart) return
      const xs = visibleDayMarkXs(starts.map(t => chart.timeScale().timeToCoordinate(t as UTCTimestamp)), chart.priceScale('left').width(), container?.clientWidth ?? 0)
      setDayMarks(cur => (sameNums(cur, xs) ? cur : xs))
    }
    const schedule = (): void => { cancelAnimationFrame(dayMarkRafRef.current); dayMarkRafRef.current = requestAnimationFrame(measure) }
    schedule()
    chart.timeScale().subscribeVisibleLogicalRangeChange(schedule)
    const observer = container !== null ? new ResizeObserver(schedule) : null
    if (container !== null) observer?.observe(container)
    return () => {
      if (chartRef.current === chart) chart.timeScale().unsubscribeVisibleLogicalRangeChange(schedule)
      observer?.disconnect()
      cancelAnimationFrame(dayMarkRafRef.current)
    }
  }, [props.fiveDay, dataKey, bars, isMini, isIntradayChart, isCompact])

  useEffect(() => {
    const candles = candleRef.current
    if (candles === null) return
    const { markers, meta } = collectChartMarkers({
      bars, signalMarkers: props.signalMarkers, mainOverlays, knowledgeMarkers: props.knowledgeMarkers, dark, markerTexts: props.markerTexts,
    })
    markerMetaRef.current = meta
    if (markerPluginRef.current === null) markerPluginRef.current = createSeriesMarkers(candles, markers)
    else markerPluginRef.current.setMarkers(markers)
    if (meta.length === 0) propsRef.current.onMarkerHover?.(null)
  }, [props.signalMarkers, props.knowledgeMarkers, mainOverlays, bars, dark, props.markerTexts, isIntradayChart, isCompact, isMini])

  useEffect(() => {
    if (mirrorRefs.current === null) return
    const [top, bottom, badge] = mirrorRefs.current
    const topData: Array<{ time: UTCTimestamp; value?: number }> = []
    const bottomData: Array<{ time: UTCTimestamp; value?: number }> = []
    const closeData: Array<{ time: UTCTimestamp; value?: number }> = []
    let minPrice = Number.POSITIVE_INFINITY
    let maxPrice = Number.NEGATIVE_INFINITY
    let minClose = Number.POSITIVE_INFINITY
    let maxClose = Number.NEGATIVE_INFINITY
    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i]
      if (bar === undefined) continue
      let { high, low } = bar
      for (const g of mainOverlays) {
        for (const o of g.outputs) {
          if (o.readoutOnly === true) continue
          const v = o.values[i]
          if (v !== undefined && Number.isFinite(v)) { if (v > high) high = v; if (v < low) low = v }
        }
      }
      if (high > maxPrice) maxPrice = high
      if (low < minPrice) minPrice = low
      if (bar.close > maxClose) maxClose = bar.close
      if (bar.close < minClose) minClose = bar.close
      topData.push({ time: bar.time, value: high })
      bottomData.push({ time: bar.time, value: low })
      closeData.push({ time: bar.time, value: bar.close })
    }
    const sym = isIntradayChart ? computeSymmetricBounds(bars, mainOverlays, fixedPercentRef) : null
    if (sym !== null && topData[0]?.value !== undefined && bottomData[0]?.value !== undefined) {
      topData[0] = { time: topData[0].time, value: Math.max(topData[0].value, sym.maxValue) }
      bottomData[0] = { time: bottomData[0].time, value: Math.min(bottomData[0].value, sym.minValue) }
      minPrice = Math.min(minPrice, sym.minValue)
      maxPrice = Math.max(maxPrice, sym.maxValue)
    }
    if (isIntradayChart && props.whitespaceTimes) {
      for (const ts of props.whitespaceTimes) { topData.push({ time: ts }); bottomData.push({ time: ts }); closeData.push({ time: ts }) }
    }
    top.setData(topData as Parameters<ISeriesApi<'Line'>['setData']>[0])
    bottom.setData(bottomData as Parameters<ISeriesApi<'Line'>['setData']>[0])
    badge.setData(closeData as Parameters<ISeriesApi<'Line'>['setData']>[0])
    if (Number.isFinite(minPrice) && Number.isFinite(maxPrice)) {
      const chart = chartRef.current
      const minWidth = axisMinimumWidth(percentLabelCandidates({ minPrice, maxPrice, minClose, maxClose, ref: percentAxisRef(propsRef.current.percentRef) }))
      if (!isMini && chart !== null && minWidth > 0 && minWidth !== rightAxisMinWidthRef.current) {
        rightAxisMinWidthRef.current = minWidth
        chart.applyOptions({ rightPriceScale: { minimumWidth: minWidth } })
      }
    }
    const last = bars[bars.length - 1]
    const refAnchor = isIntradayChart ? (fixedPercentRef ?? bars[0]?.close ?? last?.open) : bars[bars.length - 2]?.close
    if (last !== undefined && refAnchor !== undefined) {
      const p = getColorPalette(propsRef.current.colorMode)
      badge.applyOptions({ priceLineColor: last.close >= refAnchor ? p.upColor : p.downColor })
    }
  }, [bars, mainOverlays, props.colorMode, props.whitespaceTimes, isIntradayChart, isCompact, isMini, fixedPercentRef])

  useEffect(() => {
    const chart = chartRef.current
    if (chart === null) return
    const timeAxis = bars.map(b => b.time)
    syncIndicators(chart, mainRefs.current, mainOverlays, timeAxis, false, 0, dark)
    syncIndicators(chart, subRefs.current, subIndicators, timeAxis, true, subIndicatorPaneIndex(0), dark)
    applyStretch(chart, isCompact)
  }, [mainOverlays, subIndicators, bars, props.colorMode, dark, isIntradayChart, isCompact, isMini])

  const intradayFitStateRef = useRef<{ key: string; total: number; hadBars: boolean; isCompact: boolean } | null>(null)
  useEffect(() => {
    const chart = chartRef.current
    const container = containerRef.current
    if (!isIntradayChart || chart === null || container === null) { intradayFitStateRef.current = null; return }
    const total = bars.length + (props.whitespaceTimes?.length ?? 0)
    const prev = intradayFitStateRef.current
    const hadBars = bars.length > 0
    if (prev === null || prev.key !== dataKey || prev.total !== total || prev.isCompact !== isCompact || (!prev.hadBars && hadBars)) {
      fitIntradaySession(chart)
    }
    intradayFitStateRef.current = { key: dataKey, total, hadBars, isCompact }
    let lastWidth = container.clientWidth
    let raf = 0
    const observer = new ResizeObserver(() => {
      const nextWidth = container.clientWidth
      if (nextWidth <= 0 || nextWidth === lastWidth) return
      lastWidth = nextWidth
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => { if (chartRef.current === chart) fitIntradaySession(chart) })
    })
    observer.observe(container)
    return () => { cancelAnimationFrame(raf); observer.disconnect() }
  }, [isIntradayChart, dataKey, bars.length, props.whitespaceTimes?.length, isCompact, isMini])

  useEffect(() => {
    const container = containerRef.current
    const chart = chartRef.current
    if (container === null || chart === null) return
    let raf = 0
    const measure = (): void => {
      if (chartRef.current !== chart) return
      const panes = chart.panes()
      if (panes.length === 0) {
        setPaneTops(c => (c.length === 0 ? c : []))
        setBreakXs(c => (c.length === 0 ? c : []))
        setIntradayAxes(c => (c === null ? c : null))
        return
      }
      const heights = panes.map(p => p.getHeight())
      const timeAxisHeight = chart.timeScale().height()
      const leftWidth = chart.priceScale('left', 0).width()
      const rightWidth = chart.priceScale('right', 0).width()
      const tops = computePaneTops(heights, container.clientHeight, timeAxisHeight)
      setPaneTops(c => (sameNums(c, tops) ? c : tops))
      setPaneAxes(c => (c.left === leftWidth && c.right === rightWidth && c.timeAxisHeight === timeAxisHeight ? c : { left: leftWidth, right: rightWidth, timeAxisHeight }))

      const plotRight = Math.max(leftWidth, container.clientWidth - rightWidth)
      const nextBreaks: number[] = []
      for (const ts of propsRef.current.sessionBreakTimes ?? []) {
        const cx = chart.timeScale().timeToCoordinate(ts)
        if (cx === null) continue
        const x = leftWidth + Number(cx)
        if (x > leftWidth + 1 && x < plotRight - 1) nextBreaks.push(Math.round(x))
      }
      setBreakXs(c => (sameNums(c, nextBreaks) ? c : nextBreaks))

      const series = candleRef.current
      const refNow = percentAxisRef(propsRef.current.percentRef)
      const barsNow = propsRef.current.bars
      const pane0Height = heights[0] ?? 0
      if (!isIntradayChart || isMini || refNow === null || series === null || barsNow.length === 0 || pane0Height <= 0) {
        setIntradayAxes(c => (c === null ? c : null))
        return
      }
      const rawTicks = computeIntradayColorTicks(computeSymmetricBounds(barsNow, propsRef.current.mainOverlays, refNow), refNow)
      const formatter = series.priceFormatter()
      const ticks: IntradayAxisState['ticks'] = []
      for (const tick of rawTicks) {
        const coord = series.priceToCoordinate(tick.price as BarPrice)
        if (coord === null) continue
        const y = Number(coord)
        if (Number.isFinite(y) && y >= 0 && y <= pane0Height) {
          ticks.push({ y, priceText: formatter.format(tick.price as BarPrice), pctText: percentLabel(tick.price, refNow), direction: tick.direction })
        }
      }
      const lastBar = barsNow[barsNow.length - 1]
      const rawLastY = lastBar !== undefined ? series.priceToCoordinate(lastBar.close as BarPrice) : null
      const lastY = rawLastY !== null && Number.isFinite(Number(rawLastY)) ? Number(rawLastY) : null
      setIntradayAxes({ leftWidth, rightWidth, pane0Height, lastY, ticks })
    }
    const schedule = (): void => { cancelAnimationFrame(raf); raf = requestAnimationFrame(measure) }
    schedule()
    const observer = new ResizeObserver(schedule)
    observer.observe(container)
    chart.timeScale().subscribeVisibleLogicalRangeChange(schedule)
    container.addEventListener('pointerup', schedule)
    return () => {
      cancelAnimationFrame(raf)
      observer.disconnect()
      if (chartRef.current === chart) chart.timeScale().unsubscribeVisibleLogicalRangeChange(schedule)
      container.removeEventListener('pointerup', schedule)
    }
  }, [mainOverlays, subIndicators, bars, props.colorMode, props.sessionBreakTimes, props.whitespaceTimes, isIntradayChart, isCompact, isMini, fixedPercentRef, dark])

  useEffect(() => {
    const chart = chartRef.current
    const mainSeries = candleRef.current
    if (chart === null || mainSeries === null || isLocalHoverRef.current) return
    const idx = props.externalHoverIndex
    const bar = idx !== null && idx !== undefined ? bars[idx] : undefined
    if (bar === undefined || chart.timeScale().timeToCoordinate(bar.time) === null) {
      try { chart.clearCrosshairPosition() } catch { /* ignore */ }
      return
    }
    try { chart.setCrosshairPosition(bar.close, bar.time, mainSeries) } catch { /* ignore */ }
  }, [props.externalHoverIndex, bars, isIntradayChart, isCompact, isMini])

  const fiveDayActive = props.onFiveDayWheel !== undefined
  useEffect(() => {
    const chart = chartRef.current
    if (chart === null) return
    const sel = props.rangeSelectionMode === true
    chart.applyOptions({
      handleScroll: { mouseWheel: !sel && !fiveDayActive, pressedMouseMove: !sel, horzTouchDrag: !sel, vertTouchDrag: !sel },
      handleScale: { mouseWheel: !sel && !fiveDayActive, pinch: !sel, axisPressedMouseMove: { time: !sel, price: !sel }, axisDoubleClickReset: { time: !sel, price: !sel } },
    })
  }, [props.rangeSelectionMode, fiveDayActive, isIntradayChart, isCompact, isMini])

  useEffect(() => {
    const container = containerRef.current
    if (container === null || !fiveDayActive) return
    let accum = 0
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      const step = propsRef.current.onFiveDayWheel
      if (step === undefined) return
      const next = fiveDayWheelStep(accum, e.deltaY, e.deltaMode)
      accum = next.accum
      if (next.delta !== 0) step(next.delta)
    }
    container.addEventListener('wheel', onWheel, { passive: false })
    return () => { container.removeEventListener('wheel', onWheel) }
  }, [fiveDayActive])

  const dragStartXRef = useRef<number | null>(null)
  const [dragRect, setDragRect] = useState<{ x1: number; x2: number } | null>(null)

  const handleRangePointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (propsRef.current.rangeSelectionMode !== true || e.button !== 0) return
    const x = e.clientX - e.currentTarget.getBoundingClientRect().left
    dragStartXRef.current = x
    setDragRect({ x1: x, x2: x })
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  const handleRangePointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (dragStartXRef.current === null) return
    setDragRect({ x1: dragStartXRef.current, x2: e.clientX - e.currentTarget.getBoundingClientRect().left })
  }

  const handleRangePointerUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    const startX = dragStartXRef.current
    if (startX === null) return
    dragStartXRef.current = null
    setDragRect(null)
    const chart = chartRef.current
    if (chart === null) return
    const paneOffset = chart.priceScale('left').width()
    const fromL = chart.timeScale().coordinateToLogical(containerXToChartX(startX, paneOffset))
    const toL = chart.timeScale().coordinateToLogical(containerXToChartX(e.clientX - e.currentTarget.getBoundingClientRect().left, paneOffset))
    if (fromL === null || toL === null) { propsRef.current.onRangeSelect?.(null); return }
    const lastIndex = Math.max(propsRef.current.bars.length - 1, 0)
    let [start, end] = [Math.round(fromL), Math.round(toL)]
    if (start > end) [start, end] = [end, start]
    start = Math.min(lastIndex, Math.max(0, start))
    end = Math.min(lastIndex, Math.max(0, end))
    propsRef.current.onRangeSelect?.(start === end ? null : { start, end })
  }

  const handleRangePointerCancel = (): void => { dragStartXRef.current = null; setDragRect(null) }

  const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>): void => {
    const handler = propsRef.current.onBarContextMenu
    const chart = chartRef.current
    if (handler === undefined || chart === null) return
    const box = e.currentTarget.getBoundingClientRect()
    const logical = chart.timeScale().coordinateToLogical(containerXToChartX(e.clientX - box.left, chart.priceScale('left').width()))
    if (logical === null) return
    const index = Math.round(Number(logical))
    if (index < 0 || index >= propsRef.current.bars.length) return
    if (handler({ index, x: e.clientX - box.left, y: e.clientY - box.top })) e.preventDefault()
  }

  const selectionRect = ((): { left: number; width: number } | null => {
    if (dragRect !== null) return { left: Math.min(dragRect.x1, dragRect.x2), width: Math.abs(dragRect.x2 - dragRect.x1) }
    if (props.rangeSelectionMode !== true || props.selection == null || chartRef.current === null) return null
    const chart = chartRef.current
    const x1 = chart.timeScale().logicalToCoordinate(props.selection.start as Logical)
    const x2 = chart.timeScale().logicalToCoordinate(props.selection.end as Logical)
    if (x1 === null || x2 === null) return null
    const left = chartXToContainerX(Math.min(Number(x1), Number(x2)) as Coordinate, chart.priceScale('left').width())
    return left === null ? null : { left, width: Math.abs(Number(x2) - Number(x1)) }
  })()

  const colorPalette = getColorPalette(props.colorMode)
  const tickBaseStyle: CSSProperties = {
    position: 'absolute', height: 12, lineHeight: '12px', fontSize: isCompact ? 10 : AXIS_FONT_SIZE,
    fontFamily: 'var(--dsw-futu-font-mono)', fontVariantNumeric: 'tabular-nums', zIndex: 1, whiteSpace: 'nowrap', overflow: 'hidden',
  }

  return (
    <div
      className="dshtrading-tv-chart"
      ref={containerRef}
      style={{ width: '100%', height: '100%', position: 'relative', cursor: props.rangeSelectionMode === true ? 'crosshair' : undefined }}
      onPointerDown={handleRangePointerDown}
      onPointerMove={handleRangePointerMove}
      onPointerUp={handleRangePointerUp}
      onPointerCancel={handleRangePointerCancel}
      onPointerLeave={() => { isLocalHoverRef.current = false; setLocalCrosshairY(p => (p === null ? p : null)) }}
      onContextMenu={handleContextMenu}
    >
      {props.topReadout !== undefined && (
        <div
          data-dshtrading-mq-readout=""
          style={{
            position: 'absolute', top: 2, left: paneAxes.left + 6, right: paneAxes.right + 6, zIndex: 2,
            pointerEvents: 'none', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis',
            fontSize: 10.5, fontFamily: 'var(--dsw-futu-font-mono)',
          }}
        >
          {props.topReadout}
        </div>
      )}
      {breakXs.map((x, i) => (
        <div
          key={`brk-${x}-${i}`}
          data-dshtrading-mq-break=""
          style={{ position: 'absolute', top: 0, bottom: paneAxes.timeAxisHeight, left: x, width: 1, borderLeft: '1px dashed var(--dsw-futu-border-default)', zIndex: 1, pointerEvents: 'none' }}
        />
      ))}
      {intradayAxes !== null && intradayAxes.ticks.map((tick, i) => {
        const tickColor = tick.direction === 'up' ? colorPalette.upColor : tick.direction === 'down' ? colorPalette.downColor : 'var(--dsw-futu-text-primary)'
        const hideLabel = (intradayAxes.lastY !== null && Math.abs(tick.y - intradayAxes.lastY) < 16)
          || (localCrosshairY !== null && Math.abs(tick.y - localCrosshairY) < 16)
        const labelTop = Math.max(0, Math.min(intradayAxes.pane0Height - 12, Math.round(tick.y - 6)))
        return (
          <div key={`caxis-${i}`} style={{ pointerEvents: 'none' }}>
            {tick.direction !== 'flat' && (
              <div style={{ position: 'absolute', top: Math.round(tick.y), left: intradayAxes.leftWidth, right: intradayAxes.rightWidth, height: 1, background: 'var(--dsw-futu-border-subtle)', zIndex: 0 }} />
            )}
            {!hideLabel && (
              <>
                <span data-dshtrading-mq-color-tick={tick.direction} style={{ ...tickBaseStyle, top: labelTop, left: 0, width: Math.max(0, intradayAxes.leftWidth - 6), textAlign: 'right', color: tickColor }}>
                  {tick.priceText}
                </span>
                <span style={{ ...tickBaseStyle, top: labelTop, right: 2, width: Math.max(0, intradayAxes.rightWidth - 8), textAlign: 'left', color: tickColor }}>
                  {tick.pctText}
                </span>
              </>
            )}
          </div>
        )
      })}
      {selectionRect !== null && (
        <div
          style={{
            position: 'absolute', top: 0, bottom: 0, left: selectionRect.left, width: selectionRect.width,
            background: 'var(--dsw-futu-accent-subtle)', borderLeft: '1px solid var(--dsw-futu-accent-border)',
            borderRight: '1px solid var(--dsw-futu-accent-border)', zIndex: 1, pointerEvents: 'none',
          }}
        />
      )}
      {dayMarks.map((x, i) => (
        <div
          key={`${x}-${i}`}
          data-dshtrading-day-boundary=""
          style={{ position: 'absolute', top: 0, bottom: 0, left: x, width: 1, background: 'var(--dsw-futu-border-default)', opacity: 0.6, zIndex: 1, pointerEvents: 'none' }}
        />
      ))}
      {subIndicators.map((group, groupIndex) => {
        const top = paneTops[subIndicatorPaneIndex(groupIndex)]
        if (top === undefined) return null
        const legendStyle: CSSProperties = {
          position: 'absolute', left: isCompact && paneAxes.left > 0 ? paneAxes.left + 6 : isCompact ? 6 : 8,
          top: top + (isCompact ? 2 : 4), zIndex: 2, pointerEvents: 'none',
          fontSize: isCompact ? 9.5 : 10.5, fontFamily: 'var(--dsw-futu-font-mono)', display: 'flex', gap: isCompact ? 6 : 8,
          ...(isCompact ? {
            maxWidth: `calc(100% - ${(paneAxes.left || 6) + (paneAxes.right || 6) + 12}px)`,
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
          } : {}),
        }
        if (isPlaceholderGroup(group)) {
          return (
            <div key={group.key} style={legendStyle}>
              <IndicatorPaneTitle title={group.title} />
              <span style={{ color: 'var(--dsw-futu-text-muted)', fontWeight: 500 }}>{group.emptyNotice}</span>
              {group.help !== undefined && <IndicatorHelpButton help={group.help} />}
            </div>
          )
        }
        if (readoutIndex === null) return null
        return (
          <div key={group.key} style={legendStyle}>
            <IndicatorPaneTitle title={group.title} live={group.live} liveText={props.liveText} />
            {group.outputs.map((output) => {
              const value = output.values[readoutIndex]
              if (value === undefined || !Number.isFinite(value)) return null
              const formatted = isCompact && (output as PriceFormatField).priceFormat === 'volume'
                ? fmtCompact(value, props.volumeLocale ?? 'zh')
                : value.toFixed(output.precision ?? 2)
              return (
                <span key={output.key} style={{ color: resolveOutputColor(output, dark), fontWeight: 500 }}>
                  {output.key}: {formatted}
                </span>
              )
            })}
            {group.help !== undefined && <IndicatorHelpButton help={group.help} />}
          </div>
        )
      })}
    </div>
  )
}

export type MarkerMeta = {
  index: number
  signal?: ChartSignalMarkerInput
  indicator?: ChartIndicatorMarkerInput
  knowledge?: ChartKnowledgeMarkerInput
}

export interface CollectedChartMarker {
  time: UTCTimestamp
  position: 'belowBar' | 'aboveBar' | 'inBar'
  color: string
  shape: 'arrowUp' | 'arrowDown' | 'circle' | 'square'
  text: string
}

const toUnixSec = (t: number): UTCTimestamp => (t > 1e11 ? Math.floor(t / 1000) : t) as UTCTimestamp

export function collectChartMarkers(input: {
  bars: readonly TvBar[]
  signalMarkers?: readonly ChartSignalMarkerInput[] | undefined
  mainOverlays?: readonly TvIndicatorGroup[] | undefined
  knowledgeMarkers?: readonly ChartKnowledgeMarkerInput[] | undefined
  dark: boolean
  markerTexts?: { entry: string; exit: string } | undefined
}): { markers: CollectedChartMarker[]; meta: MarkerMeta[] } {
  const { bars, signalMarkers, mainOverlays, knowledgeMarkers, dark, markerTexts } = input
  const markers: CollectedChartMarker[] = []
  const meta: MarkerMeta[] = []
  const indexOfTime = new Map<number, number>()
  bars.forEach((b, i) => { indexOfTime.set(b.time as number, i) })

  for (const s of signalMarkers ?? []) {
    const t = toUnixSec(s.time)
    const entry = s.action === 'entry'
    markers.push({ time: t, position: entry ? 'belowBar' : 'aboveBar', color: entry ? '#22c55e' : '#ef4444', shape: entry ? 'arrowUp' : 'arrowDown', text: entry ? (markerTexts?.entry ?? 'Buy') : (markerTexts?.exit ?? 'Sell') })
    meta.push({ index: indexOfTime.get(t as number) ?? -1, signal: s })
  }

  for (const group of mainOverlays ?? []) {
    const groupTitle = group.title ?? group.key
    for (const output of group.outputs) {
      for (const m of output.markers ?? []) {
        const bar = bars[m.barIndex]
        if (bar === undefined) continue
        const color = dark ? (m.darkColor ?? m.color) : m.color
        markers.push({ time: bar.time, position: m.position, color, shape: m.shape, text: m.text })
        meta.push({
          index: m.barIndex,
          indicator: {
            indicatorTitle: groupTitle, time: (bar.time as number) * 1000, price: bar.close, color,
            position: m.position, text: m.text,
            ...(m.title !== undefined ? { title: m.title } : {}),
            ...(m.rows !== undefined ? { rows: m.rows } : {}),
          },
        })
      }
    }
  }

  for (const k of knowledgeMarkers ?? []) {
    const t = toUnixSec(k.time)
    markers.push({ time: t, position: 'aboveBar', color: '#3b82f6', shape: 'circle', text: '◆' })
    meta.push({ index: indexOfTime.get(t as number) ?? -1, knowledge: k })
  }

  markers.sort((a, b) => (a.time as number) - (b.time as number))
  meta.sort((a, b) => a.index - b.index)
  return { markers, meta }
}

export function computePaneTops(heights: readonly number[], containerHeight: number, timeAxisHeight: number): number[] {
  if (heights.length === 0) return []
  const gapsTotal = heights.length > 1 ? Math.max(0, containerHeight - heights.reduce((s, h) => s + h, 0) - timeAxisHeight) : 0
  const sep = heights.length > 1 ? gapsTotal / (heights.length - 1) : 0
  const tops: number[] = []
  let acc = 0
  for (const h of heights) { tops.push(acc); acc += h + sep }
  return tops
}

export function findHoveredMarkerMeta(meta: readonly MarkerMeta[], index: number): MarkerMeta | undefined {
  return meta.find(m => m.index === index && m.signal !== undefined)
    ?? meta.find(m => m.index === index && m.indicator !== undefined)
    ?? meta.find(m => m.index === index && m.knowledge !== undefined)
}

function hitTestMarker(
  param: MouseEventParams,
  propsRef: { current: TvChartProps },
  chart: IChartApi,
  candles: ISeriesApi<'Candlestick' | 'Area'>,
  container: HTMLDivElement,
  metaRef: { current: readonly MarkerMeta[] },
): MarkerHoverInfo | null {
  const meta = metaRef.current
  if (meta.length === 0 || param.logical === undefined) return null
  const index = Math.round(Number(param.logical))
  const entry = findHoveredMarkerMeta(meta, index)
  if (entry === undefined) return null
  const x = chartXToContainerX(chart.timeScale().logicalToCoordinate(param.logical), chart.priceScale('left').width())
  if (x === null) return null
  const bar = propsRef.current.bars[index]
  const anchorPrice = entry.signal !== undefined
    ? (entry.signal.action === 'entry' ? bar?.low : bar?.high)
    : entry.indicator !== undefined ? (entry.indicator.position === 'aboveBar' ? bar?.high : bar?.low) : bar?.high
  const y = (anchorPrice !== undefined ? candles.priceToCoordinate(anchorPrice as BarPrice) : null) ?? param.point?.y ?? 0
  return {
    x, y, containerWidth: container.clientWidth, containerHeight: container.clientHeight,
    ...(entry.signal !== undefined ? { signal: entry.signal } : entry.indicator !== undefined ? { indicator: entry.indicator } : entry.knowledge !== undefined ? { knowledge: entry.knowledge } : {}),
  }
}

export function syncIndicators(
  chart: IChartApi,
  refs: Map<string, Map<string, ISeriesApi<SeriesType>>>,
  groups: readonly TvIndicatorGroup[],
  timeAxis: readonly UTCTimestamp[],
  recreateAll: boolean,
  basePane: number,
  dark: boolean,
): void {
  const nextKeys = new Set(groups.map(g => g.key))
  for (const [groupKey, seriesMap] of refs) {
    if (nextKeys.has(groupKey) && !recreateAll) continue
    for (const s of seriesMap.values()) chart.removeSeries(s)
    refs.delete(groupKey)
  }

  groups.forEach((group, groupIndex) => {
    const paneIndex = recreateAll ? basePane + groupIndex : basePane
    if (isPlaceholderGroup(group)) {
      if (refs.get(group.key) === undefined) {
        const map = new Map<string, ISeriesApi<SeriesType>>()
        refs.set(group.key, map)
        if (paneIndex > 0) map.set(EMPTY_PANE_SERIES_KEY, createEmptyPaneSeries(chart, paneIndex))
      }
      return
    }
    let seriesMap = refs.get(group.key)
    if (seriesMap === undefined) { seriesMap = new Map(); refs.set(group.key, seriesMap) }
    const drawable = group.outputs.filter(o => o.readoutOnly !== true)
    const outputKeys = new Set(drawable.map(o => o.key))
    const lines = drawable.map(output => {
      let series = seriesMap!.get(output.key)
      if (series === undefined) { series = createSeries(chart, output, paneIndex, dark); seriesMap!.set(output.key, series) }
      return { output, series }
    })
    for (const [key, series] of seriesMap) {
      if (outputKeys.has(key)) continue
      chart.removeSeries(series)
      seriesMap.delete(key)
    }
    for (const { output, series } of lines) {
      applySeriesColor(series, output, dark)
      if (output.kind === 'histogram') (series as ISeriesApi<'Histogram'>).setData(toHistogramData(output, timeAxis, dark))
      else (series as ISeriesApi<'Line' | 'Area'>).setData(toLineData(output, timeAxis))
    }
  })
}

const outputDigits = (output: IndicatorOutput): number => (output.precision === undefined ? 2 : Math.min(8, Math.max(0, Math.round(output.precision))))

type PriceFormatField = { priceFormat?: 'price' | 'volume' | undefined }

export function outputPriceFormat(output: IndicatorOutput): { type: 'price'; precision: number; minMove: number } | { type: 'volume' } {
  if ((output as PriceFormatField).priceFormat === 'volume') return { type: 'volume' as const }
  const digits = outputDigits(output)
  return { type: 'price' as const, precision: digits, minMove: 1 / 10 ** digits }
}

function applySeriesColor(series: ISeriesApi<SeriesType>, output: IndicatorOutput, dark: boolean): void {
  const color = resolveOutputColor(output, dark)
  if (output.kind === 'area') {
    const area = series as ISeriesApi<'Area'>
    if (area.options().lineColor !== color) area.applyOptions({ lineColor: color })
    return
  }
  const s = series as ISeriesApi<'Line' | 'Histogram'>
  if (s.options().color !== color) s.applyOptions({ color })
}

const EMPTY_PANE_SERIES_KEY = '\u0000aux-empty-pane'

function createEmptyPaneSeries(chart: IChartApi, paneIndex: number): ISeriesApi<SeriesType> {
  return chart.addSeries(LineSeries, { lineVisible: false, color: 'transparent', priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false }, paneIndex)
}

function outputLineStyle(output: IndicatorOutput): LineStyle {
  return output.lineStyle === 'dashed' ? LineStyle.Dashed : output.lineStyle === 'dotted' ? LineStyle.Dotted : LineStyle.Solid
}

function createSeries(chart: IChartApi, output: IndicatorOutput, paneIndex: number, dark: boolean): ISeriesApi<SeriesType> {
  const priceScaleId = paneIndex === 0 ? { priceScaleId: 'left' as const } : {}
  const priceFormat = outputPriceFormat(output)
  const color = resolveOutputColor(output, dark)
  if (output.kind === 'histogram') {
    return chart.addSeries(HistogramSeries, { ...priceScaleId, color, priceLineVisible: false, lastValueVisible: false, priceFormat }, paneIndex)
  }
  const common = {
    ...priceScaleId,
    lineStyle: outputLineStyle(output),
    priceLineVisible: false,
    lastValueVisible: output.showLastValue === true,
    crosshairMarkerVisible: false,
    priceFormat,
  }
  if (output.kind === 'area') {
    return chart.addSeries(AreaSeries, {
      ...common, lineColor: color, topColor: output.topColor ?? output.color,
      bottomColor: output.bottomColor ?? 'transparent', invertFilledArea: output.invertFilledArea ?? false,
      lineWidth: (output.lineWidth ?? 1.5) as 1 | 2 | 3 | 4,
    }, paneIndex)
  }
  return chart.addSeries(LineSeries, { ...common, color, lineWidth: (output.lineWidth ?? 1.2) as 1 | 2 | 3 | 4 }, paneIndex)
}

function toLineData(output: IndicatorOutput, timeAxis: readonly UTCTimestamp[]): Array<{ time: UTCTimestamp; value: number }> {
  const data: Array<{ time: UTCTimestamp; value: number }> = []
  for (let i = 0; i < output.values.length; i++) {
    const v = output.values[i]
    const time = timeAxis[i]
    if (v !== undefined && Number.isFinite(v) && time !== undefined) data.push({ time, value: v })
  }
  return data
}

export function toHistogramData(output: IndicatorOutput, timeAxis: readonly UTCTimestamp[], dark: boolean): Array<{ time: UTCTimestamp; value: number; color: string }> {
  const data: Array<{ time: UTCTimestamp; value: number; color: string }> = []
  for (let i = 0; i < output.values.length; i++) {
    const v = output.values[i]
    const time = timeAxis[i]
    if (v !== undefined && Number.isFinite(v) && time !== undefined) data.push({ time, value: v, color: resolveHistogramBarColor(output, v, dark) })
  }
  return data
}

function applyStretch(chart: IChartApi, compact = false): void {
  const panes = chart.panes()
  panes[0]?.setStretchFactor(compact ? 3.2 : 4)
  for (let i = 1; i < panes.length; i++) {
    panes[i]?.setStretchFactor(1)
    if (compact) {
      try { chart.priceScale('right', i).applyOptions({ scaleMargins: { top: 0.28, bottom: 0.02 } }) } catch { /* ignore */ }
    }
  }
}

function firstTimeDiffers(prev: readonly TvBar[], next: readonly TvBar[]): boolean {
  const common = Math.min(prev.length, next.length)
  for (let i = 0; i < common; i++) if (prev[i]?.time !== next[i]?.time) return true
  return false
}

export const TvChart = memo(TvChartImpl)
