/**
 * TradingView lightweight-charts v5 封装——中栏行情渲染器（富途牛牛视觉风格）。
 *
 * 结构：pane 0 = 蜡烛 + 主图叠加指标；pane 1+ = 每个副图指标独占一 pane
 * （v5 原生 panes）。图表没有内置成交量 pane——成交量由指标名册里的 `vol`
 * 指标（普通副图组）渲染，取消勾选即整个 pane 消失、下方副图随之上移。渲染层
 * 对指标实现零感知，只消费注册表 compute 的输出（@dshtrading/indicators 注册表）。
 * 唯一的例外是**占位 pane**（外部序列取不到的 aux 副图）：它没有 outputs，本层为它
 * 建一条不承载任何数值的锚序列（库的 pane 由序列隐式创建），撤下走同一套序列 diff。
 *
 * pane 内 legend：副图指标（pane 1+）的读数以绝对定位 overlay 显示在各自
 * pane 左上角（悬停跟随 readoutIndex，离场回落最新值）；主图指标读数由
 * QuoteStage 的读数行承载，不在这里重复。
 *
 * 视觉对齐：
 * - 红涨绿跌（#e64545 / #2ba471）
 * - 当前最新价水平虚线与坐标轴实心价签
 * - 紧凑网格与等宽数字
 */
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  AreaSeries, CandlestickSeries, ColorType, CrosshairMode, HistogramSeries, LineSeries, LineStyle, createChart, createSeriesMarkers,
} from 'lightweight-charts'
import type {
  AutoscaleInfo, Coordinate, IChartApi, IPriceLine, ISeriesApi, ISeriesMarkersPluginApi, Logical, LogicalRange, MouseEventParams, SeriesType, Time, UTCTimestamp,
} from 'lightweight-charts'
import type { BarPrice, PriceFormatCustom } from 'lightweight-charts'
import { fmtAxis, fmtCompact, priceDigits, type CompactLocale } from './format.ts'
import { AXIS_FONT_FAMILY, AXIS_FONT_SIZE, AXIS_SCALE_MARGIN, axisMinimumWidth, percentAxisRef, percentLabel, percentLabelCandidates } from './axis-width.ts'
import { getColorPalette, type ColorMode } from './color-mode.ts'
import { resolveHistogramBarColor, resolveOutputColor } from './indicator-color.ts'
import { isDarkTheme, useDarkTheme } from './theme-mode.ts'
import { chartXToContainerX, containerXToChartX, visibleDayMarkXs } from './chart-coordinate.ts'
import { fiveDayWheelStep, viewportResetStrategy } from './five-day-series.ts'
import { computeIntradayColorTicks, computeSymmetricBounds, intradayVisibleLogicalRange } from './multi-quote-intraday.ts'
import type { IndicatorOutput } from '@dshtrading/indicators'
import type { Kline } from './types.ts'

export { isDarkTheme }

export interface TvBar {
  time: UTCTimestamp
  open: number
  high: number
  low: number
  close: number
}

/** 一个指标实例的渲染输入（key = instanceKey，diff 锚点）。 */
export interface TvIndicatorGroup {
  key: string
  title?: string
  live?: true
  outputs: readonly IndicatorOutput[]
  /**
   * 空态占位组：该组**没有任何输出**，pane 照样出现、标题行改显示这句理由（已翻译的
   * 文案，词典归属在 UI 层）。占位组由 indicator-dispatch 在「声明了 aux 且每个声明键
   * 都没有非空序列」时给出——空 ≠ 0：不建数据点、不画零线、不前向填充、不伪造 live。
   */
  emptyNotice?: string
}

/** 占位组判据：带空态文案且没有任何输出。有输出就不是占位（两者不会同时成立）。 */
export function isPlaceholderGroup(group: TvIndicatorGroup): boolean {
  return group.emptyNotice !== undefined && group.outputs.length === 0
}

/* ── 图表标记输入（Issue #41）──────────────────────────────── */

/** 策略信号标记输入（从 marker-state 传入）。 */
export interface ChartSignalMarkerInput {
  readonly time: number
  readonly action: 'entry' | 'exit'
  readonly price: number
  readonly reason: string
}

/** 知识事件标记输入（从 marker-state 传入）。 */
export interface ChartKnowledgeMarkerInput {
  readonly time: number
  readonly title: string
  readonly cardId: string
  readonly credibility: 'high' | 'medium' | 'low'
}

/** 主图指标输出自带的 K 线事件标记（从 output.markers 提取）。 */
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

/** 悬停标记时传递给父级的详情（驱动 MarkerTooltip 渲染）。 */
export interface MarkerHoverInfo {
  /** 屏幕坐标 X（TvChart 容器坐标系）。 */
  x: number
  /** 屏幕坐标 Y（TvChart 容器坐标系）。 */
  y: number
  /** 容器尺寸（Tooltip 越界翻转钳位用）。 */
  containerWidth: number
  containerHeight: number
  /** 策略信号数据（与 indicator / knowledge 互斥）。 */
  signal?: ChartSignalMarkerInput
  /** 主图指标标记数据（与 signal / knowledge 互斥）。 */
  indicator?: ChartIndicatorMarkerInput
  /** 知识事件数据（与 signal / indicator 互斥）。 */
  knowledge?: ChartKnowledgeMarkerInput
}

export interface TvChartProps {
  bars: readonly TvBar[]
  /** market:symbol:interval——变化即全量重置并 fitContent。 */
  dataKey: string
  intraday: boolean
  /**
   * 右轴百分比参考价（五日级别传昨收，与头部涨跌幅同锚）：给了就固定，滚动/缩放/换档位
   * 都不再重算，右轴读数即头部那个涨跌幅的口径。缺省/非法退回「可视区最左一根收盘」。
   */
  percentRef?: number | undefined
  colorMode?: ColorMode
  mainOverlays: readonly TvIndicatorGroup[]
  subIndicators: readonly TvIndicatorGroup[]
  /** 悬停读数下标（null = 回落最新一根）；pane legend 与父级读数行同源。 */
  readoutIndex: number | null
  /** 十字线悬停的 K 线下标（离场为 null），父级负责 OHLC 读数。 */
  onHoverIndex: (index: number | null) => void
  /** 区间统计框选模式（2026-09-02）：true 时禁用拖拽平移/缩放，指针框选K线区间。 */
  rangeSelectionMode?: boolean | undefined
  /** 框选提交（逻辑下标闭区间；null = 点击清除）。 */
  onRangeSelect?: (range: { start: number; end: number } | null) => void
  /** 已提交的框选区间（父级持有以驱动统计面板；此处只负责高亮回显）。 */
  selection?: { start: number; end: number } | null | undefined
  /** 策略回测信号标记（可选，issue #41）。 */
  signalMarkers?: readonly ChartSignalMarkerInput[] | undefined
  /** 知识事件标记（可选，issue #41）。 */
  knowledgeMarkers?: readonly ChartKnowledgeMarkerInput[] | undefined
  /** 悬停标记时回调（null = 离开标记区域；父级负责渲染 Tooltip）。 */
  onMarkerHover?: (info: MarkerHoverInfo | null) => void
  /** 信号标记图上的短文案（买入/卖出，词典驱动）。 */
  markerTexts?: { entry: string; exit: string } | undefined
  liveText?: string | undefined
  /**
   * 右键某根 K 线（KDAS 关键日菜单入口）：index = 命中柱逻辑下标，x/y = 容器坐标。
   * 返回 true 表示已处理（阻止浏览器默认菜单）；缺省/返回 false 保留默认菜单。
   * 是否启用（周期/指标守卫）由父级判定；换算与区间框选同源（coordinateToLogical
   * + 左轴宽修正）。
   */
  onBarContextMenu?: (info: { index: number; x: number; y: number }) => boolean
  /**
   * 五日级别（客户端视图级别 '5d'）：x 轴跨 5 个交易日拼接。dayStarts = 除显示
   * 窗口首日外每个交易日首根 bar 的 UTC 秒（日界竖线与日期刻度）。成交量档位色
   * 由 `vol` 指标经 dispatch 的 barAux 通道自带，图表侧不参与。
   * 缺省即普通级别。
   */
  fiveDay?: { dayStarts: readonly number[] } | undefined
  /**
   * 五日级别的滚轮换档（-1 = 少显示一个交易日，+1 = 多显示一个）。给了即表示当前
   * 处于五日级别：库的滚轮缩放让位给换档——键在**级别**而不是数据是否到位，否则
   * 换级别后数据在途的那一瞬滚轮会退回缩放。
   */
  onFiveDayWheel?: ((delta: -1 | 1) => void) | undefined
  /**
   * 图表类型：'candles'（默认，蜡烛图）或 'intraday'（分时面积图，围绕 percentRef 对称纵轴）。
   */
  chartType?: 'candles' | 'intraday' | undefined
  /**
   * 紧凑模式（用于多股同列小格）：收紧右留白与间距，主副图比例调为 3.2:1，副图 legend 字号缩小。
   */
  compact?: boolean | undefined
  /**
   * 分时右侧未来交易时段的空白时间戳（UTCTimestamp 升序，用于铺满完整交易时段横轴）。
   */
  whitespaceTimes?: readonly UTCTimestamp[] | undefined
  /**
   * 浮于主图左上角的单行读数内容（用于在紧凑网格里替代独立读数栏）。
   */
  topReadout?: ReactNode | undefined
  /**
   * 午休/休市分界时刻（UTCTimestamp 升序，用于绘制纵向虚分隔线）。
   */
  sessionBreakTimes?: readonly UTCTimestamp[] | undefined
  /**
   * 外部联动十字线指向的 K 线逻辑下标（null/undefined = 清除）。
   */
  externalHoverIndex?: number | null | undefined
  /**
   * 成交量紧凑单位口径（zh / en，缺省 'zh'）。
   */
  volumeLocale?: CompactLocale | undefined
}

export function IndicatorPaneTitle(props: { title?: string | undefined; live?: true | undefined; liveText?: string | undefined }): React.JSX.Element {
  return (
    <span style={{ color: 'var(--dsw-futu-text-secondary, #5f6672)', fontWeight: 600, display: 'inline-flex', alignItems: 'baseline', gap: 8 }}>
      <span>{props.title}</span>
      {props.live === true && <span role="status" style={{ color: 'var(--dsw-futu-text-tertiary, #8a919c)', fontWeight: 500 }}>{props.liveText}</span>}
    </span>
  )
}

/** kline → 图表 bar（openTime 毫秒 → UTC 秒）。 */
export function toBar(kline: Kline): TvBar {
  return {
    time: Math.floor(kline.openTime / 1000) as UTCTimestamp,
    open: kline.open,
    high: kline.high,
    low: kline.low,
    close: kline.close,
  }
}

/**
 * 副图指标的 pane 序号：pane 0 归蜡烛 + 主图叠加，副图从 pane 1 起按激活顺序
 * 排列。图表不再有内置成交量 pane，所以第一个副图指标（含 `vol`）就是 pane 1；
 * 取消勾选后剩余副图整体前移。序列创建与 legend 定位共用这一处序号来源。
 */
export function subIndicatorPaneIndex(groupIndex: number): number {
  return 1 + groupIndex
}

/**
 * 右轴价格格式（2026-09-02 相对涨跌幅轴）：镜像序列的数值仍是**价位**，仅
 * 标签经本 formatter 换算为相对参考价的百分比——两轴刻度行逐行对齐的关键。
 * 参考价从 refPriceRef 惰性读取（滚动/缩放时经 applyOptions 换新对象强制重绘）。
 * 负数带负号、正数不带正号（同花顺式）。
 */
function mirrorPercentFormat(refPriceRef: { current: number | null }): PriceFormatCustom {
  return {
    type: 'custom',
    minMove: 0.01,
    // 口径与右轴宽度下限（axis-width.ts）共用同一个 percentLabel——两份实现漂移会让
    // minimumWidth 偏窄、抖动回归，且没有任何测试能发现。
    formatter: (price: BarPrice): string => percentLabel(Number(price), refPriceRef.current),
  }
}

const pad2 = (n: number): string => String(n).padStart(2, '0')

function localDate(ms: number): string {
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function localTime(ms: number): string {
  const date = new Date(ms)
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

/** 五日级别的轴刻度：日界（该日首根 bar）带日期，其余只带时刻。 */
function fiveDayTickLabel(ms: number, dayStartSet: ReadonlySet<number>, intraday: boolean): string {
  const seconds = Math.floor(ms / 1000)
  if (intraday && dayStartSet.has(seconds)) return `${localDate(ms).slice(5)} ${localTime(ms)}`
  return fmtAxis(ms, intraday)
}

/**
 * 时轴几何（与主题无关）：只在 createChart 给一次，**主题热切换不得重放**。轻量图表
 * 收到 barSpacing 会按新间距重排可见范围——亮暗两套的这些值完全相同，重放纯属损失，
 * 却会清掉用户当前的缩放/平移（2026-10-14 五日级别实测：fit 铺满 5 个交易日、4 条
 * 日界的视窗在切主题后塌回约一小时）。
 */
export const TIME_SCALE_GEOMETRY = {
  rightOffset: 6,
  barSpacing: 9,
  minBarSpacing: 0.5,
  fixLeftEdge: true,
  fixRightEdge: true,
  shiftVisibleRangeOnNewBar: true,
} as const

/**
 * 主题视觉选项 = 完整主题选项去掉创建期结构键（时轴几何 + autoSize）。主题热切换只重放
 * 这一份：亮/暗两套的差异全在这里（布局、网格、双价格轴、十字线、时轴边框色）。结构键
 * 一次都不重放——时轴几何会按新间距重排可见范围，autoSize 会重新量测容器，两者都能动到
 * 用户当前的缩放/平移。
 */
export function getChartThemeVisualOptions(dark: boolean) {
  if (dark) {
    return {
      layout: {
        background: { type: ColorType.Solid, color: '#131722' },
        textColor: '#787b86',
        fontSize: AXIS_FONT_SIZE,
        fontFamily: AXIS_FONT_FAMILY,
        panes: {
          separatorColor: '#2a2e39',
          separatorHoverColor: '#363a45',
          enableResize: true,
        },
      },
      grid: {
        vertLines: { color: '#1e222d' },
        horzLines: { color: '#1e222d' },
      },
      leftPriceScale: {
        visible: true,
        borderColor: '#2a2e39',
        scaleMargins: { top: AXIS_SCALE_MARGIN, bottom: AXIS_SCALE_MARGIN },
        entireTextOnly: true,
      },
      rightPriceScale: {
        borderColor: '#2a2e39',
        scaleMargins: { top: AXIS_SCALE_MARGIN, bottom: AXIS_SCALE_MARGIN },
        entireTextOnly: true,
      },
      timeScale: { borderColor: '#2a2e39' },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color: '#787b86',
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: '#2a2e39',
        },
        horzLine: {
          color: '#787b86',
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: '#2a2e39',
        },
      },
    } as const
  }
  return {
    layout: {
      background: { type: ColorType.Solid, color: '#ffffff' },
      textColor: '#5f6672',
      fontSize: AXIS_FONT_SIZE,
      fontFamily: AXIS_FONT_FAMILY,
      panes: {
        separatorColor: '#e3e6ea',
        separatorHoverColor: '#c8cdd4',
        enableResize: true,
      },
    },
    grid: {
      vertLines: { color: '#f5f6f8' },
      horzLines: { color: '#f0f2f5' },
    },
    // 双价格轴（2026-09-02）：左轴=价格（蜡烛+主图指标），右轴=相对涨跌幅
    // （镜像序列把刻度值钉在与左轴相同的价位上，标签经 formatter 换算成百分比，
    // 两轴刻度行逐行对齐——同花顺式）。scaleMargins 必须两轴一致，包络范围才同映射。
    leftPriceScale: {
      visible: true,
      borderColor: '#e5e7eb',
      scaleMargins: { top: AXIS_SCALE_MARGIN, bottom: AXIS_SCALE_MARGIN },
      entireTextOnly: true,
    },
    rightPriceScale: {
      borderColor: '#e5e7eb',
      scaleMargins: { top: AXIS_SCALE_MARGIN, bottom: AXIS_SCALE_MARGIN },
      entireTextOnly: true,
    },
    timeScale: { borderColor: '#e5e7eb' },
    crosshair: {
      mode: CrosshairMode.Normal,
      vertLine: {
        color: '#8e95a3',
        width: 1,
        style: LineStyle.Dashed,
        labelBackgroundColor: '#1a1e24',
      },
      horzLine: {
        color: '#8e95a3',
        width: 1,
        style: LineStyle.Dashed,
        labelBackgroundColor: '#1a1e24',
      },
    },
  } as const
}

/**
 * createChart 的完整主题选项：创建期结构键（autoSize + 时轴几何）+ 随主题变化的视觉选项。
 * 两套主题的结构键逐键相同，差异只在视觉选项里。
 */
export function getChartThemeOptions(dark: boolean) {
  const visual = getChartThemeVisualOptions(dark)
  return { autoSize: true, ...visual, timeScale: { ...TIME_SCALE_GEOMETRY, ...visual.timeScale } }
}

function TvChartImpl(props: TvChartProps): React.JSX.Element {
  const { bars, dataKey, mainOverlays, subIndicators, readoutIndex } = props
  const isIntradayChart = props.chartType === 'intraday'
  const isCompact = props.compact === true

  const dark = useDarkTheme()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const chartRef = useRef<IChartApi | null>(null)
  const candleRef = useRef<ISeriesApi<'Candlestick' | 'Area'> | null>(null)
  const prevCloseLineRef = useRef<IPriceLine | null>(null)
  const prevRef = useRef<{ key: string; bars: readonly TvBar[]; isIntradayChart: boolean } | null>(null)
  const markerPluginRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null)
  /** 当前图上标记的元数据（命中检测用；与 markerPlugin 的 markers 同步重建）。 */
  const markerMetaRef = useRef<MarkerMeta[]>([])
  /** 右轴镜像序列（透明）：top/bottom 钉范围，close 供轴上百分比徽标。 */
  const mirrorTopRef = useRef<ISeriesApi<'Line'> | null>(null)
  const mirrorBottomRef = useRef<ISeriesApi<'Line'> | null>(null)
  const mirrorCloseRef = useRef<ISeriesApi<'Line'> | null>(null)
  /** 右轴百分比参考价（固定锚点或可视区最左一根K线收盘；null = 未定）。 */
  const refPriceRef = useRef<number | null>(null)
  /** 五日级别右轴锚点（昨收）；null = 沿用「可视区最左一根收盘」口径。 */
  const fixedPercentRef = percentAxisRef(props.percentRef)
  /** 挂载期建好的参考价重算入口（锚点变化时复用同一份口径，不另写一份）。 */
  const syncRefPriceRef = useRef<(() => void) | null>(null)
  const mirrorFormatRafRef = useRef(0)
  /** 右轴宽度下限（px；0 = 未锁）。锁住「轴宽 ↔ 绘图区宽」正反馈，见 axis-width.ts。 */
  const rightAxisMinWidthRef = useRef(0)
  /** 主图/副图各一张序列表：groupKey → outputKey → series（结构 diff 用）。 */
  const mainRefs = useRef(new Map<string, Map<string, ISeriesApi<SeriesType>>>())
  const subRefs = useRef(new Map<string, Map<string, ISeriesApi<SeriesType>>>())
  /** 各 pane 顶缘 y 坐标（legend overlay 定位用）；空数组 = 尚未测量。 */
  const [paneTops, setPaneTops] = useState<number[]>([])
  /** 双轴像素宽与时轴高（浮层读数 / 午休线 / 分色刻度定位复用）。 */
  const [paneAxes, setPaneAxes] = useState<{ left: number; right: number; timeAxisHeight: number }>({
    left: 0,
    right: 0,
    timeAxisHeight: 0,
  })
  /** 分时午休纵向虚线 X 坐标列表（容器坐标系）。 */
  const [breakXs, setBreakXs] = useState<number[]>([])
  /** 分时分色双轴刻度与水平引导线快照。 */
  const [intradayAxes, setIntradayAxes] = useState<{
    leftWidth: number
    rightWidth: number
    pane0Height: number
    lastY: number | null
    ticks: Array<{ y: number; priceText: string; pctText: string; direction: 'up' | 'flat' | 'down' }>
  } | null>(null)
  /** 本地悬停十字线 y 坐标（避免分色刻度字样压到悬停浮标）。 */
  const [localCrosshairY, setLocalCrosshairY] = useState<number | null>(null)
  /** 本地指针是否位于本图内（true 时不让外部联动覆盖本地十字线）。 */
  const isLocalHoverRef = useRef(false)
  /** 最新 props 快照，供只跑一次的 chart 工厂与事件回调读取。 */
  const propsRef = useRef(props)
  propsRef.current = props

  /** 五日级别日界集合（tick formatter 的 O(1) 判据；只跑一次的 chart 工厂经 propsRef 读）。 */
  const dayStarts = props.fiveDay?.dayStarts
  const dayStartSet = useMemo(() => new Set(dayStarts ?? []), [dayStarts])
  const dayStartSetRef = useRef(dayStartSet)
  dayStartSetRef.current = dayStartSet

  const useColoredIntradayAxes = isIntradayChart && fixedPercentRef !== null

  /** 参考价变化后 rAF 去抖刷新镜像 formatter（新 formatter 对象强制轴重绘）。 */
  const scheduleMirrorFormatRefresh = (): void => {
    cancelAnimationFrame(mirrorFormatRafRef.current)
    mirrorFormatRafRef.current = requestAnimationFrame(() => {
      if (chartRef.current === null) return
      const format = mirrorPercentFormat(refPriceRef)
      for (const series of [mirrorTopRef.current, mirrorBottomRef.current, mirrorCloseRef.current]) {
        series?.applyOptions({ priceFormat: format })
      }
    })
  }

  /** 分时视窗契约：从开盘第一分钟（0）铺满至收盘，并按绘图区像素宽留出防裁切右槽。 */
  const fitIntradaySession = (chart: IChartApi): void => {
    const total = propsRef.current.bars.length + (propsRef.current.whitespaceTimes?.length ?? 0)
    const containerWidth = containerRef.current?.clientWidth ?? 400
    const leftW = chart.priceScale('left', 0).width()
    const rightW = chart.priceScale('right', 0).width()
    const axesW = leftW + rightW > 0 ? leftW + rightW : 96
    const plotW = Math.max(120, containerWidth - axesW)
    const range = intradayVisibleLogicalRange(total, plotW)
    if (range === null) return
    chart.timeScale().setVisibleLogicalRange({
      from: range.from as Logical,
      to: range.to as Logical,
    })
  }

  // ---- 图表生命周期（仅挂载/卸载各一次；chartType / compact 变化时重建主序列与布局） ----
  useEffect(() => {
    const container = containerRef.current
    if (container === null) return
    const darkNow = isDarkTheme()
    const initialTheme = getChartThemeOptions(darkNow)
    const compactMargins = { top: 0.14, bottom: 0.05 }
    const coloredInit = isIntradayChart && percentAxisRef(propsRef.current.percentRef) !== null
    const chart = createChart(container, {
      ...initialTheme,
      ...(isCompact ? {
        layout: { ...initialTheme.layout, fontSize: 10, attributionLogo: false },
        leftPriceScale: {
          ...initialTheme.leftPriceScale,
          scaleMargins: compactMargins,
          ...(coloredInit ? { textColor: 'rgba(0,0,0,0)' } : {}),
        },
        rightPriceScale: {
          ...initialTheme.rightPriceScale,
          scaleMargins: compactMargins,
          ...(coloredInit ? { textColor: 'rgba(0,0,0,0)' } : {}),
        },
      } : coloredInit ? {
        leftPriceScale: { ...initialTheme.leftPriceScale, textColor: 'rgba(0,0,0,0)' },
        rightPriceScale: { ...initialTheme.rightPriceScale, textColor: 'rgba(0,0,0,0)' },
      } : {}),
      ...(coloredInit ? {
        grid: { ...initialTheme.grid, horzLines: { ...initialTheme.grid.horzLines, visible: false } },
      } : {}),
      localization: {
        timeFormatter: (time: Time): string => {
          const ms = Number(time) * 1000
          return propsRef.current.intraday ? `${localDate(ms)} ${localTime(ms)}` : localDate(ms)
        },
      },
      timeScale: {
        ...initialTheme.timeScale,
        ...(isIntradayChart
          ? { rightOffset: 0, barSpacing: 6, minBarSpacing: 0.2, fixLeftEdge: true, fixRightEdge: false }
          : isCompact
            ? { rightOffset: 2, barSpacing: 6, minBarSpacing: 0.2, fixLeftEdge: false, fixRightEdge: true }
            : {}),
        // 五日级别：日界处显示日期（MM-DD HH:mm），其余刻度只显示时刻——跨 5 个
        // 交易日的横轴没有日期锚点就分不清哪根是哪天。
        tickMarkFormatter: (time: Time): string => {
          const ms = Number(time) * 1000
          return fiveDayTickLabel(ms, dayStartSetRef.current, propsRef.current.intraday)
        },
      },
    })
    chartRef.current = chart

    const initialPalette = getColorPalette(propsRef.current.colorMode)
    const mainSeries = isIntradayChart
      ? chart.addSeries(AreaSeries, {
          priceScaleId: 'left',
          lineColor: darkNow ? '#60a5fa' : '#2563eb',
          topColor: darkNow ? 'rgba(96, 165, 250, 0.22)' : 'rgba(37, 99, 235, 0.18)',
          bottomColor: darkNow ? 'rgba(96, 165, 250, 0.02)' : 'rgba(37, 99, 235, 0.01)',
          lineWidth: 2,
          priceLineVisible: true,
          priceLineWidth: 1,
          priceLineStyle: LineStyle.Dashed,
          lastValueVisible: true,
          crosshairMarkerVisible: true,
          autoscaleInfoProvider: (original: () => AutoscaleInfo | null): AutoscaleInfo | null => {
            const base = original()
            const ref = percentAxisRef(propsRef.current.percentRef)
            const sym = computeSymmetricBounds(propsRef.current.bars, propsRef.current.mainOverlays, ref)
            if (sym === null) return base
            return {
              priceRange: { minValue: sym.minValue, maxValue: sym.maxValue },
              ...(base?.margins !== undefined ? { margins: base.margins } : {}),
            }
          },
        })
      : chart.addSeries(CandlestickSeries, {
          // 左轴承载价格（蜡烛 + 主图叠加指标都在 left）；右轴留给百分比镜像序列。
          priceScaleId: 'left',
          upColor: initialPalette.upColor,
          downColor: initialPalette.downColor,
          borderUpColor: initialPalette.upColor,
          borderDownColor: initialPalette.downColor,
          wickUpColor: initialPalette.upColor,
          wickDownColor: initialPalette.downColor,
          priceLineVisible: true,
          priceLineWidth: 1,
          priceLineStyle: LineStyle.Dashed,
          lastValueVisible: true,
        })
    candleRef.current = mainSeries

    // 右轴镜像序列（主图 pane）：三根透明 LineSeries 把右轴数值范围钉在与左轴
    // 完全相同的价位集合上（最高/最低包络对齐蜡烛+主图指标的 autoscale 范围，
    // 收盘序列负责轴上当前价百分比徽标）。百分比只出现在标签 formatter 里——
    // 两侧刻度行因此逐行对齐（同花顺式右轴）。
    const mirrorBase = () => ({
      color: 'rgba(0,0,0,0)',
      lineWidth: 1 as const,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      priceFormat: mirrorPercentFormat(refPriceRef),
    })
    mirrorTopRef.current = chart.addSeries(LineSeries, { ...mirrorBase() }, 0)
    mirrorBottomRef.current = chart.addSeries(LineSeries, { ...mirrorBase() }, 0)
    mirrorCloseRef.current = chart.addSeries(LineSeries, {
      ...mirrorBase(),
      lastValueVisible: true,
    }, 0)

    // 参考价：固定锚点（五日级别 = 昨收）优先，否则取可视区最左一根K线收盘。滚动/缩放/
    // 换数据时经 visibleLogicalRange 事件重算，rAF 去抖后刷新镜像 formatter（新对象强制轴重绘）。
    const syncRefPrice = (): void => {
      let next = percentAxisRef(propsRef.current.percentRef)
      if (next === null) {
        const barsNow = propsRef.current.bars
        const range: LogicalRange | null = chart.timeScale().getVisibleLogicalRange()
        if (barsNow.length > 0 && range !== null) {
          const index = Math.min(barsNow.length - 1, Math.max(0, Math.ceil(range.from)))
          const close = barsNow[index]?.close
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
      if (
        param.logical === undefined
        || param.time === undefined
        || param.logical < 0
        || Math.round(param.logical) >= propsRef.current.bars.length
      ) {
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
      mirrorTopRef.current = null
      mirrorBottomRef.current = null
      mirrorCloseRef.current = null
      refPriceRef.current = null
      syncRefPriceRef.current = null
    }
  }, [isIntradayChart, isCompact])

  // 右轴锚点变化（进出五日级别、分时昨收变化、换标的换昨收）：立刻按新口径重设参考价，
  // 不等下一次可视区事件——否则退出五日级别后右轴会停在昨收口径上，锚点换了也不立刻生效。
  useEffect(() => {
    syncRefPriceRef.current?.()
  }, [fixedPercentRef, isIntradayChart])

  // 分时昨收水平虚线（仅 intraday 模式且有有效昨收时挂载）。
  useEffect(() => {
    const mainSeries = candleRef.current
    if (prevCloseLineRef.current !== null && mainSeries !== null) {
      mainSeries.removePriceLine(prevCloseLineRef.current)
      prevCloseLineRef.current = null
    }
    if (!isIntradayChart || mainSeries === null || fixedPercentRef === null) return
    prevCloseLineRef.current = mainSeries.createPriceLine({
      price: fixedPercentRef,
      color: dark ? '#64748b' : '#94a3b8',
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: false,
      title: '',
    })
  }, [isIntradayChart, fixedPercentRef, dark])

  // 主题与分时分色双轴同步（浅色 ↔ 深色及 fixedPercentRef 变化时安全重放视觉选项）。
  useEffect(() => {
    const chart = chartRef.current
    if (chart === null) return
    const visual = getChartThemeVisualOptions(dark)
    const margins = isCompact ? { top: 0.14, bottom: 0.05 } : { top: AXIS_SCALE_MARGIN, bottom: AXIS_SCALE_MARGIN }
    const axisText = useColoredIntradayAxes ? 'rgba(0,0,0,0)' : visual.layout.textColor
    chart.applyOptions({
      ...visual,
      ...(isCompact ? { layout: { ...visual.layout, fontSize: 10, attributionLogo: false } } : {}),
      grid: {
        ...visual.grid,
        horzLines: { ...visual.grid.horzLines, visible: !useColoredIntradayAxes },
      },
      leftPriceScale: { ...visual.leftPriceScale, scaleMargins: margins, textColor: axisText },
      rightPriceScale: { ...visual.rightPriceScale, scaleMargins: margins, textColor: axisText },
    })
    if (isIntradayChart) {
      ;(candleRef.current as ISeriesApi<'Area'> | null)?.applyOptions({
        lineColor: dark ? '#60a5fa' : '#2563eb',
        topColor: dark ? 'rgba(96, 165, 250, 0.22)' : 'rgba(37, 99, 235, 0.18)',
        bottomColor: dark ? 'rgba(96, 165, 250, 0.02)' : 'rgba(37, 99, 235, 0.01)',
      })
    }
  }, [dark, isIntradayChart, isCompact, useColoredIntradayAxes])

  // 涨跌配色热切换：蜡烛换色（分时线主色不随红涨绿跌变化；成交量由 `vol` 指标按自己的语义色渲染）。
  useEffect(() => {
    if (isIntradayChart) return
    const palette = getColorPalette(props.colorMode)
    ;(candleRef.current as ISeriesApi<'Candlestick'> | null)?.applyOptions({
      upColor: palette.upColor,
      downColor: palette.downColor,
      borderUpColor: palette.upColor,
      borderDownColor: palette.downColor,
      wickUpColor: palette.upColor,
      wickDownColor: palette.downColor,
    })
  }, [props.colorMode, isIntradayChart])

  // ---- 主序列数据：分时使用 AreaSeries + whitespaceTimes；蜡烛使用 dataKey 重置或尾部增量 ----
  useEffect(() => {
    const mainSeries = candleRef.current
    const chart = chartRef.current
    if (mainSeries === null || chart === null) return
    const prev = prevRef.current
    prevRef.current = { key: dataKey, bars, isIntradayChart }

    const last = bars[bars.length - 1]
    const palette = getColorPalette(props.colorMode)
    const priceFormat = { type: 'price' as const, precision: priceDigits(last?.close), minMove: 1 / 10 ** priceDigits(last?.close) }

    if (isIntradayChart) {
      const refAnchor = fixedPercentRef ?? bars[0]?.close ?? last?.open
      const up = last !== undefined && refAnchor !== undefined ? last.close >= refAnchor : true
      const areaSeries = mainSeries as ISeriesApi<'Area'>
      areaSeries.applyOptions({
        priceFormat,
        priceLineColor: up ? palette.upColor : palette.downColor,
      })
      const areaData: Array<{ time: UTCTimestamp; value?: number }> = bars.map(bar => ({
        time: bar.time,
        value: bar.close,
      }))
      if (props.whitespaceTimes !== undefined && props.whitespaceTimes.length > 0) {
        for (const ts of props.whitespaceTimes) {
          areaData.push({ time: ts })
        }
      }
      areaSeries.setData(areaData as Parameters<ISeriesApi<'Area'>['setData']>[0])
      const isReset = prev === null || prev.key !== dataKey || prev.bars.length === 0 || !prev.isIntradayChart
      if (isReset) {
        fitIntradaySession(chart)
      }
      return
    }

    const up = last !== undefined ? last.close >= last.open : true
    const candles = mainSeries as ISeriesApi<'Candlestick'>
    candles.applyOptions({
      priceFormat,
      priceLineColor: up ? palette.upColor : palette.downColor,
    })

    if (
      prev === null
      || prev.key !== dataKey
      || prev.isIntradayChart
      || bars.length < prev.bars.length
      || firstTimeDiffers(prev.bars, bars)
    ) {
      candles.setData(bars as TvBar[])
      if (viewportResetStrategy(props.fiveDay !== undefined) === 'fit-window') {
        // 五日级别：默认铺满整个 5 日窗口（5 段拼接 + 4 条日界可见）。主题设了
        // fixLeftEdge/fixRightEdge，此时库的 minBarSpacing 下限正好等于「全部点铺满」，
        // fitContent 不会被钳短；视窗不锁定，用户仍可缩放平移。
        chart.timeScale().fitContent()
      } else {
        // 常规级别：既有行为（默认 barSpacing + 最新价贴右缘），零改动。
        chart.timeScale().resetTimeScale()
        chart.timeScale().scrollToRealTime()
      }
      return
    }
    for (let index = Math.max(prev.bars.length - 1, 0); index < bars.length; index++) {
      candles.update(bars[index] as TvBar)
    }
  }, [bars, dataKey, props.colorMode, props.fiveDay, props.whitespaceTimes, isIntradayChart, isCompact, fixedPercentRef])

  // ---- 五日级别日界竖线：日界时刻 → 容器 x 坐标（滚动/缩放/换数据都要重算） ----
  const [dayMarks, setDayMarks] = useState<number[]>([])
  const dayMarkRafRef = useRef(0)
  useEffect(() => {
    const chart = chartRef.current
    const starts = props.fiveDay?.dayStarts ?? []
    if (chart === null || starts.length === 0) {
      setDayMarks([])
      return
    }
    const container = containerRef.current
    const measure = (): void => {
      // 轴宽每次量测现取（axisMinimumWidth 会随价位/徽标变化），换算只有一处实现。
      const paneOffset = chart.priceScale('left').width()
      const chartXs = starts.map(time => chart.timeScale().timeToCoordinate(time as UTCTimestamp))
      const xs = visibleDayMarkXs(chartXs, paneOffset, container?.clientWidth ?? 0)
      setDayMarks(current => (current.length === xs.length && current.every((x, index) => x === xs[index]) ? current : xs))
    }
    const schedule = (): void => {
      cancelAnimationFrame(dayMarkRafRef.current)
      dayMarkRafRef.current = requestAnimationFrame(measure)
    }
    schedule()
    chart.timeScale().subscribeVisibleLogicalRangeChange(schedule)
    // 容器宽度变化（面板折叠/窗口 resize）会改变可视根数，日界进出视窗都要重测。
    const observer = container !== null ? new ResizeObserver(schedule) : null
    if (container !== null) observer?.observe(container)
    return () => {
      if (chartRef.current === chart) {
        chart.timeScale().unsubscribeVisibleLogicalRangeChange(schedule)
      }
      observer?.disconnect()
      cancelAnimationFrame(dayMarkRafRef.current)
    }
  }, [props.fiveDay, dataKey, bars])

  // ---- 策略信号、主图指标与知识事件标记（Issue #41 + 指标标记扩展）────────────
  useEffect(() => {
    const candles = candleRef.current
    if (candles === null) return
    const { markers, meta } = collectChartMarkers({
      bars,
      signalMarkers: props.signalMarkers,
      mainOverlays,
      knowledgeMarkers: props.knowledgeMarkers,
      dark,
      markerTexts: props.markerTexts,
    })
    markerMetaRef.current = meta
    if (markerPluginRef.current === null) {
      markerPluginRef.current = createSeriesMarkers(candles, markers)
    } else {
      markerPluginRef.current.setMarkers(markers)
    }
    // 标记消失（切标的/关开关）后悬停详情立即清场。
    if (meta.length === 0) propsRef.current.onMarkerHover?.(null)
  }, [props.signalMarkers, props.knowledgeMarkers, mainOverlays, bars, dark, props.markerTexts, isIntradayChart, isCompact])

  // ---- 右轴镜像数据：top/bottom 包络 = 蜡烛高低 ∪ 主图指标输出（与左轴
  // autoscale 范围完全一致，两轴刻度行对齐的前提），close 序列驱动百分比徽标。
  // 全量 setData：160 根 × 3 序列，30s resync / 5s 尾随合并的节奏下成本可忽略。
  useEffect(() => {
    const top = mirrorTopRef.current
    const bottom = mirrorBottomRef.current
    const badge = mirrorCloseRef.current
    if (top === null || bottom === null || badge === null) return
    const topData: Array<{ time: UTCTimestamp; value?: number }> = []
    const bottomData: Array<{ time: UTCTimestamp; value?: number }> = []
    const closeData: Array<{ time: UTCTimestamp; value?: number }> = []
    // 包络与收盘极值：右轴宽度下限的输入（见下）。可视区无关，只随数据变化。
    let minPrice = Number.POSITIVE_INFINITY
    let maxPrice = Number.NEGATIVE_INFINITY
    let minClose = Number.POSITIVE_INFINITY
    let maxClose = Number.NEGATIVE_INFINITY
    for (let index = 0; index < bars.length; index++) {
      const bar = bars[index]
      if (bar === undefined) continue
      let high = bar.high
      let low = bar.low
      for (const group of mainOverlays) {
        for (const output of group.outputs) {
          if (output.readoutOnly === true) continue
          const value = output.values[index]
          if (value === undefined || !Number.isFinite(value)) continue
          if (value > high) high = value
          if (value < low) low = value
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
    const sym = isIntradayChart
      ? computeSymmetricBounds(bars, mainOverlays, fixedPercentRef)
      : null
    if (sym !== null && topData.length > 0 && bottomData.length > 0) {
      const firstTop = topData[0]
      const firstBottom = bottomData[0]
      if (firstTop !== undefined && firstTop.value !== undefined) {
        topData[0] = { time: firstTop.time, value: Math.max(firstTop.value, sym.maxValue) }
      }
      if (firstBottom !== undefined && firstBottom.value !== undefined) {
        bottomData[0] = { time: firstBottom.time, value: Math.min(firstBottom.value, sym.minValue) }
      }
      minPrice = Math.min(minPrice, sym.minValue)
      maxPrice = Math.max(maxPrice, sym.maxValue)
    }
    if (isIntradayChart && props.whitespaceTimes !== undefined && props.whitespaceTimes.length > 0) {
      for (const ts of props.whitespaceTimes) {
        topData.push({ time: ts })
        bottomData.push({ time: ts })
        closeData.push({ time: ts })
      }
    }
    top.setData(topData as Parameters<ISeriesApi<'Line'>['setData']>[0])
    bottom.setData(bottomData as Parameters<ISeriesApi<'Line'>['setData']>[0])
    badge.setData(closeData as Parameters<ISeriesApi<'Line'>['setData']>[0])
    // 右轴宽度下限：轴宽 = 最宽刻度标签宽度，百分号标签正数不带号、量级跨 10/100
    // 各差一个字符，宽度随可视区在 5/6/7 字符间跳 → 绘图区宽 → 可视 K 线 → 自缩放
    // → 标签 → 轴宽 正反馈（实测 625px 容器宽下无限抖动）。按数据极值给出的最宽
    // 标签锁死下限，反馈即断开。下限只随数据变化，不随可视区变化。候选标签已把
    // scaleMargins 把轴范围撑出数据区间的部分算进去（axis-width.ts）。
    if (Number.isFinite(minPrice) && Number.isFinite(maxPrice)) {
      const chart = chartRef.current
      // 五日级别的固定锚点（昨收）可落在可视收盘区间之外，候选按锚点直接算。
      const minWidth = axisMinimumWidth(percentLabelCandidates({ minPrice, maxPrice, minClose, maxClose, ref: percentAxisRef(propsRef.current.percentRef) }))
      if (chart !== null && minWidth > 0 && minWidth !== rightAxisMinWidthRef.current) {
        rightAxisMinWidthRef.current = minWidth
        chart.applyOptions({ rightPriceScale: { minimumWidth: minWidth } })
      }
    }
    // 徽标底色跟随最新一根K线方向（与左轴价格徽标同款着色逻辑）。
    const last = bars[bars.length - 1]
    const prev = bars[bars.length - 2]
    if (isIntradayChart) {
      const refAnchor = fixedPercentRef ?? bars[0]?.close ?? last?.open
      if (last !== undefined && refAnchor !== undefined) {
        const palette = getColorPalette(propsRef.current.colorMode)
        badge.applyOptions({ priceLineColor: last.close >= refAnchor ? palette.upColor : palette.downColor })
      }
    } else if (last !== undefined && prev !== undefined) {
      const palette = getColorPalette(propsRef.current.colorMode)
      badge.applyOptions({ priceLineColor: last.close >= prev.close ? palette.upColor : palette.downColor })
    }
  }, [bars, mainOverlays, props.colorMode, props.whitespaceTimes, isIntradayChart, isCompact, fixedPercentRef])

  // ---- 指标序列：结构 diff + 数据同步 ----
  useEffect(() => {
    const chart = chartRef.current
    if (chart === null) return
    const timeAxis = bars.map(bar => bar.time)
    syncIndicators(chart, mainRefs.current, mainOverlays, timeAxis, false, 0, dark)
    syncIndicators(chart, subRefs.current, subIndicators, timeAxis, true, subIndicatorPaneIndex(0), dark)
    applyStretch(chart, isCompact)
  }, [mainOverlays, subIndicators, bars, props.colorMode, dark, isIntradayChart, isCompact])

  const intradayFitStateRef = useRef<{ key: string; total: number; hadBars: boolean; isCompact: boolean } | null>(null)

  // ---- 分时全时段视角对齐：syncIndicators / applyStretch 之后铺满开盘到收盘；容器宽变化时同步重铺 ----
  useEffect(() => {
    const chart = chartRef.current
    const container = containerRef.current
    if (!isIntradayChart || chart === null || container === null) {
      intradayFitStateRef.current = null
      return
    }
    const total = bars.length + (props.whitespaceTimes?.length ?? 0)
    const prev = intradayFitStateRef.current
    const hadBars = bars.length > 0
    if (
      prev === null
      || prev.key !== dataKey
      || prev.total !== total
      || prev.isCompact !== isCompact
      || (!prev.hadBars && hadBars)
    ) {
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
      raf = requestAnimationFrame(() => {
        if (chartRef.current === chart) fitIntradaySession(chart)
      })
    })
    observer.observe(container)
    return () => {
      cancelAnimationFrame(raf)
      observer.disconnect()
    }
  }, [isIntradayChart, dataKey, bars.length, props.whitespaceTimes?.length, isCompact])

  // ---- pane 几何、午休分界线与分时分色双轴坐标测量（与指标/缩放/theme 同源） ----
  useEffect(() => {
    const container = containerRef.current
    const chart = chartRef.current
    if (container === null || chart === null) return
    let raf = 0
    const measure = (): void => {
      if (chartRef.current !== chart) return
      const panes = chart.panes()
      if (panes.length === 0) {
        setPaneTops(cur => (cur.length === 0 ? cur : []))
        setBreakXs(cur => (cur.length === 0 ? cur : []))
        setIntradayAxes(cur => (cur === null ? cur : null))
        return
      }
      const heights = panes.map(pane => pane.getHeight())
      // 容器高 = Σpane 高 + Σ分隔条 + 底部时间轴；先扣时间轴再反推分隔条厚度，
      // 否则分隔条被高估 timeAxis/(panes-1)，pane 越靠后 legend 下漂越多。
      const timeAxisHeight = chart.timeScale().height()
      const leftWidth = chart.priceScale('left', 0).width()
      const rightWidth = chart.priceScale('right', 0).width()
      const gapsTotal = panes.length > 1
        ? Math.max(0, container.clientHeight - heights.reduce((sum, height) => sum + height, 0) - timeAxisHeight)
        : 0
      const separator = panes.length > 1 ? gapsTotal / (panes.length - 1) : 0
      const tops: number[] = []
      let acc = 0
      for (const height of heights) {
        tops.push(acc)
        acc += height + separator
      }
      setPaneTops(cur => (cur.length === tops.length && cur.every((v, i) => v === tops[i]) ? cur : tops))
      setPaneAxes(cur => (
        cur.left === leftWidth && cur.right === rightWidth && cur.timeAxisHeight === timeAxisHeight
          ? cur
          : { left: leftWidth, right: rightWidth, timeAxisHeight }
      ))

      const breaks = propsRef.current.sessionBreakTimes ?? []
      const nextBreaks: number[] = []
      const plotRight = Math.max(leftWidth, container.clientWidth - rightWidth)
      for (const ts of breaks) {
        const cx = chart.timeScale().timeToCoordinate(ts)
        if (cx === null) continue
        const x = leftWidth + Number(cx)
        if (x > leftWidth + 1 && x < plotRight - 1) nextBreaks.push(Math.round(x))
      }
      setBreakXs(cur => (cur.length === nextBreaks.length && cur.every((v, i) => v === nextBreaks[i]) ? cur : nextBreaks))

      const series = candleRef.current
      const refNow = percentAxisRef(propsRef.current.percentRef)
      const barsNow = propsRef.current.bars
      const pane0Height = heights[0] ?? 0
      if (!isIntradayChart || refNow === null || series === null || barsNow.length === 0 || pane0Height <= 0) {
        setIntradayAxes(cur => (cur === null ? cur : null))
        return
      }
      const sym = computeSymmetricBounds(barsNow, propsRef.current.mainOverlays, refNow)
      const rawTicks = computeIntradayColorTicks(sym, refNow)
      const formatter = series.priceFormatter()
      const ticks: Array<{ y: number; priceText: string; pctText: string; direction: 'up' | 'flat' | 'down' }> = []
      for (const tick of rawTicks) {
        const coord = series.priceToCoordinate(tick.price as BarPrice)
        if (coord === null) continue
        const y = Number(coord)
        if (!Number.isFinite(y) || y < 0 || y > pane0Height) continue
        ticks.push({
          y,
          priceText: formatter.format(tick.price as BarPrice),
          pctText: percentLabel(tick.price, refNow),
          direction: tick.direction,
        })
      }
      const lastBar = barsNow[barsNow.length - 1]
      const rawLastY = lastBar !== undefined ? series.priceToCoordinate(lastBar.close as BarPrice) : null
      const lastY = rawLastY !== null && Number.isFinite(Number(rawLastY)) ? Number(rawLastY) : null
      setIntradayAxes({ leftWidth, rightWidth, pane0Height, lastY, ticks })
    }
    const schedule = (): void => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(measure)
    }
    schedule()
    const observer = new ResizeObserver(schedule)
    observer.observe(container)
    chart.timeScale().subscribeVisibleLogicalRangeChange(schedule)
    container.addEventListener('pointerup', schedule)
    return () => {
      cancelAnimationFrame(raf)
      observer.disconnect()
      if (chartRef.current === chart) {
        chart.timeScale().unsubscribeVisibleLogicalRangeChange(schedule)
      }
      container.removeEventListener('pointerup', schedule)
    }
  }, [mainOverlays, subIndicators, bars, props.colorMode, props.sessionBreakTimes, props.whitespaceTimes, isIntradayChart, isCompact, fixedPercentRef, dark])

  // ---- 外部联动十字线（多股同列悬停时间同步；本地指针悬停优先） ----
  useEffect(() => {
    const chart = chartRef.current
    const mainSeries = candleRef.current
    if (chart === null || mainSeries === null || isLocalHoverRef.current) return
    const idx = props.externalHoverIndex
    if (idx === null || idx === undefined) {
      try { chart.clearCrosshairPosition() } catch { /* ignore */ }
      return
    }
    const bar = bars[idx]
    if (bar === undefined || chart.timeScale().timeToCoordinate(bar.time) === null) {
      try { chart.clearCrosshairPosition() } catch { /* ignore */ }
      return
    }
    try {
      chart.setCrosshairPosition(bar.close, bar.time, mainSeries)
    } catch {
      /* 图表尚未首帧落定时静默忽略 */
    }
  }, [props.externalHoverIndex, bars, isIntradayChart, isCompact])

  // ---- 图表交互开关的唯一一处：框选模式全关；五日级别只关滚轮（滚轮改作换档，
  // 拖拽平移保留）。传完整对象而非布尔，库的布尔展开会把滚轮一起带走。 ----
  const fiveDayActive = props.onFiveDayWheel !== undefined
  useEffect(() => {
    const chart = chartRef.current
    if (chart === null) return
    const selecting = props.rangeSelectionMode === true
    chart.applyOptions({
      handleScroll: {
        mouseWheel: !selecting && !fiveDayActive,
        pressedMouseMove: !selecting,
        horzTouchDrag: !selecting,
        vertTouchDrag: !selecting,
      },
      handleScale: {
        mouseWheel: !selecting && !fiveDayActive,
        pinch: !selecting,
        axisPressedMouseMove: { time: !selecting, price: !selecting },
        axisDoubleClickReset: { time: !selecting, price: !selecting },
      },
    })
  }, [props.rangeSelectionMode, fiveDayActive, isIntradayChart, isCompact])

  // ---- 五日级别滚轮换档：库的滚轮缩放已关，滚轮事件全归这里。触控板一次两指滑动
  // 是一串小 delta，攒格判定交给 fiveDayWheelStep；回调经 propsRef 现取，
  // 免得每次父级渲染重挂监听。 ----
  useEffect(() => {
    const container = containerRef.current
    if (container === null || !fiveDayActive) return
    let accum = 0
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const step = propsRef.current.onFiveDayWheel
      if (step === undefined) return
      const next = fiveDayWheelStep(accum, event.deltaY, event.deltaMode)
      accum = next.accum
      if (next.delta !== 0) step(next.delta)
    }
    container.addEventListener('wheel', onWheel, { passive: false })
    return () => { container.removeEventListener('wheel', onWheel) }
  }, [fiveDayActive])

  // ---- 框选指针交互：按下记起点，移动更新矩形，抬起换算逻辑下标区间提交 ----
  const dragStartXRef = useRef<number | null>(null)
  const [dragRect, setDragRect] = useState<{ x1: number; x2: number } | null>(null)

  const handleRangePointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (propsRef.current.rangeSelectionMode !== true || event.button !== 0) return
    const box = event.currentTarget.getBoundingClientRect()
    const x = event.clientX - box.left
    dragStartXRef.current = x
    setDragRect({ x1: x, x2: x })
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const handleRangePointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (dragStartXRef.current === null) return
    const box = event.currentTarget.getBoundingClientRect()
    setDragRect({ x1: dragStartXRef.current, x2: event.clientX - box.left })
  }

  const handleRangePointerUp = (event: React.PointerEvent<HTMLDivElement>): void => {
    const startX = dragStartXRef.current
    if (startX === null) return
    dragStartXRef.current = null
    setDragRect(null)
    const chart = chartRef.current
    if (chart === null) return
    const box = event.currentTarget.getBoundingClientRect()
    // 容器坐标 → pane 坐标：时间刻度换算以 pane 左缘为原点，容器含左价格轴，
    // 不减去轴宽会整体右移选区（提交端被 lastIndex 钳位掩盖）。
    const paneOffset = chart.priceScale('left').width()
    const fromLogical = chart.timeScale().coordinateToLogical(containerXToChartX(startX, paneOffset))
    const toLogical = chart.timeScale().coordinateToLogical(containerXToChartX(event.clientX - box.left, paneOffset))
    if (fromLogical === null || toLogical === null) {
      propsRef.current.onRangeSelect?.(null)
      return
    }
    let start = Math.round(fromLogical)
    let end = Math.round(toLogical)
    if (start > end) [start, end] = [end, start]
    const lastIndex = Math.max(propsRef.current.bars.length - 1, 0)
    start = Math.min(lastIndex, Math.max(0, start))
    end = Math.min(lastIndex, Math.max(0, end))
    // 单击（无拖拽跨度）= 清除选区。
    if (start === end) {
      propsRef.current.onRangeSelect?.(null)
      return
    }
    propsRef.current.onRangeSelect?.({ start, end })
  }

  const handleRangePointerCancel = (): void => {
    dragStartXRef.current = null
    setDragRect(null)
  }

  // 右键 K 线命中：容器坐标 → 逻辑下标（与框选抬起换算同源：减左轴宽后走
  // coordinateToLogical，圆整钳位到序列范围）。命中才交给父级菜单并拦截默认菜单。
  const handleContextMenu = (event: React.MouseEvent<HTMLDivElement>): void => {
    const handler = propsRef.current.onBarContextMenu
    if (handler === undefined) return
    const chart = chartRef.current
    if (chart === null) return
    const box = event.currentTarget.getBoundingClientRect()
    const paneOffset = chart.priceScale('left').width()
    const logical = chart.timeScale().coordinateToLogical(containerXToChartX(event.clientX - box.left, paneOffset))
    if (logical === null) return
    const index = Math.round(Number(logical))
    const lastIndex = propsRef.current.bars.length - 1
    if (index < 0 || index > lastIndex) return
    if (handler({ index, x: event.clientX - box.left, y: event.clientY - box.top })) {
      event.preventDefault()
    }
  }

  // 高亮矩形：拖拽中用像素坐标；已提交选区由逻辑下标反查坐标（布局变化经
  // paneTops 测量 effect 的 ResizeObserver 触发重渲染重算）。logicalToCoordinate
  // 返回 pane 内坐标，绘制在容器上需加回左价格轴宽度（与 pointerup 换算互逆）。
  const selectionRect = ((): { left: number; width: number } | null => {
    if (dragRect !== null) {
      return { left: Math.min(dragRect.x1, dragRect.x2), width: Math.abs(dragRect.x2 - dragRect.x1) }
    }
    if (props.rangeSelectionMode === true && props.selection != null) {
      const chart = chartRef.current
      if (chart === null) return null
      const timeScale = chart.timeScale()
      const paneOffset = chart.priceScale('left').width()
      const x1 = timeScale.logicalToCoordinate(props.selection.start as Logical)
      const x2 = timeScale.logicalToCoordinate(props.selection.end as Logical)
      if (x1 === null || x2 === null) return null
      const left = chartXToContainerX(Math.min(Number(x1), Number(x2)) as Coordinate, paneOffset)
      if (left === null) return null
      return { left, width: Math.abs(Number(x2) - Number(x1)) }
    }
    return null
  })()

  const monoFont = AXIS_FONT_FAMILY
  const colorPalette = getColorPalette(props.colorMode)

  return (
    <div
      className="dshtrading-tv-chart"
      ref={containerRef}
      style={{
        width: '100%',
        height: '100%',
        position: 'relative',
        cursor: props.rangeSelectionMode === true ? 'crosshair' : undefined,
      }}
      onPointerDown={handleRangePointerDown}
      onPointerMove={handleRangePointerMove}
      onPointerUp={handleRangePointerUp}
      onPointerCancel={handleRangePointerCancel}
      onPointerLeave={() => {
        isLocalHoverRef.current = false
        setLocalCrosshairY(prev => (prev === null ? prev : null))
      }}
      onContextMenu={handleContextMenu}
    >
      {/* 浮层单行读数（省出独立读数栏高度给图表） */}
      {props.topReadout !== undefined && (
        <div
          data-dshtrading-mq-readout=""
          style={{
            position: 'absolute',
            top: 2,
            left: paneAxes.left + 6,
            right: paneAxes.right + 6,
            zIndex: 2,
            pointerEvents: 'none',
            overflow: 'hidden',
            whiteSpace: 'nowrap',
            textOverflow: 'ellipsis',
            fontSize: 10.5,
            fontFamily: 'var(--dsw-futu-font-mono)',
          }}
        >
          {props.topReadout}
        </div>
      )}
      {/* 分时午休纵向虚分隔线（A 股/港股 13:00，期货日盘 13:30） */}
      {breakXs.map((x, index) => (
        <div
          key={`brk-${x}-${index}`}
          data-dshtrading-mq-break=""
          style={{
            position: 'absolute',
            top: 0,
            bottom: paneAxes.timeAxisHeight,
            left: x,
            width: 1,
            borderLeft: '1px dashed var(--dsw-futu-border-default)',
            zIndex: 1,
            pointerEvents: 'none',
          }}
        />
      ))}
      {/* 分时昨收上下涨跌分色刻度与对称横引导线 */}
      {intradayAxes !== null && intradayAxes.ticks.map((tick, index) => {
        const tickColor = tick.direction === 'up'
          ? colorPalette.upColor
          : tick.direction === 'down'
            ? colorPalette.downColor
            : 'var(--dsw-futu-text-primary)'
        const hideLabel = (intradayAxes.lastY !== null && Math.abs(tick.y - intradayAxes.lastY) < 16)
          || (localCrosshairY !== null && Math.abs(tick.y - localCrosshairY) < 16)
        const labelTop = Math.max(0, Math.min(intradayAxes.pane0Height - 12, Math.round(tick.y - 6)))
        return (
          <div key={`caxis-${index}`} style={{ pointerEvents: 'none' }}>
            {tick.direction !== 'flat' && (
              <div
                style={{
                  position: 'absolute',
                  top: Math.round(tick.y),
                  left: intradayAxes.leftWidth,
                  right: intradayAxes.rightWidth,
                  height: 1,
                  background: 'var(--dsw-futu-border-subtle)',
                  zIndex: 0,
                }}
              />
            )}
            {!hideLabel && (
              <>
                <span
                  data-dshtrading-mq-color-tick={tick.direction}
                  style={{
                    position: 'absolute',
                    top: labelTop,
                    left: 0,
                    width: Math.max(0, intradayAxes.leftWidth - 6),
                    height: 12,
                    lineHeight: '12px',
                    textAlign: 'right',
                    fontSize: isCompact ? 10 : AXIS_FONT_SIZE,
                    fontFamily: 'var(--dsw-futu-font-mono)',
                    fontVariantNumeric: 'tabular-nums',
                    color: tickColor,
                    zIndex: 1,
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                  }}
                >
                  {tick.priceText}
                </span>
                <span
                  style={{
                    position: 'absolute',
                    top: labelTop,
                    right: 2,
                    width: Math.max(0, intradayAxes.rightWidth - 8),
                    height: 12,
                    lineHeight: '12px',
                    textAlign: 'left',
                    fontSize: isCompact ? 10 : AXIS_FONT_SIZE,
                    fontFamily: 'var(--dsw-futu-font-mono)',
                    fontVariantNumeric: 'tabular-nums',
                    color: tickColor,
                    zIndex: 1,
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                  }}
                >
                  {tick.pctText}
                </span>
              </>
            )}
          </div>
        )
      })}
      {/* 框选高亮带（拖拽中 / 已提交选区） */}
      {selectionRect !== null && (
        <div
          style={{
            position: 'absolute',
            top: 0,
            bottom: 0,
            left: selectionRect.left,
            width: selectionRect.width,
            background: 'rgba(37, 99, 235, 0.08)',
            borderLeft: '1px solid rgba(37, 99, 235, 0.4)',
            borderRight: '1px solid rgba(37, 99, 235, 0.4)',
            zIndex: 1,
            pointerEvents: 'none',
          }}
        />
      )}
      {/* 五日级别日界：每个交易日首根 K 线上的竖分隔线（隔夜/午休空档已被
          lightweight-charts 的槽位横轴压缩掉，只有这根线标出跨日边界） */}
      {dayMarks.map((x, index) => (
        <div
          key={`${x}-${index}`}
          data-dshtrading-day-boundary=""
          style={{
            position: 'absolute',
            top: 0,
            bottom: 0,
            left: x,
            width: 1,
            background: dark ? 'rgba(240, 243, 250, 0.28)' : 'rgba(15, 23, 42, 0.28)',
            zIndex: 1,
            pointerEvents: 'none',
          }}
        />
      ))}
      {/* pane 1+ legend：副图指标读数（分量按输出色着色，组名打头；pane 序号与
          序列创建同源——第一个副图指标即 pane 1，无成交量特例读数块）。
          占位组只有标题行 + 空态理由，且**不随悬停状态消失**（它就是那条理由本身）。 */}
      {subIndicators.map((group, groupIndex) => {
        const top = paneTops[subIndicatorPaneIndex(groupIndex)]
        if (top === undefined) return null
        const legendStyle = {
          position: 'absolute' as const,
          left: isCompact && paneAxes.left > 0 ? paneAxes.left + 6 : isCompact ? 6 : 8,
          top: top + (isCompact ? 2 : 4),
          zIndex: 2,
          pointerEvents: 'none' as const,
          fontSize: isCompact ? 9.5 : 10.5,
          fontFamily: monoFont,
          display: 'flex',
          gap: isCompact ? 6 : 8,
          ...(isCompact ? {
            maxWidth: `calc(100% - ${(paneAxes.left > 0 ? paneAxes.left : 6) + (paneAxes.right > 0 ? paneAxes.right : 6) + 12}px)`,
            whiteSpace: 'nowrap' as const,
            overflow: 'hidden' as const,
            textOverflow: 'ellipsis' as const,
          } : {}),
        }
        if (isPlaceholderGroup(group)) {
          return (
            <div key={group.key} style={legendStyle}>
              <IndicatorPaneTitle title={group.title} />
              <span style={{ color: 'var(--dsw-futu-text-tertiary, #8a919c)', fontWeight: 500 }}>{group.emptyNotice}</span>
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
          </div>
        )
      })}
    </div>
  )
}

/** 一条标记的命中检测元数据（index = 所属柱下标，-1 = 柱不在当前序列）。 */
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

/** 汇总策略信号、主图指标输出标记与知识图钉为有序渲染数组（纯函数，vitest 直测）。 */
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
  for (let index = 0; index < bars.length; index++) {
    const bar = bars[index]
    if (bar !== undefined) indexOfTime.set(bar.time as number, index)
  }

  // 策略信号 → 绿色买入箭头 / 红色卖出箭头
  if (signalMarkers) {
    for (const s of signalMarkers) {
      const t = (s.time > 1e11 ? Math.floor(s.time / 1000) : s.time) as UTCTimestamp
      markers.push({
        time: t,
        position: s.action === 'entry' ? 'belowBar' : 'aboveBar',
        color: s.action === 'entry' ? '#22c55e' : '#ef4444',
        shape: s.action === 'entry' ? 'arrowUp' : 'arrowDown',
        text: s.action === 'entry' ? (markerTexts?.entry ?? 'Buy') : (markerTexts?.exit ?? 'Sell'),
      })
      meta.push({ index: indexOfTime.get(t as number) ?? -1, signal: s })
    }
  }

  // 主图指标输出标记（按 barIndex 锚定到 K 线）
  if (mainOverlays) {
    for (const group of mainOverlays) {
      const groupTitle = group.title ?? group.key
      for (const output of group.outputs) {
        if (!output.markers || output.markers.length === 0) continue
        for (const m of output.markers) {
          const bar = bars[m.barIndex]
          if (bar === undefined) continue
          const color = dark ? (m.darkColor ?? m.color) : m.color
          markers.push({
            time: bar.time,
            position: m.position,
            color,
            shape: m.shape,
            text: m.text,
          })
          meta.push({
            index: m.barIndex,
            indicator: {
              indicatorTitle: groupTitle,
              time: (bar.time as number) * 1000,
              price: bar.close,
              color,
              position: m.position,
              text: m.text,
              ...(m.title !== undefined ? { title: m.title } : {}),
              ...(m.rows !== undefined ? { rows: m.rows } : {}),
            },
          })
        }
      }
    }
  }

  // 知识事件 → 蓝色圆形图钉
  if (knowledgeMarkers) {
    for (const k of knowledgeMarkers) {
      const t = (k.time > 1e11 ? Math.floor(k.time / 1000) : k.time) as UTCTimestamp
      markers.push({
        time: t,
        position: 'aboveBar',
        color: '#3b82f6',
        shape: 'circle',
        text: '📌',
      })
      meta.push({ index: indexOfTime.get(t as number) ?? -1, knowledge: k })
    }
  }

  markers.sort((a, b) => (a.time as number) - (b.time as number))
  meta.sort((a, b) => a.index - b.index)
  return { markers, meta }
}

/**
 * 标记命中检测：十字线所在柱有信号/指标/知识标记时回报容器坐标与详情（驱动
 * MarkerTooltip）。x = 时间轴坐标 + 左价格轴宽；y = 标记锚定价位（entry/belowBar 在
 * 柱 low、exit/aboveBar/知识图钉在柱 high），锚点不可见时回退鼠标 y。
 */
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
  // 同柱多标记：signal 优先，其次主图指标标记，knowledge 兜底。
  const entry = meta.find(m => m.index === index && m.signal !== undefined)
    ?? meta.find(m => m.index === index && m.indicator !== undefined)
    ?? meta.find(m => m.index === index && m.knowledge !== undefined)
  if (entry === undefined) return null

  const paneOffset = chart.priceScale('left').width()
  const x = chartXToContainerX(chart.timeScale().logicalToCoordinate(param.logical), paneOffset)
  if (x === null) return null

  const bar = propsRef.current.bars[index]
  const anchorPrice = entry.signal !== undefined
    ? (entry.signal.action === 'entry' ? bar?.low : bar?.high)
    : entry.indicator !== undefined
      ? (entry.indicator.position === 'aboveBar' ? bar?.high : bar?.low)
      : bar?.high
  const yCoord = anchorPrice !== undefined ? candles.priceToCoordinate(anchorPrice as BarPrice) : null
  const y = yCoord ?? param.point?.y ?? 0

  const info: MarkerHoverInfo = { x, y, containerWidth: container.clientWidth, containerHeight: container.clientHeight }
  if (entry.signal !== undefined) info.signal = entry.signal
  else if (entry.indicator !== undefined) info.indicator = entry.indicator
  else if (entry.knowledge !== undefined) info.knowledge = entry.knowledge
  return info
}

/** 主图叠加（pane 0）与副图（pane 1+，重建式）两套 diff 策略。导出为图表侧直测缝。 */
export function syncIndicators(
  chart: IChartApi,
  refs: Map<string, Map<string, ISeriesApi<SeriesType>>>,
  groups: readonly TvIndicatorGroup[],
  timeAxis: readonly UTCTimestamp[],
  recreateAll: boolean,
  basePane: number,
  dark: boolean,
): void {
  const nextKeys = new Set(groups.map(group => group.key))

  // 卸载不在场的组（重建模式下全部先卸）。占位组的锚序列也在这里被撤下——它一撤，
  // pane 就成了空 pane，库随即回收（_private__cleanupIfPaneIsEmpty，见
  // lightweight-charts 的 _internal_removeSeries），占位 pane 因此随组一起消失：
  // 换标的 / 切市场 / 取消勾选都不需要额外清理路径。
  for (const [groupKey, seriesMap] of refs) {
    const keep = nextKeys.has(groupKey) && !recreateAll
    if (keep) continue
    for (const series of seriesMap.values()) chart.removeSeries(series)
    refs.delete(groupKey)
  }

  groups.forEach((group, groupIndex) => {
    // 重建模式：pane 随激活顺序对齐（basePane+i），series 需按 pane 归属重建。
    const paneIndex = recreateAll ? basePane + groupIndex : basePane
    if (isPlaceholderGroup(group)) {
      // 占位组：没有输出，pane 只能靠一个**不承载任何数值**的锚序列建立（库的 pane 由
      // 序列隐式创建）。锚序列从不 setData，只是让 pane 拥有一个数据源而不被回收。
      if (refs.get(group.key) === undefined) {
        const seriesMap = new Map<string, ISeriesApi<SeriesType>>()
        refs.set(group.key, seriesMap)
        if (paneIndex > 0) seriesMap.set(EMPTY_PANE_SERIES_KEY, createEmptyPaneSeries(chart, paneIndex))
      }
      return
    }
    let seriesMap = refs.get(group.key)
    if (seriesMap === undefined) {
      seriesMap = new Map()
      refs.set(group.key, seriesMap)
    }
    // 组内输出结构 diff：同一组（同名实例）的输出键会随参数增删——KDAS 每条关键日一条线
    // （KDAS_YY-MM-DD），右键菜单写的是 symbolParams，实例与组键都不变，只有输出集变了。
    // 只在「组首次出现」时按当时的输出集建序列，新线永远等不到序列、被删的线永远留在图上，
    // 用户只能整页刷新（重取全部行情）才看到结果。先建新序列、后撤旧序列：新序列先存在，
    // 撤旧不会让 pane 归属先空一拍。
    // 仅读数输出（如 Z / VSI / 已投%）不上图建序列，只呈现在顶部读数行。
    const drawableOutputs = group.outputs.filter(output => output.readoutOnly !== true)
    const outputKeys = new Set(drawableOutputs.map(output => output.key))
    const lines: Array<{ output: IndicatorOutput; series: ISeriesApi<SeriesType> }> = []
    for (const output of drawableOutputs) {
      let series = seriesMap.get(output.key)
      if (series === undefined) {
        series = createSeries(chart, output, paneIndex, dark)
        seriesMap.set(output.key, series)
      }
      lines.push({ output, series })
    }
    for (const [key, series] of seriesMap) {
      if (outputKeys.has(key)) continue
      chart.removeSeries(series)
      seriesMap.delete(key)
    }
    for (const { output, series } of lines) {
      // 主题热切换：主图叠加（recreateAll=false）不重建序列，颜色必须显式重放，
      // 否则 themeColor 会停在旧主题色，直到指标增删触发一次重建。
      applySeriesColor(series, output, dark)
      if (output.kind === 'histogram') {
        ;(series as ISeriesApi<'Histogram'>).setData(toHistogramData(output, timeAxis, dark))
      } else {
        ;(series as ISeriesApi<'Line' | 'Area'>).setData(toLineData(output, timeAxis))
      }
    }
  })
}

/** 输出读数小数位（precision 缺省 2，越界/非整数收敛到 0-8）。 */
function outputDigits(output: IndicatorOutput): number {
  if (output.precision === undefined) return 2
  return Math.min(8, Math.max(0, Math.round(output.precision)))
}

/**
 * `IndicatorOutput.priceFormat` 的结构化视图：只声明本文件真正读取的这一个可选字段，
 * 不复制 IndicatorOutput 本体。indicators 包该字段与客户端非同步落地，用结构化视图
 * 读它既能立刻编译，也在字段落地后自动对齐（同一类型，无本地副本）。
 */
type PriceFormatField = { priceFormat?: 'price' | 'volume' | undefined }

/**
 * 输出 → lightweight-charts priceFormat：`priceFormat: 'volume'` 的输出（成交量类指标）
 * 取库的紧凑量格式（亿/万、K/M/B），成交量 pane 纵轴不再显示成 `12000000.00`；其余
 * 输出维持 `{ type:'price', precision, minMove }`（precision/minMove 同源于 outputDigits，
 * 与十字线/轴标签分辨率一致）。缺省即 'price'，存量输出逐字不变。
 */
export function outputPriceFormat(output: IndicatorOutput): { type: 'price'; precision: number; minMove: number } | { type: 'volume' } {
  if ((output as PriceFormatField).priceFormat === 'volume') return { type: 'volume' as const }
  const digits = outputDigits(output)
  return { type: 'price' as const, precision: digits, minMove: 1 / 10 ** digits }
}

/**
 * 已存在序列的颜色重放：颜色只在 createSeries 建序列时读过一次，复用路径（主图
 * 叠加 recreateAll=false）不重建序列，主题热切换后必须显式 applyOptions 才能重着色。
 * 只在解析色与序列当前色不同时才写——无 themeColor 的输出解析结果恒等于 output.color，
 * 即与改动前的渲染逐帧一致（每次同步都不产生任何 applyOptions）。
 */
function applySeriesColor(series: ISeriesApi<SeriesType>, output: IndicatorOutput, dark: boolean): void {
  const color = resolveOutputColor(output, dark)
  if (output.kind === 'histogram') {
    const histogram = series as ISeriesApi<'Histogram'>
    if (histogram.options().color !== color) histogram.applyOptions({ color })
    return
  }
  if (output.kind === 'area') {
    const area = series as ISeriesApi<'Area'>
    if (area.options().lineColor !== color) area.applyOptions({ lineColor: color })
    return
  }
  const line = series as ISeriesApi<'Line'>
  if (line.options().color !== color) line.applyOptions({ color })
}

/**
 * 占位 pane 的锚序列键：NUL 前缀是「不可能与任何 IndicatorOutput.key 撞名」的标记
 * （定义侧 key 是人写的中文/英文标签），它只活在副图 refs 里，不进 legend 也不进读数。
 */
const EMPTY_PANE_SERIES_KEY = '\u0000aux-empty-pane'

/**
 * 占位 pane 的锚序列：**不承载任何数值**——从不 setData（不是空数组，是从未有过数据，
 * 更不是零线），各项可见性全关（无绘制、无价格线、无轴标签、十字线不可命中）。它唯一
 * 的职责是让 lightweight-charts 按 paneIndex 建立那个 pane：没有序列就没有 pane。
 */
function createEmptyPaneSeries(chart: IChartApi, paneIndex: number): ISeriesApi<SeriesType> {
  return chart.addSeries(LineSeries, {
    lineVisible: false,
    color: 'transparent',
    priceLineVisible: false,
    lastValueVisible: false,
    crosshairMarkerVisible: false,
  }, paneIndex)
}

/**
 * 输出声明的线型 → lightweight-charts 枚举：缺省 Solid（存量输出零迁移）。
 * 只对 line / area 有意义，histogram 不读这条。
 */
function outputLineStyle(output: IndicatorOutput): LineStyle {
  if (output.lineStyle === 'dashed') return LineStyle.Dashed
  if (output.lineStyle === 'dotted') return LineStyle.Dotted
  return LineStyle.Solid
}

function createSeries(chart: IChartApi, output: IndicatorOutput, paneIndex: number, dark: boolean): ISeriesApi<SeriesType> {
  // 主图叠加（pane 0）与蜡烛同住左轴价格刻度；副图 pane 保持各自默认右轴。
  const priceScaleId = paneIndex === 0 ? { priceScaleId: 'left' as const } : {}
  const lineStyle = outputLineStyle(output)
  // 参考线类输出在价格轴挂实心价签（缺省 false = 存量行为，不挂）。
  const lastValueVisible = output.showLastValue === true
  // 序列 priceFormat 由 output.priceFormat 决定：成交量类输出走库的紧凑量格式，
  // 其余显式传入按 output.precision 提高十字线/轴标签分辨率（见 outputPriceFormat）。
  const priceFormat = outputPriceFormat(output)
  // 线/柱主色按当前主题解析（themeColor 缺省回落 output.color）；area 的填充
  // 渐变（topColor/bottomColor）沿用 output.color 的既有语义，不参与主题取色。
  const color = resolveOutputColor(output, dark)
  if (output.kind === 'histogram') {
    return chart.addSeries(HistogramSeries, {
      ...priceScaleId,
      color,
      priceLineVisible: false,
      lastValueVisible: false,
      priceFormat,
    }, paneIndex)
  }
  if (output.kind === 'area') {
    return chart.addSeries(AreaSeries, {
      ...priceScaleId,
      lineColor: color,
      topColor: output.topColor ?? output.color,
      bottomColor: output.bottomColor ?? 'transparent',
      invertFilledArea: output.invertFilledArea ?? false,
      lineWidth: (output.lineWidth ?? 1.5) as 1 | 2 | 3 | 4,
      lineStyle,
      priceLineVisible: false,
      lastValueVisible,
      crosshairMarkerVisible: false,
      priceFormat,
    }, paneIndex)
  }
  return chart.addSeries(LineSeries, {
    ...priceScaleId,
    color,
    lineWidth: (output.lineWidth ?? 1.2) as 1 | 2 | 3 | 4,
    lineStyle,
    priceLineVisible: false,
    lastValueVisible,
    crosshairMarkerVisible: false,
    priceFormat,
  }, paneIndex)
}

function toLineData(output: IndicatorOutput, timeAxis: readonly UTCTimestamp[]): Array<{ time: UTCTimestamp; value: number }> {
  const data: Array<{ time: UTCTimestamp; value: number }> = []
  for (let index = 0; index < output.values.length; index++) {
    const value = output.values[index]
    const time = timeAxis[index]
    if (value === undefined || !Number.isFinite(value) || time === undefined) continue
    data.push({ time, value })
  }
  return data
}

/**
 * 逐根柱色（导出为图表侧的直测缝）：符号色（histogramBySign）优先，否则按主题
 * 解析输出色；与 K 线对齐的缺值/暖机根不产出。
 */
export function toHistogramData(output: IndicatorOutput, timeAxis: readonly UTCTimestamp[], dark: boolean): Array<{ time: UTCTimestamp; value: number; color: string }> {
  const data: Array<{ time: UTCTimestamp; value: number; color: string }> = []
  for (let index = 0; index < output.values.length; index++) {
    const value = output.values[index]
    const time = timeAxis[index]
    if (value === undefined || !Number.isFinite(value) || time === undefined) continue
    data.push({ time, value, color: resolveHistogramBarColor(output, value, dark) })
  }
  return data
}

function applyStretch(chart: IChartApi, compact = false): void {
  const panes = chart.panes()
  if (panes[0] !== undefined) panes[0].setStretchFactor(compact ? 3.2 : 4)
  for (let index = 1; index < panes.length; index++) {
    panes[index]?.setStretchFactor(1)
    if (compact) {
      try {
        chart.priceScale('right', index).applyOptions({ scaleMargins: { top: 0.28, bottom: 0.02 } })
      } catch {
        /* 副图尚未挂接有效右轴时忽略 */
      }
    }
  }
}

function firstTimeDiffers(prev: readonly TvBar[], next: readonly TvBar[]): boolean {
  const common = Math.min(prev.length, next.length)
  for (let index = 0; index < common; index++) {
    if (prev[index]?.time !== next[index]?.time) return true
  }
  return false
}

/**
 * Memo boundary: QuoteStage 的秒级时钟、面板开关、轮询 setState 都会重渲染父树，
 * 但只有图表真正消费的 props（bars/readoutIndex/指标/标记/色彩模式）变化时
 * 才需要重建 lightweight-charts 视图。其余重渲染在此短路。
 */
export const TvChart = memo(TvChartImpl)
