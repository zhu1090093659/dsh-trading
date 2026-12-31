import * as React from 'react'
import { fmtPrice } from './format.ts'
import type { MarketLocaleKey } from './contract.ts'
import { cx } from './ui-kit.tsx'
import css from './marker-tooltip.module.css'

export interface SignalTooltipData {
  action: 'entry' | 'exit'
  price: number
  reason: string
  time: number
  strategyName?: string | undefined
  trade?: { entryPrice: number; exitPrice: number; returnPercent: number; profit: number; holdingBars: number } | undefined
}

export interface KnowledgeTooltipData {
  title: string
  credibility: 'high' | 'medium' | 'low'
  cardId: string
}

export interface IndicatorTooltipData {
  indicatorTitle: string
  color: string
  text: string
  title?: string | undefined
  rows?: ReadonlyArray<{ readonly label: string; readonly value: string }> | undefined
}

export interface MarkerTooltipProps {
  x: number
  y: number
  containerWidth: number
  containerHeight: number
  signal?: SignalTooltipData | undefined
  indicator?: IndicatorTooltipData | undefined
  knowledge?: KnowledgeTooltipData | undefined
  t: (key: MarketLocaleKey, params?: Record<string, unknown>) => string
}

const CREDIBILITY_MAP: Record<KnowledgeTooltipData['credibility'], [string, MarketLocaleKey]> = {
  high: [css.badgeHigh!, 'tooltip.credibility.high'],
  medium: [css.badgeMedium!, 'tooltip.credibility.medium'],
  low: [css.badgeLow!, 'tooltip.credibility.low'],
}

export function MarkerTooltip({ x, y, containerWidth, containerHeight, signal, indicator, knowledge, t }: MarkerTooltipProps): React.JSX.Element | null {
  if (!signal && !indicator && !knowledge) return null

  const tooltipWidth = 280
  const estimatedHeight = indicator !== undefined ? 64 + (indicator.rows?.length ?? 0) * 24 : signal?.trade !== undefined ? 230 : 150
  const gap = 12
  const left = Math.max(0, x + gap + tooltipWidth > containerWidth ? x - gap - tooltipWidth : x + gap)
  const top = Math.max(0, y + gap + estimatedHeight > containerHeight ? y - gap - estimatedHeight : y + gap)

  return (
    <div className={css.tooltip} style={{ left: `${left}px`, top: `${top}px` }}>
      {signal && (
        <>
          <div className={cx(css.header, signal.action === 'entry' ? css.headerEntry : css.headerExit)}>
            <span className={css.indicatorDot} style={{ background: 'currentColor' }} aria-hidden="true" />
            <span>{t(signal.action === 'entry' ? 'tooltip.signal.entry' : 'tooltip.signal.exit')} · {signal.reason}</span>
          </div>
          {signal.strategyName !== undefined && (
            <div className={css.row}><span className={css.label}>{t('tooltip.label.strategy')}</span><span className={css.value}>{signal.strategyName}</span></div>
          )}
          <div className={css.row}><span className={css.label}>{t('tooltip.label.price')}</span><span className={css.value}>{fmtPrice(signal.price)}</span></div>
          <div className={css.row}><span className={css.label}>{t('tooltip.label.time')}</span><span className={css.value}>{new Date(signal.time).toLocaleString()}</span></div>
          {signal.trade && (
            <>
              <hr className={css.divider} />
              <div className={css.row}>
                <span className={css.label}>{t('tooltip.label.return')}</span>
                <span className={cx(css.value, signal.trade.returnPercent >= 0 ? css.profit : css.loss)}>
                  {signal.trade.returnPercent > 0 ? '+' : ''}{signal.trade.returnPercent.toFixed(2)}%
                </span>
              </div>
              <div className={css.row}>
                <span className={css.label}>{t('tooltip.label.profit')}</span>
                <span className={cx(css.value, signal.trade.profit >= 0 ? css.profit : css.loss)}>
                  {signal.trade.profit > 0 ? '+' : ''}{signal.trade.profit.toFixed(2)}
                </span>
              </div>
              <div className={css.row}>
                <span className={css.label}>{t('tooltip.label.holding')}</span>
                <span className={css.value}>{t('tooltip.unit.bars', { n: String(signal.trade.holdingBars) })}</span>
              </div>
            </>
          )}
        </>
      )}
      {indicator && (
        <>
          <div className={css.header} style={{ color: indicator.color }}>
            <span className={css.indicatorDot} style={{ background: indicator.color }} aria-hidden="true" />
            <span>{indicator.indicatorTitle}</span>
            <span className={css.indicatorSub}>{indicator.title ?? indicator.text}</span>
          </div>
          {indicator.rows?.map((row, i) => (
            <div key={`${row.label}-${i}`} className={css.row}><span className={css.label}>{row.label}</span><span className={css.value}>{row.value}</span></div>
          ))}
        </>
      )}
      {knowledge && (
        <>
          <div className={cx(css.header, css.headerKnowledge)}>
            <span className={css.indicatorDot} style={{ background: 'currentColor' }} aria-hidden="true" />
            <span>{t('tooltip.knowledge.header')}</span>
          </div>
          <div className={css.row}><span className={css.label}>{knowledge.title}</span></div>
          <div className={css.row}>
            <span className={cx(css.badge, CREDIBILITY_MAP[knowledge.credibility][0])}>
              {t(CREDIBILITY_MAP[knowledge.credibility][1])}
            </span>
          </div>
        </>
      )}
    </div>
  )
}
