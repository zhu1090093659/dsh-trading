/**
 * A 股工具箱插件（dsh-trading cn 切片）。
 * @module @dshtrading/kit-cn
 */
import type { Context } from '@deepseek-ai/cordis'
import type Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ChipConcentrationHistory, EtfRescueHistory } from '@dshtrading/api'
import { createApiKeyProvider } from '@dshtrading/api/connector-kit'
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
import {
  CHIP_CONC70_AUX_KEY, CHIP_CONC90_AUX_KEY, CHIP_CONCENTRATION_AUX_KEYS, type AuxSeriesKey, type AuxSeriesMap,
} from '@dshtrading/indicators'
import { aggregateNews, type AggregateNewsOptions } from './news.js'
import { fetchCnFundamentals, renderCnFundamentals } from './fundamentals.js'
import { fetchCnAuctionStrength, fetchCnLimitUpPool } from './sentiment.js'
import { EtfRescueService } from './etf-rescue-service.js'
import { fetchCnChipConcentration } from './chip-concentration.js'

export * from './etf-rescue.js'
export * from './etf-rescue-cache.js'
export * from './etf-rescue-service.js'
export * from './etf-rescue-source.js'
export * from './chip-concentration.js'
export * from './fundamentals.js'
export * from './news.js'
export * from './sentiment.js'

let sharedEtfRescueService: EtfRescueService | undefined

export async function fetchCnEtfRescue(symbol: string): Promise<EtfRescueHistory> {
  sharedEtfRescueService ??= new EtfRescueService()
  return sharedEtfRescueService.getEtfRescue(symbol)
}

/**
 * cn_get_indicators 的外部序列解析缝：只处理筹码集中度的两条冻结 aux 键。
 * 一次调用 fetchCnChipConcentration 拆成 conc90 / conc70 两条 {date, value}；
 * 仅 status==='ready' 且 points 非空给出序列，其它键 / backfilling / 空 points 返回 undefined。
 */
export function createCnChipResolveAux(
  fetcher: (symbol: string) => Promise<ChipConcentrationHistory> = symbol => fetchCnChipConcentration(symbol),
): (keys: readonly AuxSeriesKey[], market: string, symbol: string) => Promise<AuxSeriesMap | undefined> {
  const chipKeys = new Set<string>([CHIP_CONC90_AUX_KEY, CHIP_CONC70_AUX_KEY])
  return async (keys, _market, symbol) => {
    if (keys.length === 0 || !keys.every(key => chipKeys.has(key))) return undefined
    const history = await fetcher(symbol)
    if (history.status !== 'ready' || history.points.length === 0) return undefined
    return {
      [CHIP_CONC90_AUX_KEY]: history.points.map(p => ({ date: p.date, value: p.conc90 })),
      [CHIP_CONC70_AUX_KEY]: history.points.map(p => ({ date: p.date, value: p.conc70 })),
    }
  }
}

const kit = createMarketSkillKit({
  providerName: 'dsh-trading-cn',
  skillsDirUrl: new URL('../assets/skills/', import.meta.url),
  marketSkills: [{
    name: 'cn-risk-checklist',
    description: 'A 股交易风控检查清单：开仓前逐项核对 T+1 交收、涨跌停板与一字板流动性、ST/*ST 退市风险、融资融券门槛、限售与大宗折价。',
    file: 'cn-risk-checklist.md',
  }],
})

export const { provider, providerForSkills } = kit
export type Config = KitConfig
export const Config: Schema<Config> = kitConfigSchema()
export const inject = ['skills', 'tools']
export const name = 'dsh-trading-cn-kit'

export function apply(ctx: Context, config: Config): void {
  registerSkillProvider(ctx, config, providerForSkills)
  const readHithinkApiKey = createApiKeyProvider(ctx, { apiKeyRef: 'HITHINK_FINANCE_API_KEY' }, 'hithink')
  const registerOnce = createKitToolRegistrar(ctx, name)
  registerOnce(createGetNewsTool({ getSources: () => readKitNewsSources(ctx, 'cn') }))
  registerOnce(createGetFundamentalsTool())
  registerOnce(createGetLimitUpPoolTool({ apiKeyProvider: readHithinkApiKey }))
  registerOnce(createGetAuctionStrengthTool({ apiKeyProvider: readHithinkApiKey }))
  const marketData = resolveKitMarketData(ctx, 'cn', 'tradingCnMarketData')
  if (marketData !== undefined) registerOnce(createGetIndicatorsTool({
    marketData,
    market: 'cn',
    resolveAux: createCnChipResolveAux(),
    resolveAuxKeys: CHIP_CONCENTRATION_AUX_KEYS,
  }))
  registerKitNewsAggregator(ctx, 'cn', aggregateNews, 'kit-cn news registration')
}

export function createGetNewsTool(toolOptions: { getSources?: () => readonly string[] | undefined } = {}) {
  const description =
    'Get recent China A-share news, announcements and macro updates from Eastmoney, newest-first, each item with source, publish time and link. '
    + 'Without symbol: market-wide fast-news feed (default 24h window). '
    + 'With symbol (e.g. 600519 / 000001): also per-symbol news from Eastmoney search (relevance-ranked, up to 7 days back) plus per-symbol announcements. '
    + 'Metadata only, never article bodies. No credentials required.'
  return defineTool({
    name: 'cn_get_news',
    description,
    parameters: {
      symbol: { type: 'string', description: 'Optional A-share code (market-canonical, e.g. 600519 / 000001 / 600519.SH). Adds per-symbol news (Eastmoney news search, up to 7-day lookback) and per-symbol announcements; the market-wide feed is still included.' },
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
      return formatNewsToolResult('cn_get_news', await aggregateNews(options), {
        symbol: options.symbol,
        windowHours: options.windowHours,
      })
    },
  })
}

export function createGetFundamentalsTool(options: { fetch?: typeof globalThis.fetch; skipCache?: boolean } = {}) {
  return defineTool({
    name: 'cn_get_fundamentals',
    description:
      'Get fundamental valuation and financial indicators for China A-share stocks (Total Market Cap, Float Market Cap, Dynamic P/E, Trailing P/E, P/B, Dividend Yield, Turnover Rate, Amplitude, 52-Week Range, Industry/Sector) via Tencent public market quote API. Accepts market-canonical code (e.g. 600519.SS, 000001.SZ) or 6-digit code (600519). No credentials required.',
    parameters: {
      symbol: { type: 'string', required: true, description: 'A-share stock symbol or code, market-canonical vocabulary, e.g. 600519.SS, 000001.SZ, 600519, 000001' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(raw) {
      const args = (raw ?? {}) as { symbol?: unknown }
      const symbol = typeof args.symbol === 'string' ? args.symbol.trim() : ''
      if (!symbol) throw new Error('cn_get_fundamentals: symbol parameter is required (e.g. 600519.SS or 600519)')
      const result = await fetchCnFundamentals({
        symbol,
        ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        skipCache: options.skipCache ?? (options.fetch !== undefined),
      })
      return renderCnFundamentals(result, symbol)
    },
  })
}

export function createGetLimitUpPoolTool(options: { fetch?: typeof globalThis.fetch; apiKeyProvider?: () => string | undefined } = {}) {
  return defineTool({
    name: 'cn_get_limit_up_pool',
    description:
      'Get the A-share limit-up pool for the current trading day: consecutive-board ladder, sealed order amount and the theme reason '
      + 'behind each limit-up (Hithink source). Requires the Hithink API key in Settings → Trading, or the HITHINK_FINANCE_API_KEY '
      + 'environment variable.',
    parameters: {
      page: { type: 'number', description: 'Page number, default 1.' },
      size: { type: 'number', description: 'Rows per page, default 50.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(raw) {
      const args = (raw ?? {}) as { page?: number; size?: number }
      try {
        const pool = await fetchCnLimitUpPool(
          { ...(args.page !== undefined ? { page: args.page } : {}), ...(args.size !== undefined ? { size: args.size } : {}) },
          { ...(options.fetch !== undefined ? { fetchImpl: options.fetch } : {}), ...(options.apiKeyProvider !== undefined ? { apiKeyProvider: options.apiKeyProvider } : {}) },
        )
        if (pool.length === 0) return 'cn_get_limit_up_pool: 当前无涨停条目或非交易时间。'
        return [
          `A 股涨停池共 ${pool.length} 只股票（按涨停时间排序）：`,
          ...pool.map(p => `- ${p.name} (${p.symbol}): 现价 ￥${p.price} (+${p.changePercent}%), ${p.consecutiveBoards ?? 1} 连板, 封单 ￥${((p.limitOrderAmount ?? 0) / 100000000).toFixed(2)} 亿, 原因: ${p.sectorConcept ?? '无'}`),
        ].join('\n')
      } catch (err) {
        return `cn_get_limit_up_pool 获取失败: ${err instanceof Error ? err.message : String(err)}`
      }
    },
  })
}

export function createGetAuctionStrengthTool(options: { fetch?: typeof globalThis.fetch; apiKeyProvider?: () => string | undefined } = {}) {
  return defineTool({
    name: 'cn_get_auction_strength',
    description:
      'Get one A-share symbol\'s opening call-auction matched volume, unmatched amount and strength baseline (Hithink source). Requires the '
      + 'Hithink API key in Settings → Trading, or the HITHINK_FINANCE_API_KEY environment variable.',
    parameters: {
      symbol: { type: 'string', required: true, description: 'A-share symbol, e.g. 600519.SH or 600519.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(raw) {
      const args = (raw ?? {}) as { symbol?: unknown }
      const symbol = typeof args.symbol === 'string' ? args.symbol.trim() : ''
      if (!symbol) throw new Error('cn_get_auction_strength: symbol parameter is required')
      try {
        const auction = await fetchCnAuctionStrength(
          symbol,
          { ...(options.fetch !== undefined ? { fetchImpl: options.fetch } : {}), ...(options.apiKeyProvider !== undefined ? { apiKeyProvider: options.apiKeyProvider } : {}) },
        )
        if (!auction) return `cn_get_auction_strength: 暂无 ${symbol} 集合竞价快照数据（非竞价时间或未配置同花顺 API Key）。`
        return [
          `标的 ${auction.symbol} 集合竞价快照：`,
          `- 匹配价格: ￥${auction.matchPrice ?? 'N/A'}`,
          `- 匹配数量: ${auction.matchVolume ?? 'N/A'} 股`,
          `- 未匹配数量: ${auction.unmatchedVolume ?? 'N/A'} 股 (${auction.unmatchedSide === 'buy' ? '买单多' : '卖单多'})`,
          `- 竞价强弱指数: ${auction.strengthIndex ?? 'N/A'}`,
          `- 竞价阶段: ${auction.stage ?? 'N/A'}`,
        ].join('\n')
      } catch (err) {
        return `cn_get_auction_strength 获取失败: ${err instanceof Error ? err.message : String(err)}`
      }
    },
  })
}
