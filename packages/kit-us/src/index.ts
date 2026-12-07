/**
 * US 工具箱插件（dsh-trading us 切片）。
 * @module @dshtrading/kit-us
 */
import type { Context } from '@deepseek-ai/cordis'
import type Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  createKitToolRegistrar,
  createMarketSkillKit,
  DEFAULT_NEWS_LIMIT,
  DEFAULT_NEWS_WINDOW_HOURS,
  formatNewsToolResult,
  readKitNewsSources,
  registerKitNewsAggregator,
  resolveKitMarketData,
} from '@dshtrading/base/kit-helpers'
import { kitConfigSchema, registerSkillProvider, type KitConfig } from '@dshtrading/base/role-skills'
import { createGetIndicatorsTool } from '@dshtrading/indicators/tool'
import { aggregateNews, type AggregateNewsOptions } from './news.js'
import { fetchUsFundamentals, renderUsFundamentals } from './fundamentals.js'

export * from './fundamentals.js'
export * from './news.js'

const kit = createMarketSkillKit({
  providerName: 'dsh-trading-us',
  skillsDirUrl: new URL('../assets/skills/', import.meta.url),
  marketSkills: [{
    name: 'us-risk-checklist',
    description: '美股交易风控检查清单：开仓前逐项核对盘前盘后流动性、熔断与停牌、做空规则、T+1 与 PDT 日内限制、财报跳空风险。',
    file: 'us-risk-checklist.md',
  }],
})

export const { provider, providerForSkills } = kit
export type Config = KitConfig
export const Config: Schema<Config> = kitConfigSchema()
export const inject = ['skills', 'tools']
export const name = 'dsh-trading-us-kit'

export function apply(ctx: Context, config: Config): void {
  registerSkillProvider(ctx, config, providerForSkills)
  const registerOnce = createKitToolRegistrar(ctx, name)
  registerOnce(createGetNewsTool({ getSources: () => readKitNewsSources(ctx, 'us') }))
  registerOnce(createGetFundamentalsTool())
  const marketData = resolveKitMarketData(ctx, 'us', 'tradingUsMarketData')
  if (marketData !== undefined) registerOnce(createGetIndicatorsTool({ marketData, market: 'us' }))
  registerKitNewsAggregator(ctx, 'us', aggregateNews, 'kit-us news registration')
}

export function createGetNewsTool(toolOptions: { getSources?: () => readonly string[] | undefined } = {}) {
  const description =
    'Get recent US stock market news from Yahoo Finance RSS and CNBC RSS feeds. '
    + 'Aggregates and sorts newest-first; each item carries source name, publish time and a link for traceability. '
    + 'Optionally filter by symbol (e.g. AAPL, TSLA, NVDA) and by a time window. '
    + 'Source failures are tolerated and reported instead of failing the whole call. No credentials required.'
  return defineTool({
    name: 'us_get_news',
    description,
    parameters: {
      symbol: { type: 'string', description: 'Optional US stock symbol to filter by (e.g. AAPL, TSLA, NVDA). Matched against item titles.' },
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
      return formatNewsToolResult('us_get_news', await aggregateNews(options), {
        symbol: options.symbol,
        windowHours: options.windowHours,
      })
    },
  })
}

export function createGetFundamentalsTool(options: { fetch?: typeof globalThis.fetch } = {}) {
  return defineTool({
    name: 'us_get_fundamentals',
    description:
      'Get fundamental valuation and financial indicators for US stocks (Market Cap, Trailing P/E, Forward P/E, P/B, Dividend Yield, Beta, 52-Week High/Low, EPS, 50-Day & 200-Day Moving Averages) via Stooq public equity data. Accepts market-canonical symbol (e.g. AAPL.US, TSLA.US) or pure ticker (AAPL, TSLA). No credentials required.',
    parameters: {
      symbol: { type: 'string', required: true, description: 'US stock symbol or ticker, market-canonical vocabulary, e.g. AAPL.US, TSLA.US, AAPL, TSLA' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(raw) {
      const args = (raw ?? {}) as { symbol?: unknown }
      const symbol = typeof args.symbol === 'string' ? args.symbol.trim() : ''
      if (!symbol) throw new Error('us_get_fundamentals: symbol parameter is required (e.g. AAPL.US or AAPL)')
      return renderUsFundamentals(await fetchUsFundamentals({ symbol, fetch: options.fetch }), symbol)
    },
  })
}
