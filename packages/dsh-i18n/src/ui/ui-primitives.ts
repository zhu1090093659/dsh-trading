/**
 * Framework-agnostic headless UI primitives, WAI-ARIA prop builders,
 * async-resource state reducer, declarative table/matrix model helpers,
 * and typed CSS module class resolvers.
 *
 * Pure TypeScript (zero React/DOM runtime dependency) so every `client-ui-*`
 * package can adopt one uniform contract without circular workspace dependencies.
 */
import { cx } from './formatters.ts'

/* ------------------------------------------------------------------ */
/* Async request race guard & resource state reducer                   */
/* ------------------------------------------------------------------ */

export interface RequestGuard {
  /** Mint a new monotonic request token (invalidates all earlier tokens). */
  next(): number
  /** Returns true iff `token` is still the latest issued token and guard is active. */
  isCurrent(token: number): boolean
  /** Invalidate all in-flight requests (call from effect cleanup). */
  invalidate(): void
}

export function createRequestGuard(): RequestGuard {
  let seq = 0
  return {
    next(): number {
      seq += 1
      return seq
    },
    isCurrent(token: number): boolean {
      return token === seq
    },
    invalidate(): void {
      seq += 1
    },
  }
}

export type AsyncResourceStatus = 'idle' | 'loading' | 'ready' | 'refreshing' | 'error'

export interface AsyncResourceState<T> {
  readonly status: AsyncResourceStatus
  readonly data: T | undefined
  readonly error: string | undefined
}

export type AsyncResourceAction<T> =
  | { readonly type: 'start'; readonly keepData?: boolean | undefined }
  | { readonly type: 'resolve'; readonly data: T }
  | { readonly type: 'reject'; readonly error: string }
  | { readonly type: 'reset' }

export function initialAsyncResourceState<T>(data?: T): AsyncResourceState<T> {
  return data !== undefined
    ? { status: 'ready', data, error: undefined }
    : { status: 'idle', data: undefined, error: undefined }
}

export function asyncResourceReducer<T>(
  state: AsyncResourceState<T>,
  action: AsyncResourceAction<T>,
): AsyncResourceState<T> {
  switch (action.type) {
    case 'start': {
      const keep = action.keepData !== false && state.data !== undefined
      return {
        status: keep ? 'refreshing' : 'loading',
        data: keep ? state.data : undefined,
        error: undefined,
      }
    }
    case 'resolve':
      return { status: 'ready', data: action.data, error: undefined }
    case 'reject':
      return { status: 'error', data: state.data, error: action.error }
    case 'reset':
      return { status: 'idle', data: undefined, error: undefined }
  }
}

/* ------------------------------------------------------------------ */
/* WAI-ARIA Tabs & Modal prop/keyboard helpers                         */
/* ------------------------------------------------------------------ */

export interface KeyEventLike {
  readonly key: string
  preventDefault(): void
}

export function tabsProps(label: string): { readonly role: 'tablist'; readonly 'aria-label': string } {
  return { role: 'tablist', 'aria-label': label }
}

export function tabButtonProps(
  idPrefix: string,
  tabId: string,
  active: boolean,
): {
  readonly id: string
  readonly role: 'tab'
  readonly 'aria-selected': boolean
  readonly 'aria-controls': string
  readonly tabIndex: 0 | -1
  readonly 'data-active': 'true' | 'false'
} {
  return {
    id: `${idPrefix}-tab-${tabId}`,
    role: 'tab',
    'aria-selected': active,
    'aria-controls': `${idPrefix}-panel-${tabId}`,
    tabIndex: active ? 0 : -1,
    'data-active': active ? 'true' : 'false',
  }
}

export function tabPanelProps(
  idPrefix: string,
  tabId: string,
): {
  readonly id: string
  readonly role: 'tabpanel'
  readonly 'aria-labelledby': string
} {
  return {
    id: `${idPrefix}-panel-${tabId}`,
    role: 'tabpanel',
    'aria-labelledby': `${idPrefix}-tab-${tabId}`,
  }
}

/** Resolve next tab index on ArrowLeft / ArrowRight / Home / End (returns undefined for unrelated keys). */
export function resolveTabKeyIndex(
  event: KeyEventLike,
  currentIndex: number,
  count: number,
): number | undefined {
  if (count <= 0) return undefined
  let next: number | undefined
  if (event.key === 'ArrowRight') next = (currentIndex + 1) % count
  else if (event.key === 'ArrowLeft') next = (currentIndex - 1 + count) % count
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = count - 1
  if (next !== undefined) event.preventDefault()
  return next
}

export function modalProps(titleId: string): {
  readonly role: 'dialog'
  readonly 'aria-modal': true
  readonly 'aria-labelledby': string
} {
  return {
    role: 'dialog',
    'aria-modal': true,
    'aria-labelledby': titleId,
  }
}

export function shouldCloseModalOnKey(event: KeyEventLike): boolean {
  if (event.key === 'Escape') {
    event.preventDefault()
    return true
  }
  return false
}

/* ------------------------------------------------------------------ */
/* Declarative DataTable & MetricMatrix view models                    */
/* ------------------------------------------------------------------ */

export type SortDirection = 'asc' | 'desc'

export interface SortState<Key extends string = string> {
  readonly key: Key
  readonly direction: SortDirection
}

export function toggleSortState<Key extends string>(
  current: SortState<Key> | undefined,
  key: Key,
  defaultDirection: SortDirection = 'desc',
): SortState<Key> {
  if (current !== undefined && current.key === key) {
    return { key, direction: current.direction === 'asc' ? 'desc' : 'asc' }
  }
  return { key, direction: defaultDirection }
}

export function sortTableRows<Row, Key extends string>(
  rows: readonly Row[],
  sort: SortState<Key> | undefined,
  extractors: Readonly<Record<Key, (row: Row) => string | number | undefined>>,
): Row[] {
  if (sort === undefined) return [...rows]
  const getter = extractors[sort.key]
  const factor = sort.direction === 'asc' ? 1 : -1
  return [...rows].sort((a, b) => {
    const va = getter(a)
    const vb = getter(b)
    if (va === undefined && vb === undefined) return 0
    if (va === undefined) return 1
    if (vb === undefined) return -1
    if (typeof va === 'number' && typeof vb === 'number') {
      const aFin = Number.isFinite(va)
      const bFin = Number.isFinite(vb)
      if (!aFin && !bFin) return 0
      if (!aFin) return 1
      if (!bFin) return -1
      return (va - vb) * factor
    }
    return String(va).localeCompare(String(vb)) * factor
  })
}

export function filterTableRows<Row>(
  rows: readonly Row[],
  query: string,
  haystackOf: (row: Row) => string,
): Row[] {
  const needle = query.trim().toLowerCase()
  if (needle === '') return [...rows]
  return rows.filter((row) => haystackOf(row).toLowerCase().includes(needle))
}

export interface MetricColumnSpec<Row> {
  readonly key: string
  readonly label: string
  readonly align?: 'left' | 'right' | undefined
  readonly format: (row: Row) => string
}

export interface RenderedMatrixRow {
  readonly key: string
  readonly cells: readonly string[]
}

/** Build uniform rendered cell rows for declarative `<MetricTable>` / `<DataTable>` components. */
export function buildMetricMatrixRows<Row>(
  rows: readonly Row[],
  columns: readonly MetricColumnSpec<Row>[],
  keyOf: (row: Row, index: number) => string,
): RenderedMatrixRow[] {
  return rows.map((row, index) => ({
    key: keyOf(row, index),
    cells: columns.map((col) => col.format(row)),
  }))
}

/* ------------------------------------------------------------------ */
/* Typed CSS-module variant resolver for primitives.module.css         */
/* ------------------------------------------------------------------ */

export type ButtonVariant = 'default' | 'primary' | 'ghost' | 'danger'
export type ButtonSize = 'md' | 'sm'
export type BadgeTone = 'neutral' | 'accent' | 'up' | 'down' | 'warn'
export type BannerTone = 'info' | 'error' | 'warn'

export interface UiClassResolver {
  button(variant?: ButtonVariant, size?: ButtonSize, extra?: string): string
  badge(tone?: BadgeTone, extra?: string): string
  banner(tone?: BannerTone, extra?: string): string
}

export function createUiClassResolver(styles: Readonly<Record<string, string>>): UiClassResolver {
  return {
    button(variant = 'default', size = 'md', extra?: string): string {
      return cx(
        styles.btn,
        variant === 'primary' && styles.btnPrimary,
        variant === 'ghost' && styles.btnGhost,
        variant === 'danger' && styles.btnDanger,
        size === 'sm' && styles.btnSm,
        extra,
      )
    },
    badge(tone = 'neutral', extra?: string): string {
      return cx(
        styles.badge,
        tone === 'accent' && styles.badgeAccent,
        tone === 'up' && styles.badgeUp,
        tone === 'down' && styles.badgeDown,
        tone === 'warn' && styles.badgeWarn,
        extra,
      )
    },
    banner(tone = 'info', extra?: string): string {
      return cx(
        styles.banner,
        tone === 'error' && styles.bannerError,
        tone === 'warn' && styles.bannerWarn,
        extra,
      )
    },
  }
}
