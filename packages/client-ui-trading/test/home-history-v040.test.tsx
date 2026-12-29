/**
 * HomeHistory 0.4.0 能力适配测试：工作区编辑入口（uiWorkspace.editProject）与
 * 全文会话搜索（sessions.searchStream）防抖/取消/互斥状态。
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { SessionSearchFrame, SessionSearchStreamRequest } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { HomeHistory, SEARCH_QUERY_MAX_CODE_UNITS, sanitizeSearchQuery } from '../src/client/HomeHistory.tsx'

const t = (key: string): string => key

const WORKSPACES = {
  items: [{ workspaceId: 'ws-1', title: '研报工作区', path: '/tmp/ws-1', sessionIds: ['s1', 's-hist'], createdAt: '', updatedAt: '' }],
  archivedSessionIds: [],
  state: 'idle',
  phase: 'ready',
  error: null,
}

function makeSessions() {
  return {
    phase: 'ready',
    byId: {
      s1: {
        id: 's1', blank: true, origin: 'user', running: false, updatedAt: 10, displayTitle: '',
        retainedBy: { mainView: 1 },
      },
      's-hist': {
        id: 's-hist', blank: false, origin: 'user', running: false, updatedAt: 5, displayTitle: '牧原股份跟踪',
        retainedBy: {},
      },
    },
  }
}

function mountComposerSeat(): void {
  const scrollBody = document.createElement('div')
  scrollBody.setAttribute('data-conversation-scroll', '')
  const seat = document.createElement('div')
  seat.setAttribute('data-composer-seat', '')
  scrollBody.appendChild(seat)
  document.body.appendChild(scrollBody)
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

function renderPanel(options: {
  editWorkspace?: (workspaceId: string) => void
  searchSessions?: (request: SessionSearchStreamRequest, signal: AbortSignal) => AsyncIterable<SessionSearchFrame>
  openSession?: (sessionId: string) => void
}) {
  mountComposerSeat()
  const props = {
    t,
    useSessions: (sel: (s: ReturnType<typeof makeSessions>) => unknown) => sel(makeSessions()),
    useWorkspaces: (sel: (s: typeof WORKSPACES) => unknown) => sel(WORKSPACES),
    openSession: options.openSession ?? (() => {}),
    startNewSession: () => {},
    renameSession: async () => {},
    forkSession: () => {},
    archiveSession: () => {},
    deleteWorkspace: async () => {},
    editWorkspace: options.editWorkspace,
    searchSessions: options.searchSessions,
  }
  return render(<HomeHistory {...(props as never)} />)
}

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  document.body.innerHTML = ''
})

describe('HomeHistory 0.4.0 工作区编辑与全文搜索', () => {
  it('用户：工作区菜单展示编辑工作区选项并在点击后回调目标 workspaceId', () => {
    // Given 注入了 editWorkspace 的 HomeHistory 面板处于 hero 态
    const edited: string[] = []
    const { getByRole, queryByRole } = renderPanel({ editWorkspace: (id) => { edited.push(id) } })
    // When 打开工作区 ⋯ 菜单并点击编辑工作区
    fireEvent.click(getByRole('button', { name: 'browser.ws.aria' }))
    const editItem = getByRole('menuitem', { name: 'browser.ws.edit' })
    fireEvent.click(editItem)
    // Then 回调收到工作区 id 且菜单随之关闭
    expect(edited).toEqual(['ws-1'])
    expect(queryByRole('menu')).toBeNull()
  })

  it('用户：输入关键词防抖 180ms 后流式展示高亮命中并支持点击打开会话', async () => {
    // Given 启了假时钟与流式返回一条高亮命中的 searchSessions 契约桩
    vi.useFakeTimers()
    const requests: SessionSearchStreamRequest[] = []
    const opened: string[] = []
    const searchSessions = async function* (request: SessionSearchStreamRequest) {
      requests.push(request)
      yield {
        type: 'matches' as const,
        items: [{
          sessionId: 's-hist' as SessionId,
          title: '牧原股份跟踪',
          field: 'message' as const,
          snippet: '东瑞与牧原成本对比',
          highlights: [[3, 5] as const],
        }],
      }
      yield { type: 'done' as const, hasMore: false, available: true, complete: true }
    }
    const { getByRole, getByText, queryByText } = renderPanel({ searchSessions, openSession: (id) => { opened.push(id) } })
    // When 输入查询词并推进 180ms 防抖窗口
    fireEvent.change(getByRole('searchbox', { name: 'browser.search.placeholder' }), { target: { value: '牧原' } })
    expect(requests).toEqual([])
    expect(getByText('browser.search.loading').textContent).toBe('browser.search.loading')
    await act(async () => { await vi.advanceTimersByTimeAsync(180) })
    // Then 发起查询、渲染命中标题与高亮片段、隐藏 loading/empty 文案，点击后打开目标会话
    expect(requests).toEqual([{ query: '牧原', archived: 'exclude' }])
    expect(queryByText('browser.search.loading')).toBeNull()
    expect(queryByText('browser.search.empty')).toBeNull()
    const mark = document.querySelector('mark')
    expect(mark?.textContent).toBe('牧原')
    fireEvent.click(getByRole('button', { name: /牧原股份跟踪/ }))
    expect(opened).toEqual(['s-hist'])
  })

  it('用户：连续修改关键词时中止旧请求信号并丢弃过期帧只渲染最新结果', async () => {
    // Given 第一次流挂起、第二次流直接返回新结果的 searchSessions 契约桩
    vi.useFakeTimers()
    const gate = createDeferred<void>()
    const signals: Array<{ query: string; signal: AbortSignal }> = []
    const searchSessions = async function* (request: SessionSearchStreamRequest, signal: AbortSignal) {
      signals.push({ query: request.query, signal })
      if (request.query === '旧词') {
        await gate.promise
        yield {
          type: 'matches' as const,
          items: [{
            sessionId: 's-old' as SessionId,
            title: '过期旧结果',
            field: 'title' as const,
            snippet: '旧词正文',
            highlights: [[0, 2] as const],
          }],
        }
        yield { type: 'done' as const, hasMore: false, available: true, complete: true }
        return
      }
      yield {
        type: 'matches' as const,
        items: [{
          sessionId: 's-new' as SessionId,
          title: '最新命中',
          field: 'title' as const,
          snippet: '新词正文',
          highlights: [[0, 2] as const],
        }],
      }
      yield { type: 'done' as const, hasMore: false, available: true, complete: true }
    }
    const { getByRole, getByText, queryByText } = renderPanel({ searchSessions })
    const input = getByRole('searchbox', { name: 'browser.search.placeholder' })
    // When 触发第一次请求后立即输入新关键词并推进防抖，再放行旧流
    fireEvent.change(input, { target: { value: '旧词' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(180) })
    expect(signals[0]?.signal.aborted).toBe(false)
    fireEvent.change(input, { target: { value: '新词' } })
    expect(signals[0]?.signal.aborted).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(180) })
    await act(async () => { gate.resolve() })
    // Then 仅展示最新查询的命中，过期帧不会覆盖界面
    expect(getByText('最新命中').textContent).toBe('最新命中')
    expect(queryByText('过期旧结果')).toBeNull()
  })

  it('用户：后端全文索引不可用时显示不可用提示且不误报无匹配结果', async () => {
    // Given 返回 done(available=false) 的 searchSessions 契约桩
    vi.useFakeTimers()
    const searchSessions = async function* () {
      yield { type: 'done' as const, hasMore: false, available: false, complete: true }
    }
    const { getByRole, getByText, queryByText } = renderPanel({ searchSessions })
    // When 搜索非空关键词并等待防抖结束
    fireEvent.change(getByRole('searchbox', { name: 'browser.search.placeholder' }), { target: { value: '生猪' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(180) })
    // Then 只展示 unavailable 提示，与 empty 严格互斥
    expect(getByText('browser.search.unavailable').textContent).toBe('browser.search.unavailable')
    expect(queryByText('browser.search.empty')).toBeNull()
    expect(queryByText('browser.search.loading')).toBeNull()
  })

  it('用户：全文搜索零命中时显示空状态，点清除按钮恢复原历史会话列表', async () => {
    // Given 返回 done(available=true) 且零命中的 searchSessions 契约桩
    vi.useFakeTimers()
    const searchSessions = async function* () {
      yield { type: 'done' as const, hasMore: false, available: true, complete: true }
    }
    const { getByRole, getByText, queryByText } = renderPanel({ searchSessions })
    // When 输入关键词完成零命中搜索，再点击清除按钮
    fireEvent.change(getByRole('searchbox', { name: 'browser.search.placeholder' }), { target: { value: '不存在的标的' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(180) })
    expect(getByText('browser.search.empty').textContent).toBe('browser.search.empty')
    expect(queryByText('browser.search.unavailable')).toBeNull()
    expect(queryByText('browser.search.loading')).toBeNull()
    fireEvent.click(getByRole('button', { name: 'browser.search.clear' }))
    // Then 原工作区历史列表恢复展示
    expect(getByText('牧原股份跟踪').textContent).toBe('牧原股份跟踪')
    expect(queryByText('browser.search.empty')).toBeNull()
  })

  it('用户：输入含 NUL 或超长跨代理对文本时按 UTF-16 边界安全裁剪至 500 码元后透传搜索', async () => {
    // Given 一段含 NUL 字节且第 499-500 码元处跨 UTF-16 代理对的超长输入
    vi.useFakeTimers()
    const raw = 'a'.repeat(499) + '\0' + '\uD83D\uDE80' + 'tail'
    const sanitized = sanitizeSearchQuery(raw)
    const requests: SessionSearchStreamRequest[] = []
    const searchSessions = async function* (request: SessionSearchStreamRequest) {
      requests.push(request)
      yield { type: 'done' as const, hasMore: false, available: true, complete: true }
    }
    const { getByRole } = renderPanel({ searchSessions })

    // When 通过搜索框输入该文本并推进防抖窗口
    fireEvent.change(getByRole('searchbox', { name: 'browser.search.placeholder' }), { target: { value: raw } })
    await act(async () => { await vi.advanceTimersByTimeAsync(180) })

    // Then 不含 NUL、长度 <= 500 且不留孤立高代理，且请求体与裁剪结果完全一致
    expect(SEARCH_QUERY_MAX_CODE_UNITS).toBe(500)
    expect(sanitized.includes('\0')).toBe(false)
    expect(sanitized.length).toBe(499)
    expect(sanitized.charCodeAt(sanitized.length - 1)).toBe('a'.charCodeAt(0))
    expect(requests).toEqual([{ query: sanitized, archived: 'exclude' }])
  })

  it('用户：首屏结果未穷尽时可点击加载更多，携带 expanded/seen/continuation 去重追加并隐藏已耗尽按钮', async () => {
    // Given 第一页返回 hasMore=true、第二页含重复项与新命中且 hasMore=false 的 searchSessions 契约桩
    vi.useFakeTimers()
    const requests: SessionSearchStreamRequest[] = []
    const searchSessions = async function* (request: SessionSearchStreamRequest) {
      requests.push(request)
      if (!request.expanded) {
        yield {
          type: 'matches' as const,
          items: [{
            sessionId: 's-1' as SessionId,
            title: '第一页会话',
            field: 'title' as const,
            snippet: '生猪出栏跟踪',
            highlights: [[0, 2] as const],
          }],
        }
        yield { type: 'done' as const, hasMore: true, available: true, complete: true }
        return
      }
      yield {
        type: 'matches' as const,
        items: [
          {
            sessionId: 's-1' as SessionId,
            title: '第一页会话',
            field: 'title' as const,
            snippet: '生猪出栏跟踪',
            highlights: [[0, 2] as const],
          },
          {
            sessionId: 's-2' as SessionId,
            title: '第二页新会话',
            field: 'message' as const,
            snippet: '生猪成本曲线',
            highlights: [[0, 2] as const],
          },
        ],
      }
      yield { type: 'done' as const, hasMore: false, available: true, complete: true }
    }
    const { getByRole, getAllByText, getByText, queryByRole } = renderPanel({ searchSessions })

    // When 执行首轮搜索后点击「加载更多结果」
    fireEvent.change(getByRole('searchbox', { name: 'browser.search.placeholder' }), { target: { value: '生猪' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(180) })
    const moreBtn = getByRole('button', { name: 'browser.search.loadMore' })
    await act(async () => { fireEvent.click(moreBtn) })

    // Then 携带完整分页参数请求、去重追加新命中并在下一页 hasMore=false 后隐藏按钮
    expect(requests).toEqual([
      { query: '生猪', archived: 'exclude' },
      { query: '生猪', archived: 'exclude', expanded: true, seen: ['s-1'], continuation: true },
    ])
    expect(getAllByText('第一页会话')).toHaveLength(1)
    expect(getByText('第二页新会话').textContent).toBe('第二页新会话')
    expect(queryByRole('button', { name: 'browser.search.loadMore' })).toBeNull()
  })

  it('用户：后端正在建立搜索索引时显示索引中提示且不误报空结果，随后自动续查收敛至完整命中', async () => {
    // Given 首次返回 complete=false/progress.state=indexing、续查返回完整命中的 searchSessions 契约桩
    vi.useFakeTimers()
    const requests: SessionSearchStreamRequest[] = []
    const searchSessions = async function* (request: SessionSearchStreamRequest) {
      requests.push(request)
      if (!request.continuation) {
        yield {
          type: 'done' as const,
          hasMore: false,
          available: true,
          complete: false,
          progress: { state: 'indexing' as const, indexed: 1, total: 5 },
        }
        return
      }
      yield {
        type: 'matches' as const,
        items: [{
          sessionId: 's-idx' as SessionId,
          title: '索引完成后命中',
          field: 'message' as const,
          snippet: '东瑞股份出栏',
          highlights: [[0, 2] as const],
        }],
      }
      yield { type: 'done' as const, hasMore: false, available: true, complete: true }
    }
    const { getByRole, getByText, queryByText } = renderPanel({ searchSessions })

    // When 触发搜索后等待防抖结束，再推进 600ms 续查退避计时器
    fireEvent.change(getByRole('searchbox', { name: 'browser.search.placeholder' }), { target: { value: '东瑞' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(180) })
    expect(getByText('browser.search.indexing').textContent).toBe('browser.search.indexing')
    expect(queryByText('browser.search.empty')).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(600) })

    // Then 自动携带 continuation=true 续查并呈现最终命中、清除索引中提示
    expect(requests).toEqual([
      { query: '东瑞', archived: 'exclude' },
      { query: '东瑞', archived: 'exclude', continuation: true },
    ])
    expect(getByText('索引完成后命中').textContent).toBe('索引完成后命中')
    expect(queryByText('browser.search.indexing')).toBeNull()
    expect(queryByText('browser.search.empty')).toBeNull()
  })

  it('用户：无实体 border 的 0.4.0 输入卡片读取描边 token 或留空交由 CSS 回退，绝不写入黑色 currentColor', () => {
    // Given jsdom 环境下的 ResizeObserver 兜底与两个无实体 border 的 composer 卡片（一个带描边 token、一个无）
    const prevRO = globalThis.ResizeObserver
    if (typeof prevRO === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    }
    const attachCard = (strokeColor?: string): HTMLElement => {
      const seat = document.querySelector('[data-composer-seat]')!
      const card = document.createElement('div')
      card.style.border = '0px none'
      card.style.borderTopLeftRadius = '16px'
      card.style.borderBottomLeftRadius = '16px'
      card.style.borderBottomRightRadius = '16px'
      card.style.backgroundColor = 'rgb(255, 255, 255)'
      card.style.color = 'rgb(0, 0, 0)'
      if (strokeColor !== undefined) card.style.setProperty('--dsw-elevation-stroke-color', strokeColor)
      Object.defineProperty(card, 'getBoundingClientRect', {
        value: () => ({ width: 320, height: 96, left: 10, right: 330, top: 10, bottom: 106, x: 10, y: 10, toJSON: () => ({}) }),
      })
      seat.appendChild(card)
      return card
    }
    try {
      // When 分别挂载带 --dsw-elevation-stroke-color 与不带该变量的无 border 卡片
      const first = renderPanel({})
      attachCard('rgb(226, 232, 240)')
      const firstHost = document.querySelector('div[data-dshtrading-home-history]') as HTMLElement
      // MutationObserver is async; trigger a fresh mount after card is attached to observe synchronously via adopt()
      first.unmount()
      document.body.innerHTML = ''
      mountComposerSeat()
      attachCard('rgb(226, 232, 240)')
      const withStroke = renderPanel({})
      const withStrokeVal = (document.querySelector('div[data-dshtrading-home-history]') as HTMLElement)
        .style.getPropertyValue('--dshtrading-fusion-border')
      withStroke.unmount()
      document.body.innerHTML = ''
      mountComposerSeat()
      attachCard(undefined)
      const withoutStroke = renderPanel({})
      const withoutStrokeVal = (document.querySelector('div[data-dshtrading-home-history]') as HTMLElement)
        .style.getPropertyValue('--dshtrading-fusion-border')
      withoutStroke.unmount()

      // Then 有描边 token 时取该 token；无描边 token 时不写入 --dshtrading-fusion-border（避免回退成黑色文本色）
      expect(firstHost).not.toBeNull()
      expect(withStrokeVal).toBe('rgb(226, 232, 240)')
      expect(withoutStrokeVal).toBe('')
    } finally {
      if (prevRO === undefined) delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver
      else globalThis.ResizeObserver = prevRO
    }
  })
})
