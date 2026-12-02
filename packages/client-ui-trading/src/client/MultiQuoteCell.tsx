/**
 * 多股同列单元格：
 * 格头（名称/代码/实时涨跌/换股·放大·清空）+ 二级周期条（分时/日K/周K/更多 + 详情）+
 * 单行读数条 + 复用 TvChart（分时 AreaSeries 对称轴 / K 线 CandlestickSeries）+ 底部快捷指标切换。
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent } from 'react'
import type { UTCTimestamp } from 'lightweight-charts'
import { BridgeError, fetchKlines, fetchKlinesFrom } from './api.ts'
import type { ColorMode } from './color-mode.ts'
import type { MarketLocaleKey } from './contract.ts'
import {
  FIVE_DAY_DEFAULT_DAYS, FIVE_DAY_INTERVAL, FIVE_DAY_KLINE_LIMIT, FIVE_DAY_RESYNC_MS,
  toFiveDayBars, fiveDayDayStarts, fiveDayDisplayRange,
} from './five-day-series.ts'
import {
  INTRADAY_INTERVALS, changePercent, directionColor, fmtChange, fmtCompact, fmtPercent, fmtPrice, scaleLocaleOf,
} from './format.ts'
import {
  IconChevronDown, IconClose, IconExternalDetail, IconMaximize, IconMinimize, IconPlus, IconRefresh, IconSearch,
} from './icons.tsx'
import { availableDefinitions, dispatchIndicatorGroups } from './indicator-dispatch.ts'
import { indicators } from './indicator-registry.ts'
import { readoutItems } from './indicator-readout.ts'
import { selectApplicableInstances } from './indicator-scope.ts'
import { intradayCandidates, intradayRequest } from './intraday-series.ts'
import { MARKET_TIMEZONE, marketLocalDay } from './market-time.ts'
import {
  INTRADAY_VIEW_INTERVAL, buildIntradayWhitespace, cellIntervalOptions, computeIntradayVwap,
  intradaySessionBreaks, intervalToleranceSec, matchSyncedBarIndex, resolveCellIntervalForMarket,
  selectIntradayKlines,
} from './multi-quote-intraday.ts'
import type { MultiQuoteCellConfig } from './multi-quote-store.ts'
import { MultiQuoteSymbolPicker } from './MultiQuoteSymbolPicker.tsx'
import { isResidentPollMarket, residentPollMs } from './quote-budget.ts'
import type { Watchlists } from './store.ts'
import { withTickerBar } from './ticker-bar.ts'
import { TvChart, toBar, type TvIndicatorGroup } from './TvChart.tsx'
import type { Instrument, Kline, KlineCapability, MarketId, Ticker } from './types.ts'
import { usePoll } from './usePoll.ts'
import { fiveDayVolumeTierBarAux } from './volume-tier-bar-aux.ts'
import type { IndicatorInstance, IndicatorOutput } from '@dshtrading/indicators'
import css from './multi-quote-stage.module.css'

export type Translate = (key: MarketLocaleKey, params?: Record<string, unknown>) => string

const KLINE_RESYNC_MS = 60_000
const CELL_KLINE_LIMIT = 200

const INTERVAL_KEY: Record<string, MarketLocaleKey> = {
  '1m': 'interval.1m',
  '3m': 'interval.3m',
  '5m': 'interval.5m',
  '10m': 'interval.10m',
  '15m': 'interval.15m',
  '30m': 'interval.30m',
  '1h': 'interval.1h',
  '4h': 'interval.4h',
  '1d': 'interval.1d',
  '1w': 'interval.1w',
  '1M': 'interval.1M',
  '5d': 'interval.5d',
  [INTRADAY_VIEW_INTERVAL]: 'multiQuote.interval.intraday',
}

/**
 * 终止性分时错误：鉴权/标的无效/限流等语义明确拒绝时，不再降级试 5m，直接暴露给用户。
 */
function isTerminalIntradayError(error: unknown): boolean {
  if (!(error instanceof BridgeError)) return false
  return error.status === 401
    || error.status === 403
    || error.code === 'TRADING_SYMBOL_NOT_FOUND'
    || error.code === 'TRADING_UNSUPPORTED_SYMBOL'
    || error.code === 'TRADING_RATE_LIMITED'
}

export interface MultiQuoteCellProps {
  t: Translate
  cell: MultiQuoteCellConfig
  index: number
  focused: boolean
  maximized: boolean
  colIndex: number
  colsCount: number
  ticker: Ticker | undefined
  capabilities: Partial<Record<MarketId, readonly KlineCapability[]>>
  watchlists: Watchlists
  markets: readonly MarketId[]
  colorMode: ColorMode
  onFocus: () => void
  onSelectInstrument: (instrument: Instrument) => void
  onClearInstrument: () => void
  onChangeInterval: (interval: string) => void
  onToggleMainIndicator: (id: string) => void
  onSetSubIndicator: (id: string | null) => void
  onToggleMaximize: () => void
  onOpenDetail: (instrument: Instrument) => void
  syncedHoverTime?: UTCTimestamp | null | undefined
  onHoverTimeChange?: ((time: UTCTimestamp | null) => void) | undefined
  onRefreshTicker?: ((instrument: Instrument) => void) | undefined
  getPreferredIntraday?: ((market: MarketId) => '1m' | '5m' | undefined) | undefined
  onIntradayGranularity?: ((market: MarketId, interval: '1m' | '5m', reason: 'primary' | 'unsupported' | 'runtime') => void) | undefined
  dragging?: boolean | undefined
  dropTarget?: boolean | undefined
  onDragStartCell?: ((index: number) => void) | undefined
  onDragOverCell?: ((index: number) => void) | undefined
  onDropOnCell?: ((index: number) => void) | undefined
  onDragEndCell?: (() => void) | undefined
}

export function MultiQuoteCell({
  t,
  cell,
  index,
  focused,
  maximized,
  colIndex,
  colsCount,
  ticker,
  capabilities,
  watchlists,
  markets,
  colorMode,
  onFocus,
  onSelectInstrument,
  onClearInstrument,
  onChangeInterval,
  onToggleMainIndicator,
  onSetSubIndicator,
  onToggleMaximize,
  onOpenDetail,
  syncedHoverTime,
  onHoverTimeChange,
  onRefreshTicker,
  getPreferredIntraday,
  onIntradayGranularity,
  dragging,
  dropTarget,
  onDragStartCell,
  onDragOverCell,
  onDropOnCell,
  onDragEndCell,
}: MultiQuoteCellProps) {
  const instrument = cell.instrument
  const market = instrument?.market
  const symbol = instrument?.symbol
  const numLocale = scaleLocaleOf(t)

  const [pickerOpen, setPickerOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const moreRef = useRef<HTMLDivElement | null>(null)

  const [klines, setKlines] = useState<Kline[] | null>(null)
  const [klinesInterval, setKlinesInterval] = useState<string | null>(null)
  const [intradayStepMin, setIntradayStepMin] = useState<1 | 5>(1)
  const [fallbackPrevClose, setFallbackPrevClose] = useState<number | undefined>(undefined)
  const [kError, setKError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)

  const rosterVersion = useSyncExternalStore(indicators.subscribe, indicators.getVersion)

  const marketCaps = market !== undefined ? capabilities[market] : undefined
  const activeInterval = market !== undefined
    ? resolveCellIntervalForMarket(cell.interval, market, marketCaps)
    : INTRADAY_VIEW_INTERVAL
  const isIntraday = activeInterval === INTRADAY_VIEW_INTERVAL
  const isFiveDay = activeInterval === FIVE_DAY_INTERVAL

  // 关闭更多周期下拉
  useEffect(() => {
    if (!moreOpen) return
    const onDown = (event: MouseEvent): void => {
      if (moreRef.current !== null && !moreRef.current.contains(event.target as Node)) {
        setMoreOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    return () => { document.removeEventListener('mousedown', onDown) }
  }, [moreOpen])

  // 切标的或周期时清场
  const intradayGranularityRef = useRef<'1m' | '5m' | undefined>(undefined)
  const hasLoadedRef = useRef(false)
  useEffect(() => {
    intradayGranularityRef.current = undefined
    hasLoadedRef.current = false
    setKlines(null)
    setKlinesInterval(null)
    setFallbackPrevClose(undefined)
    setKError(null)
    setHoverIndex(null)
  }, [market, symbol, activeInterval])

  // K 线轮询：复用标准 API；global 遵守 0 常驻预算（residentPollMs 返回 null）
  const klineRequestRef = useRef('')
  usePoll(async () => {
    if (market === undefined || symbol === undefined) return
    const reqKey = `${market}:${symbol}:${activeInterval}:${reloadNonce}`
    klineRequestRef.current = reqKey
    if (!hasLoadedRef.current) setLoading(true)
    try {
      if (isIntraday) {
        const preferred = intradayGranularityRef.current ?? getPreferredIntraday?.(market)
        const allCandidates = intradayCandidates(market)
        const order = preferred !== undefined
          ? [preferred, ...allCandidates.filter(iv => iv !== preferred)]
          : [...allCandidates]
        let fetched: Kline[] | null = null
        let usedInterval: '1m' | '5m' = order[0] ?? '1m'
        let lastErr: unknown = null
        let fallbackReason: 'primary' | 'unsupported' | 'runtime' = 'primary'
        const primaryInterval = allCandidates[0] ?? '1m'

        for (const iv of order) {
          try {
            const req = intradayRequest(market, iv)
            const raw = await fetchKlines(market, symbol, req.interval, req.limit)
            if (klineRequestRef.current !== reqKey) return
            const picked = selectIntradayKlines(market, raw)
            fetched = picked
            usedInterval = iv
            intradayGranularityRef.current = iv
            if (iv === primaryInterval) {
              onIntradayGranularity?.(market, iv, 'primary')
            } else if (fallbackReason !== 'primary') {
              onIntradayGranularity?.(market, iv, fallbackReason)
            }
            break
          } catch (error) {
            if (isTerminalIntradayError(error)) {
              throw error
            }
            if (error instanceof BridgeError && error.code === 'TRADING_UNSUPPORTED_INTERVAL') {
              if (fallbackReason !== 'runtime') fallbackReason = 'unsupported'
              if (lastErr === null) lastErr = error
            } else {
              fallbackReason = 'runtime'
              lastErr = error
            }
            continue
          }
        }
        if (klineRequestRef.current !== reqKey) return
        if (fetched === null) {
          if (lastErr !== null) throw lastErr
          setKlines([])
        } else {
          setKlines(fetched)
        }
        hasLoadedRef.current = true
        setIntradayStepMin(usedInterval === '5m' ? 5 : 1)
        setKlinesInterval(activeInterval)
        setKError(null)
        return
      }

      if (isFiveDay) {
        const page = await fetchKlinesFrom(market, symbol, '1m', FIVE_DAY_KLINE_LIMIT)
        if (klineRequestRef.current !== reqKey) return
        const rows = toFiveDayBars(market, page.klines).map(b => b.kline)
        hasLoadedRef.current = true
        setKlines(rows)
        setKlinesInterval(activeInterval)
        setKError(null)
        return
      }

      const rows = await fetchKlines(market, symbol, activeInterval, CELL_KLINE_LIMIT)
      if (klineRequestRef.current !== reqKey) return
      hasLoadedRef.current = true
      setKlines(rows)
      setKlinesInterval(activeInterval)
      setKError(null)
    } catch (error) {
      if (klineRequestRef.current !== reqKey) return
      setKError(String((error as { message?: string })?.message ?? error))
    } finally {
      if (klineRequestRef.current === reqKey) setLoading(false)
    }
  }, residentPollMs(market, isFiveDay ? FIVE_DAY_RESYNC_MS : KLINE_RESYNC_MS), [market, symbol, activeInterval, reloadNonce])

  // ticker 到来时同步尾根：仅在 klines 与 activeInterval 一致时推进
  useEffect(() => {
    if (market === undefined || symbol === undefined || ticker === undefined || klinesInterval !== activeInterval) return
    const mergeInterval = isIntraday ? (intradayStepMin === 5 ? '5m' : '1m') : activeInterval
    setKlines(prev => {
      if (prev === null || prev.length === 0) return prev
      if (isIntraday) {
        const tz = MARKET_TIMEZONE[market]
        if (tz !== null && ticker.timestamp > 0) {
          const last = prev[prev.length - 1]
          if (last !== undefined && marketLocalDay(tz, ticker.timestamp) !== marketLocalDay(tz, last.openTime)) {
            return prev
          }
        }
      }
      return withTickerBar(prev, ticker, { market, interval: mergeInterval })
    })
  }, [ticker, market, symbol, activeInterval, klinesInterval, isIntraday, intradayStepMin])

  // 当 ticker 缺少 prevClose 时才按需补拉一次短日 K 拿昨收参考（global 不支持日 K，跳过）
  useEffect(() => {
    if (market === undefined || market === 'global' || symbol === undefined || ticker === undefined) return
    if (ticker.prevClose !== undefined || activeInterval === '1d') return
    let cancelled = false
    fetchKlines(market, symbol, '1d', 5)
      .then((rows) => {
        if (cancelled || rows.length === 0) return
        const refClose = rows.length >= 2 ? rows[rows.length - 2]?.close : rows[0]?.close
        if (refClose !== undefined && Number.isFinite(refClose)) setFallbackPrevClose(refClose)
      })
      .catch(() => { /* 昨收兜底失败静默 */ })
    return () => { cancelled = true }
  }, [market, symbol, ticker, activeInterval])

  const prevClose = useMemo(() => {
    if (ticker?.prevClose !== undefined) return ticker.prevClose
    if (activeInterval === '1d' && klines !== null && klines.length >= 2) {
      return klines[klines.length - 2]?.close
    }
    return fallbackPrevClose
  }, [ticker?.prevClose, activeInterval, klines, fallbackPrevClose])

  const validKlines = klinesInterval === activeInterval ? klines : null
  const fiveDayBars = useMemo(() => {
    if (!isFiveDay || market === undefined || validKlines === null) return null
    return toFiveDayBars(market, validKlines)
  }, [isFiveDay, market, validKlines])

  const seriesKlines = useMemo(() => {
    if (validKlines === null) return null
    if (fiveDayBars === null) return validKlines
    const range = fiveDayDisplayRange(fiveDayBars, FIVE_DAY_DEFAULT_DAYS)
    const offset = validKlines.length - fiveDayBars.length
    if (range.start === 0 && offset === 0) return validKlines
    return validKlines.slice(range.start + offset, range.end + offset)
  }, [validKlines, fiveDayBars])

  const fiveDayWindow = useMemo(() => {
    if (fiveDayBars === null || fiveDayBars.length === 0) return null
    const range = fiveDayDisplayRange(fiveDayBars, FIVE_DAY_DEFAULT_DAYS)
    return fiveDayBars.slice(range.start, range.end)
  }, [fiveDayBars])

  const fiveDayProps = useMemo(
    () => (fiveDayWindow === null ? undefined : { dayStarts: fiveDayDayStarts(fiveDayWindow).map(ms => Math.floor(ms / 1000)) }),
    [fiveDayWindow],
  )

  const fiveDayBarAux = useMemo(
    () => (fiveDayWindow === null ? undefined : fiveDayVolumeTierBarAux(fiveDayWindow.map(bar => bar.tier))),
    [fiveDayWindow],
  )

  const vwapValues = useMemo(
    () => (isIntraday && seriesKlines !== null ? computeIntradayVwap(seriesKlines) : []),
    [isIntraday, seriesKlines],
  )

  const whitespaceTimes = useMemo(
    () => (isIntraday && market !== undefined && seriesKlines !== null
      ? buildIntradayWhitespace(market, seriesKlines, intradayStepMin)
      : []),
    [isIntraday, market, seriesKlines, intradayStepMin],
  )

  const sessionBreakTimes = useMemo(
    () => (isIntraday && market !== undefined && seriesKlines !== null
      ? intradaySessionBreaks(market, seriesKlines, whitespaceTimes)
      : []),
    [isIntraday, market, seriesKlines, whitespaceTimes],
  )

  // 可用非 aux 指标列表（排除声明了 aux 的指标，避免多格并发触发辅助序列请求）
  const availableNonAux = useMemo(() => {
    void rosterVersion
    return availableDefinitions(indicators.list(), market).filter(
      def => def.aux === undefined || def.aux.length === 0,
    )
  }, [rosterVersion, market])

  const mainIndicatorDefs = useMemo(
    () => availableNonAux.filter(def => def.pane === 'main'),
    [availableNonAux],
  )
  const subIndicatorDefs = useMemo(
    () => availableNonAux.filter(def => def.pane === 'sub'),
    [availableNonAux],
  )

  const cellInstances = useMemo<IndicatorInstance[]>(() => {
    const out: IndicatorInstance[] = []
    if (!isIntraday) {
      for (const id of cell.mainIndicators) {
        const def = indicators.get(id)
        if (def !== undefined && def.pane === 'main' && (def.aux === undefined || def.aux.length === 0)) {
          out.push({ id, params: indicators.defaultParams(def) })
        }
      }
    }
    if (cell.subIndicator !== null) {
      const def = indicators.get(cell.subIndicator)
      if (def !== undefined && def.pane === 'sub' && (def.aux === undefined || def.aux.length === 0)) {
        out.push({ id: cell.subIndicator, params: indicators.defaultParams(def) })
      }
    }
    return out
  }, [cell.mainIndicators, cell.subIndicator, isIntraday, rosterVersion])

  const applicableInstances = useMemo(
    () => (isIntraday
      ? cellInstances
      : selectApplicableInstances(cellInstances, market, activeInterval)),
    [cellInstances, isIntraday, market, activeInterval],
  )

  const dispatchedGroups = useMemo(() => {
    if (seriesKlines === null || seriesKlines.length === 0 || market === undefined || symbol === undefined) return []
    return dispatchIndicatorGroups({
      klines: seriesKlines,
      instances: applicableInstances,
      market,
      symbol,
      aux: {},
      ...(fiveDayBarAux !== undefined ? { barAux: fiveDayBarAux } : {}),
      deps: {
        getDefinition: id => indicators.get(id),
        clampParams: (def, params) => indicators.clampParams(def, params),
        instanceKey: inst => `${inst.id}:${JSON.stringify(inst.params)}`,
      },
    })
  }, [seriesKlines, applicableInstances, market, symbol, fiveDayBarAux])

  const mainOverlays = useMemo<Array<{ key: string; title: string; outputs: readonly IndicatorOutput[] }>>(() => {
    if (isIntraday) {
      if (vwapValues.length === 0 || !vwapValues.some(v => v !== undefined)) return []
      return [{
        key: 'vwap',
        title: t('multiQuote.readout.avg'),
        outputs: [{
          key: 'VWAP',
          kind: 'line',
          color: '#d97706',
          darkColor: '#fbbf24',
          lineWidth: 1.2,
          values: vwapValues,
        }],
      }]
    }
    return dispatchedGroups
      .filter(g => g.pane === 'main')
      .map(g => ({ key: g.key, title: g.title, outputs: g.outputs }))
  }, [isIntraday, vwapValues, dispatchedGroups, t])

  const subIndicators = useMemo<TvIndicatorGroup[]>(
    () => dispatchedGroups
      .filter(g => g.pane === 'sub')
      .map(g => ({ key: g.key, title: g.title, outputs: g.outputs })),
    [dispatchedGroups],
  )

  const bars = useMemo(() => seriesKlines?.map(toBar) ?? [], [seriesKlines])
  const externalHoverIndex = useMemo(() => {
    if (hoverIndex !== null || syncedHoverTime === null || syncedHoverTime === undefined) return null
    const tolInterval = isIntraday && intradayStepMin === 5 ? '5m' : activeInterval
    return matchSyncedBarIndex(bars, syncedHoverTime, intervalToleranceSec(tolInterval))
  }, [hoverIndex, syncedHoverTime, bars, activeInterval, isIntraday, intradayStepMin])
  const effectiveHoverIndex = hoverIndex ?? externalHoverIndex
  const roundedHoverIndex = effectiveHoverIndex !== null ? Math.round(effectiveHoverIndex) : null
  const readoutIndex = roundedHoverIndex !== null && seriesKlines !== null && roundedHoverIndex >= 0 && roundedHoverIndex < seriesKlines.length
    ? roundedHoverIndex
    : seriesKlines !== null && seriesKlines.length > 0
      ? seriesKlines.length - 1
      : null
  const readoutCandle = seriesKlines !== null && readoutIndex !== null ? seriesKlines[readoutIndex] : undefined

  const handleChartHover = (next: number | null): void => {
    setHoverIndex(next)
    if (onHoverTimeChange === undefined) return
    if (next === null) {
      onHoverTimeChange(null)
      return
    }
    const idx = Math.round(next)
    onHoverTimeChange(bars[idx]?.time ?? null)
  }

  const headerPrice = ticker?.price ?? seriesKlines?.[seriesKlines.length - 1]?.close
  const headerChange = headerPrice !== undefined && prevClose !== undefined ? headerPrice - prevClose : undefined
  const headerPct = ticker?.changePercent ?? changePercent(headerPrice, prevClose)
  const priceColor = directionColor(headerPct ?? 0, colorMode)

  const rawName = instrument?.name
  const isPlaceholderName = !rawName || rawName === symbol || /\(A股\)|\(港股\)/.test(rawName) // i18n-allow: 数据源占位名匹配谓词，非 UI 文案
  const tickerName = (ticker as { name?: string } | undefined)?.name
  const displayName = instrument === null
    ? ''
    : (!isPlaceholderName ? rawName : (tickerName || rawName || symbol || ''))

  const intervalOpts = market !== undefined ? cellIntervalOptions(market, marketCaps) : { primary: [INTRADAY_VIEW_INTERVAL], more: [] }
  const activeMore = intervalOpts.more.includes(activeInterval) ? activeInterval : null
  const alignRightPicker = !maximized && colsCount > 1 && colIndex === colsCount - 1

  const renderReadout = () => {
    if (readoutCandle === undefined || readoutIndex === null) return null
    if (isIntraday) {
      const vwap = vwapValues[readoutIndex]
      const pointPct = prevClose !== undefined ? changePercent(readoutCandle.close, prevClose) : headerPct
      const pointColor = directionColor(pointPct ?? 0, colorMode)
      return (
        <>
          <span className={css.readoutItem}>
            <span className={css.readoutLabel}>{t('multiQuote.readout.latest')}</span>
            <span style={{ color: pointColor, fontWeight: 600 }}>{fmtPrice(readoutCandle.close)}</span>
          </span>
          {vwap !== undefined && Number.isFinite(vwap) && (
            <span className={css.readoutItem}>
              <span className={css.readoutLabel}>{t('multiQuote.readout.avg')}</span>
              <span className={css.readoutVwap}>{fmtPrice(vwap)}</span>
            </span>
          )}
          <span className={css.readoutItem}>
            <span className={css.readoutLabel}>{t('multiQuote.readout.change')}</span>
            <span style={{ color: pointColor }}>{fmtPercent(pointPct)}</span>
          </span>
          <span className={css.readoutItem}>
            <span className={css.readoutLabel}>{t('multiQuote.readout.vol')}</span>
            <span>{fmtCompact(readoutCandle.volume, numLocale)}</span>
          </span>
        </>
      )
    }
    if (mainOverlays.length > 0) {
      return readoutItems(mainOverlays, readoutIndex).slice(0, 6).map(item => (
        <span key={item.key} className={css.readoutItem} style={{ color: item.color }}>
          <span>{item.label}:</span>
          <span>{item.text}</span>
        </span>
      ))
    }
    return (
      <>
        <span className={css.readoutItem}>
          <span className={css.readoutLabel}>{t('quote.open')}</span>
          <span>{fmtPrice(readoutCandle.open)}</span>
        </span>
        <span className={css.readoutItem}>
          <span className={css.readoutLabel}>{t('quote.high')}</span>
          <span>{fmtPrice(readoutCandle.high)}</span>
        </span>
        <span className={css.readoutItem}>
          <span className={css.readoutLabel}>{t('quote.low')}</span>
          <span>{fmtPrice(readoutCandle.low)}</span>
        </span>
        <span className={css.readoutItem}>
          <span className={css.readoutLabel}>{t('multiQuote.readout.vol')}</span>
          <span>{fmtCompact(readoutCandle.volume, numLocale)}</span>
        </span>
      </>
    )
  }

  const topReadoutNode = renderReadout()

  return (
    <section
      className={css.cell}
      data-dshtrading-mq-cell={cell.id}
      data-focused={focused ? 'true' : undefined}
      data-dragging={dragging ? 'true' : undefined}
      data-drop-target={dropTarget ? 'true' : undefined}
      onMouseDown={onFocus}
      onDragOver={(event: DragEvent<HTMLElement>) => {
        if (maximized || onDragOverCell === undefined) return
        event.preventDefault()
        onDragOverCell(index)
      }}
      onDrop={(event: DragEvent<HTMLElement>) => {
        if (maximized || onDropOnCell === undefined) return
        event.preventDefault()
        onDropOnCell(index)
      }}
    >
      {/* 格头 */}
      <div
        className={css.cellHead}
        data-draggable={!maximized ? 'true' : undefined}
        draggable={!maximized}
        title={!maximized ? t('multiQuote.cell.dragHint') : undefined}
        onDragStart={(event: DragEvent<HTMLDivElement>) => {
          if (maximized || onDragStartCell === undefined) return
          const target = event.target as HTMLElement | null
          if (target?.closest('button') !== null) {
            event.preventDefault()
            return
          }
          event.dataTransfer?.setData('text/plain', String(index))
          onDragStartCell(index)
        }}
        onDragEnd={() => { onDragEndCell?.() }}
        onDoubleClick={() => { if (instrument !== null) onOpenDetail(instrument) }}
      >
        <div className={css.cellIdent}>
          {instrument !== null ? (
            <>
              <span className={css.cellName} title={displayName}>{displayName}</span>
              <span className={css.cellSymbol}>{symbol}</span>
              <span className={css.cellPrice} style={{ color: priceColor }}>{fmtPrice(headerPrice)}</span>
              <span className={css.cellChange} style={{ color: priceColor }}>{fmtChange(headerChange)}</span>
              <span className={css.cellPct} style={{ color: priceColor }}>{fmtPercent(headerPct)}</span>
            </>
          ) : (
            <span className={css.cellSymbol}>{t('multiQuote.cell.add')}</span>
          )}
        </div>
        <div className={css.cellActions}>
          {instrument !== null && (
            <button
              type="button"
              className={`${css.cellActionBtn} ${!isResidentPollMarket(instrument.market) ? css.cellActionAlwaysVisible : ''}`}
              aria-label={t('multiQuote.cell.refresh')}
              title={t('multiQuote.cell.refresh')}
              onClick={(event) => {
                event.stopPropagation()
                onFocus()
                setReloadNonce(n => n + 1)
                onRefreshTicker?.(instrument)
              }}
            >
              <span className={loading ? css.iconSpin : undefined} style={{ display: 'inline-flex' }}>
                <IconRefresh size={12} />
              </span>
            </button>
          )}
          <button
            type="button"
            className={css.cellActionBtn}
            aria-label={t('multiQuote.cell.switchSymbol')}
            title={t('multiQuote.cell.switchSymbol')}
            onClick={(event) => {
              event.stopPropagation()
              onFocus()
              setPickerOpen(open => !open)
            }}
          >
            <IconSearch size={13} />
          </button>
          <button
            type="button"
            className={css.cellActionBtn}
            aria-label={maximized ? t('multiQuote.cell.restore') : t('multiQuote.cell.maximize')}
            title={maximized ? t('multiQuote.cell.restore') : t('multiQuote.cell.maximize')}
            onClick={(event) => {
              event.stopPropagation()
              onFocus()
              onToggleMaximize()
            }}
          >
            {maximized ? <IconMinimize size={13} /> : <IconMaximize size={13} />}
          </button>
          {instrument !== null && (
            <button
              type="button"
              className={css.cellActionBtn}
              aria-label={t('multiQuote.cell.clear')}
              title={t('multiQuote.cell.clear')}
              onClick={(event) => {
                event.stopPropagation()
                onClearInstrument()
              }}
            >
              <IconClose size={13} />
            </button>
          )}
        </div>
      </div>

      {/* 换股搜索弹层 */}
      {pickerOpen && (
        <MultiQuoteSymbolPicker
          t={t}
          watchlists={watchlists}
          markets={markets}
          current={instrument}
          anchorAlign={alignRightPicker ? 'right' : 'left'}
          onSelect={(picked) => {
            onSelectInstrument(picked)
            setPickerOpen(false)
          }}
          onClose={() => { setPickerOpen(false) }}
        />
      )}

      {instrument === null ? (
        <div className={css.cellCenterState}>
          <button
            type="button"
            className={css.emptyAddBtn}
            onClick={() => {
              onFocus()
              setPickerOpen(true)
            }}
          >
            <IconPlus size={12} />
            <span>{t('multiQuote.cell.add')}</span>
          </button>
        </div>
      ) : (
        <>
          {/* 二级周期栏 + 详情入口 */}
          <div className={css.cellToolbar}>
            <div className={css.cellIntervals} role="tablist" aria-label={symbol}>
              {intervalOpts.primary.map(iv => (
                <button
                  key={iv}
                  type="button"
                  role="tab"
                  aria-selected={iv === activeInterval}
                  className={css.cellIntervalBtn}
                  data-active={iv === activeInterval ? 'true' : undefined}
                  onClick={() => {
                    onChangeInterval(iv)
                    setMoreOpen(false)
                  }}
                >
                  {t(INTERVAL_KEY[iv] ?? 'interval.1d')}
                </button>
              ))}
              {intervalOpts.more.length > 0 && (
                <div className={css.menuAnchor} ref={moreRef}>
                  <button
                    type="button"
                    className={css.cellIntervalBtn}
                    aria-expanded={moreOpen}
                    data-active={activeMore !== null ? 'true' : undefined}
                    onClick={() => { setMoreOpen(open => !open) }}
                  >
                    <span>{activeMore !== null ? t(INTERVAL_KEY[activeMore] ?? 'interval.1d') : t('multiQuote.interval.more')}</span>
                    <IconChevronDown size={10} />
                  </button>
                  {moreOpen && (
                    <div className={css.menuPanel} role="menu">
                      {intervalOpts.more.map(iv => (
                        <button
                          key={iv}
                          type="button"
                          role="menuitemradio"
                          aria-checked={iv === activeInterval}
                          className={css.menuItem}
                          data-active={iv === activeInterval ? 'true' : undefined}
                          onClick={() => {
                            onChangeInterval(iv)
                            setMoreOpen(false)
                          }}
                        >
                          {t(INTERVAL_KEY[iv] ?? 'interval.1d')}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
            <button
              type="button"
              className={css.cellDetailBtn}
              onClick={() => { onOpenDetail(instrument) }}
            >
              <span>{t('multiQuote.cell.detail')}</span>
              <IconExternalDetail size={11} />
            </button>
          </div>

          {/* 图表本体（单行读数以 topReadout 浮在主图左上留空区） */}
          <div className={css.cellChart}>
            {bars.length > 0 && market !== undefined ? (
              <TvChart
                bars={bars}
                dataKey={`${market}:${symbol}:${activeInterval}`}
                intraday={isIntraday || INTRADAY_INTERVALS.has(activeInterval)}
                chartType={isIntraday ? 'intraday' : 'candles'}
                compact
                whitespaceTimes={isIntraday ? whitespaceTimes : undefined}
                sessionBreakTimes={isIntraday ? sessionBreakTimes : undefined}
                topReadout={topReadoutNode !== null ? <span className={css.floatingReadout}>{topReadoutNode}</span> : undefined}
                externalHoverIndex={hoverIndex === null ? externalHoverIndex : null}
                volumeLocale={numLocale}
                {...((isIntraday || fiveDayProps !== undefined) && prevClose !== undefined ? { percentRef: prevClose } : {})}
                {...(fiveDayProps !== undefined ? { fiveDay: fiveDayProps } : {})}
                colorMode={colorMode}
                mainOverlays={mainOverlays}
                subIndicators={subIndicators}
                readoutIndex={readoutIndex}
                onHoverIndex={handleChartHover}
                liveText={t('indicator.live')}
              />
            ) : loading ? (
              <div className={css.cellCenterState}>{t('multiQuote.cell.loading')}</div>
            ) : (
              <div className={css.cellCenterState}>
                <span>{kError !== null ? t('quote.loadFailedColon', { error: kError }) : t('multiQuote.cell.noData')}</span>
                <button
                  type="button"
                  className={css.retryBtn}
                  onClick={() => { setReloadNonce(n => n + 1) }}
                >
                  {t('multiQuote.cell.retry')}
                </button>
              </div>
            )}
          </div>

          {/* 底部指标快捷栏 */}
          <div className={css.cellIndBar} role="toolbar" aria-label={t('indicator.picker')}>
            {!isIntraday && mainIndicatorDefs.length > 0 && (
              <>
                {mainIndicatorDefs.map(def => {
                  const active = cell.mainIndicators.includes(def.id)
                  return (
                    <button
                      key={def.id}
                      type="button"
                      className={css.cellIndBtn}
                      aria-pressed={active}
                      data-active={active ? 'true' : undefined}
                      onClick={() => { onToggleMainIndicator(def.id) }}
                    >
                      {def.title}
                    </button>
                  )
                })}
                {subIndicatorDefs.length > 0 && <span className={css.cellIndSep} aria-hidden="true" />}
              </>
            )}
            {subIndicatorDefs.map(def => {
              const active = cell.subIndicator === def.id
              return (
                <button
                  key={def.id}
                  type="button"
                  className={css.cellIndBtn}
                  aria-pressed={active}
                  data-active={active ? 'true' : undefined}
                  title={active ? t('multiQuote.indicator.off') : def.title}
                  onClick={() => { onSetSubIndicator(active ? null : def.id) }}
                >
                  {def.title}
                </button>
              )
            })}
          </div>
        </>
      )}
    </section>
  )
}
