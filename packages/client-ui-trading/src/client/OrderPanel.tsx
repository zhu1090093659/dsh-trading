/**
 * Side quick-order panel (live + paper modes, ratio-fill math, and approval receipt feedback).
 */
import { useEffect, useMemo, useState } from 'react'
import type { ColorMode } from './color-mode.ts'
import type { MarketLocaleKey } from './contract.ts'
import type { GuiOrderInput, GuiOrderResult } from './api.ts'
import { guiOrderFailureText } from './gui-approval.ts'
import type { MarketId } from './types.ts'
import css from './order-panel.module.css'

export type OrderPanelTranslate = (key: MarketLocaleKey) => string

export interface OrderPanelProps {
  t: OrderPanelTranslate
  symbol: string
  market?: MarketId | undefined
  suggestedPrice?: number | undefined
  colorMode: ColorMode
  tradeMode?: 'live' | 'paper' | undefined
  paperCash?: number | undefined
  availableCash?: number | undefined
  currentPositionSize?: number | undefined
  onResetPaper?: (() => void) | undefined
  onToggleTradeMode?: ((mode: 'live' | 'paper') => void) | undefined
  onSubmit: (input: GuiOrderInput) => Promise<GuiOrderResult>
  onClose?: (() => void) | undefined
}

function resolveAssetUnit(symbol: string, t: (k: MarketLocaleKey) => string, market?: MarketId): string {
  if (market === 'crypto' || /USDT|USDC|BUSD|BTC|ETH/i.test(symbol)) {
    const clean = symbol.toUpperCase().replace(/[-_].*$/, '')
    for (const q of ['USDT', 'USDC', 'BUSD', 'USD']) {
      if (clean.endsWith(q) && clean.length > q.length) return clean.slice(0, -q.length)
    }
    return t('trade.unit.coin')
  }
  return t('trade.unit.shares')
}

export interface RatioCalcParams {
  side: 'buy' | 'sell'
  ratio: number
  availableCash: number
  currentPositionSize: number
  referencePrice: number
  isSharesUnit: boolean
  market?: MarketId | undefined
  symbol: string
}

export function calculateOrderRatioQuantity({ side, ratio, availableCash, currentPositionSize, referencePrice, isSharesUnit, market, symbol }: RatioCalcParams): string {
  if (ratio <= 0) return '0'
  const lotSize = (market === 'cn' || market === 'hk' || /\.(SH|SZ|BJ|HK)$/i.test(symbol)) ? 100 : 1
  if (side === 'buy') {
    if (availableCash <= 0 || referencePrice <= 0) return '0'
    const rawQty = (availableCash * ratio) / referencePrice
    if (isSharesUnit) return String(Math.max(0, Math.floor(rawQty / lotSize) * lotSize))
    const factor = 10 ** (referencePrice >= 1000 ? 4 : referencePrice >= 1 ? 3 : 2)
    return String(Math.max(0, Math.floor(rawQty * factor) / factor))
  }
  if (currentPositionSize <= 0) return '0'
  if (ratio >= 1) return String(currentPositionSize)
  if (isSharesUnit) return String(Math.max(0, Math.floor((currentPositionSize * ratio) / lotSize) * lotSize))
  const factor = 10 ** (referencePrice >= 1000 ? 4 : 2)
  return String(Math.max(0, Math.floor(currentPositionSize * ratio * factor) / factor))
}

const RATIOS = [0.25, 0.5, 0.75, 1] as const

export function OrderPanel({
  t, symbol, market, suggestedPrice, colorMode, tradeMode = 'live', paperCash, availableCash,
  currentPositionSize = 0, onResetPaper, onToggleTradeMode, onSubmit, onClose,
}: OrderPanelProps): React.JSX.Element {
  const [side, setSide] = useState<'buy' | 'sell'>('buy')
  const [type, setType] = useState<'market' | 'limit'>('market')
  const [quantity, setQuantity] = useState('')
  const [price, setPrice] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [feedback, setFeedback] = useState<{ text: string; state: 'success' | 'error' } | null>(null)

  const unit = useMemo(() => resolveAssetUnit(symbol, t, market), [symbol, t, market])
  useEffect(() => { if (suggestedPrice !== undefined && suggestedPrice > 0 && price === '') setPrice(String(suggestedPrice)) }, [suggestedPrice])

  const upColor = colorMode === 'red-up' ? 'var(--dsw-futu-up)' : 'var(--dsw-futu-down)'
  const downColor = colorMode === 'red-up' ? 'var(--dsw-futu-down)' : 'var(--dsw-futu-up)'
  const activeColor = side === 'buy' ? upColor : downColor
  const effectiveCash = availableCash ?? (tradeMode === 'paper' ? (paperCash ?? 100000) : 0)

  const estimatedAmount = useMemo(() => {
    const qty = Number(quantity)
    const p = type === 'limit' ? Number(price) : (suggestedPrice ?? 0)
    return Number.isFinite(qty) && qty > 0 && Number.isFinite(p) && p > 0 ? (qty * p).toFixed(2) : null
  }, [quantity, price, type, suggestedPrice])

  const submit = (): void => {
    const qty = Number(quantity)
    if (!Number.isFinite(qty) || qty <= 0 || submitting) return
    const limitPrice = type === 'limit' ? Number(price) : undefined
    if (type === 'limit' && (!Number.isFinite(limitPrice) || (limitPrice ?? 0) <= 0)) return
    setSubmitting(true); setFeedback(null)
    void onSubmit({ symbol, side, type, quantity: qty, ...(limitPrice !== undefined ? { price: limitPrice } : {}) })
      .then(res => {
        if (res.order) { setFeedback({ text: `${t('trade.orderSuccess')} ID: ${res.order.id}`, state: 'success' }); setQuantity('') }
        else setFeedback({ text: guiOrderFailureText(t('trade.submitFailed'), res), state: 'error' })
      })
      .catch(err => setFeedback({ text: `${t('trade.submitFailed')}: ${err instanceof Error ? err.message : String(err)}`, state: 'error' }))
      .finally(() => setSubmitting(false))
  }

  const applyRatio = (ratio: number) => {
    const refPrice = type === 'limit' && Number(price) > 0 ? Number(price) : (suggestedPrice ?? 0)
    setQuantity(calculateOrderRatioQuantity({ side, ratio, availableCash: effectiveCash, currentPositionSize, referencePrice: refPrice, isSharesUnit: unit === t('trade.unit.shares'), market, symbol }))
  }

  return (
    <div className={css.root} data-dshtrading-order-panel="">
      <div className={css.titleRow}>
        <span className={css.panelTitle}>{t('trade.sideOrder')}</span>
        <div className={css.headerRight}>
          {tradeMode === 'paper' && onResetPaper !== undefined && (
            <button type="button" className={css.resetBtn} title={t('trade.paper.reset')} onClick={() => { if (typeof window !== 'undefined' && window.confirm(t('trade.paper.resetConfirm'))) onResetPaper() }}>{t('trade.paper.reset')}</button>
          )}
          {onClose !== undefined && <button type="button" className={css.closeBtn} onClick={onClose} title={t('trade.close')}>×</button>}
        </div>
      </div>

      <div className={css.modeToggle} role="tablist" aria-label="trading mode">
        {(['live', 'paper'] as const).map(m => (
          <button key={m} type="button" role="tab" aria-selected={tradeMode === m} className={css.modeBtn} data-paper={m === 'paper' ? 'true' : undefined} data-active={tradeMode === m ? 'true' : undefined} onClick={() => onToggleTradeMode?.(m)}>
            {t(m === 'live' ? 'trade.mode.live' : 'trade.mode.paper')}
          </button>
        ))}
      </div>

      <div className={css.availableRow}>
        <span>{t(side === 'buy' ? (tradeMode === 'paper' ? 'trade.paper.available' : 'trade.drawer.available') : 'trade.positions')}</span>
        <span className={side === 'buy' ? css.availableValue : css.positionValue}>
          {side === 'buy' ? effectiveCash.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : `${currentPositionSize.toLocaleString('en-US')} ${unit}`}
        </span>
      </div>

      <div className={css.sideToggle} role="tablist" aria-label="order side">
        {(['buy', 'sell'] as const).map(s => (
          <button key={s} type="button" role="tab" aria-selected={side === s} className={css.toggleBtn} data-active={side === s ? 'true' : undefined} style={side === s ? { background: s === 'buy' ? upColor : downColor } : undefined} onClick={() => { setSide(s); setFeedback(null) }}>
            {t(s === 'buy' ? 'trade.buy' : 'trade.sell')}
          </button>
        ))}
      </div>

      <div className={css.typeToggle} role="tablist" aria-label="order type">
        {(['market', 'limit'] as const).map(tp => (
          <button key={tp} type="button" role="tab" aria-selected={type === tp} className={css.typeBtn} data-active={type === tp ? 'true' : undefined} onClick={() => setType(tp)}>
            {t(tp === 'market' ? 'trade.market' : 'trade.limit')}
          </button>
        ))}
      </div>

      {type === 'limit' ? (
        <div className={css.field}>
          <div className={css.labelRow}>
            <label htmlFor="order-panel-price">{t('trade.price')}</label>
            {suggestedPrice !== undefined && suggestedPrice > 0 && (
              <span style={{ cursor: 'pointer', color: 'var(--dsw-futu-accent)', fontSize: '10.5px' }} onClick={() => setPrice(String(suggestedPrice))}>{t('trade.fillCurrentPrice')}</span>
            )}
          </div>
          <div className={css.inputWrapper}>
            <input id="order-panel-price" inputMode="decimal" placeholder="0.00" value={price} onChange={e => setPrice(e.target.value)} />
          </div>
        </div>
      ) : (
        <div className={css.marketHint}>{t('trade.marketExecuteHint')}</div>
      )}

      <div className={css.field}>
        <div className={css.labelRow}><label htmlFor="order-panel-quantity">{t('trade.quantity')}</label></div>
        <div className={css.inputWrapper}>
          <input id="order-panel-quantity" inputMode="decimal" placeholder="0" value={quantity} onChange={e => setQuantity(e.target.value)} />
          <span className={css.unit}>{unit}</span>
        </div>
      </div>

      <div className={css.ratioRow} role="group" aria-label="Quick quantity ratios">
        {RATIOS.map(r => <button key={r} type="button" className={css.ratioBtn} onClick={() => applyRatio(r)}>{`${r * 100}%`}</button>)}
      </div>

      {estimatedAmount !== null && (
        <div className={css.estRow}><span>{t('trade.estimatedAmount')}</span><span className={css.estValue}>≈ {estimatedAmount}</span></div>
      )}

      <button
        type="button" className={css.submitBtn} data-paper={tradeMode === 'paper' ? 'true' : undefined}
        disabled={submitting || quantity === '' || (type === 'limit' && price === '')}
        style={{ background: activeColor }} onClick={submit}
      >
        {submitting ? t('trade.submitting') : `${t(tradeMode === 'paper' ? (side === 'buy' ? 'trade.paper.buyAction' : 'trade.paper.sellAction') : (side === 'buy' ? 'trade.buy' : 'trade.sell'))} ${symbol}`}
      </button>

      {feedback && <div className={css.receipt} data-state={feedback.state}>{feedback.text}</div>}
    </div>
  )
}
