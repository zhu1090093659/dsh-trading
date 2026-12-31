/**
 * 中栏舞台：中栏 = 视图注册表 + 顶部切换条（行情 | 策略 | 知识库 | …）。
 *
 * 视图注册表是中栏的开放扩展点（issue #34 / P5）：quote 视图由 shell 自注册
 * 到 registry；策略/知识视图由 client-ui-strategies / client-ui-knowledge 经
 * tradingStageViews 服务注册。任何 client 插件 inject 该服务 register 即新增
 * 中栏 tab。同一时刻仅挂载活动视图（切换即卸载，图表态由 store/localStorage
 * 承接，后台视图零渲染开销）。
 */
import { useState, useSyncExternalStore } from 'react'
import type { ComponentType } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { readJson, writeJson } from './store.ts'
import { MULTI_QUOTE_STAGE_VIEW_ID, RESERVED_STAGE_VIEW_ID, stageViews } from './stage-views.ts'
import { QuoteStage, type QuoteStageProps } from './QuoteStage.tsx'
import { MultiQuoteStage } from './MultiQuoteStage.tsx'
import type { MarketLocaleKey } from './contract.ts'
import type { ChartState } from './chart-state.ts'
import type { ChartSignalState } from './chart-signal-state.ts'
import type { ChartSignalBinding } from '@dshtrading/strategies'
import type { StrategyTranslate } from './chart-signal-compute.ts'
import type { Observable, SelectionState, WatchlistGroupsState, Watchlists } from './store.ts'
import type { IndicatorMarketScope } from '@dshtrading/indicators'
import type { Instrument, MarketId } from './types.ts'
import type { GuiApprovalContextProps } from './gui-approval.ts'
import css from './stage.module.css'

/** 插件视图的注册 definition 形状（quote 由 shell 内建，不走此面）。 */
export interface MiddleViewDefinition {
  id: string
  titleKey: MarketLocaleKey
  order?: number
  render: ComponentType<import('./stage-views.ts').StageViewProps>
}

const STAGE_KEY = 'dshtrading.stage.v1'

function isRegisteredView(raw: unknown): boolean {
  return typeof raw === 'string' && stageViews.get(raw) !== undefined
}

function readStageView(): string {
  const raw = readJson<unknown>(STAGE_KEY, 'quote')
  // 持久化值指向未安装的插件视图（卸载场景）→ 回落 quote。
  return isRegisteredView(raw) ? raw as string : 'quote'
}

function writeStageView(view: string): void {
  writeJson(STAGE_KEY, view)
}

/** Registration-side business face. */
export interface MiddleStageInjected {
  hooks: {
    selection: Observable<SelectionState>
    chart: Observable<ChartState>
    chartSignals?: Observable<ChartSignalState> | undefined
  }
  setChartSignalGlobal?: ((binding: ChartSignalBinding) => void) | undefined
  setChartSignalSymbol?: ((market: MarketId, symbol: string, binding: ChartSignalBinding) => void) | undefined
  clearChartSignalSymbol?: ((market: MarketId, symbol: string) => void) | undefined
  clearChartSignals?: (() => void) | undefined
  tStrategy?: StrategyTranslate | undefined
  toggleIndicator: (id: string) => void
  setIndicatorParams: (id: string, params: Record<string, number>, scopeKey?: string) => void
  clearIndicatorSymbolParams?: (id: string, scopeKey: string) => void
  /** 按标的可见性（symbol visibility；scopeKey = `${market}:${symbol}`，缺省忽略）。 */
  setIndicatorVisible: (id: string, visible: boolean, scopeKey?: string) => void
  /** 适用范围（scope === undefined 删除该市场条目，落回全部级别应用）。 */
  setIndicatorScope: (id: string, market: MarketId, scope: IndicatorMarketScope | undefined) => void
  /** 全局移除：卸载所有标的上的该指标实例。 */
  removeIndicator: (id: string) => void
  /** 删除自定义指标（issue #30，透传给 QuoteStage 指标选择器）。 */
  deleteIndicator: (id: string) => Promise<boolean>
}

export type MiddleStageProps =
  PropsRuntime<'shell.overlay'>
  & PropsLocale<'dshtrading.market'>
  & InjectFace<MiddleStageInjected>
  /** GUI 实盘审批的会话读面（QuotePane 从官方 client context 解出后透传）。 */
  & GuiApprovalContextProps
  & {
    useWatchlists?: (<TSelected>(selector: (state: Watchlists) => TSelected) => TSelected) | undefined
    useWatchlistGroups?: (<TSelected>(selector: (state: WatchlistGroupsState) => TSelected) => TSelected) | undefined
    selectInstrument?: ((instrument: Instrument) => void) | undefined
  }

export function MiddleStage({
  t, useSelection, useChart, useChartSignals, setChartSignalGlobal, setChartSignalSymbol,
  clearChartSignalSymbol, clearChartSignals, tStrategy,
  useWatchlists, useWatchlistGroups, selectInstrument,
  toggleIndicator, setIndicatorParams, clearIndicatorSymbolParams, setIndicatorVisible,
  setIndicatorScope, removeIndicator, deleteIndicator, guiSessionId,
}: MiddleStageProps) {
  // 名册响应式：registry 版本号驱动 tab 条重渲染；当前视图是普通 state
  // （readStageView 净化 localStorage 脏值）。
  useSyncExternalStore(stageViews.subscribe, stageViews.getVersion)
  const [view, setView] = useState<string>(readStageView)

  const switchView = (next: string): void => {
    setView(next)
    writeStageView(next)
  }

  const openSingleQuote = (instrument: Instrument): void => {
    selectInstrument?.(instrument)
    switchView(RESERVED_STAGE_VIEW_ID)
  }

  return (
    <div className={css.root} data-dshtrading-middle-stage="">
      <div className={css.tabs} role="tablist" aria-label="stage">
        {stageViews.list().map(definition => (
          <button
            key={definition.id}
            type="button"
            role="tab"
            aria-selected={definition.id === view}
            className={css.tab}
            data-active={definition.id === view ? 'true' : undefined}
            onClick={() => { switchView(definition.id) }}
          >
            {t(definition.titleKey)}
          </button>
        ))}
      </div>
      {/* 视图互斥挂载：切走即卸载（图表重建成本 < 双图常驻的内存/重绘成本）。
          prop 面沿用 QuotePane→QuoteStage 的 inject 传递约定（cast 收敛在边界）。
          quote 与 multi-quote 视图 = shell 内建（MiddleStage 直引——需要中栏全局
          selection/watchlists/指标动作面）；插件视图走 definition.render(props)。 */}
      {view === RESERVED_STAGE_VIEW_ID ? (
        <QuoteStage {...({ t, useSelection, useChart, useChartSignals, setChartSignalGlobal, setChartSignalSymbol, clearChartSignalSymbol, clearChartSignals, tStrategy, toggleIndicator, setIndicatorParams, clearIndicatorSymbolParams, setIndicatorVisible, setIndicatorScope, removeIndicator, deleteIndicator, guiSessionId } as unknown as QuoteStageProps)} />
      ) : view === MULTI_QUOTE_STAGE_VIEW_ID ? (
        <MultiQuoteStage
          t={t}
          useSelection={useSelection}
          useWatchlists={useWatchlists}
          useWatchlistGroups={useWatchlistGroups}
          onOpenSingleQuote={openSingleQuote}
        />
      ) : (
        (() => {
          const definition = stageViews.get(view)
          if (definition === undefined) return null
          const View = definition.render
          return <View t={t} view={view} />
        })()
      )}
    </div>
  )
}