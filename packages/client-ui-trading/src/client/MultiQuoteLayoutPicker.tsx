/**
 * Multi-quote 6x6 matrix layout picker: hover/focus previews a rows x cols block,
 * click commits layout; outside click or Escape dismisses without applying preview.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from 'react'
import type { MarketLocaleKey } from './contract.ts'
import { IconChevronDown, IconGridPreset } from './icons.tsx'
import { MULTI_QUOTE_LAYOUTS, multiQuoteLayoutOf, type MultiQuoteDimension, type MultiQuoteLayout } from './multi-quote-store.ts'
import { useEscapeKey, useOutsideDismiss } from './ui-kit.tsx'
import css from './multi-quote-stage.module.css'

type Translate = (key: MarketLocaleKey, params?: Record<string, unknown>) => string

const MATRIX_DIMS: readonly MultiQuoteDimension[] = [1, 2, 3, 4, 5, 6]

export interface MultiQuoteLayoutPickerProps {
  t: Translate
  layout: MultiQuoteLayout
  onSelect: (layout: MultiQuoteLayout) => void
}

export function MultiQuoteLayoutPicker({ t, layout, onSelect }: MultiQuoteLayoutPickerProps): ReactElement {
  const current = MULTI_QUOTE_LAYOUTS[layout]
  const [open, setOpen] = useState(false)
  const [hoverDims, setHoverDims] = useState<{ cols: MultiQuoteDimension; rows: MultiQuoteDimension } | null>(null)
  const anchorRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const refs = useMemo(() => [anchorRef], [])
  const close = useCallback(() => { setOpen(false); setHoverDims(null) }, [])
  const closeAndFocusTrigger = useCallback(() => {
    setOpen(false)
    setHoverDims(null)
    triggerRef.current?.focus()
  }, [])
  useOutsideDismiss(open, refs, close)
  const handleEscape = useCallback((event: globalThis.KeyboardEvent) => {
    event.preventDefault()
    event.stopImmediatePropagation()
    closeAndFocusTrigger()
  }, [closeAndFocusTrigger])
  useEscapeKey(open, handleEscape, true)

  useEffect(() => {
    if (!open) return
    anchorRef.current?.querySelector<HTMLButtonElement>(`[data-matrix-cols="${current.cols}"][data-matrix-rows="${current.rows}"]`)?.focus()
  }, [open])

  const shown = hoverDims ?? { cols: current.cols, rows: current.rows }

  const handleMatrixKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const delta: Record<string, readonly [number, number]> = {
      ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1],
    }
    const move = delta[event.key]
    if (move === undefined) return
    const target = (event.target as HTMLElement | null)?.closest('[data-matrix-cols]') as HTMLElement | null
    if (target === null) return
    const c = Number(target.dataset.matrixCols) + move[0]
    const r = Number(target.dataset.matrixRows) + move[1]
    if (c < 1 || c > 6 || r < 1 || r > 6) return
    event.preventDefault()
    anchorRef.current?.querySelector<HTMLButtonElement>(`[data-matrix-cols="${c}"][data-matrix-rows="${r}"]`)?.focus()
  }

  return (
    <div className={css.menuAnchor} ref={anchorRef}>
      <button
        ref={triggerRef}
        type="button"
        className={css.toolbarBtn}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t('multiQuote.layout.triggerAria', { cols: current.cols, rows: current.rows })}
        title={t('multiQuote.layout.aria')}
        data-layout-picker-trigger=""
        onClick={() => {
          setHoverDims(null)
          setOpen(o => !o)
        }}
      >
        <IconGridPreset cols={current.cols} rows={current.rows} size={14} />
        <span>{t('multiQuote.layout.current', { cols: current.cols, rows: current.rows })}</span>
        <IconChevronDown size={11} />
      </button>
      {open && (
        <div className={css.layoutPopover} role="dialog" aria-label={t('multiQuote.layout.aria')} data-layout-popover="">
          <div
            className={css.layoutMatrix}
            onMouseLeave={() => setHoverDims(null)}
            onBlur={e => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHoverDims(null)
            }}
            onKeyDown={handleMatrixKeyDown}
          >
            {MATRIX_DIMS.flatMap(r => MATRIX_DIMS.map(c => {
              const active = c <= shown.cols && r <= shown.rows
              const isCurrent = c === current.cols && r === current.rows
              return (
                <button
                  key={`${c}-${r}`}
                  type="button"
                  className={css.matrixCell}
                  data-active={active ? 'true' : undefined}
                  data-current={isCurrent ? 'true' : undefined}
                  data-layout-btn={`${c}x${r}`}
                  data-matrix-cols={c}
                  data-matrix-rows={r}
                  aria-label={t('multiQuote.layout.cellAria', { rows: r, cols: c })}
                  aria-pressed={isCurrent}
                  tabIndex={c === shown.cols && r === shown.rows ? 0 : -1}
                  onMouseEnter={() => setHoverDims({ cols: c, rows: r })}
                  onFocus={() => setHoverDims({ cols: c, rows: r })}
                  onClick={() => {
                    const spec = multiQuoteLayoutOf(c, r)
                    if (spec === null) return
                    onSelect(spec.id)
                    closeAndFocusTrigger()
                  }}
                />
              )
            }))}
          </div>
          <div className={css.layoutReadout} data-layout-readout="">
            {t('multiQuote.layout.display', { rows: shown.rows, cols: shown.cols })}
          </div>
        </div>
      )}
    </div>
  )
}
