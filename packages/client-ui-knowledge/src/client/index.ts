/**
 * client-ui-knowledge, browser half (issue #34 / P5 拆包).
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { createElement, type ComponentType } from 'react'
import { KnowledgeView } from './KnowledgeView.tsx'
import type { KnowledgeLocaleKey } from './contract.ts'
import './contract.ts'
import { en, zh } from './locales.ts'

const NS = 'dshtrading.knowledge'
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
  fetchKnowledgeCards(): Promise<Array<Record<string, unknown>>>
  subscribeTradingEvents(handlers: Record<string, () => void>): () => void
  importKnowledgeBundle(input: { mode: 'skip' | 'overwrite'; bundle: string }): Promise<{
    ok: boolean
    created: number
    updated: number
    skipped: number
    error?: string
  }>
}

interface LocaleServiceLike {
  bind(ns: string): (key: KnowledgeLocaleKey) => string
  register(ns: string, dicts: { zh: Record<string, string>; en: Record<string, string> }): () => void
}

export function apply(ctx: ClientContext): void {
  const locale = (ctx as unknown as { locale: LocaleServiceLike }).locale
  const t = locale.bind(NS)
  ctx.effect(() => locale.register(NS, { zh, en }), 'dsh-trading-knowledge-view: dictionaries')

  ctx.inject(['tradingStageViews', 'tradingBridge'] as never, (scope) => {
    const faces = scope as unknown as { tradingStageViews: StageViewsService; tradingBridge: BridgeService }
    // Stable bridge identity created once per inject scope (prevents BUG-049 fetch storm).
    const bridge = {
      fetchKnowledgeCards: () => faces.tradingBridge.fetchKnowledgeCards() as never,
      subscribeTradingEvents: (handlers: { knowledge?: () => void }) =>
        faces.tradingBridge.subscribeTradingEvents(handlers as Record<string, () => void>),
      importKnowledgeBundle: (input: { mode: 'skip' | 'overwrite'; bundle: string }) =>
        faces.tradingBridge.importKnowledgeBundle(input),
    }
    faces.tradingStageViews.register({
      id: 'knowledge',
      titleKey: 'stage.knowledge',
      order: 20,
      render: () => createElement(KnowledgeView, { t, bridge }),
    })
  })
}
