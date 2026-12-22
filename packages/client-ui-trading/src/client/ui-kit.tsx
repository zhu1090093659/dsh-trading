/**
 * Shared React UI bindings for @dshtrading/client-ui-trading backed by
 * @dshtrading/dsh-i18n/src/ui/{primitives.module.css, ui-primitives.ts, formatters.ts}.
 */
import { useEffect, type KeyboardEvent, type ReactElement, type ReactNode, type RefObject } from 'react'
import prim from '../../../dsh-i18n/src/ui/primitives.module.css'
import { cx } from '../../../dsh-i18n/src/ui/formatters.ts'
import {
  buildMetricMatrixRows,
  createRequestGuard,
  createUiClassResolver,
  filterTableRows,
  modalProps,
  resolveTabKeyIndex,
  shouldCloseModalOnKey,
  sortTableRows,
  tabButtonProps,
  tabPanelProps,
  tabsProps,
  toggleSortState,
  type MetricColumnSpec,
} from '../../../dsh-i18n/src/ui/ui-primitives.ts'
import { IconClose } from './icons.tsx'

export {
  prim,
  cx,
  buildMetricMatrixRows,
  createRequestGuard,
  filterTableRows,
  modalProps,
  resolveTabKeyIndex,
  shouldCloseModalOnKey,
  sortTableRows,
  tabButtonProps,
  tabPanelProps,
  tabsProps,
  toggleSortState,
  type MetricColumnSpec,
}

export const ui = createUiClassResolver(prim)

export interface DataColumn<Row> {
  readonly key: string
  readonly header: ReactNode
  readonly width?: number | string | undefined
  readonly align?: 'left' | 'right' | undefined
  readonly format?: ((row: Row, index: number) => string) | undefined
  readonly render?: ((row: Row, index: number) => ReactNode) | undefined
  readonly cellClassName?: string | undefined
}

export function MetricTable<Row>({
  rows,
  columns,
  keyOf,
  empty,
  wrapClassName,
  tableClassName,
  rowClassName,
}: {
  rows: readonly Row[]
  columns: readonly DataColumn<Row>[]
  keyOf: (row: Row, index: number) => string
  empty?: ReactNode | undefined
  wrapClassName?: string | undefined
  tableClassName?: string | undefined
  rowClassName?: string | undefined
}): ReactElement {
  if (rows.length === 0) return <>{empty ?? null}</>
  const allPlain = columns.every(c => c.render === undefined && c.format !== undefined)
  if (allPlain) {
    const specs: MetricColumnSpec<Row>[] = columns.map(c => ({
      key: c.key,
      label: typeof c.header === 'string' ? c.header : c.key,
      align: c.align,
      format: (row) => c.format!(row, 0),
    }))
    const rendered = buildMetricMatrixRows(rows, specs, keyOf)
    return (
      <div className={cx(prim.tableWrap, wrapClassName)}>
        <table className={cx(prim.table, tableClassName)}>
          <thead>
            <tr>
              {columns.map(col => (
                <th key={col.key} style={col.width !== undefined ? { width: col.width } : undefined}>{col.header}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rendered.map(r => (
              <tr key={r.key} className={rowClassName}>
                {r.cells.map((cell, ci) => (
                  <td key={columns[ci]!.key} className={cx(columns[ci]!.align === 'right' && prim.cellNum, columns[ci]!.cellClassName)}>
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  }
  return (
    <div className={cx(prim.tableWrap, wrapClassName)}>
      <table className={cx(prim.table, tableClassName)}>
        <thead>
          <tr>
            {columns.map(col => (
              <th key={col.key} style={col.width !== undefined ? { width: col.width } : undefined}>{col.header}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, idx) => (
            <tr key={keyOf(row, idx)} className={rowClassName}>
              {columns.map(col => (
                <td key={col.key} className={cx(col.align === 'right' && prim.cellNum, col.cellClassName)}>
                  {col.render ? col.render(row, idx) : col.format?.(row, idx) ?? '--'}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function ModalShell({
  titleId,
  title,
  closeLabel,
  onClose,
  children,
  footer,
  overlayClassName,
  dialogClassName,
  headerClassName,
  bodyClassName,
  footerClassName,
  dataAttr,
}: {
  titleId: string
  title: ReactNode
  closeLabel: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode | undefined
  overlayClassName?: string | undefined
  dialogClassName?: string | undefined
  headerClassName?: string | undefined
  bodyClassName?: string | undefined
  footerClassName?: string | undefined
  dataAttr?: Record<string, string> | undefined
}): ReactElement {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (shouldCloseModalOnKey(e)) onClose()
  }
  return (
    <div
      className={cx(prim.modalOverlay, overlayClassName)}
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
      onKeyDown={onKeyDown}
      {...dataAttr}
    >
      <div className={cx(prim.modalDialog, dialogClassName)} {...modalProps(titleId)}>
        <div className={cx(prim.modalHeader, headerClassName)}>
          <span id={titleId}>{title}</span>
          <button type="button" className={prim.iconBtn} aria-label={closeLabel} title={closeLabel} onClick={onClose}>
            <IconClose size={14} />
          </button>
        </div>
        <div className={cx(prim.modalBody, bodyClassName)}>{children}</div>
        {footer !== undefined && <div className={cx(prim.modalFooter, footerClassName)}>{footer}</div>}
      </div>
    </div>
  )
}

export function useOutsideDismiss(active: boolean, refs: ReadonlyArray<RefObject<HTMLElement | null>>, onClose: () => void): void {
  useEffect(() => {
    if (!active) return
    const onDown = (event: MouseEvent): void => {
      const target = event.target as Node
      if (refs.every(ref => ref.current !== null && !ref.current.contains(target))) onClose()
    }
    document.addEventListener('mousedown', onDown)
    return () => { document.removeEventListener('mousedown', onDown) }
  }, [active, refs, onClose])
}

export function useEscapeKey(active: boolean, onEscape: (event: globalThis.KeyboardEvent) => void, capture = false): void {
  useEffect(() => {
    if (!active) return
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') onEscape(event)
    }
    window.addEventListener('keydown', onKey, capture)
    return () => { window.removeEventListener('keydown', onKey, capture) }
  }, [active, onEscape, capture])
}

export function readBoolFlag(key: string): boolean {
  try { return localStorage.getItem(key) === '1' } catch { return false }
}

export function writeBoolFlag(key: string, open: boolean): void {
  try { localStorage.setItem(key, open ? '1' : '0') } catch { /* ignore */ }
}
