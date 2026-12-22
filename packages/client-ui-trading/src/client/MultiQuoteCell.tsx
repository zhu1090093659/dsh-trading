/**
 * Multi-quote grid cell: header + interval toolbar + floating readout + TvChart + quick indicator bar.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent } from 'react'
import type { UTCTimestamp } from 'lightweight-charts'
import { BridgeError, fetchKlines, fetchKlinesFrom } from './api.ts'
import type { ColorMode } from './color-mode.ts'
import type { MarketLocaleKey } from './contract.ts'
import { FIVE_DAY_DEFAULT_DAYS, FIVE_DAY_INTERVAL, FIVE_DAY_KLINE_LIMIT, FIVE_DAY_RESYNC_MS, toFiveDayBars } from './five-day-series.ts'
import { INTRADAY_INTERVALS, changePercent, directionColor, fmtChange, fmtCompact, fmtPercent, fmtPrice, scaleLocaleOf } from './format.ts'
import { IconChevronDown, IconClose, IconExternalDetail, IconMaximize, IconMinimize, IconPlus, IconRefresh, IconSearch } from './icons.tsx'
import { availableDefinitions, dispatchIndicatorGroups } from './indicator-dispatch.ts'
import { indicators } from './indicator-registry.ts'
import { readoutItems } from './indicator-readout.ts'
import { selectApplicableInstances } from './indicator-scope.ts'
import { intradayCandidates, intradayRequest } from './intraday-series.ts'
import { MARKET_TIMEZONE, marketLocalDay } from './market-time.ts'
import {
  INTRADAY_VIEW_INTERVAL, buildIntradayWhitespace, cellIntervalOptions, computeIntradayVwap,
  intradaySessionBreaks, intervalToleranceSec, matchSyncedBarIndex, resolveCellIntervalForMarket, selectIntradayKlines,
} from './multi-quote-intraday.ts'
import type { MultiQuoteCellConfig } from './multi-quote-store.ts'
import { MultiQuoteSymbolPicker } from './MultiQuoteSymbolPicker.tsx'
import { isResidentPollMarket, residentPollMs } from './quote-budget.ts'
import type { Watchlists } from './store.ts'
import { withTickerBar } from './ticker-bar.ts'
import { TvChart, toBar, type TvIndicatorGroup } from './TvChart.tsx'
import type { Instrument, Kline, KlineCapability, MarketId, Ticker } from './types.ts'
import { usePoll } from './usePoll.ts'
import { INTERVAL_LOCALE_KEY, deriveFiveDaySlice, resolveDisplayName } from './chart-shared.ts'
import { cx, useOutsideDismiss } from './ui-kit.tsx'
import type { IndicatorInstance, IndicatorOutput } from '@dshtrading/indicators'
import css from './multi-quote-stage.module.css'

export type Translate = (key: MarketLocaleKey, params?: Record<string, unknown>) => string

const KLINE_RESYNC_MS = 60_000
const CELL_KLINE_LIMIT = 200
const TERMINAL_CODES = new Set(['TRADING_SYMBOL_NOT_FOUND', 'TRADING_UNSUPPORTED_SYMBOL', 'TRADING_RATE_LIMITED'])

function isTerminalIntradayError(error: unknown): boolean {
  return error instanceof BridgeError && (error.status === 401 || error.status === 403 || (error.code !== undefined && TERMINAL_CODES.has(error.code)))
}

export interface MultiQuoteCellProps {
  t: Translate
  cell: MultiQuoteCellConfig
  index: number
  focused: boolean
  maximized: boolean
  mini?: boolean | undefined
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
  t, cell, index, focused, maximized, mini = false, colIndex, colsCount, ticker, capabilities, watchlists, markets, colorMode,
  onFocus, onSelectInstrument, onClearInstrument, onChangeInterval, onToggleMainIndicator, onSetSubIndicator,
  onToggleMaximize, onOpenDetail, syncedHoverTime, onHoverTimeChange, onRefreshTicker, getPreferredIntraday,
  onIntradayGranularity, dragging, dropTarget, onDragStartCell, onDragOverCell, onDropOnCell, onDragEndCell,
}: MultiQuoteCellProps) {
  const instrument = cell.instrument
  const market = instrument?.market
  const symbol = instrument?.symbol
  const numLocale = scaleLocaleOf(t)

  const [pickerOpen, setPickerOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const moreRef = useRef<HTMLDivElement | null>(null)
  const moreRefs = useMemo(() => [moreRef], [])
  const closeMore = useCallback(() => setMoreOpen(false), [])
  useOutsideDismiss(moreOpen, moreRefs, closeMore)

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
  const activeInterval = market !== undefined ? resolveCellIntervalForMarket(cell.interval, market, marketCaps) : INTRADAY_VIEW_INTERVAL
  const isIntraday = activeInterval === INTRADAY_VIEW_INTERVAL
  const isFiveDay = activeInterval === FIVE_DAY_INTERVAL

  const intradayGranularityRef = useRef<'1m' | '5m' | undefined>(undefined)
  const hasLoadedRef = useRef(false)
  useEffect(() => {
    intradayGranularityRef.current = undefined
    hasLoadedRef.current = false
    setKlines(null); setKlinesInterval(null); setFallbackPrevClose(undefined); setKError(null); setHoverIndex(null)
  }, [market, symbol, activeInterval])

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
        const order = preferred !== undefined ? [preferred, ...allCandidates.filter(iv => iv !== preferred)] : [...allCandidates]
        const primaryInterval = allCandidates[0] ?? '1m'
        let fetched: Kline[] | null = null
        let usedInterval: '1m' | '5m' = order[0] ?? '1m'
        let lastErr: unknown = null
        let fallbackReason: 'primary' | 'unsupported' | 'runtime' = 'primary'
        for (const iv of order) {
          try {
            const req = intradayRequest(market, iv)
            const raw = await fetchKlines(market, symbol, req.interval, req.limit)
            if (klineRequestRef.current !== reqKey) return
            fetched = selectIntradayKlines(market, raw)
            usedInterval = iv
            intradayGranularityRef.current = iv
            if (iv === primaryInterval) onIntradayGranularity?.(market, iv, 'primary')
            else if (fallbackReason !== 'primary') onIntradayGranularity?.(market, iv, fallbackReason)
            break
          } catch (error) {
            if (isTerminalIntradayError(error)) throw error
            if (error instanceof BridgeError && error.code === 'TRADING_UNSUPPORTED_INTERVAL') {
              if (fallbackReason !== 'runtime') fallbackReason = 'unsupported'
              if (lastErr === null) lastErr = error
            } else {
              fallbackReason = 'runtime'
              lastErr = error
            }
          }
        }
        if (klineRequestRef.current !== reqKey) return
        if (fetched === null && lastErr !== null) throw lastErr
        setKlines(fetched ?? [])
        hasLoadedRef.current = true
        setIntradayStepMin(usedInterval === '5m' ? 5 : 1)
        setKlinesInterval(activeInterval)
        setKError(null)
        return
      }
      const rows = isFiveDay
        ? toFiveDayBars(market, (await fetchKlinesFrom(market, symbol, '1m', FIVE_DAY_KLINE_LIMIT)).klines).map(b => b.kline)
        : await fetchKlines(market, symbol, activeInterval, CELL_KLINE_LIMIT)
      if (klineRequestRef.current !== reqKey) return
      hasLoadedRef.current = true
      setKlines(rows)
      setKlinesInterval(activeInterval)
      setKError(null)
    } catch (error) {
      if (klineRequestRef.current === reqKey) setKError(String((error as { message?: string })?.message ?? error))
    } finally {
      if (klineRequestRef.current === reqKey) setLoading(false)
    }
  }, residentPollMs(market, isFiveDay ? FIVE_DAY_RESYNC_MS : KLINE_RESYNC_MS), [market, symbol, activeInterval, reloadNonce])

  useEffect(() => {
    if (market === undefined || symbol === undefined || ticker === undefined || klinesInterval !== activeInterval) return
    const mergeInterval = isIntraday ? (intradayStepMin === 5 ? '5m' : '1m') : activeInterval
    setKlines(prev => {
      if (prev === null || prev.length === 0) return prev
      if (isIntraday) {
        const tz = MARKET_TIMEZONE[market]
        const last = prev[prev.length - 1]
        if (tz !== null && ticker.timestamp > 0 && last !== undefined && marketLocalDay(tz, ticker.timestamp) !== marketLocalDay(tz, last.openTime)) {
          return prev
        }
      }
      return withTickerBar(prev, ticker, { market, interval: mergeInterval })
    })
  }, [ticker, market, symbol, activeInterval, klinesInterval, isIntraday, intradayStepMin])

  useEffect(() => {
    if (market === undefined || market === 'global' || symbol === undefined || ticker === undefined || ticker.prevClose !== undefined || activeInterval === '1d') return
    let cancelled = false
    fetchKlines(market, symbol, '1d', 5)
      .then(rows => {
        if (cancelled || rows.length === 0) return
        const ref = rows.length >= 2 ? rows[rows.length - 2]?.close : rows[0]?.close
        if (ref !== undefined && Number.isFinite(ref)) setFallbackPrevClose(ref)
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [market, symbol, ticker, activeInterval])

  const prevClose = ticker?.prevClose ?? (activeInterval === '1d' && klines !== null && klines.length >= 2 ? klines[klines.length - 2]?.close : fallbackPrevClose)
  const validKlines = klinesInterval === activeInterval ? klines : null
  const { seriesKlines, fiveDayProps, fiveDayBarAux } = useMemo(
    () => deriveFiveDaySlice(validKlines, klinesInterval, activeInterval, market, FIVE_DAY_DEFAULT_DAYS),
    [validKlines, klinesInterval, activeInterval, market],
  )
  const vwapValues = useMemo(() => (isIntraday && seriesKlines !== null ? computeIntradayVwap(seriesKlines) : []), [isIntraday, seriesKlines])
  const whitespaceTimes = useMemo(
    () => (isIntraday && market !== undefined && seriesKlines !== null ? buildIntradayWhitespace(market, seriesKlines, intradayStepMin) : []),
    [isIntraday, market, seriesKlines, intradayStepMin],
  )
  const sessionBreakTimes = useMemo(
    () => (isIntraday && market !== undefined && seriesKlines !== null ? intradaySessionBreaks(market, seriesKlines, whitespaceTimes) : []),
    [isIntraday, market, seriesKlines, whitespaceTimes],
  )

  const availableNonAux = useMemo(() => {
    void rosterVersion
    return availableDefinitions(indicators.list(), market).filter(d => !d.aux?.length)
  }, [rosterVersion, market])
  const mainIndicatorDefs = useMemo(() => availableNonAux.filter(d => d.pane === 'main'), [availableNonAux])
  const subIndicatorDefs = useMemo(() => availableNonAux.filter(d => d.pane === 'sub'), [availableNonAux])

  const cellInstances = useMemo<IndicatorInstance[]>(() => {
    const out: IndicatorInstance[] = []
    const addIf = (id: string, pane: 'main' | 'sub') => {
      const def = indicators.get(id)
      if (def !== undefined && def.pane === pane && !def.aux?.length) out.push({ id, params: indicators.defaultParams(def) })
    }
    if (!mini && !isIntraday) for (const id of cell.mainIndicators) addIf(id, 'main')
    if (!mini && cell.subIndicator !== null) addIf(cell.subIndicator, 'sub')
    return out
  }, [cell.mainIndicators, cell.subIndicator, isIntraday, mini, rosterVersion])

  const applicableInstances = useMemo(
    () => (isIntraday ? cellInstances : selectApplicableInstances(cellInstances, market, activeInterval)),
    [cellInstances, isIntraday, market, activeInterval],
  )

  const dispatchedGroups = useMemo(() => {
    if (!seriesKlines?.length || market === undefined || symbol === undefined) return []
    return dispatchIndicatorGroups({
      klines: seriesKlines, instances: applicableInstances, market, symbol, aux: {},
      ...(fiveDayBarAux !== undefined ? { barAux: fiveDayBarAux } : {}),
      deps: { getDefinition: id => indicators.get(id), clampParams: (d, p) => indicators.clampParams(d, p), instanceKey: i => `${i.id}:${JSON.stringify(i.params)}` },
    })
  }, [seriesKlines, applicableInstances, market, symbol, fiveDayBarAux])

  const mainOverlays = useMemo<Array<{ key: string; title: string; outputs: readonly IndicatorOutput[] }>>(() => {
    if (mini) return []
    if (isIntraday) {
      if (!vwapValues.some(v => v !== undefined)) return []
      return [{ key: 'vwap', title: t('multiQuote.readout.avg'), outputs: [{ key: 'VWAP', kind: 'line', color: '#d97706', darkColor: '#fbbf24', lineWidth: 1.2, values: vwapValues }] }]
    }
    return dispatchedGroups.filter(g => g.pane === 'main').map(g => ({ key: g.key, title: g.title, outputs: g.outputs }))
  }, [isIntraday, mini, vwapValues, dispatchedGroups, t])

  const subIndicators = useMemo<TvIndicatorGroup[]>(
    () => dispatchedGroups.filter(g => g.pane === 'sub').map(g => ({ key: g.key, title: g.title, outputs: g.outputs })),
    [dispatchedGroups],
  )

  const bars = useMemo(() => seriesKlines?.map(toBar) ?? [], [seriesKlines])
  const externalHoverIndex = useMemo(() => {
    if (hoverIndex !== null || syncedHoverTime == null) return null
    return matchSyncedBarIndex(bars, syncedHoverTime, intervalToleranceSec(isIntraday && intradayStepMin === 5 ? '5m' : activeInterval))
  }, [hoverIndex, syncedHoverTime, bars, activeInterval, isIntraday, intradayStepMin])
  const effectiveHoverIndex = hoverIndex ?? externalHoverIndex
  const roundedHoverIndex = effectiveHoverIndex !== null ? Math.round(effectiveHoverIndex) : null
  const readoutIndex = roundedHoverIndex !== null && seriesKlines !== null && roundedHoverIndex >= 0 && roundedHoverIndex < seriesKlines.length
    ? roundedHoverIndex
    : seriesKlines !== null && seriesKlines.length > 0 ? seriesKlines.length - 1 : null
  const readoutCandle = seriesKlines !== null && readoutIndex !== null ? seriesKlines[readoutIndex] : undefined

  const handleChartHover = (next: number | null): void => {
    setHoverIndex(next)
    onHoverTimeChange?.(next === null ? null : (bars[Math.round(next)]?.time ?? null))
  }

  const headerPrice = ticker?.price ?? seriesKlines?.[seriesKlines.length - 1]?.close
  const headerChange = headerPrice !== undefined && prevClose !== undefined ? headerPrice - prevClose : undefined
  const headerPct = ticker?.changePercent ?? changePercent(headerPrice, prevClose)
  const priceColor = directionColor(headerPct ?? 0, colorMode)
  const displayName = instrument === null ? '' : resolveDisplayName(instrument, ticker, symbol)
  const intervalOpts = market !== undefined ? cellIntervalOptions(market, marketCaps) : { primary: [INTRADAY_VIEW_INTERVAL], more: [] }
  const activeMore = intervalOpts.more.includes(activeInterval) ? activeInterval : null
  const alignRightPicker = !maximized && colsCount > 1 && colIndex === colsCount - 1

  const topReadoutNode = (() => {
    if (readoutCandle === undefined || readoutIndex === null) return null
    if (isIntraday) {
      const vwap = vwapValues[readoutIndex]
      const pointPct = prevClose !== undefined ? changePercent(readoutCandle.close, prevClose) : headerPct
      const ptColor = directionColor(pointPct ?? 0, colorMode)
      return (
        <>
          <span className={css.readoutItem}><span className={css.readoutLabel}>{t('multiQuote.readout.latest')}</span><span style={{ color: ptColor, fontWeight: 600 }}>{fmtPrice(readoutCandle.close)}</span></span>
          {vwap !== undefined && Number.isFinite(vwap) && <span className={css.readoutItem}><span className={css.readoutLabel}>{t('multiQuote.readout.avg')}</span><span className={css.readoutVwap}>{fmtPrice(vwap)}</span></span>}
          <span className={css.readoutItem}><span className={css.readoutLabel}>{t('multiQuote.readout.change')}</span><span style={{ color: ptColor }}>{fmtPercent(pointPct)}</span></span>
          <span className={css.readoutItem} data-readout-vol=""><span className={css.readoutLabel}>{t('multiQuote.readout.vol')}</span><span>{fmtCompact(readoutCandle.volume, numLocale)}</span></span>
        </>
      )
    }
    if (mainOverlays.length > 0) {
      return readoutItems(mainOverlays, readoutIndex).slice(0, 6).map(item => (
        <span key={item.key} className={css.readoutItem} style={{ color: item.color }}><span>{item.label}:</span><span>{item.text}</span></span>
      ))
    }
    return ([
      ['quote.open', fmtPrice(readoutCandle.open)], ['quote.high', fmtPrice(readoutCandle.high)],
      ['quote.low', fmtPrice(readoutCandle.low)], ['multiQuote.readout.vol', fmtCompact(readoutCandle.volume, numLocale)],
    ] as Array<[MarketLocaleKey, string]>).map(([k, v]) => (
      <span key={k} className={css.readoutItem} data-readout-vol={k === 'multiQuote.readout.vol' ? '' : undefined}><span className={css.readoutLabel}>{t(k)}</span><span>{v}</span></span>
    ))
  })()

  return (
    <section
      className={css.cell}
      data-dshtrading-mq-cell={cell.id}
      data-focused={focused ? 'true' : undefined}
      data-dragging={dragging ? 'true' : undefined}
      data-drop-target={dropTarget ? 'true' : undefined}
      onMouseDown={onFocus}
      onDragOver={(e: DragEvent<HTMLElement>) => { if (!maximized && onDragOverCell) { e.preventDefault(); onDragOverCell(index) } }}
      onDrop={(e: DragEvent<HTMLElement>) => { if (!maximized && onDropOnCell) { e.preventDefault(); onDropOnCell(index) } }}
    >
      <div
        className={css.cellHead}
        data-draggable={!maximized ? 'true' : undefined}
        draggable={!maximized}
        title={!maximized ? t('multiQuote.cell.dragHint') : undefined}
        onDragStart={(e: DragEvent<HTMLDivElement>) => {
          if (maximized || !onDragStartCell) return
          if ((e.target as HTMLElement | null)?.closest('button') !== null) { e.preventDefault(); return }
          e.dataTransfer?.setData('text/plain', String(index))
          onDragStartCell(index)
        }}
        onDragEnd={() => onDragEndCell?.()}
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
              className={cx(css.cellActionBtn, !isResidentPollMarket(instrument.market) && css.cellActionAlwaysVisible)}
              aria-label={t('multiQuote.cell.refresh')}
              title={t('multiQuote.cell.refresh')}
              onClick={e => { e.stopPropagation(); onFocus(); setReloadNonce(n => n + 1); onRefreshTicker?.(instrument) }}
            >
              <span className={loading ? css.iconSpin : undefined} style={{ display: 'inline-flex' }}><IconRefresh size={12} /></span>
            </button>
          )}
          <button type="button" className={css.cellActionBtn} aria-label={t('multiQuote.cell.switchSymbol')} title={t('multiQuote.cell.switchSymbol')} onClick={e => { e.stopPropagation(); onFocus(); setPickerOpen(o => !o) }}>
            <IconSearch size={13} />
          </button>
          <button type="button" className={css.cellActionBtn} aria-label={t(maximized ? 'multiQuote.cell.restore' : 'multiQuote.cell.maximize')} title={t(maximized ? 'multiQuote.cell.restore' : 'multiQuote.cell.maximize')} onClick={e => { e.stopPropagation(); onFocus(); onToggleMaximize() }}>
            {maximized ? <IconMinimize size={13} /> : <IconMaximize size={13} />}
          </button>
          {instrument !== null && (
            <button type="button" className={css.cellActionBtn} aria-label={t('multiQuote.cell.clear')} title={t('multiQuote.cell.clear')} onClick={e => { e.stopPropagation(); onClearInstrument() }}>
              <IconClose size={13} />
            </button>
          )}
        </div>
      </div>

      {pickerOpen && (
        <MultiQuoteSymbolPicker
          t={t} watchlists={watchlists} markets={markets} current={instrument}
          anchorAlign={alignRightPicker ? 'right' : 'left'}
          onSelect={picked => { onSelectInstrument(picked); setPickerOpen(false) }}
          onClose={() => setPickerOpen(false)}
        />
      )}

      {instrument === null ? (
        <div className={css.cellCenterState}>
          <button type="button" className={css.emptyAddBtn} onClick={() => { onFocus(); setPickerOpen(true) }}>
            <IconPlus size={12} /><span>{t('multiQuote.cell.add')}</span>
          </button>
        </div>
      ) : (
        <>
          <div className={css.cellToolbar}>
            <div className={css.cellIntervals} role="tablist" aria-label={symbol}>
              {intervalOpts.primary.map(iv => (
                <button
                  key={iv} type="button" role="tab" aria-selected={iv === activeInterval}
                  className={css.cellIntervalBtn} data-active={iv === activeInterval ? 'true' : undefined}
                  onClick={() => { onChangeInterval(iv); setMoreOpen(false) }}
                >
                  {t(INTERVAL_LOCALE_KEY[iv] ?? 'interval.1d')}
                </button>
              ))}
              {intervalOpts.more.length > 0 && (
                <div className={css.menuAnchor} ref={moreRef}>
                  <button type="button" className={css.cellIntervalBtn} aria-expanded={moreOpen} data-active={activeMore !== null ? 'true' : undefined} onClick={() => setMoreOpen(o => !o)}>
                    <span>{activeMore !== null ? t(INTERVAL_LOCALE_KEY[activeMore] ?? 'interval.1d') : t('multiQuote.interval.more')}</span>
                    <IconChevronDown size={10} />
                  </button>
                  {moreOpen && (
                    <div className={css.menuPanel} role="menu">
                      {intervalOpts.more.map(iv => (
                        <button
                          key={iv} type="button" role="menuitemradio" aria-checked={iv === activeInterval}
                          className={css.menuItem} data-active={iv === activeInterval ? 'true' : undefined}
                          onClick={() => { onChangeInterval(iv); setMoreOpen(false) }}
                        >
                          {t(INTERVAL_LOCALE_KEY[iv] ?? 'interval.1d')}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
            <button type="button" className={css.cellDetailBtn} aria-label={t('multiQuote.cell.detail')} title={t('multiQuote.cell.detail')} onClick={() => onOpenDetail(instrument)}>
              <span>{t('multiQuote.cell.detail')}</span><IconExternalDetail size={11} />
            </button>
          </div>

          <div className={css.cellChart}>
            {bars.length > 0 && market !== undefined ? (
              <TvChart
                bars={bars} dataKey={`${market}:${symbol}:${activeInterval}`}
                intraday={isIntraday || INTRADAY_INTERVALS.has(activeInterval)}
                chartType={isIntraday ? 'intraday' : 'candles'} compact
                mini={mini}
                whitespaceTimes={isIntraday ? whitespaceTimes : undefined}
                sessionBreakTimes={isIntraday ? sessionBreakTimes : undefined}
                topReadout={mini && hoverIndex === null ? undefined : (topReadoutNode !== null ? <span className={css.floatingReadout}>{topReadoutNode}</span> : undefined)}
                externalHoverIndex={hoverIndex === null ? externalHoverIndex : null}
                volumeLocale={numLocale}
                {...((isIntraday || fiveDayProps !== undefined) && prevClose !== undefined ? { percentRef: prevClose } : {})}
                {...(fiveDayProps !== undefined ? { fiveDay: fiveDayProps } : {})}
                colorMode={colorMode} mainOverlays={mainOverlays} subIndicators={subIndicators}
                readoutIndex={readoutIndex} onHoverIndex={handleChartHover} liveText={t('indicator.live')}
              />
            ) : loading ? (
              <div className={css.cellCenterState}>{t('multiQuote.cell.loading')}</div>
            ) : (
              <div className={css.cellCenterState}>
                <span>{kError !== null ? t('quote.loadFailedColon', { error: kError }) : t('multiQuote.cell.noData')}</span>
                <button type="button" className={css.retryBtn} onClick={() => setReloadNonce(n => n + 1)}>{t('multiQuote.cell.retry')}</button>
              </div>
            )}
          </div>

          <div className={css.cellIndBar} role="toolbar" aria-label={t('indicator.picker')}>
            {!isIntraday && mainIndicatorDefs.length > 0 && (
              <>
                {mainIndicatorDefs.map(def => {
                  const active = cell.mainIndicators.includes(def.id)
                  return (
                    <button key={def.id} type="button" className={css.cellIndBtn} aria-pressed={active} data-active={active ? 'true' : undefined} onClick={() => onToggleMainIndicator(def.id)}>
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
                <button key={def.id} type="button" className={css.cellIndBtn} aria-pressed={active} data-active={active ? 'true' : undefined} title={active ? t('multiQuote.indicator.off') : def.title} onClick={() => onSetSubIndicator(active ? null : def.id)}>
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
