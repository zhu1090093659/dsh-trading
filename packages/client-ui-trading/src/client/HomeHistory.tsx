/**
 * Home hero-fused session history panel (portalled into [data-composer-seat]'s parent container
 * when active session is blank; hides official WorkspaceBrowser).
 */
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  SessionListState, SessionSearchFrame, SessionSearchItem, SessionSearchStreamRequest,
} from '@deepseek-ai/dsh-api-session-controller/client'
import { readJson, writeJson } from './store.ts'
import { currentSessionId } from './current-session.ts'
import { IconArchive, IconClose, IconFork, IconMore, IconRename, IconSearch, IconTrash } from './icons.tsx'
import { cx } from './ui-kit.tsx'
import css from './home-history.module.css'

const OPEN_KEY = 'dshtrading.home.history.open.v1'
const VISIBLE_ROWS = 3
const SEARCH_DEBOUNCE_MS = 180
const INDEXING_RETRY_DELAYS_MS = [600, 1200, 2400, 3000] as const
export const SEARCH_QUERY_MAX_CODE_UNITS = 500
const MENU_WIDTH = 152
const MENU_HEIGHT = 118
const WS_MENU_WIDTH = 248
const WS_MENU_HEIGHT = 226

/** 对齐官方 session.searchStream 线协议：剥离 NUL 并按 UTF-16 边界截断至 500 码元。 */
export function sanitizeSearchQuery(value: string): string {
  const withoutNul = value.replaceAll('\0', '')
  if (withoutNul.length <= SEARCH_QUERY_MAX_CODE_UNITS) return withoutNul
  let end = SEARCH_QUERY_MAX_CODE_UNITS
  const last = withoutNul.charCodeAt(end - 1)
  const next = withoutNul.charCodeAt(end)
  if (last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) end -= 1
  return withoutNul.slice(0, end)
}

export interface HomeHistoryInjected {
  openSession(sessionId: string): void
  startNewSession(): void
  renameSession(sessionId: string, title: string): Promise<void>
  forkSession(sessionId: string): void
  archiveSession(sessionId: string): void
  deleteWorkspace(workspaceId: string): Promise<void>
  editWorkspace?(workspaceId: string): void
  searchSessions?(request: SessionSearchStreamRequest, signal: AbortSignal): AsyncIterable<SessionSearchFrame>
}

export type HomeHistoryProps = PropsRuntime<'sidebar.workspaces'> & PropsLocale<'dshtrading.market'> & InjectFace<HomeHistoryInjected> & {
  useSessions?: <T>(selector: (value: SessionListState) => T) => T
}

interface WorkspaceRow { workspaceId: string; title: string; sessionIds: string[] }
interface MenuState { sessionId: string; title: string; x: number; y: number }
interface WorkspaceMenuState { workspaceId: string; title: string; x: number; y: number; pending: boolean; error: string | null }
type SearchState = {
  status: 'idle' | 'loading' | 'ready' | 'unavailable'
  items: SessionSearchItem[]
  hasMore: boolean
  loadingMore: boolean
  indexing: boolean
}
const INITIAL_SEARCH: SearchState = { status: 'idle', items: [], hasMore: false, loadingMore: false, indexing: false }

function renderSnippet(snippet: string, highlights: SessionSearchItem['highlights']) {
  if (highlights.length === 0) return snippet
  const spans = highlights
    .map(([rawStart, rawEnd]) => [Math.max(0, rawStart), Math.min(snippet.length, rawEnd)] as const)
    .filter(([start, end]) => start < end)
    .sort((a, b) => a[0] - b[0])
  if (spans.length === 0) return snippet
  const parts: Array<string | ReactElement> = []
  let cursor = 0
  for (let i = 0; i < spans.length; i++) {
    const [rawStart, end] = spans[i]!
    const start = Math.max(cursor, rawStart)
    if (start >= end) continue
    if (start > cursor) parts.push(snippet.slice(cursor, start))
    parts.push(<mark key={i} className={css.searchMark}>{snippet.slice(start, end)}</mark>)
    cursor = end
  }
  if (cursor < snippet.length) parts.push(snippet.slice(cursor))
  return parts.length > 0 ? parts : snippet
}

function byIdLookup(byId: SessionListState['byId'], id: string) {
  return (byId as Record<string, SessionListState['byId'][keyof SessionListState['byId']] | undefined>)[id]
}

function mostRecentlyActive(rows: WorkspaceRow[], byId: SessionListState['byId']): string | undefined {
  let picked: string | undefined
  let pickedTime = Number.NEGATIVE_INFINITY
  for (const row of rows) {
    let latest = Number.NEGATIVE_INFINITY
    for (const id of row.sessionIds) latest = Math.max(latest, byIdLookup(byId, id)?.updatedAt ?? Number.NEGATIVE_INFINITY)
    if (latest > pickedTime) { picked = row.workspaceId; pickedTime = latest }
  }
  return picked
}

const ChevronSvg = () => (
  <svg className={css.chevron} viewBox="0 0 8 8" width="8" height="8" aria-hidden="true">
    <path d="M2 1l4 3-4 3" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

export function HomeHistory(props: HomeHistoryProps) {
  const { t, useWorkspaces, openSession, startNewSession, renameSession, forkSession, archiveSession, deleteWorkspace, editWorkspace, searchSessions } = props
  const sessions = props.useSessions!((v: SessionListState) => v)
  const workspaces = useWorkspaces(v => v) as { items: Array<{ workspaceId?: unknown; title?: unknown; sessionIds?: unknown }>; archivedSessionIds?: string[] }
  const [open, setOpen] = useState(() => readJson<boolean>(OPEN_KEY, true))
  const [expanded, setExpanded] = useState(false)
  const [host, setHost] = useState<HTMLElement | null>(null)
  const [seatEpoch, setSeatEpoch] = useState(0)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [wsMenu, setWsMenu] = useState<WorkspaceMenuState | null>(null)
  const [renaming, setRenaming] = useState<{ sessionId: string; value: string } | null>(null)
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState<SearchState>(INITIAL_SEARCH)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const wsMenuRef = useRef<HTMLDivElement | null>(null)
  const searchSeqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const loadMoreAbortRef = useRef<AbortController | null>(null)

  const openMenuAt = (sessionId: string, title: string, x: number, y: number): void => {
    setMenu({ sessionId, title, x: Math.max(8, Math.min(x, window.innerWidth - MENU_WIDTH - 8)), y: Math.max(8, Math.min(y, window.innerHeight - MENU_HEIGHT - 8)) })
  }
  const openWsMenuAt = (workspaceId: string, title: string, x: number, y: number): void => {
    setWsMenu({ workspaceId, title, x: Math.max(8, Math.min(x, window.innerWidth - WS_MENU_WIDTH - 8)), y: Math.max(8, Math.min(y, window.innerHeight - WS_MENU_HEIGHT - 8)), pending: false, error: null })
  }

  useEffect(() => {
    if (menu === null && wsMenu === null) return
    const dismiss = (): void => { setMenu(null); setWsMenu(p => (p !== null && p.pending ? p : null)) }
    const onPointerDown = (e: PointerEvent): void => {
      if (e.target instanceof Node && (menuRef.current?.contains(e.target) || wsMenuRef.current?.contains(e.target))) return
      dismiss()
    }
    const onKeyDown = (e: KeyboardEvent): void => { if (e.key === 'Escape') dismiss() }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('scroll', dismiss, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('scroll', dismiss, true)
    }
  }, [menu, wsMenu])

  const commitRename = (): void => {
    if (renaming === null) return
    const next = renaming.value.trim()
    const target = renaming.sessionId
    setRenaming(null)
    if (next === '' || next === byIdLookup(sessions.byId, target)?.displayTitle) return
    renameSession(target, next).catch((e: unknown) => { console.warn('[dsh-trading] session rename rejected:', e) })
  }

  const commitWsDelete = (state: WorkspaceMenuState): void => {
    setWsMenu({ ...state, pending: true, error: null })
    deleteWorkspace(state.workspaceId).then(() => setWsMenu(null)).catch((e: unknown) => {
      setWsMenu(p => (p !== null && p.workspaceId === state.workspaceId && p.pending ? { ...p, pending: false, error: e instanceof Error ? e.message : String(e) } : p))
    })
  }

  const currentId = currentSessionId(sessions)
  const blank = currentId !== undefined && byIdLookup(sessions.byId, currentId)?.blank === true

  useEffect(() => {
    const trimmed = query.trim()
    if (!open || searchSessions === undefined || trimmed === '') {
      abortRef.current?.abort()
      abortRef.current = null
      loadMoreAbortRef.current?.abort()
      loadMoreAbortRef.current = null
      searchSeqRef.current += 1
      setSearch(INITIAL_SEARCH)
      return
    }
    const seq = ++searchSeqRef.current
    setSearch({ status: 'loading', items: [], hasMore: false, loadingMore: false, indexing: false })
    const acc: SessionSearchItem[] = []
    const seen = new Set<string>()
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    let disposed = false

    const runSearch = async (continuation: boolean, attempt: number): Promise<void> => {
      if (disposed || seq !== searchSeqRef.current) return
      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller
      let settled = false
      let indexing = false
      let hasMore = false
      try {
        const request: SessionSearchStreamRequest = continuation
          ? { query: trimmed, archived: 'exclude', continuation: true }
          : { query: trimmed, archived: 'exclude' }
        for await (const frame of searchSessions(request, controller.signal)) {
          if (disposed || controller.signal.aborted || seq !== searchSeqRef.current) return
          if (frame.type === 'matches') {
            const prevLen = acc.length
            for (const item of frame.items) {
              if (seen.has(item.sessionId)) continue
              seen.add(item.sessionId)
              acc.push(item)
            }
            if (!continuation && acc.length !== prevLen) {
              setSearch({ status: 'loading', items: [...acc], hasMore: false, loadingMore: false, indexing: false })
            }
          } else if (frame.type === 'done') {
            settled = true
            if (!frame.available) {
              setSearch({ status: 'unavailable', items: [], hasMore: false, loadingMore: false, indexing: false })
              return
            }
            indexing = !frame.complete && frame.progress?.state === 'indexing'
            hasMore = frame.hasMore && acc.length > 0
            setSearch({ status: 'ready', items: [...acc], hasMore, loadingMore: false, indexing })
          }
        }
        if (!settled && !disposed && !controller.signal.aborted && seq === searchSeqRef.current) {
          setSearch({ status: 'ready', items: [...acc], hasMore: false, loadingMore: false, indexing: false })
        }
        if (indexing && attempt < INDEXING_RETRY_DELAYS_MS.length && !disposed && !controller.signal.aborted && seq === searchSeqRef.current) {
          retryTimer = setTimeout(() => { void runSearch(true, attempt + 1) }, INDEXING_RETRY_DELAYS_MS[attempt])
        }
      } catch {
        if (disposed || controller.signal.aborted || seq !== searchSeqRef.current) return
        if (continuation) {
          setSearch({ status: 'ready', items: [...acc], hasMore, loadingMore: false, indexing: false })
        } else {
          setSearch({ status: 'unavailable', items: [], hasMore: false, loadingMore: false, indexing: false })
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null
      }
    }

    const timer = setTimeout(() => { void runSearch(false, 0) }, SEARCH_DEBOUNCE_MS)
    return () => {
      disposed = true
      clearTimeout(timer)
      if (retryTimer !== null) clearTimeout(retryTimer)
      abortRef.current?.abort()
      abortRef.current = null
      loadMoreAbortRef.current?.abort()
      loadMoreAbortRef.current = null
      searchSeqRef.current += 1
    }
  }, [open, query, searchSessions])

  const loadMoreSearch = (): void => {
    const trimmed = query.trim()
    if (!open || searchSessions === undefined || trimmed === '') return
    if (search.status !== 'ready' || !search.hasMore || search.loadingMore) return
    const seq = searchSeqRef.current
    const prior = search.items
    const seenIds = prior.map(item => item.sessionId)
    const seenSet = new Set<string>(seenIds)
    loadMoreAbortRef.current?.abort()
    const controller = new AbortController()
    loadMoreAbortRef.current = controller
    setSearch(prev => (seq === searchSeqRef.current ? { ...prev, loadingMore: true } : prev))
    void (async () => {
      const added: SessionSearchItem[] = []
      let settled = false
      try {
        for await (const frame of searchSessions({ query: trimmed, archived: 'exclude', expanded: true, seen: seenIds, continuation: true }, controller.signal)) {
          if (controller.signal.aborted || seq !== searchSeqRef.current) return
          if (frame.type === 'matches') {
            for (const item of frame.items) {
              if (seenSet.has(item.sessionId)) continue
              seenSet.add(item.sessionId)
              added.push(item)
            }
            if (added.length > 0) {
              setSearch(prev => (seq === searchSeqRef.current ? { ...prev, items: [...prior, ...added], loadingMore: true } : prev))
            }
          } else if (frame.type === 'done') {
            settled = true
            setSearch(prev => (seq === searchSeqRef.current
              ? {
                  ...prev,
                  status: 'ready',
                  items: [...prior, ...added],
                  hasMore: frame.available && frame.hasMore && added.length > 0,
                  loadingMore: false,
                  indexing: !frame.complete && frame.progress?.state === 'indexing',
                }
              : prev))
          }
        }
        if (!settled && !controller.signal.aborted && seq === searchSeqRef.current) {
          setSearch(prev => ({ ...prev, status: 'ready', items: [...prior, ...added], hasMore: false, loadingMore: false }))
        }
      } catch {
        if (controller.signal.aborted || seq !== searchSeqRef.current) return
        setSearch(prev => ({ ...prev, hasMore: false, loadingMore: false }))
      } finally {
        if (loadMoreAbortRef.current === controller) loadMoreAbortRef.current = null
      }
    })()
  }

  useEffect(() => { if (currentId === undefined && sessions.phase === 'ready') startNewSession() }, [currentId, sessions.phase, startNewSession])
  useEffect(() => { if (readJson<boolean>(OPEN_KEY, true) !== open) writeJson(OPEN_KEY, open) }, [open])
  useEffect(() => {
    document.body.dataset.dshtradingHomeHistory = blank ? 'on' : 'off'
    return () => { delete document.body.dataset.dshtradingHomeHistory }
  }, [blank])

  useEffect(() => {
    if (!blank) { setHost(null); return }
    const seat = document.querySelector<HTMLElement>('[data-composer-seat]')
    const scrollBody = seat?.parentElement ?? null
    if (seat === null || scrollBody === null) {
      const waiter = new MutationObserver(() => {
        if (document.querySelector('[data-composer-seat]') === null) return
        waiter.disconnect()
        setSeatEpoch(v => v + 1)
      })
      waiter.observe(document.body, { childList: true, subtree: true })
      return () => waiter.disconnect()
    }

    let container: HTMLDivElement | null = null
    let card: HTMLElement | null = null
    let saved: { radiusX: string; radiusY: string; observer: ResizeObserver } | null = null
    let raf = 0
    let disposed = false

    const setVar = (name: string, val: string): void => {
      if (container !== null && val && container.style.getPropertyValue(name) !== val) container.style.setProperty(name, val)
    }
    const updateColors = (): void => {
      if (container === null || card === null) return
      const s = getComputedStyle(card)
      const hasBorder = s.borderTopStyle !== 'none' && Number.parseFloat(s.borderTopWidth) > 0
      if (hasBorder) {
        setVar('--dshtrading-fusion-border', s.borderTopColor)
      } else {
        const stroke = s.getPropertyValue('--dsw-elevation-stroke-color').trim()
        if (stroke !== '' && stroke !== 'transparent') setVar('--dshtrading-fusion-border', stroke)
        else container.style.removeProperty('--dshtrading-fusion-border')
      }
      setVar('--dshtrading-fusion-bg', s.backgroundColor)
      if (saved !== null) setVar('--dshtrading-fusion-radius', saved.radiusX)
    }

    const findCard = (): HTMLElement | null => {
      if (card !== null && card.isConnected && seat.contains(card) && getComputedStyle(card).display !== 'none') return card
      let best: HTMLElement | null = null
      let bestBottom = -1
      for (const el of Array.from(seat.querySelectorAll<HTMLElement>('*'))) {
        const box = el.getBoundingClientRect()
        if (box.width < 120 || box.height < 40) continue
        const s = getComputedStyle(el)
        if (s.display === 'none') continue
        if (el !== card && s.borderTopLeftRadius === '0px' && s.borderBottomLeftRadius === '0px') continue
        if (box.bottom > bestBottom) { bestBottom = box.bottom; best = el }
      }
      return best
    }

    const fuse = (): void => {
      if (disposed || container === null || card === null) return
      const bodyBox = scrollBody.getBoundingClientRect()
      const cardBox = card.getBoundingClientRect()
      const seatBox = seat.getBoundingClientRect()
      if (cardBox.width === 0 || cardBox.height === 0) return
      const w = `${Math.round(cardBox.width)}px`
      const ml = `${Math.round(cardBox.left - bodyBox.left)}px`
      const mt = `${Math.round(cardBox.bottom - seatBox.bottom)}px`
      if (container.style.width !== w) container.style.width = w
      if (container.style.marginLeft !== ml) container.style.marginLeft = ml
      if (container.style.marginTop !== mt) container.style.marginTop = mt
      updateColors()
    }

    const adopt = (next: HTMLElement | null): void => {
      if (next === card) { if (next !== null) fuse(); return }
      if (card !== null && saved !== null) {
        card.style.borderBottomLeftRadius = saved.radiusX
        card.style.borderBottomRightRadius = saved.radiusY
        saved.observer.disconnect()
        saved = null
      }
      card = next
      if (card === null) return
      const s = getComputedStyle(card)
      const observer = new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(fuse) })
      saved = { radiusX: s.borderBottomLeftRadius || '16px', radiusY: s.borderBottomRightRadius || '16px', observer }
      card.style.borderBottomLeftRadius = '0px'
      card.style.borderBottomRightRadius = '0px'
      observer.observe(card)
      updateColors()
      fuse()
    }

    container = document.createElement('div')
    container.dataset.dshtradingHomeHistory = ''
    container.style.position = 'relative'
    container.style.zIndex = '2'
    scrollBody.appendChild(container)

    const mo = new MutationObserver(() => adopt(findCard()))
    mo.observe(seat, { childList: true, subtree: true })
    if (typeof document !== 'undefined') {
      mo.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'data-theme', 'data-dshtrading-chat-folded'] })
    }
    const scheduleAdopt = (): void => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => adopt(findCard())) }
    const seatObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleAdopt)
    seatObserver?.observe(seat)

    let remounting = false
    const carrier = new MutationObserver(() => {
      if (container === null || remounting) return
      if (container.isConnected && seat.parentElement === container.parentElement) return
      remounting = true
      carrier.disconnect()
      setSeatEpoch(v => v + 1)
    })
    carrier.observe(document.body, { childList: true, subtree: true })
    adopt(findCard())
    window.addEventListener('resize', scheduleAdopt)
    setHost(container)

    return () => {
      disposed = true; cancelAnimationFrame(raf); mo.disconnect(); seatObserver?.disconnect(); carrier.disconnect()
      window.removeEventListener('resize', scheduleAdopt)
      if (card !== null && saved !== null) {
        card.style.borderBottomLeftRadius = saved.radiusX
        card.style.borderBottomRightRadius = saved.radiusY
        saved.observer.disconnect()
      }
      container?.remove()
      setHost(null)
    }
  }, [blank, seatEpoch])

  const workspaceRows: WorkspaceRow[] = workspaces.items.map(item => ({
    workspaceId: String(item.workspaceId),
    title: String(item.title ?? item.workspaceId),
    sessionIds: (Array.isArray(item.sessionIds) ? item.sessionIds : []).map(String),
  }))
  const scopeWorkspace = (currentId !== undefined ? workspaceRows.find(r => r.sessionIds.includes(currentId))?.workspaceId : undefined)
    ?? mostRecentlyActive(workspaceRows, sessions.byId)
    ?? workspaceRows[0]?.workspaceId
  const scopeTitle = workspaceRows.find(r => r.workspaceId === scopeWorkspace)?.title
  const archivedIds = new Set<string>(workspaces.archivedSessionIds ?? [])
  const historyRows = (workspaceRows.find(r => r.workspaceId === scopeWorkspace)?.sessionIds ?? [])
    .map(id => byIdLookup(sessions.byId, id))
    .filter((r): r is NonNullable<typeof r> => r !== undefined && !r.blank && r.origin !== 'subagent' && !archivedIds.has(r.id))
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const visibleRows = expanded ? historyRows : historyRows.slice(0, VISIBLE_ROWS)

  return (
    <>
      <div data-dshtrading-session-browser="" hidden />
      {host !== null && createPortal(
        <div className={css.panel}>
          <div className={css.header}>
            <button type="button" className={css.toggle} aria-expanded={open} aria-controls="dshtrading-home-history" onClick={() => setOpen(v => !v)}>
              <ChevronSvg />
              {t('browser.history')}
              {scopeTitle !== undefined && <span className={css.scope} title={scopeTitle}>{scopeTitle}</span>}
              <span className={css.count}>{historyRows.length}</span>
            </button>
            {scopeWorkspace !== undefined && (
              <button
                type="button" className={css.wsMore} aria-haspopup="menu"
                aria-label={t('browser.ws.aria').replace('{name}', scopeTitle ?? scopeWorkspace)}
                title={t('browser.ws.aria').replace('{name}', scopeTitle ?? scopeWorkspace)}
                onClick={e => { const r = e.currentTarget.getBoundingClientRect(); openWsMenuAt(scopeWorkspace, scopeTitle ?? scopeWorkspace, r.right - WS_MENU_WIDTH, r.bottom + 4) }}
              >
                <IconMore size={13} />
              </button>
            )}
          </div>
          {open && searchSessions !== undefined && (
            <div className={css.searchBar}>
              <span className={css.searchIcon}><IconSearch size={12} /></span>
              <input
                type="search"
                className={css.searchInput}
                value={query}
                maxLength={SEARCH_QUERY_MAX_CODE_UNITS}
                placeholder={t('browser.search.placeholder')}
                aria-label={t('browser.search.placeholder')}
                onChange={e => setQuery(sanitizeSearchQuery(e.target.value))}
                onKeyDown={e => {
                  if (e.key === 'Escape' && query !== '') {
                    e.preventDefault()
                    e.stopPropagation()
                    setQuery('')
                  }
                }}
              />
              {query !== '' && (
                <button type="button" className={css.searchClear} aria-label={t('browser.search.clear')} onClick={() => setQuery('')}>
                  <IconClose size={11} />
                </button>
              )}
            </div>
          )}
          {open && (
            <div id="dshtrading-home-history" className={css.list}>
              {search.status !== 'idle' ? (
                search.status === 'unavailable' ? (
                  <div className={css.empty} role="status">{t('browser.search.unavailable')}</div>
                ) : (
                  <>
                    {search.items.map(item => {
                      const known = byIdLookup(sessions.byId, item.sessionId)
                      const label = known?.displayTitle || item.title || item.sessionId
                      return (
                        <button
                          key={item.sessionId}
                          type="button"
                          className={css.searchRow}
                          data-current={item.sessionId === currentId ? 'true' : undefined}
                          title={label}
                          onClick={() => openSession(item.sessionId)}
                        >
                          <span className={css.searchTitleLine}>
                            <span className={css.dot} data-running={known?.running ? 'true' : undefined} />
                            <span className={css.title}>{label}</span>
                          </span>
                          {item.snippet !== '' && (
                            <span className={css.searchSnippet}>{renderSnippet(item.snippet, item.highlights)}</span>
                          )}
                        </button>
                      )
                    })}
                    {(search.status === 'loading' || search.loadingMore) && (
                      <div className={css.empty} role="status">{t('browser.search.loading')}</div>
                    )}
                    {search.status === 'ready' && !search.loadingMore && search.indexing && (
                      <div className={css.empty} role="status">{t('browser.search.indexing')}</div>
                    )}
                    {search.status === 'ready' && !search.loadingMore && !search.indexing && search.items.length === 0 && (
                      <div className={css.empty} role="status">{t('browser.search.empty')}</div>
                    )}
                    {search.status === 'ready' && !search.loadingMore && search.hasMore && (
                      <button type="button" className={css.more} onClick={loadMoreSearch}>
                        {t('browser.search.loadMore')}
                      </button>
                    )}
                  </>
                )
              ) : historyRows.length === 0 ? <div className={css.empty}>{t('browser.historyEmpty')}</div> : visibleRows.map(row => {
                const renameState = renaming !== null && renaming.sessionId === row.id ? renaming : null
                return (
                  <div
                    key={row.id} className={css.row} data-current={row.id === currentId ? 'true' : undefined}
                    onContextMenu={renameState !== null ? undefined : e => { e.preventDefault(); openMenuAt(row.id, row.displayTitle, e.clientX, e.clientY) }}
                  >
                    {renameState !== null ? (
                      <>
                        <span className={css.dot} data-running={row.running ? 'true' : undefined} />
                        <input
                          className={css.renameInput} value={renameState.value} aria-label={t('browser.menu.rename')} autoFocus
                          onFocus={e => e.target.select()}
                          onChange={e => setRenaming({ sessionId: row.id, value: e.target.value })}
                          onKeyDown={e => {
                            if (e.nativeEvent.isComposing) return
                            if (e.key === 'Enter') { e.preventDefault(); commitRename() }
                            if (e.key === 'Escape') { e.preventDefault(); setRenaming(null) }
                          }}
                          onBlur={commitRename}
                        />
                      </>
                    ) : (
                      <>
                        <button type="button" className={css.rowMain} title={row.displayTitle} onClick={() => openSession(row.id)}>
                          <span className={css.dot} data-running={row.running ? 'true' : undefined} />
                          <span className={css.title}>{row.displayTitle}</span>
                        </button>
                        <button type="button" className={css.rowMore} aria-label={t('browser.menu.aria')} onClick={e => { const r = e.currentTarget.getBoundingClientRect(); openMenuAt(row.id, row.displayTitle, r.right - MENU_WIDTH, r.bottom + 4) }}>
                          <IconMore size={13} />
                        </button>
                      </>
                    )}
                  </div>
                )
              })}
            </div>
          )}
          {open && search.status === 'idle' && historyRows.length > VISIBLE_ROWS && (
            <button type="button" className={css.more} aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
              <ChevronSvg />
              {expanded ? t('browser.showLess') : t('browser.showMore').replace('{n}', String(historyRows.length - VISIBLE_ROWS))}
            </button>
          )}
          {menu !== null && (
            <div ref={menuRef} className={css.menu} role="menu" style={{ left: menu.x, top: menu.y }}>
              <button type="button" role="menuitem" className={css.menuItem} onClick={() => { setMenu(null); setRenaming({ sessionId: menu.sessionId, value: menu.title }) }}><IconRename size={13} />{t('browser.menu.rename')}</button>
              <button type="button" role="menuitem" className={css.menuItem} onClick={() => { forkSession(menu.sessionId); setMenu(null) }}><IconFork size={13} />{t('browser.menu.fork')}</button>
              <button type="button" role="menuitem" className={css.menuItem} onClick={() => { archiveSession(menu.sessionId); setMenu(null) }}><IconArchive size={13} />{t('browser.menu.archive')}</button>
            </div>
          )}
          {wsMenu !== null && (
            <div ref={wsMenuRef} className={css.menu} role="menu" style={{ left: wsMenu.x, top: wsMenu.y, width: WS_MENU_WIDTH }}>
              {editWorkspace !== undefined && (
                <>
                  <button
                    type="button" role="menuitem" className={css.menuItem} disabled={wsMenu.pending}
                    onClick={() => { const id = wsMenu.workspaceId; setWsMenu(null); editWorkspace(id) }}
                  >
                    <IconRename size={13} />{t('browser.ws.edit')}
                  </button>
                  <div className={css.menuSep} role="separator" />
                </>
              )}
              <div className={css.wsDesc} role="note">{t('browser.ws.delete.desc').replace('{name}', wsMenu.title)}</div>
              {wsMenu.pending && <div className={css.wsStatus} role="status">{t('browser.ws.delete.pending')}</div>}
              {wsMenu.error !== null && <div className={css.wsError} role="alert">{wsMenu.error}</div>}
              <div className={css.wsActions}>
                <button type="button" className={css.wsAction} disabled={wsMenu.pending} onClick={() => setWsMenu(null)}>{t('browser.ws.cancel')}</button>
                <button type="button" className={cx(css.wsAction, css.wsDanger)} disabled={wsMenu.pending} onClick={() => commitWsDelete(wsMenu)}><IconTrash size={13} />{t('browser.ws.delete')}</button>
              </div>
            </div>
          )}
        </div>,
        host,
      )}
    </>
  )
}
