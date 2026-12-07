/**
 * Multi-quote cell symbol picker popover: watchlist quick pick + local/online autocomplete + keyboard navigation.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { fetchSymbols } from './api.ts'
import type { MarketLocaleKey } from './contract.ts'
import { entryMeta, formBadgeKey, resolveAssetClass } from './instrument-meta.ts'
import { inferInputMarket, MARKET_TAB_KEY, normalizeSymbolInput } from './market-vocab.ts'
import type { Watchlists } from './store.ts'
import { searchAllMarkets, updateDynamicCatalog } from './symbol-catalog.ts'
import type { Instrument, MarketId } from './types.ts'
import { flattenWatchlists } from './chart-shared.ts'
import { cx, useOutsideDismiss } from './ui-kit.tsx'
import css from './multi-quote-stage.module.css'

export type Translate = (key: MarketLocaleKey, params?: Record<string, unknown>) => string

export interface MultiQuoteSymbolPickerProps {
  t: Translate
  watchlists: Watchlists
  markets: readonly MarketId[]
  current: Instrument | null
  anchorAlign?: 'left' | 'right' | undefined
  onSelect: (instrument: Instrument) => void
  onClose: () => void
}

export function MultiQuoteSymbolPicker({
  t, watchlists, markets, current, anchorAlign = 'left', onSelect, onClose,
}: MultiQuoteSymbolPickerProps) {
  const [draft, setDraft] = useState('')
  const [catalogVersion, setCatalogVersion] = useState(0)
  const [activeIdx, setActiveIdx] = useState(0)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const rootRefs = useMemo(() => [rootRef], [])
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => { inputRef.current?.focus() }, [])
  useOutsideDismiss(true, rootRefs, onClose)

  useEffect(() => {
    const raw = draft.trim()
    if (raw.length < 1) return
    let cancelled = false
    const timer = setTimeout(() => {
      for (const market of markets) {
        fetchSymbols(market, raw).then(items => {
          if (cancelled || items.length === 0) return
          const valid = items.filter(it => it.symbol && it.name && !/\(A股\)|\(港股\)/.test(it.name)) // i18n-allow: 数据源占位名匹配谓词，非 UI 文案
          if (valid.length > 0) { updateDynamicCatalog(market, valid); setCatalogVersion(v => v + 1) }
        }).catch(() => {})
      }
    }, 200)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [draft, markets])

  const watchlistItems = useMemo(() => flattenWatchlists(watchlists, markets), [markets, watchlists])
  const trimmed = draft.trim()
  const suggestions = useMemo<Instrument[]>(() => {
    void catalogVersion
    if (trimmed === '') return watchlistItems
    const marketSet = new Set(markets)
    const matched = searchAllMarkets(trimmed)
      .filter(s => marketSet.has(s.market))
      .map(s => {
        const meta = entryMeta(s.market, s)
        return {
          market: s.market, symbol: s.symbol,
          ...(s.name ? { name: s.name } : {}),
          ...(meta.form !== undefined ? { form: meta.form } : {}),
          ...(meta.assetClass !== undefined ? { assetClass: meta.assetClass } : {}),
        }
      })
    const q = trimmed.toUpperCase()
    const seen = new Set(matched.map(it => `${it.market}:${it.symbol}`))
    for (const w of watchlistItems) {
      const key = `${w.market}:${w.symbol}`
      if (!seen.has(key) && (w.symbol.toUpperCase().includes(q) || w.name?.toUpperCase().includes(q))) {
        seen.add(key)
        matched.unshift(w)
      }
    }
    return matched.slice(0, 24)
  }, [trimmed, watchlistItems, markets, catalogVersion])

  useEffect(() => { setActiveIdx(0) }, [trimmed, suggestions.length])

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape') { event.stopPropagation(); onClose(); return }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const delta = event.key === 'ArrowDown' ? 1 : -1
      setActiveIdx(i => (suggestions.length > 0 ? (i + delta + suggestions.length) % suggestions.length : 0))
      return
    }
    if (event.key !== 'Enter') return
    event.preventDefault()
    const picked = suggestions[activeIdx]
    if (picked !== undefined) { onSelect(picked); return }
    if (trimmed === '' || /[\u4e00-\u9fa5]/.test(trimmed)) return
    const target = inferInputMarket(trimmed)
    const symbol = normalizeSymbolInput(target, trimmed)
    const meta = entryMeta(target, { symbol })
    onSelect({ market: target, symbol, ...(meta.form !== undefined ? { form: meta.form } : {}), ...(meta.assetClass !== undefined ? { assetClass: meta.assetClass } : {}) })
  }

  return (
    <div
      ref={rootRef}
      className={cx(css.pickerPopover, anchorAlign === 'right' && css.pickerPopoverRight)}
      role="dialog"
      aria-label={t('multiQuote.cell.switchSymbol')}
      data-dshtrading-mq-picker=""
      onMouseDown={e => e.stopPropagation()}
    >
      <div className={css.pickerInputWrap}>
        <input
          ref={inputRef} type="text" className={css.pickerInput} value={draft}
          placeholder={t('multiQuote.picker.placeholder')} aria-label={t('multiQuote.picker.placeholder')}
          onChange={e => setDraft(e.target.value)} onKeyDown={handleKeyDown}
        />
      </div>
      <div className={css.pickerSectionTitle}>{t(trimmed === '' ? 'multiQuote.picker.watchlist' : 'multiQuote.picker.results')}</div>
      <div className={css.pickerList} role="listbox">
        {suggestions.length === 0 ? (
          <div className={css.pickerEmpty}>{t('multiQuote.picker.empty')}</div>
        ) : suggestions.map((item, idx) => {
          const isCurrent = current !== null && current.market === item.market && current.symbol === item.symbol
          const badgeKey = formBadgeKey(item, resolveAssetClass(item.market, item))
          return (
            <button
              key={`${item.market}:${item.symbol}`} type="button" role="option" aria-selected={isCurrent}
              className={css.pickerRowBtn} data-highlighted={idx === activeIdx ? 'true' : undefined}
              onMouseEnter={() => setActiveIdx(idx)} onClick={() => onSelect(item)}
            >
              <span className={css.pickerRowLeft}>
                <span className={css.pickerRowSymbol}>{item.symbol}</span>
                {item.name !== undefined && item.name !== item.symbol && <span className={css.pickerRowName}>{item.name}</span>}
              </span>
              <span className={css.pickerRowMeta}>
                {badgeKey !== null && <span className={css.pickerTag}>{t(badgeKey)}</span>}
                <span className={css.pickerTag}>{t(MARKET_TAB_KEY[item.market])}</span>
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}
