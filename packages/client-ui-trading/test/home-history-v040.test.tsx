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
import { HomeHistory } from '../src/client/HomeHistory.tsx'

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
})
