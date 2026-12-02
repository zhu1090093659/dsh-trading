/**
 * 多股同列单格换股搜索弹层：
 * 锚定于格头下方，支持自选快速选择 + 本地字典/在线接口模糊联想 + 键盘上下/Enter/Esc 导航。
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { fetchSymbols } from './api.ts'
import type { MarketLocaleKey } from './contract.ts'
import { entryMeta, formBadgeKey, resolveAssetClass } from './instrument-meta.ts'
import { inferInputMarket, MARKET_TAB_KEY, normalizeSymbolInput } from './market-vocab.ts'
import { rowsFor, type Watchlists } from './store.ts'
import { searchAllMarkets, updateDynamicCatalog } from './symbol-catalog.ts'
import type { Instrument, MarketId } from './types.ts'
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
  t,
  watchlists,
  markets,
  current,
  anchorAlign = 'left',
  onSelect,
  onClose,
}: MultiQuoteSymbolPickerProps) {
  const [draft, setDraft] = useState('')
  const [catalogVersion, setCatalogVersion] = useState(0)
  const [activeIdx, setActiveIdx] = useState(0)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  // 外点关闭
  useEffect(() => {
    const onPointerDown = (event: MouseEvent): void => {
      if (rootRef.current !== null && !rootRef.current.contains(event.target as Node)) {
        onClose()
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => { document.removeEventListener('mousedown', onPointerDown) }
  }, [onClose])

  // 防抖在线联想注入动态字典（与 WatchlistManager 同源）
  useEffect(() => {
    const raw = draft.trim()
    if (raw.length < 1) return
    let cancelled = false
    const timer = setTimeout(() => {
      for (const market of markets) {
        fetchSymbols(market, raw)
          .then((items) => {
            if (cancelled || items.length === 0) return
            const valid = items.filter(it => it.symbol && it.name && !/\(A股\)|\(港股\)/.test(it.name)) // i18n-allow: 数据源占位名匹配谓词，非 UI 文案
            if (valid.length > 0) {
              updateDynamicCatalog(market, valid)
              setCatalogVersion(v => v + 1)
            }
          })
          .catch(() => { /* 在线检索失败静默，保留本地字典结果 */ })
      }
    }, 200)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [draft, markets])

  const watchlistItems = useMemo(() => {
    const out: Instrument[] = []
    const seen = new Set<string>()
    for (const market of markets) {
      for (const row of rowsFor(watchlists, market)) {
        const key = `${row.market}:${row.symbol}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push(row)
      }
    }
    return out
  }, [markets, watchlists])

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
          market: s.market,
          symbol: s.symbol,
          ...(s.name ? { name: s.name } : {}),
          ...(meta.form !== undefined ? { form: meta.form } : {}),
          ...(meta.assetClass !== undefined ? { assetClass: meta.assetClass } : {}),
        }
      })
    // 兼顾用户自选内但未进全局词典的自定义条目
    const q = trimmed.toUpperCase()
    const seen = new Set(matched.map(it => `${it.market}:${it.symbol}`))
    for (const w of watchlistItems) {
      const key = `${w.market}:${w.symbol}`
      if (seen.has(key)) continue
      if (w.symbol.toUpperCase().includes(q) || (w.name !== undefined && w.name.toUpperCase().includes(q))) {
        seen.add(key)
        matched.unshift(w)
      }
    }
    return matched.slice(0, 24)
  }, [trimmed, watchlistItems, markets, catalogVersion])

  useEffect(() => {
    setActiveIdx(0)
  }, [trimmed, suggestions.length])

  const commitManualOrHighlighted = (): void => {
    const picked = suggestions[activeIdx]
    if (picked !== undefined) {
      onSelect(picked)
      return
    }
    if (trimmed === '' || /[\u4e00-\u9fa5]/.test(trimmed)) return
    const target = inferInputMarket(trimmed)
    const symbol = normalizeSymbolInput(target, trimmed)
    const meta = entryMeta(target, { symbol })
    onSelect({
      market: target,
      symbol,
      ...(meta.form !== undefined ? { form: meta.form } : {}),
      ...(meta.assetClass !== undefined ? { assetClass: meta.assetClass } : {}),
    })
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      onClose()
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIdx(i => (suggestions.length > 0 ? (i + 1) % suggestions.length : 0))
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIdx(i => (suggestions.length > 0 ? (i - 1 + suggestions.length) % suggestions.length : 0))
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      commitManualOrHighlighted()
    }
  }

  return (
    <div
      ref={rootRef}
      className={`${css.pickerPopover} ${anchorAlign === 'right' ? css.pickerPopoverRight : ''}`}
      role="dialog"
      aria-label={t('multiQuote.cell.switchSymbol')}
      data-dshtrading-mq-picker=""
      onMouseDown={event => { event.stopPropagation() }}
    >
      <div className={css.pickerInputWrap}>
        <input
          ref={inputRef}
          type="text"
          className={css.pickerInput}
          value={draft}
          placeholder={t('multiQuote.picker.placeholder')}
          aria-label={t('multiQuote.picker.placeholder')}
          onChange={event => { setDraft(event.target.value) }}
          onKeyDown={handleKeyDown}
        />
      </div>
      <div className={css.pickerSectionTitle}>
        {trimmed === '' ? t('multiQuote.picker.watchlist') : t('multiQuote.picker.results')}
      </div>
      <div className={css.pickerList} role="listbox">
        {suggestions.length === 0 ? (
          <div className={css.pickerEmpty}>{t('multiQuote.picker.empty')}</div>
        ) : (
          suggestions.map((item, idx) => {
            const isCurrent = current !== null && current.market === item.market && current.symbol === item.symbol
            const badgeKey = formBadgeKey(item, resolveAssetClass(item.market, item))
            return (
              <button
                key={`${item.market}:${item.symbol}`}
                type="button"
                role="option"
                aria-selected={isCurrent}
                className={css.pickerRowBtn}
                data-highlighted={idx === activeIdx ? 'true' : undefined}
                onMouseEnter={() => { setActiveIdx(idx) }}
                onClick={() => { onSelect(item) }}
              >
                <span className={css.pickerRowLeft}>
                  <span className={css.pickerRowSymbol}>{item.symbol}</span>
                  {item.name !== undefined && item.name !== item.symbol && (
                    <span className={css.pickerRowName}>{item.name}</span>
                  )}
                </span>
                <span className={css.pickerRowMeta}>
                  {badgeKey !== null && (
                    <span className={css.pickerTag}>{t(badgeKey)}</span>
                  )}
                  <span className={css.pickerTag}>{t(MARKET_TAB_KEY[item.market])}</span>
                </span>
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}
