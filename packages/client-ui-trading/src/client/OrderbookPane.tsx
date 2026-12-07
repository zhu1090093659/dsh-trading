/**
 * Collapsible right-rail orderbook & recent trades pane.
 */
import { directionColor, fmtPrice, scaleLocaleOf } from './format.ts'
import type { ColorMode } from './color-mode.ts'
import type { Orderbook, TradeTick } from './types.ts'
import type { MarketLocaleKey } from './contract.ts'
import { cx } from './ui-kit.tsx'
import css from './orderbook-pane.module.css'

export type OrderbookTranslate = (key: MarketLocaleKey, params?: Record<string, unknown>) => string

export interface OrderbookPaneProps {
  t: OrderbookTranslate
  orderbook: Orderbook | null
  trades: TradeTick[] | null
  orderbookLoading: boolean
  colorMode: ColorMode
  onClose: () => void
}

const MAX_LEVELS = 10

function compactAmount(value: number, locale: 'zh' | 'en'): string {
  if (!Number.isFinite(value)) return '—'
  const abs = Math.abs(value)
  if (locale === 'zh') {
    if (abs >= 1e8) return `${(value / 1e8).toFixed(2)}亿` // i18n-allow: zh 数值单位常量（locale 数据）
    if (abs >= 1e4) return `${(value / 1e4).toFixed(2)}万` // i18n-allow: zh 数值单位常量（locale 数据）
  } else {
    if (abs >= 1e9) return `${(value / 1e9).toFixed(2)}B`
    if (abs >= 1e6) return `${(value / 1e6).toFixed(2)}M`
    if (abs >= 1e3) return `${(value / 1e3).toFixed(2)}K`
  }
  return value % 1 === 0 ? String(value) : value.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')
}

function LevelRow({ kind, level, max, numLocale }: { kind: 'bids' | 'asks'; level: { price: number; amount: number }; max: number; numLocale: 'zh' | 'en' }): React.JSX.Element {
  return (
    <div className={cx(css.level, css[kind])}>
      <span className={css.levelBar} style={{ width: `${Math.min(100, (level.amount / (max || 1)) * 100).toFixed(1)}%` }} />
      <span className={css.levelPrice}>{fmtPrice(level.price)}</span>
      <span className={css.levelAmount}>{compactAmount(level.amount, numLocale)}</span>
    </div>
  )
}

export function OrderbookPane({ t, orderbook, trades, orderbookLoading, colorMode, onClose }: OrderbookPaneProps): React.JSX.Element {
  const numLocale = scaleLocaleOf(t)
  const degraded = orderbook === null && !orderbookLoading
  const buyVol = orderbook?.bids.reduce((s, l) => s + l.amount, 0) ?? 0
  const sellVol = orderbook?.asks.reduce((s, l) => s + l.amount, 0) ?? 0
  const total = buyVol + sellVol
  const buyRatio = total > 0 ? buyVol / total : undefined
  const bestBid = orderbook?.bids[0]?.price
  const bestAsk = orderbook?.asks[0]?.price
  const spread = bestBid !== undefined && bestAsk !== undefined ? bestAsk - bestBid : undefined
  const askLevels = (orderbook?.asks ?? []).slice(0, MAX_LEVELS).slice().reverse()
  const bidLevels = (orderbook?.bids ?? []).slice(0, MAX_LEVELS)
  const maxAmt = orderbook === null ? 0 : Math.max(...bidLevels.map(l => l.amount), ...askLevels.map(l => l.amount), 1)
  const tradeRows = (trades ?? []).slice().reverse()

  return (
    <div className={css.root} data-dshtrading-orderbook="">
      <div className={css.head}>
        <span>{t('orderbook.title')}</span>
        <button type="button" className={css.close} aria-label={t('orderbook.close')} onClick={onClose}>×</button>
      </div>
      <div className={css.body}>
        {degraded && <div className={css.degraded}>{t('orderbook.unavailable')}</div>}
        {orderbook !== null && (
          <>
            {buyRatio !== undefined && (
              <div className={css.depthMeter}>
                <div className={css.meterBar}>
                  <span className={css.meterBuy} style={{ width: `${(buyRatio * 100).toFixed(1)}%` }} />
                  <span className={css.meterSell} style={{ width: `${((1 - buyRatio) * 100).toFixed(1)}%` }} />
                </div>
                <span>{t('orderbook.buyForce')} {(buyRatio * 100).toFixed(1)}% · {t('orderbook.sellForce')} {((1 - buyRatio) * 100).toFixed(1)}%</span>
              </div>
            )}
            <div className={css.levels}>
              {askLevels.map((l, i) => <LevelRow key={`a${i}`} kind="asks" level={l} max={maxAmt} numLocale={numLocale} />)}
              {spread !== undefined && <div className={css.spread}>{t('orderbook.spread')} {fmtPrice(spread)}</div>}
              {bidLevels.map((l, i) => <LevelRow key={`b${i}`} kind="bids" level={l} max={maxAmt} numLocale={numLocale} />)}
            </div>
          </>
        )}
        {orderbookLoading && orderbook === null && !degraded && <div className={css.spread}>…</div>}
        {trades !== null && tradeRows.length > 0 && (
          <>
            <div className={css.sectionTitle}>{t('orderbook.trades')}</div>
            <div className={css.trades}>
              {tradeRows.slice(0, 50).map((tr, i) => (
                <div key={`${tr.id}-${i}`} className={css.trade}>
                  <span className={css.time}>{new Date(tr.timestamp).toLocaleTimeString()}</span>
                  <span style={tr.side === 'unknown' ? undefined : { color: directionColor(tr.side === 'buy' ? 1 : -1, colorMode) }}>{fmtPrice(tr.price)}</span>
                  <span className={css.amount}>{compactAmount(tr.amount, numLocale)}</span>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
