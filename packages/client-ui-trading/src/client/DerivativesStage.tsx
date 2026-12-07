/**
 * Crypto derivatives stage tab (funding rate, open interest, long/short ratios, basis).
 */
import { useEffect, useState } from 'react'
import { Sparkline } from './Sparkline.tsx'
import { directionColor, fmtCompact, fmtCountdown, fmtFundingRate, fmtPercent, fmtPrice } from './format.ts'
import type { ColorMode } from './color-mode.ts'
import type { DerivativesData, DerivativesHistory, DerivativesPoint } from './types.ts'
import type { MarketLocaleKey } from './contract.ts'
import css from './derivatives-stage.module.css'

export type DerivativesStageTranslate = (key: MarketLocaleKey) => string

export interface DerivativesStageProps {
  t: DerivativesStageTranslate
  derivatives: DerivativesData | null
  history: DerivativesHistory | null
  historyLoaded: boolean
  colorMode: ColorMode
}

function useNowMs(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  return now
}

function oiChange24h(points: DerivativesPoint[] | undefined): number | undefined {
  if (!points || points.length < 2) return undefined
  const last = points[points.length - 1]!
  const cutoff = last.time - 24 * 3600 * 1000
  let base: DerivativesPoint | undefined
  for (let i = points.length - 2; i >= 0; i--) {
    const p = points[i]!
    if (p.time <= cutoff) { base = p; break }
  }
  return base !== undefined && base.value > 0 && base.time !== last.time ? (last.value - base.value) / base.value * 100 : undefined
}

function TrendSpark({ points, label, unavailable, loaded, colorMode }: {
  points: DerivativesPoint[] | undefined
  label: string
  unavailable: string
  loaded: boolean
  colorMode: ColorMode
}): React.JSX.Element | null {
  if (points !== undefined && points.length > 1) {
    return (
      <div className={css.trend}>
        <Sparkline values={points.map(p => p.value)} width={220} height={40} up={(points[points.length - 1]?.value ?? 0) >= (points[0]?.value ?? 0)} colorMode={colorMode} />
        <span className={css.trendLabel}>{label}</span>
      </div>
    )
  }
  return loaded ? <div className={css.noHistory}>{unavailable}</div> : null
}

export function DerivativesStage({ t, derivatives, history, historyLoaded, colorMode }: DerivativesStageProps): React.JSX.Element {
  const now = useNowMs()
  if (derivatives === null && history === null) {
    return <div className={css.empty} data-dshtrading-derivatives-stage="">{t('quote.noData')}</div>
  }

  const oiChange = oiChange24h(history?.openInterest)
  const countdown = fmtCountdown(derivatives?.nextFundingTime, now)
  const basis = derivatives?.markPrice !== undefined && derivatives?.indexPrice !== undefined && derivatives.indexPrice > 0
    ? (derivatives.markPrice - derivatives.indexPrice) / derivatives.indexPrice * 100
    : undefined

  const ratioRows: ReadonlyArray<readonly [MarketLocaleKey, number | undefined, MarketLocaleKey]> = [
    ['derivatives.longShort', derivatives?.longShortRatio, 'derivatives.hint.longShort'],
    ['derivatives.topLongShort', derivatives?.topTraderLongShortRatio, 'derivatives.hint.topLongShort'],
    ['derivatives.taker', derivatives?.takerBuySellRatio, 'derivatives.hint.taker'],
  ]

  return (
    <div className={css.root} data-dshtrading-derivatives-stage="">
      <section className={css.card} title={t('derivatives.hint.funding')}>
        <header className={css.cardHead}>{t('derivatives.funding')}</header>
        <div className={css.bigValue} style={derivatives?.fundingRate !== undefined ? { color: directionColor(derivatives.fundingRate, colorMode) } : undefined}>
          {fmtFundingRate(derivatives?.fundingRate)}
        </div>
        {derivatives?.fundingRate !== undefined && (
          <div className={css.semantic}>
            {derivatives.fundingRate > 0 ? t('derivatives.fundingPositive') : derivatives.fundingRate < 0 ? t('derivatives.fundingNegative') : ''}
          </div>
        )}
        <dl className={css.rows}>
          {derivatives?.nextFundingRate !== undefined && (
            <div className={css.row}><dt>{t('derivatives.predicted')}</dt><dd style={{ color: directionColor(derivatives.nextFundingRate, colorMode) }}>{fmtFundingRate(derivatives.nextFundingRate)}</dd></div>
          )}
          {countdown !== undefined && (
            <div className={css.row}><dt>{t('derivatives.countdown')}</dt><dd className={css.countdown}>{countdown}</dd></div>
          )}
        </dl>
        <TrendSpark points={history?.fundingRates} label={t('derivatives.fundingHistory')} unavailable={t('derivatives.historyUnavailable')} loaded={historyLoaded} colorMode={colorMode} />
      </section>

      <section className={css.card} title={t('derivatives.hint.oi')}>
        <header className={css.cardHead}>{t('derivatives.oi')}</header>
        <div className={css.bigValue}>{fmtCompact(derivatives?.openInterest)}</div>
        <dl className={css.rows}>
          {derivatives?.openInterestValue !== undefined && (
            <div className={css.row}><dt>{t('derivatives.oiValue')}</dt><dd>{fmtCompact(derivatives.openInterestValue)} USD</dd></div>
          )}
          {oiChange !== undefined && (
            <div className={css.row}><dt>{t('derivatives.oiChange24h')}</dt><dd style={{ color: directionColor(oiChange, colorMode) }}>{fmtPercent(oiChange)}</dd></div>
          )}
        </dl>
        <TrendSpark points={history?.openInterest} label={t('derivatives.oiTrend')} unavailable={t('derivatives.historyUnavailable')} loaded={historyLoaded} colorMode={colorMode} />
      </section>

      <section className={css.card}>
        <header className={css.cardHead}>{t('derivatives.longShort')}</header>
        <dl className={css.rows}>
          {ratioRows.map(([labelKey, ratio, hintKey]) => ratio === undefined ? null : (
            <div className={css.row} key={labelKey} title={t(hintKey)}>
              <dt>{t(labelKey)}</dt>
              <dd style={{ color: directionColor(ratio - 1, colorMode) }}>
                {ratio.toFixed(2)}
                <span className={css.tag}>{ratio > 1 ? t('derivatives.ratioLong') : ratio < 1 ? t('derivatives.ratioShort') : ''}</span>
              </dd>
            </div>
          ))}
        </dl>
      </section>

      <section className={css.card} title={t('derivatives.hint.basis')}>
        <header className={css.cardHead}>{t('derivatives.basis')}</header>
        <div className={css.bigValue} style={basis !== undefined ? { color: directionColor(basis, colorMode) } : undefined}>
          {basis !== undefined ? fmtPercent(basis) : '—'}
        </div>
        <dl className={css.rows}>
          {derivatives?.markPrice !== undefined && <div className={css.row}><dt>{t('derivatives.markPrice')}</dt><dd>{fmtPrice(derivatives.markPrice)}</dd></div>}
          {derivatives?.indexPrice !== undefined && <div className={css.row}><dt>{t('derivatives.indexPrice')}</dt><dd>{fmtPrice(derivatives.indexPrice)}</dd></div>}
        </dl>
      </section>

      {derivatives !== null && (
        <footer className={css.foot} title={t('derivatives.perpSource')}>
          {derivatives.symbol} · {derivatives.source} · {new Date(derivatives.timestamp).toLocaleTimeString()}
        </footer>
      )}
    </div>
  )
}
