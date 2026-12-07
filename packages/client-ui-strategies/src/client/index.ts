/**
 * client-ui-strategies browser half: registers the 'strategy' stage view and
 * tool.call.toolview cards (strategy_backtest, strategy_author).
 */
import { createElement, type ComponentType } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ToolCallOwnerProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import { StrategyView } from './StrategyView.tsx'
import { StrategyBacktestCard, StrategyAuthorCard } from './toolview.tsx'
import type { StrategyEditorSaveInput } from './StrategyEditor.tsx'
import type { ScreenerEditorSaveInput } from './ScreenerEditor.tsx'
import './contract.ts'
import { en, zh } from './locales.ts'

const NS = 'dshtrading.strategies'
export const inject = ['slots', 'locale']

interface StageViewsService {
  register(definition: {
    id: string
    titleKey: string
    order?: number
    render: ComponentType<{ t: (key: string) => string; view: string }>
  }): void
}

interface BridgeService {
  fetchKlines(market: string, symbol: string, interval: string, limit: number): Promise<unknown[]>
  fetchCustomStrategies(): Promise<Array<Record<string, unknown>>>
  fetchSymbols(market: string): Promise<Array<{ symbol: string; name?: string }>>
  subscribeTradingEvents(handlers: Record<string, () => void>): () => void
  saveCustomStrategy?(input: StrategyEditorSaveInput): Promise<{ ok: true } | { ok: false; reason: string } | null>
  deleteCustomStrategy?(id: string): Promise<boolean>
  resetStrategy?(id: string): Promise<{ ok: boolean; changed: boolean } | null>
  fetchStrategyTombstones?(): Promise<string[]>
  fetchCustomScreeners?(): Promise<Array<Record<string, unknown>>>
  saveCustomScreener?(input: ScreenerEditorSaveInput): Promise<{ ok: true } | { ok: false; reason: string } | null>
  deleteCustomScreener?(id: string): Promise<boolean>
  resetScreener?(id: string): Promise<{ ok: boolean; changed: boolean } | null>
}

export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-trading-strategies-view: dictionaries')

  ctx.inject(['tradingStageViews', 'tradingBridge'] as never, (scope) => {
    const { tradingStageViews, tradingBridge: tb } = scope as unknown as {
      tradingStageViews: StageViewsService
      tradingBridge: BridgeService
    }
    const bridge = {
      fetchKlines: (m: string, s: string, i: string, l: number) => tb.fetchKlines(m, s, i, l) as never,
      fetchCustomStrategies: () => tb.fetchCustomStrategies() as never,
      fetchSymbols: (m: string) => tb.fetchSymbols(m) as never,
      subscribeTradingEvents: (h: Record<string, () => void>) => tb.subscribeTradingEvents(h),
      saveCustomStrategy: tb.saveCustomStrategy?.bind(tb),
      deleteCustomStrategy: tb.deleteCustomStrategy?.bind(tb),
      resetStrategy: tb.resetStrategy?.bind(tb),
      fetchStrategyTombstones: tb.fetchStrategyTombstones?.bind(tb),
      fetchCustomScreeners: tb.fetchCustomScreeners?.bind(tb),
      saveCustomScreener: tb.saveCustomScreener?.bind(tb),
      deleteCustomScreener: tb.deleteCustomScreener?.bind(tb),
      resetScreener: tb.resetScreener?.bind(tb),
    }
    tradingStageViews.register({
      id: 'strategy',
      titleKey: 'stage.strategy',
      order: 10,
      render: (props) => createElement(StrategyView, {
        t: t as unknown as (key: string) => string,
        view: props.view,
        bridge,
      }),
    })
  })

  for (const [key, Comp] of [['strategy_backtest', StrategyBacktestCard], ['strategy_author', StrategyAuthorCard]] as const) {
    ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
      name: 'tool.call.toolview',
      key,
      locale: NS,
    }, Comp as unknown as ComponentType<ToolCallOwnerProps & { t: (key: string) => string }>))
  }
}
