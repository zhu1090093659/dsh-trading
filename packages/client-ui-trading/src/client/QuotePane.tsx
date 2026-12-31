/**
 * 中栏行情面板（2.4 定稿：中栏恒为行情，对话常驻右侧栏）：
 * 几何 = [自选停靠右缘, 对话列左缘/右缘竖条左缘] 之间的整块区域，
 * 内容复用 MiddleStage（3.0 起中栏 = 视图注册表：行情 | 量化）。
 *
 * 对话列显隐由折叠开关驱动（官方会话 UI 整列移到右侧，审批卡在
 * composer 链随列可见）；轨道宽度 = 用户拖拽值，由 ChatResizeHandle
 * 写 body 内联 --dshtrading-chat-user-w、shell-pad.css 规则 3 消费，
 * 本组件不参与宽度链路（d0dc77e 前曾写 body[data-dshtrading-chat]，已废）。
 *
 * 几何测量：frame（div:has(> [data-shell-overlay])，rtl 后子元素顺序
 * [会话浏览器, 对话列, 工具详情, overlayLayer]）+ 自选停靠面板，
 * ResizeObserver + resize 跟随（对话列轨道经宿主 transition 动画，
 * RO 在动画期间连续重测量）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { currentSessionId } from './current-session.ts'
import { MiddleStage } from './MiddleStage.tsx'
import type { MiddleStageProps } from './MiddleStage.tsx'
import type { Observable, SelectionState, WatchlistGroupsState, Watchlists } from './store.ts'
import type { ChartState } from './chart-state.ts'
import type { ChartSignalState } from './chart-signal-state.ts'
import type { ChartSignalBinding } from '@dshtrading/strategies'
import type { StrategyTranslate } from './chart-signal-compute.ts'
import type { IndicatorMarketScope } from '@dshtrading/indicators'
import type { Instrument, MarketId } from './types.ts'
import css from './quote-pane.module.css'

export interface QuotePaneInjected {
  hooks: {
    selection: Observable<SelectionState>
    chart: Observable<ChartState>
    chartSignals?: Observable<ChartSignalState> | undefined
    watchlists: Observable<Watchlists>
    watchlistGroups: Observable<WatchlistGroupsState>
  }
  setChartSignalGlobal?: ((binding: ChartSignalBinding) => void) | undefined
  setChartSignalSymbol?: ((market: MarketId, symbol: string, binding: ChartSignalBinding) => void) | undefined
  clearChartSignalSymbol?: ((market: MarketId, symbol: string) => void) | undefined
  clearChartSignals?: (() => void) | undefined
  tStrategy?: StrategyTranslate | undefined
  selectInstrument: (instrument: Instrument) => void
  toggleIndicator: (id: string) => void
  setIndicatorParams: (id: string, params: Record<string, number>, scopeKey?: string) => void
  /** 删除某标的的参数覆盖（回退全局 params；缺省由调用方忽略）。 */
  clearIndicatorSymbolParams?: (id: string, scopeKey: string) => void
  /** 按标的可见性（symbol visibility；scopeKey = `${market}:${symbol}`，缺省忽略）。 */
  setIndicatorVisible: (id: string, visible: boolean, scopeKey?: string) => void
  /** 适用范围（scope === undefined 删除该市场条目，落回全部级别应用）。 */
  setIndicatorScope: (id: string, market: MarketId, scope: IndicatorMarketScope | undefined) => void
  /** 全局移除：卸载所有标的上的该指标实例。 */
  removeIndicator: (id: string) => void
  /** 删除自定义指标（issue #30）：桥 DELETE → 注销注册表 + 移除激活实例。 */
  deleteIndicator: (id: string) => Promise<boolean>
}

export type QuotePaneProps =
  PropsRuntime<'shell.overlay'>
  & PropsLocale<'dshtrading.market'>
  & InjectFace<QuotePaneInjected>

interface Rect {
  left: number
  top: number
  width: number
  height: number
}

/**
 * 官方标准位 `useSessions` 的本地结构面：本仓 client 类型程序不含
 * `@deepseek-ai/dsh-api-session-controller` 的 GlobalStandardProps 增补
 * （HomeHistory / ChatResizeHandle 相对同一个洞，见 current-session.ts 头注），
 * 故按结构读取并在此收窄一次——运行期席位由框架注入，恒在场。
 */
type SessionListHook = <TSelected>(selector: (state: SessionListState) => TSelected) => TSelected

function sessionListHookOf(props: QuotePaneProps): SessionListHook {
  return (props as unknown as { useSessions: SessionListHook }).useSessions
}

export function QuotePane(props: QuotePaneProps) {
  const {
    t, useSelection, useChart, useChartSignals, setChartSignalGlobal, setChartSignalSymbol,
    clearChartSignalSymbol, clearChartSignals, tStrategy,
    useWatchlists, useWatchlistGroups, selectInstrument,
    toggleIndicator, setIndicatorParams, clearIndicatorSymbolParams, setIndicatorVisible,
    setIndicatorScope, removeIndicator, deleteIndicator,
  } = props
  const [rect, setRect] = useState<Rect | null>(null)
  // 官方标准位（结构读取，见 sessionListHookOf）。
  const useSessions = sessionListHookOf(props)
  // GUI 实盘审批的会话上下文（官方读法，同 HomeHistory/ChatResizeHandle）：当前主视图
  // 会话 id 即审批要绑定到的 agent 会话；无会话 = 无审批上下文（宿主 fail-closed）。
  // 点击时才读（ref 跟随最新值），避免把提交闭包钉在旧的会话上。
  const sessionId = useSessions((state: SessionListState) => currentSessionId(state))
  const sessionRef = useRef(sessionId)
  useEffect(() => { sessionRef.current = sessionId }, [sessionId])
  const guiSessionId = useCallback(() => sessionRef.current, [])

  useEffect(() => {
    let raf = 0
    const measure = (): void => {
      const frame = document.querySelector<HTMLElement>('div:has(> [data-shell-overlay])')
      if (frame === null) return
      if (frame.scrollLeft !== 0) frame.scrollLeft = 0
      const frameBox = frame.getBoundingClientRect()
      const dockBox = document.querySelector('[data-dshtrading-market-dock]')?.getBoundingClientRect()
      const left = dockBox !== undefined && dockBox.width > 0 ? dockBox.right : frameBox.left

      const chatFolded = document.body.dataset.dshtradingChatFolded === 'on'
      const rightBox = frame.children[1]?.getBoundingClientRect()
      const railBox = document.querySelector('[data-dshtrading-rail]')?.getBoundingClientRect()
      // 定时任务页签激活时面板原位覆盖对话列（轨宽不变，rightBox 测量不受
      // 影响）；仅「折叠 + 任务」组合下面板浮在市场区右缘——此时取面板左缘
      // 为中栏右界。纯轨道位移不触发 ResizeObserver，开合兜底靠下方两个监听。
      const tasksBox = document.querySelector('[data-dshtrading-tasks-panel]')?.getBoundingClientRect()
      const sidebarW = Number.parseFloat(getComputedStyle(frame).getPropertyValue('--dshtrading-sidebar-w'))
      const railRight = railBox !== undefined && railBox.width > 0
        ? railBox.left
        : frameBox.right - (Number.isFinite(sidebarW) && sidebarW > 0 ? sidebarW : 0)
      const fallbackRight = tasksBox !== undefined && tasksBox.width > 0
        ? tasksBox.left
        : railRight

      let right = fallbackRight
      if (!chatFolded) {
        if (rightBox !== undefined && rightBox.width > 0) {
          right = rightBox.left
        } else {
          // 瞬态保护：未折叠时预留对话列空间（380px），避免瞬态铺满覆盖
          right = Math.max(left, fallbackRight - 380)
        }
      }

      setRect({ left, top: frameBox.top, width: Math.max(0, right - left), height: frameBox.height })
    }
    measure()
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(measure)
    })
    const frame = document.querySelector('div:has(> [data-shell-overlay])')
    for (const child of Array.from(frame?.children ?? [])) observer.observe(child)
    if (frame !== null) observer.observe(frame)
    const dock = document.querySelector('[data-dshtrading-market-dock]')
    if (dock !== null) observer.observe(dock)
    // 竖条首帧晚于本组件挂载时，observe 的初始回调保证补一次重测量。
    const rail = document.querySelector('[data-dshtrading-rail]')
    if (rail !== null) observer.observe(rail)

    // 监听主题切换及折叠/任务面板开合状态变化，立即触发重新测量
    const mo = new MutationObserver(() => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(measure)
    })
    if (typeof document !== 'undefined') {
      mo.observe(document.body, {
        attributes: true,
        attributeFilter: ['data-ds-dark-theme', 'data-theme', 'data-dshtrading-chat-folded', 'data-dshtrading-tasks-open'],
      })
    }

    // 轨道开合走宿主 grid-template-columns transition（纯位移不触发上面的
    // ResizeObserver，body 属性突变时动画尚未推进）——过渡结束补一次重测，
    // 中栏矩形贴合滑动终态（transitionend 冒泡到 frame，统一在此收口）。
    // frame 是 Element：transitionend 不在其事件映射里，按 Event 收再断言。
    const onFrameTransition = (event: Event): void => {
      if ((event as TransitionEvent).propertyName === 'grid-template-columns') {
        cancelAnimationFrame(raf)
        raf = requestAnimationFrame(measure)
      }
    }
    frame?.addEventListener('transitionend', onFrameTransition)

    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      mo.disconnect()
      frame?.removeEventListener('transitionend', onFrameTransition)
      window.removeEventListener('resize', measure)
      cancelAnimationFrame(raf)
    }
  }, [])

  if (rect === null) return null

  return (
    <div
      className={css.pane}
      data-dshtrading-quote-pane=""
      style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
    >
      {/* MiddleStage 的 slot 运行时面（viewRequest 等）在面板场景不需要，
          只取 t/两个 store hook 与指标动作。 */}
      <MiddleStage {...({
        t, useSelection, useChart, useChartSignals, setChartSignalGlobal, setChartSignalSymbol,
        clearChartSignalSymbol, clearChartSignals, tStrategy,
        useWatchlists, useWatchlistGroups, selectInstrument,
        toggleIndicator, setIndicatorParams, clearIndicatorSymbolParams, setIndicatorVisible,
        setIndicatorScope, removeIndicator, deleteIndicator, guiSessionId,
      } as MiddleStageProps)} />
    </div>
  )
}
