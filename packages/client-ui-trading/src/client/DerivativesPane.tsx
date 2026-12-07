/**
 * Compact crypto derivatives summary strip (shown under chart stats; clicks open DerivativesStage).
 */
import { fmtCompact, fmtCountdown, fmtFundingRate, directionColor, scaleLocaleOf } from './format.ts'
import type { ColorMode } from './color-mode.ts'
import type { DerivativesData } from './types.ts'
import type { MarketLocaleKey } from './contract.ts'
import css from './derivatives-pane.module.css'

export type DerivativesTranslate = (key: MarketLocaleKey, params?: Record<string, unknown>) => string

export interface DerivativesPaneProps {
  t: DerivativesTranslate
  derivatives: DerivativesData
  colorMode: ColorMode
  onOpenStage?: () => void
}

interface Cell { key: string; label: string; value: string; sub?: string; color?: string; hint: string }

function ratioCell(key: string, label: string, ratio: number | undefined, hint: string, t: DerivativesTranslate, colorMode: ColorMode): Cell | null {
  if (ratio === undefined || !Number.isFinite(ratio)) return null
  return {
    key, label, value: ratio.toFixed(2), color: directionColor(ratio - 1, colorMode), hint,
    ...(ratio !== 1 ? { sub: t(ratio > 1 ? 'derivatives.ratioLong' : 'derivatives.ratioShort') } : {}),
  }
}

export function DerivativesPane({ t, derivatives, colorMode, onOpenStage }: DerivativesPaneProps): React.JSX.Element {
  const numLocale = scaleLocaleOf(t)
  const countdown = fmtCountdown(derivatives.nextFundingTime, Date.now())
  const fundingSub = (() => {
    const parts = [
      derivatives.nextFundingRate !== undefined ? `${t('derivatives.predicted')} ${fmtFundingRate(derivatives.nextFundingRate)}` : undefined,
      countdown !== undefined ? `${t('derivatives.countdown')} ${countdown}` : undefined,
    ].filter((p): p is string => p !== undefined)
    if (parts.length > 0) return parts.join(' · ')
    if (derivatives.fundingRate !== undefined && derivatives.fundingRate !== 0) {
      return t(derivatives.fundingRate > 0 ? 'derivatives.fundingPositive' : 'derivatives.fundingNegative')
    }
    return undefined
  })()

  const visible = ([
    derivatives.openInterest !== undefined ? { key: 'oi', label: t('derivatives.oi'), value: fmtCompact(derivatives.openInterest, numLocale), hint: t('derivatives.hint.oi') } : null,
    derivatives.openInterestValue !== undefined ? { key: 'oiValue', label: t('derivatives.oiValue'), value: `${fmtCompact(derivatives.openInterestValue, numLocale)} USD`, hint: t('derivatives.hint.oiValue') } : null,
    derivatives.fundingRate !== undefined ? {
      key: 'funding', label: t('derivatives.funding'), value: fmtFundingRate(derivatives.fundingRate),
      ...(fundingSub !== undefined ? { sub: fundingSub } : {}),
      color: directionColor(derivatives.fundingRate, colorMode), hint: t('derivatives.hint.funding'),
    } : null,
    ratioCell('longShort', t('derivatives.longShort'), derivatives.longShortRatio, t('derivatives.hint.longShort'), t, colorMode),
    ratioCell('topLongShort', t('derivatives.topLongShort'), derivatives.topTraderLongShortRatio, t('derivatives.hint.topLongShort'), t, colorMode),
    ratioCell('taker', t('derivatives.taker'), derivatives.takerBuySellRatio, t('derivatives.hint.taker'), t, colorMode),
  ] as Array<Cell | null>).filter((c): c is Cell => c !== null)

  return (
    <div className={css.root} data-dshtrading-derivatives="">
      <span className={css.title} title={t('derivatives.perpSource')}>{t('derivatives.title')}</span>
      {visible.map(entry => (
        <button key={entry.key} type="button" className={css.cell} title={entry.hint} data-clickable={onOpenStage !== undefined ? 'true' : undefined} onClick={onOpenStage}>
          <span className={css.cellLabel}>{entry.label}</span>
          <span className={css.cellValue} style={entry.color !== undefined ? { color: entry.color } : undefined}>{entry.value}</span>
          {entry.sub !== undefined && <span className={css.cellSub}>{entry.sub}</span>}
        </button>
      ))}
      <span className={css.footer} title={t('derivatives.perpSource')}>
        {derivatives.symbol} · {derivatives.source} · {new Date(derivatives.timestamp).toLocaleTimeString()}
      </span>
    </div>
  )
}
