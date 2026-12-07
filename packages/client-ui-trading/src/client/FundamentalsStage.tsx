import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { FinancialIndicatorRow, FinancialReportGroup, FundamentalsPackage, StockFundamentals } from '@dshtrading/api'
import { fetchFundamentals } from './api.ts'
import { readJson, type SelectionState } from './store.ts'
import { fmtPrice, scaleLocaleOf } from './format.ts'
import type { Instrument, MarketId } from './types.ts'
import type { MarketLocaleKey } from './contract.ts'
import { IconReport } from './icons.tsx'
import { MetricTable, cx, prim, ui, type DataColumn } from './ui-kit.tsx'
import css from './fundamentals-stage.module.css'

export type UseStoreState<TState> = <TSelected>(selector: (state: TState) => TSelected) => TSelected

export interface FundamentalsStageProps {
  t: (key: MarketLocaleKey, params?: Record<string, unknown>) => string
  useSelection?: UseStoreState<SelectionState>
}

export type NumberScaleLocale = 'zh' | 'en'

export function formatScaled(value: number | undefined, locale: NumberScaleLocale, decimals = 2): string {
  if (value === undefined || Number.isNaN(value)) return '--'
  const abs = Math.abs(value)
  const trim = (text: string): string => (text.includes('.') ? text.replace(/\.?0+$/, '') : text)
  if (locale === 'zh') {
    if (abs >= 1e12) return `${trim((value / 1e12).toFixed(decimals))} 万亿` // i18n-allow: zh 数值单位常量（locale 数据）
    if (abs >= 1e11) return `${trim((value / 1e11).toFixed(decimals))} 千亿` // i18n-allow: zh 数值单位常量（locale 数据）
    if (abs >= 1e8) return `${trim((value / 1e8).toFixed(decimals))} 亿` // i18n-allow: zh 数值单位常量（locale 数据）
    if (abs >= 1e4) return `${trim((value / 1e4).toFixed(decimals))} 万` // i18n-allow: zh 数值单位常量（locale 数据）
    return Number.isInteger(value) ? String(value) : value.toFixed(decimals)
  }
  if (abs >= 1e12) return `${trim((value / 1e12).toFixed(decimals))}T`
  if (abs >= 1e9) return `${trim((value / 1e9).toFixed(decimals))}B`
  if (abs >= 1e6) return `${trim((value / 1e6).toFixed(decimals))}M`
  if (abs >= 1e3) return `${trim((value / 1e3).toFixed(decimals))}K`
  return Number.isInteger(value) ? String(value) : value.toFixed(decimals)
}

function formatVal(val: number | undefined, unit?: string, isRatio = false, locale: NumberScaleLocale = 'zh'): string {
  if (val === undefined || Number.isNaN(val)) return '--'
  if (isRatio || unit === '%') return `${val.toFixed(2)}%`
  return formatScaled(val, locale)
}

export type NavSubCategory =
  | 'financials_key' | 'financials_income' | 'financials_balance' | 'financials_cashflow'
  | 'forecast' | 'reports' | 'valuation'
  | 'biz_segments' | 'biz_efficiency'
  | 'smart_shareholders' | 'smart_insider' | 'smart_institutional'
  | 'profile_overview' | 'profile_executives'
  | 'action_dividends' | 'action_buybacks' | 'action_splits'

const NAV_GROUPS: ReadonlyArray<{ title: MarketLocaleKey; items: ReadonlyArray<{ id: NavSubCategory; label: MarketLocaleKey }> }> = [
  {
    title: 'fund.nav.financials',
    items: [
      { id: 'financials_key', label: 'fund.nav.key' },
      { id: 'financials_income', label: 'fund.nav.income' },
      { id: 'financials_balance', label: 'fund.nav.balance' },
      { id: 'financials_cashflow', label: 'fund.nav.cashflow' },
    ],
  },
  { title: 'fund.nav.forecast', items: [{ id: 'forecast', label: 'fund.nav.forecastItem' }] },
  { title: 'fund.nav.reports', items: [{ id: 'reports', label: 'fund.nav.reportsItem' }] },
  { title: 'fund.nav.valuation', items: [{ id: 'valuation', label: 'fund.nav.valuationItem' }] },
  {
    title: 'fund.nav.biz',
    items: [
      { id: 'biz_segments', label: 'fund.nav.bizSegments' },
      { id: 'biz_efficiency', label: 'fund.nav.bizEfficiency' },
    ],
  },
  {
    title: 'fund.nav.smartMoney',
    items: [
      { id: 'smart_shareholders', label: 'fund.nav.shareholders' },
      { id: 'smart_insider', label: 'fund.nav.insider' },
      { id: 'smart_institutional', label: 'fund.nav.institutional' },
    ],
  },
  {
    title: 'fund.nav.profile',
    items: [
      { id: 'profile_overview', label: 'fund.nav.profileOverview' },
      { id: 'profile_executives', label: 'fund.nav.profileExecutives' },
    ],
  },
  {
    title: 'fund.nav.actions',
    items: [
      { id: 'action_dividends', label: 'fund.nav.dividends' },
      { id: 'action_buybacks', label: 'fund.nav.buybacks' },
      { id: 'action_splits', label: 'fund.nav.splits' },
    ],
  },
]

const FINANCIAL_NAVS = new Set<NavSubCategory>(['financials_key', 'financials_income', 'financials_balance', 'financials_cashflow'])

function formatChange(change: number | undefined): { text: string; cls: string | undefined } {
  if (change === undefined || Number.isNaN(change)) return { text: '--', cls: css.valNeutral }
  const text = `${change > 0 ? '+' : ''}${change.toFixed(2)}%`
  return { text, cls: change > 0 ? css.valUp : change < 0 ? css.valDown : css.valNeutral }
}

function ChangeBadge({ text, up, down, fallback }: { text?: string | undefined; up: boolean; down: boolean; fallback?: string }) {
  return <span className={ui.badge(up ? 'up' : down ? 'down' : 'neutral')}>{text || fallback || '--'}</span>
}

function SectionCard({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
  return (
    <div className={cx(prim.surfaceCard, css.infoCard)}>
      <div className={css.cardTitle}>
        <span>{title}</span>
        {subtitle && <span className={css.cardSubNote}>{subtitle}</span>}
      </div>
      {children}
    </div>
  )
}

function StatBoxes({ items, compact = false, style }: {
  items: ReadonlyArray<{ label: string; value: ReactNode; accent?: 'accent' | 'warn' | undefined; valueClass?: string | undefined }>
  compact?: boolean
  style?: React.CSSProperties
}) {
  return (
    <div className={compact ? css.forecastGrid : css.gridCols} style={style}>
      {items.map(item => (
        <div key={item.label} className={css.gridItem}>
          <span className={css.gridLabel}>{item.label}</span>
          <span className={cx(css.gridValue, item.accent === 'accent' && css.valAccent, item.accent === 'warn' && css.valWarn, item.valueClass)}>
            {item.value}
          </span>
        </div>
      ))}
    </div>
  )
}

export function FundamentalsStage({ t, useSelection }: FundamentalsStageProps) {
  const numLocale = scaleLocaleOf(t)
  const fv = (val: number | undefined, unit?: string, isRatio = false): string => formatVal(val, unit, isRatio, numLocale)
  const yiCny = (amount: number): string => t('fund.unit.yiCny', { n: (amount / (numLocale === 'zh' ? 1e8 : 1e6)).toFixed(2) })
  const wanCny = (amount: number): string => t('fund.unit.wanCny', { n: (amount / (numLocale === 'zh' ? 1e4 : 1e3)).toFixed(2) })
  const holdersWan = (count: number): string => t('fund.unit.holders', { n: (count / (numLocale === 'zh' ? 1e4 : 1e3)).toFixed(2) })

  const hookInstrument = useSelection?.(s => s.instrument)
  const [storedInstrument] = useState(() => readJson<Instrument | null>('dshtrading.selection.v1', null))
  const instrument = hookInstrument ?? storedInstrument
  const market = (instrument?.market || 'cn') as MarketId
  const symbol = instrument?.symbol || ''

  const [loading, setLoading] = useState(false)
  const [data, setData] = useState<FundamentalsPackage | undefined>(undefined)
  const [activeNav, setActiveNav] = useState<NavSubCategory>('financials_key')
  const [selectedIndicatorId, setSelectedIndicatorId] = useState<string>('bps')
  const [showYoY, setShowYoY] = useState(true)
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [segmentFilter, setSegmentFilter] = useState<'all' | 'product' | 'industry' | 'region'>('all')

  useEffect(() => {
    if (!symbol) return
    let cancelled = false
    // BUG-058: clear previous symbol data immediately so error paths never leak symbolA onto symbolB.
    setData(undefined)
    setSelectedIndicatorId('bps')
    setCollapsedGroups({})
    setSegmentFilter('all')
    setLoading(true)

    fetchFundamentals(market, symbol)
      .then((pkg) => {
        if (cancelled) return
        setData(pkg)
        setLoading(false)
        const firstRow = pkg?.matrix?.groups?.[0]?.rows?.[0]
        if (firstRow) setSelectedIndicatorId(firstRow.id)
      })
      .catch(() => { if (!cancelled) setLoading(false) })

    return () => { cancelled = true }
  }, [market, symbol])

  const matrix = data?.matrix
  const stock = (data?.stock ?? data) as unknown as StockFundamentals
  const { crypto, profile, forecast, reports, mainOperations, shareholders, dividends, splits, buybacks, holderSummary, efficiency, insiderTrades, institutionalHoldings } = data ?? {}

  const displayGroups = useMemo<FinancialReportGroup[]>(() => {
    if (!matrix?.groups) return []
    if (activeNav === 'financials_income') return matrix.groups.filter(g => g.id === 'growth' || g.id === 'profitability')
    if (activeNav === 'financials_balance') return matrix.groups.filter(g => g.id === 'cash_debt' || g.id === 'per_share')
    if (activeNav === 'financials_cashflow') {
      return matrix.groups
        .filter(g => g.id === 'cash_debt' || g.id === 'per_share')
        .map(g => ({ ...g, rows: g.rows.filter(r => r.id.includes('cash') || r.id.includes('flow')) }))
        .filter(g => g.rows.length > 0)
    }
    return matrix.groups
  }, [matrix, activeNav])

  const switchNav = (nav: NavSubCategory) => {
    setActiveNav(nav)
    if (!matrix?.groups) return
    const targetRows: FinancialIndicatorRow[] =
      nav === 'financials_income' ? (matrix.groups.find(g => g.id === 'growth')?.rows ?? [])
        : nav === 'financials_balance' ? (matrix.groups.find(g => g.id === 'cash_debt')?.rows ?? [])
          : nav === 'financials_cashflow' ? (matrix.groups.find(g => g.id === 'per_share')?.rows.filter(r => r.id.includes('cash')) ?? [])
            : nav === 'financials_key' ? (matrix.groups[0]?.rows ?? []) : []
    if (targetRows[0]) setSelectedIndicatorId(targetRows[0].id)
  }

  const activeIndicatorRow = useMemo<FinancialIndicatorRow | undefined>(() => {
    for (const group of displayGroups) {
      const found = group.rows.find(r => r.id === selectedIndicatorId)
      if (found) return found
    }
    return displayGroups[0]?.rows[0]
  }, [displayGroups, selectedIndicatorId])

  const filteredSegments = useMemo(() => {
    if (!mainOperations) return []
    return segmentFilter === 'all' ? mainOperations : mainOperations.filter(s => s.classification === segmentFilter)
  }, [mainOperations, segmentFilter])

  if (!symbol) return <div className={cx(prim.emptyState, css.fullEmpty)}><span>{t('fund.page.empty')}</span></div>
  if (loading && !data) {
    return <div className={cx(prim.emptyState, css.fullEmpty)}><div className={css.spinner} /><span>{t('fund.page.loading', { symbol })}</span></div>
  }

  const divYieldText = (v?: number) => (v !== undefined ? `${(v * (v < 1 ? 100 : 1)).toFixed(2)}%` : '--')
  const topPills: Array<[MarketLocaleKey, string]> = [
    ...(stock?.peTtm !== undefined ? [['fund.pill.peTtm', stock.peTtm.toFixed(2)] as [MarketLocaleKey, string]] : []),
    ...(stock?.peDynamic !== undefined ? [['fund.pill.peDynamic', stock.peDynamic.toFixed(2)] as [MarketLocaleKey, string]] : []),
    ...(stock?.pb !== undefined ? [['fund.pill.pb', stock.pb.toFixed(2)] as [MarketLocaleKey, string]] : []),
    ...(stock?.marketCap !== undefined ? [['fund.pill.marketCap', fv(stock.marketCap)] as [MarketLocaleKey, string]] : []),
    ...(stock?.dividendYield !== undefined ? [['fund.pill.dividendYield', divYieldText(stock.dividendYield)] as [MarketLocaleKey, string]] : []),
    ...(stock?.turnoverRate !== undefined ? [['fund.pill.turnover', `${stock.turnoverRate.toFixed(2)}%`] as [MarketLocaleKey, string]] : []),
    ...(crypto?.marketCapUsd !== undefined ? [['fund.pill.floatCap', `$${fv(crypto.marketCapUsd)}`] as [MarketLocaleKey, string]] : []),
    ...(crypto?.rank !== undefined ? [['fund.pill.rank', `#${crypto.rank}`] as [MarketLocaleKey, string]] : []),
  ]

  const emptyNote = (key: MarketLocaleKey) => <p className={css.descText}>{t(key)}</p>

  const renderTable = <R,>(rows: readonly R[] | undefined, columns: readonly DataColumn<R>[], keyOf: (r: R, i: number) => string, emptyKey: MarketLocaleKey, marginTop?: number) => (
    <MetricTable
      rows={rows ?? []}
      columns={columns}
      keyOf={keyOf}
      empty={emptyNote(emptyKey)}
      wrapClassName={marginTop ? css.mt14 : undefined}
      tableClassName={css.matrixTable}
      rowClassName={css.indicatorRow}
    />
  )

  return (
    <div className={cx(prim.panel, css.root)} data-dshtrading-fundamentals="">
      <div className={css.topBar}>
        <div className={css.symbolInfo}>
          <span className={css.symbolCode}>{symbol}</span>
          <span className={css.symbolName}>{stock?.name ?? profile?.name ?? symbol}</span>
          <span className={cx(ui.badge('accent'), css.marketBadge)}>{market}</span>
        </div>
        <div className={css.valuationPills}>
          {topPills.map(([key, val]) => (
            <div key={key} className={css.pillItem}>
              <span className={css.pillLabel}>{t(key)}</span>
              <span className={css.pillValue}>{val}</span>
            </div>
          ))}
        </div>
      </div>

      <div className={css.mainContainer}>
        <div className={css.navTree} role="tablist">
          {NAV_GROUPS.map((grp, gi) => (
            <div key={grp.title} className={gi > 0 ? css.navGroupSpaced : undefined}>
              <div className={css.navGroupTitle}><span className={css.navGroupDot} /><span>{t(grp.title)}</span></div>
              {grp.items.map(item => (
                <button
                  key={item.id}
                  type="button"
                  className={css.navItem}
                  data-active={activeNav === item.id}
                  onClick={() => switchNav(item.id)}
                >
                  {activeNav === item.id && <span className={css.navDotActive} />}
                  <span>{t(item.label)}</span>
                </button>
              ))}
            </div>
          ))}
        </div>

        <div className={css.stageContent}>
          {FINANCIAL_NAVS.has(activeNav) && (
            <>
              {matrix && matrix.periods.length > 0 && activeIndicatorRow && (
                <div className={cx(prim.surfaceCard, css.chartCard)}>
                  <div className={css.chartHeader}>
                    <div className={css.reportLink}>
                      <IconReport size={14} />
                      <span>{matrix.latestReportTitle ?? t('fund.chart.reportTitle', { period: matrix.periods[matrix.periods.length - 1] ?? '' })} &gt;</span>
                    </div>
                    <button type="button" className={ui.button('default', 'sm')} onClick={() => setShowYoY(v => !v)}>
                      {t('fund.chart.showYoy', { state: showYoY ? t('fund.switch.on') : t('fund.switch.off') })}
                    </button>
                  </div>
                  <div className={css.chartLegend}>
                    <div className={css.legendItem}><span className={css.legendBarBox} /><span>{activeIndicatorRow.name} {activeIndicatorRow.unit ? `(${activeIndicatorRow.unit})` : ''}</span></div>
                    {showYoY && <div className={css.legendItem}><span className={css.legendLineBox} /><span>{t('fund.chart.yoyLegend')}</span></div>}
                  </div>
                  <FundamentalsSvgChart row={activeIndicatorRow} periods={matrix.periods} showYoY={showYoY} />
                </div>
              )}

              {matrix && matrix.periods.length > 0 ? (
                <div className={css.tableCard}>
                  <div className={css.tableHeaderBar}>
                    <span>{t('fund.matrix.currency', { currency: matrix.currency })}</span>
                    <span>{t('fund.matrix.clickHint')}</span>
                  </div>
                  <div className={prim.tableWrap}>
                    <table className={cx(prim.table, css.matrixTable)}>
                      <thead>
                        <tr>
                          <th>{t('fund.matrix.indicator')}</th>
                          {matrix.periods.map(p => <th key={p}>{p}</th>)}
                        </tr>
                      </thead>
                      <tbody>
                        {displayGroups.map(group => (
                          <GroupFragment
                            key={group.id}
                            group={group}
                            periods={matrix.periods}
                            isCollapsed={collapsedGroups[group.id] === true}
                            selectedIndicatorId={selectedIndicatorId}
                            onToggleGroup={() => setCollapsedGroups(prev => ({ ...prev, [group.id]: !prev[group.id] }))}
                            onSelectIndicator={setSelectedIndicatorId}
                            formatValue={fv}
                          />
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : (
                <SectionCard title={t('fund.matrix.emptyTitle')}>{emptyNote('fund.matrix.emptyHint')}</SectionCard>
              )}
            </>
          )}

          {activeNav === 'forecast' && (
            <SectionCard title={t('fund.forecast.title')} subtitle={t('fund.forecast.subtitle')}>
              {forecast?.items && forecast.items.length > 0 ? (
                <>
                  <StatBoxes compact items={[
                    { label: t('fund.forecast.epsCurrent'), value: forecast.epsCurrentYear !== undefined ? `¥${forecast.epsCurrentYear.toFixed(2)}` : '--', accent: 'accent' },
                    { label: t('fund.forecast.epsNext'), value: forecast.epsNextYear !== undefined ? `¥${forecast.epsNextYear.toFixed(2)}` : '--', accent: 'warn' },
                    { label: t('fund.forecast.targetPrice'), value: forecast.targetPriceAvg !== undefined ? `¥${fmtPrice(forecast.targetPriceAvg)}` : '--' },
                    { label: t('fund.forecast.orgCount'), value: `${forecast.totalOrgs ?? forecast.items.length} ${t('fund.unit.orgs')}` },
                  ]} />
                  {renderTable(forecast.items, [
                    { key: 'year', header: t('fund.forecast.col.year'), render: it => <strong>{it.year}</strong> },
                    { key: 'eps', header: t('fund.forecast.col.eps'), render: it => <span className={css.valAccent}>¥{it.eps.toFixed(2)}</span> },
                    { key: 'rev', header: t('fund.forecast.col.revenue'), format: it => fv(it.revenue * 1e8) },
                    { key: 'np', header: t('fund.forecast.col.netProfit'), format: it => fv(it.netProfit * 1e8) },
                    { key: 'orgs', header: t('fund.forecast.col.orgs'), format: it => `${it.orgCount ?? '--'} ${t('fund.unit.orgs')}` },
                  ], it => String(it.year), 'fund.forecast.empty', 14)}
                </>
              ) : emptyNote('fund.forecast.empty')}
            </SectionCard>
          )}

          {activeNav === 'reports' && (
            <SectionCard title={t('fund.reports.title')} subtitle={t('fund.reports.subtitle')}>
              {reports && reports.length > 0 ? (
                <div className={css.reportsList}>
                  {reports.map(rep => (
                    <div key={rep.id} className={css.reportItemCard}>
                      <div className={css.reportTopRow}>
                        <span className={css.reportOrg}>{rep.orgName}</span>
                        {rep.rating && <span className={ui.badge('accent')}>{rep.rating}</span>}
                        <span className={css.reportDate}>{rep.publishDate}</span>
                      </div>
                      <div className={css.reportTitle}>
                        {rep.url ? <a href={rep.url} target="_blank" rel="noreferrer" className={css.inheritLink}>{rep.title} ↗</a> : rep.title}
                      </div>
                      {rep.summary && <p className={css.reportSummary}>{rep.summary}</p>}
                      {rep.author && <div className={css.reportAuthor}>{t('fund.reports.analyst', { author: rep.author })}</div>}
                    </div>
                  ))}
                </div>
              ) : emptyNote('fund.reports.empty')}
            </SectionCard>
          )}

          {activeNav === 'valuation' && (
            <SectionCard title={t('fund.valuation.title')} subtitle={t('fund.valuation.subtitle')}>
              {stock?.fiftyTwoWeekLow !== undefined && stock?.fiftyTwoWeekHigh !== undefined && (
                <div className={css.rangeGaugeWrap}>
                  <div className={css.rangePointerInfo}>
                    <span>{t('fund.valuation.range52w')}</span>
                    <span>{fmtPrice(stock.fiftyTwoWeekLow)} ~ {fmtPrice(stock.fiftyTwoWeekHigh)}</span>
                  </div>
                  <div className={css.rangeGaugeLabels}>
                    <span>{t('fund.valuation.low52w', { price: fmtPrice(stock.fiftyTwoWeekLow) })}</span>
                    <span>{t('fund.valuation.peNote', { note: stock.peTtm !== undefined ? (stock.peTtm < 15 ? t('fund.valuation.undervalued') : stock.peTtm < 30 ? t('fund.valuation.fair') : t('fund.valuation.overvalued')) : t('fund.valuation.assessing') })}</span>
                    <span>{t('fund.valuation.high52w', { price: fmtPrice(stock.fiftyTwoWeekHigh) })}</span>
                  </div>
                </div>
              )}
              <StatBoxes items={[
                { label: t('fund.valuation.peTtm'), value: stock?.peTtm !== undefined ? stock.peTtm.toFixed(2) : '--' },
                { label: t('fund.valuation.peDynamic'), value: stock?.peDynamic !== undefined ? stock.peDynamic.toFixed(2) : '--' },
                { label: t('fund.valuation.peStatic'), value: stock?.peStatic !== undefined ? stock.peStatic.toFixed(2) : '--' },
                { label: t('fund.valuation.pb'), value: stock?.pb !== undefined ? stock.pb.toFixed(2) : '--' },
                { label: t('fund.valuation.marketCap'), value: fv(stock?.marketCap) },
                { label: t('fund.valuation.floatCap'), value: fv(stock?.floatMarketCap) },
                { label: t('fund.valuation.dividendYield'), value: divYieldText(stock?.dividendYield) },
                { label: t('fund.valuation.turnover'), value: stock?.turnoverRate !== undefined ? `${stock.turnoverRate.toFixed(2)}%` : '--' },
              ]} />
            </SectionCard>
          )}

          {activeNav === 'biz_segments' && (
            <SectionCard title={t('fund.segments.title')} subtitle={t('fund.segments.subtitle')}>
              <div className={prim.row}>
                {([['all', 'fund.segments.all'], ['product', 'fund.segments.byProduct'], ['industry', 'fund.segments.byIndustry'], ['region', 'fund.segments.byRegion']] as const).map(([id, key]) => (
                  <button key={id} type="button" className={prim.pillBtn} data-active={segmentFilter === id} onClick={() => setSegmentFilter(id)}>
                    {t(key)}
                  </button>
                ))}
              </div>
              {renderTable(filteredSegments, [
                { key: 'seg', header: t('fund.segments.col.segment'), render: s => <strong>{s.segmentName}</strong> },
                { key: 'rev', header: t('fund.segments.col.revenue'), format: s => fv(s.revenue) },
                {
                  key: 'ratio',
                  header: t('fund.segments.col.revenueRatio'),
                  render: s => (
                    <div className={css.ratioBarWrap}>
                      <div className={css.ratioBar} style={{ width: `${Math.min(100, Math.max(2, s.revenueRatio))}%` }} />
                      <span>{s.revenueRatio.toFixed(2)}%</span>
                    </div>
                  ),
                },
                { key: 'gp', header: t('fund.segments.col.profit'), format: s => (s.grossProfit ? fv(s.grossProfit) : '--') },
                {
                  key: 'gm',
                  header: t('fund.segments.col.grossMargin'),
                  render: s => <span className={s.grossMargin && s.grossMargin > 0 ? css.valUp : undefined}>{s.grossMargin ? `${s.grossMargin.toFixed(2)}%` : '--'}</span>,
                },
              ], s => s.segmentName + s.classification, 'fund.segments.empty')}
            </SectionCard>
          )}

          {activeNav === 'biz_efficiency' && (
            <SectionCard title={t('fund.efficiency.title')} subtitle={t('fund.efficiency.subtitle')}>
              <StatBoxes items={[
                { label: t('fund.efficiency.inventoryDays'), value: efficiency?.inventoryTurnoverDays ? t('fund.unit.days', { n: efficiency.inventoryTurnoverDays.toFixed(1) }) : '--', accent: 'accent' },
                { label: t('fund.efficiency.receivableDays'), value: efficiency?.accountsReceivableTurnoverDays ? t('fund.unit.days', { n: efficiency.accountsReceivableTurnoverDays.toFixed(1) }) : '--', accent: 'accent' },
                { label: t('fund.efficiency.operatingCycle'), value: efficiency?.operatingCycleDays ? t('fund.unit.days', { n: efficiency.operatingCycleDays.toFixed(1) }) : '--' },
                { label: t('fund.efficiency.assetTurnover'), value: efficiency?.totalAssetTurnover ? t('fund.unit.times', { n: efficiency.totalAssetTurnover.toFixed(2) }) : '--' },
                { label: t('fund.efficiency.grossMargin'), value: efficiency?.grossProfitMargin ? `${efficiency.grossProfitMargin.toFixed(2)}%` : '--' },
                { label: t('fund.efficiency.netMargin'), value: efficiency?.netProfitMargin ? `${efficiency.netProfitMargin.toFixed(2)}%` : '--' },
                { label: t('fund.efficiency.currentRatio'), value: efficiency?.currentRatio ? efficiency.currentRatio.toFixed(2) : '--' },
                { label: t('fund.efficiency.quickRatio'), value: efficiency?.quickRatio ? efficiency.quickRatio.toFixed(2) : '--' },
              ]} />
              <p className={css.descText}>
                {efficiency?.inventoryTurnoverDays !== undefined && efficiency?.accountsReceivableTurnoverDays !== undefined
                  ? t('fund.efficiency.summary', {
                    inventory: efficiency.inventoryTurnoverDays.toFixed(1),
                    receivable: efficiency.accountsReceivableTurnoverDays.toFixed(1),
                    cycle: efficiency.operatingCycleDays !== undefined ? efficiency.operatingCycleDays.toFixed(1) : '--',
                  })
                  : t('fund.efficiency.empty')}
              </p>
            </SectionCard>
          )}

          {activeNav === 'smart_shareholders' && (
            <SectionCard title={t('fund.holders.title')} subtitle={t('fund.holders.subtitle')}>
              {holderSummary && (
                <StatBoxes compact items={[
                  { label: t('fund.holders.totalHolders'), value: holderSummary.totalHolders ? holdersWan(holderSummary.totalHolders) : '--', accent: 'accent' },
                  { label: t('fund.holders.avgShares'), value: holderSummary.avgFreeShares ? t('fund.unit.shares', { n: holderSummary.avgFreeShares.toLocaleString() }) : '--' },
                  { label: t('fund.holders.avgValue'), value: holderSummary.avgHoldAmount ? wanCny(holderSummary.avgHoldAmount) : '--' },
                  { label: t('fund.holders.concentration'), value: holderSummary.concentration ?? t('fund.holders.moderate'), accent: 'warn' },
                ]} />
              )}
              {renderTable(shareholders, [
                { key: 'rank', header: t('fund.holders.col.rank'), width: 40, render: (_, i) => <span className={css.holderRank}>{i + 1}</span> },
                { key: 'name', header: t('fund.holders.col.name'), cellClassName: css.holderName, format: sh => sh.name },
                { key: 'shares', header: t('fund.holders.col.shares'), format: sh => (sh.shares !== undefined ? fv(sh.shares) : '--') },
                { key: 'ratio', header: t('fund.holders.col.ratio'), format: sh => (sh.ratio !== undefined ? `${sh.ratio.toFixed(2)}%` : '--') },
                {
                  key: 'chg',
                  header: t('fund.holders.col.change'),
                  render: sh => <ChangeBadge text={sh.change} up={Boolean(sh.change?.includes('+') || Number(sh.change) > 0)} down={Boolean(sh.change?.includes('-') || Number(sh.change) < 0)} fallback={t('fund.holders.unchanged')} />,
                },
              ], sh => sh.name, 'fund.holders.empty')}
            </SectionCard>
          )}

          {activeNav === 'smart_insider' && (
            <SectionCard title={t('fund.insider.title')} subtitle={t('fund.insider.subtitle')}>
              {renderTable(insiderTrades, [
                { key: 'holder', header: t('fund.insider.col.holder'), cellClassName: css.holderName, format: it => it.holderName },
                {
                  key: 'type',
                  header: t('fund.insider.col.type'),
                  render: it => {
                    const up = it.changeType.includes('+') || it.changeType === '新进' || it.changeType.includes('增') // i18n-allow: 数据源中文枚举值匹配谓词，非 UI 文案
                    const down = it.changeType.includes('-') || it.changeType.includes('减') // i18n-allow: 数据源中文枚举值匹配谓词，非 UI 文案
                    return <ChangeBadge text={it.changeType} up={up} down={down} />
                  },
                },
                { key: 'shares', header: t('fund.insider.col.shares'), format: it => (it.changeShares ? fv(it.changeShares) : '--') },
                { key: 'ratio', header: t('fund.insider.col.ratio'), format: it => (it.postHoldingRatio !== undefined ? `${it.postHoldingRatio.toFixed(2)}%` : '--') },
                { key: 'date', header: t('fund.insider.col.date'), format: it => it.date ?? '--' },
              ], (it, idx) => it.holderName + idx, 'fund.insider.empty')}
            </SectionCard>
          )}

          {activeNav === 'smart_institutional' && (
            <SectionCard title={t('fund.institutional.title')} subtitle={t('fund.institutional.subtitle')}>
              {renderTable(institutionalHoldings, [
                { key: 'org', header: t('fund.institutional.col.org'), cellClassName: css.holderName, format: i => i.orgName ?? '--' },
                { key: 'type', header: t('fund.institutional.col.type'), render: i => <span className={ui.badge('accent')}>{i.orgType}</span> },
                { key: 'shares', header: t('fund.institutional.col.shares'), format: i => (i.holdingShares ? fv(i.holdingShares) : '--') },
                { key: 'ratio', header: t('fund.institutional.col.ratio'), format: i => (i.holdingRatio ? `${i.holdingRatio.toFixed(2)}%` : '--') },
                { key: 'val', header: t('fund.institutional.col.value'), format: i => (i.marketCap ? yiCny(i.marketCap) : '--') },
                {
                  key: 'chg',
                  header: t('fund.institutional.col.change'),
                  render: i => <ChangeBadge text={i.change} up={Boolean(i.change?.includes('+') || Number(i.change) > 0)} down={Boolean(i.change?.includes('-') || Number(i.change) < 0)} fallback={t('fund.holders.unchanged')} />,
                },
              ], (inst, idx) => inst.orgName ?? String(idx), 'fund.institutional.empty')}
            </SectionCard>
          )}

          {activeNav === 'profile_overview' && (
            <SectionCard title={t('fund.profile.title')} subtitle={t('fund.profile.subtitle')}>
              <StatBoxes items={[
                { label: t('fund.profile.fullName'), value: profile?.fullName ?? profile?.name ?? stock?.name ?? symbol },
                ...(profile?.nameEn ? [{ label: t('fund.profile.nameEn'), value: profile.nameEn }] : []),
                ...(profile?.industry ? [{ label: t('fund.profile.industry'), value: profile.industry }] : []),
                ...(profile?.registeredCapital ? [{ label: t('fund.profile.registeredCapital'), value: profile.registeredCapital }] : []),
                ...(profile?.employeeCount ? [{ label: t('fund.profile.employees'), value: profile.employeeCount }] : []),
                ...(profile?.address ? [{ label: t('fund.profile.address'), value: profile.address, valueClass: css.addrVal }] : []),
                {
                  label: t('fund.profile.website'),
                  value: profile?.website ? <a href={profile.website} target="_blank" rel="noreferrer" className={css.accentLink}>{profile.website} ↗</a> : '--',
                },
              ]} />
              <div>
                <span className={css.descLabel}>{t('fund.profile.description')}</span>
                <p className={css.descText}>{profile?.description ?? t('fund.profile.descriptionFallback', { symbol })}</p>
              </div>
            </SectionCard>
          )}

          {activeNav === 'profile_executives' && (
            <SectionCard title={t('fund.executives.title')} subtitle={t('fund.executives.subtitle')}>
              <StatBoxes items={[
                ...(profile?.chairman ? [{ label: t('fund.executives.chairman'), value: profile.chairman }] : []),
                ...(profile?.generalManager ? [{ label: t('fund.executives.generalManager'), value: profile.generalManager }] : []),
                ...(profile?.legalRepresentative ? [{ label: t('fund.executives.legalRep'), value: profile.legalRepresentative }] : []),
                ...(profile?.boardSecretary ? [{ label: t('fund.executives.boardSecretary'), value: profile.boardSecretary }] : []),
              ]} />
            </SectionCard>
          )}

          {activeNav === 'action_dividends' && (
            <SectionCard title={t('fund.dividends.title')} subtitle={t('fund.dividends.subtitle')}>
              {renderTable(dividends, [
                { key: 'year', header: t('fund.dividends.col.year'), render: d => <strong>{d.planYear}</strong> },
                { key: 'plan', header: t('fund.dividends.col.plan'), format: d => d.dividendPlan },
                { key: 'cash', header: t('fund.dividends.col.cash'), render: d => <span className={css.valAccent}>{d.cashDividend !== undefined ? `¥${d.cashDividend.toFixed(3)}` : '--'}</span> },
                { key: 'ex', header: t('fund.dividends.col.exDate'), format: d => d.exDividendDate ?? '--' },
                { key: 'rec', header: t('fund.dividends.col.recordDate'), format: d => d.recordDate ?? '--' },
              ], (d, i) => d.planYear + i, 'fund.dividends.empty')}
            </SectionCard>
          )}

          {activeNav === 'action_buybacks' && (
            <SectionCard title={t('fund.buybacks.title')} subtitle={t('fund.buybacks.subtitle')}>
              {renderTable(buybacks, [
                { key: 'date', header: t('fund.buybacks.col.date'), render: b => <strong>{b.date}</strong> },
                { key: 'amt', header: t('fund.buybacks.col.amount'), format: b => (b.buybackAmount ? yiCny(b.buybackAmount) : '--') },
                { key: 'sh', header: t('fund.buybacks.col.shares'), format: b => (b.buybackShares ? fv(b.buybackShares) : '--') },
                { key: 'pr', header: t('fund.buybacks.col.priceRange'), format: b => b.priceRange ?? '--' },
                { key: 'st', header: t('fund.buybacks.col.status'), render: b => <span className={ui.badge('accent')}>{b.status}</span> },
              ], (b, i) => b.date + i, 'fund.buybacks.empty')}
            </SectionCard>
          )}

          {activeNav === 'action_splits' && (
            <SectionCard title={t('fund.splits.title')} subtitle={t('fund.splits.subtitle')}>
              {renderTable(splits, [
                { key: 'date', header: t('fund.splits.col.date'), render: s => <strong>{s.date}</strong> },
                { key: 'ratio', header: t('fund.splits.col.ratio'), render: s => <span className={css.valAccent}>{s.ratio}</span> },
                { key: 'desc', header: t('fund.splits.col.description'), format: s => s.description },
              ], (s, i) => s.date + i, 'fund.splits.empty')}
            </SectionCard>
          )}
        </div>
      </div>
    </div>
  )
}

function GroupFragment({ group, periods, isCollapsed, selectedIndicatorId, onToggleGroup, onSelectIndicator, formatValue }: {
  group: FinancialReportGroup
  periods: string[]
  isCollapsed?: boolean
  selectedIndicatorId: string
  onToggleGroup: () => void
  onSelectIndicator: (id: string) => void
  formatValue: (val: number | undefined, unit?: string, isRatio?: boolean) => string
}) {
  return (
    <>
      <tr className={css.groupRow} onClick={onToggleGroup}>
        <td colSpan={periods.length + 1}><span>{isCollapsed ? '▶' : '▼'} {group.title}</span></td>
      </tr>
      {!isCollapsed && group.rows.map(row => (
        <tr key={row.id} className={css.indicatorRow} data-active={row.id === selectedIndicatorId ? 'true' : undefined} onClick={() => onSelectIndicator(row.id)}>
          <td>
            <div className={css.indicatorName}>
              <span className={css.indicatorDot} />
              <span>{row.name} {row.unit ? `(${row.unit})` : ''}</span>
            </div>
          </td>
          {periods.map(p => {
            const cell = row.values[p]
            const changeInfo = formatChange(cell?.changePercent)
            return (
              <td key={p}>
                <div className={css.cellValue}>{formatValue(cell?.value, row.unit)}</div>
                {cell?.changePercent !== undefined && <div className={cx(css.cellChange, changeInfo.cls)}>{changeInfo.text}</div>}
              </td>
            )
          })}
        </tr>
      ))}
    </>
  )
}

function FundamentalsSvgChart({ row, periods, showYoY }: { row: FinancialIndicatorRow; periods: string[]; showYoY: boolean }) {
  const vals = periods.map(p => row.values[p]?.value ?? 0)
  const yoys = periods.map(p => row.values[p]?.changePercent ?? 0)
  const valRange = Math.max(...vals, 0.001) - Math.min(...vals, 0) || 1
  const minYoy = Math.min(...yoys, -10)
  const yoyRange = Math.max(...yoys, 10) - minYoy || 1
  const width = 600, height = 150, padX = 40, padTop = 20, padBottom = 25
  const chartW = width - padX * 2, chartH = height - padTop - padBottom
  const step = periods.length > 1 ? chartW / (periods.length - 1) : chartW / 2
  const barW = Math.min(24, Math.max(12, step * 0.45))
  const yoyY = (i: number) => padTop + chartH - (((yoys[i] ?? 0) - minYoy) / yoyRange) * chartH
  const points = periods.map((_, i) => `${padX + i * step},${yoyY(i)}`).join(' ')

  return (
    <div className={css.svgChartWrap}>
      <svg viewBox={`0 0 ${width} ${height}`} className={css.svgChart} preserveAspectRatio="none">
        <line x1={padX} y1={padTop + chartH} x2={width - padX} y2={padTop + chartH} stroke="var(--dsw-futu-border-default)" strokeWidth="1" />
        <line x1={padX} y1={padTop + chartH / 2} x2={width - padX} y2={padTop + chartH / 2} stroke="var(--dsw-futu-border-default)" strokeWidth="1" strokeDasharray="3,3" />
        {periods.map((p, i) => {
          const cxPos = padX + i * step
          const barH = Math.max(2, ((vals[i] ?? 0) / valRange) * chartH)
          return (
            <g key={`bar-${p}`}>
              <rect x={cxPos - barW / 2} y={padTop + chartH - barH} width={barW} height={barH} fill="var(--dsw-futu-accent)" rx="3" opacity="0.85" />
              <text x={cxPos} y={height - 6} fontSize="10" textAnchor="middle" fill="var(--dsw-futu-text-muted)">{p}</text>
            </g>
          )
        })}
        {showYoY && periods.length > 1 && (
          <>
            <polyline points={points} fill="none" stroke="var(--dsw-futu-vwap)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            {periods.map((p, i) => (
              <circle key={`dot-${p}`} cx={padX + i * step} cy={yoyY(i)} r="3.5" fill="var(--dsw-futu-bg-surface)" stroke="var(--dsw-futu-vwap)" strokeWidth="2" />
            ))}
          </>
        )}
      </svg>
    </div>
  )
}
