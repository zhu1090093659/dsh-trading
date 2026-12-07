/**
 * HK 工具箱插件（dsh-trading hk 切片）。
 * @module @dshtrading/kit-hk
 */
import type { Context } from '@deepseek-ai/cordis'
import type Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  createKitToolRegistrar,
  createMarketSkillKit,
  DEFAULT_NEWS_LIMIT,
  DEFAULT_NEWS_WINDOW_HOURS,
  readKitNewsSources,
  registerKitNewsAggregator,
  renderNewsItem,
  resolveKitMarketData,
} from '@dshtrading/base/kit-helpers'
import { kitConfigSchema, registerSkillProvider, type KitConfig } from '@dshtrading/base/role-skills'
import { createGetIndicatorsTool } from '@dshtrading/indicators/tool'
import { aggregateNews, type AggregateNewsOptions } from './news.js'
import { fetchHkFundamentals, renderHkFundamentals } from './fundamentals.js'

export * from './fundamentals.js'
export * from './news.js'

const kit = createMarketSkillKit({
  providerName: 'dsh-trading-hk',
  skillsDirUrl: new URL('../assets/skills/', import.meta.url),
  marketSkills: [{
    name: 'hk-risk-checklist',
    description: '港股交易风控检查清单：开仓前逐项核对 T+0 回转与无涨跌幅限制、碎股（board lot）与手数、供股/配股摊薄、窝轮牛熊证杠杆与强制收回、港元汇率与港股通差异。',
    file: 'hk-risk-checklist.md',
  }],
})

export const { provider, providerForSkills } = kit
export type Config = KitConfig
export const Config: Schema<Config> = kitConfigSchema()
export const inject = ['skills', 'tools']
export const name = 'dsh-trading-hk-kit'

export function apply(ctx: Context, config: Config): void {
  registerSkillProvider(ctx, config, providerForSkills)
  const registerOnce = createKitToolRegistrar(ctx, name)
  registerOnce(createGetNewsTool({ getSources: () => readKitNewsSources(ctx, 'hk') }))
  registerOnce(createGetFundamentalsTool())
  const marketData = resolveKitMarketData(ctx, 'hk', 'tradingHkMarketData')
  if (marketData !== undefined) registerOnce(createGetIndicatorsTool({ marketData, market: 'hk' }))
  registerKitNewsAggregator(ctx, 'hk', aggregateNews, 'kit-hk news registration')
}

export function createGetNewsTool(toolOptions: { getSources?: () => readonly string[] | undefined } = {}) {
  const description =
    'Get recent Hong Kong stock news from the Eastmoney fast-news HK column, filtered to HK-relevant items (HKEX marketId=116 or HK keywords). '
    + 'DEGRADED SOURCE — Eastmoney is a unified CN feed; HK coverage is PARTIAL (news without an HK code or keyword is missed), not a dedicated HK source. '
    + 'Each item carries source (东方财富), time and link; metadata only, never article bodies. '
    + 'Optional symbol filter (e.g. 00700 / 00700.HK) and window; no credentials required.'
  return defineTool({
    name: 'hk_get_news',
    description,
    parameters: {
      symbol: { type: 'string', description: 'Optional symbol to filter by, market-canonical vocabulary, e.g. 00700 or 00700.HK (Tencent). Best-effort matched against HK-listed stock codes.' },
      windowHours: { type: 'number', description: `Only keep items published within the last N hours (1-168, default ${DEFAULT_NEWS_WINDOW_HOURS}).`, default: DEFAULT_NEWS_WINDOW_HOURS },
      limit: { type: 'number', description: `Max items to return (1-50, default ${DEFAULT_NEWS_LIMIT}).`, default: DEFAULT_NEWS_LIMIT },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(raw) {
      const args = (raw ?? {}) as { symbol?: unknown; windowHours?: unknown; limit?: unknown }
      const options: AggregateNewsOptions = {
        symbol: typeof args.symbol === 'string' ? args.symbol : undefined,
        windowHours: typeof args.windowHours === 'number' ? args.windowHours : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
        sources: toolOptions.getSources?.(),
      }
      const { items, unavailable } = await aggregateNews(options)
      if (items.length === 0 && unavailable.length === 0) {
        return 'hk_get_news: no news items found within the requested window (degraded source: Eastmoney HK column may have no HK-relevant items in-window).'
      }
      const symbolNote = options.symbol ? ` symbol=${options.symbol.trim()}` : ''
      const lines = [
        `hk_get_news — ${items.length} item(s)${symbolNote}, window=${options.windowHours ?? DEFAULT_NEWS_WINDOW_HOURS}h (newest-first; DEGRADED — Eastmoney HK column, partial HK coverage):`,
        ...items.map(renderNewsItem),
      ]
      if (unavailable.length > 0) lines.push('  (source(s) unavailable this call: ' + unavailable.join('; ') + ')')
      return lines.join('\n')
    },
  })
}

export function createGetFundamentalsTool(options: { fetch?: typeof globalThis.fetch } = {}) {
  return defineTool({
    name: 'hk_get_fundamentals',
    description:
      'Get fundamental valuation and financial indicators for Hong Kong stocks (Total Market Cap, Float Market Cap, Dynamic P/E, Trailing P/E, P/B, Dividend Yield, Turnover Rate, Amplitude, Turnover Value, 52-Week Range) via Tencent HK public market quote API. Accepts market-canonical code (e.g. 00700.HK) or 1-5 digit code (700, 00700). No credentials required.',
    parameters: {
      symbol: { type: 'string', required: true, description: 'Hong Kong stock symbol or code, market-canonical vocabulary, e.g. 00700.HK, 09988.HK, 00700, 700' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(raw) {
      const args = (raw ?? {}) as { symbol?: unknown }
      const symbol = typeof args.symbol === 'string' ? args.symbol.trim() : ''
      if (!symbol) throw new Error('hk_get_fundamentals: symbol parameter is required (e.g. 00700.HK or 00700)')
      return renderHkFundamentals(await fetchHkFundamentals({ symbol, fetch: options.fetch }), symbol)
    },
  })
}
