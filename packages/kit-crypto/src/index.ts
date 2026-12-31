/**
 * Crypto 工具箱插件（dsh-trading crypto 切片）。
 * @module @dshtrading/kit-crypto
 */
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { BUNDLED_SKILL_RANK, type SkillCandidate, type SkillDefinition, type SkillProvider } from '@deepseek-ai/dsh-skill'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { registerToolIfAbsent, type DerivativesData, type DerivativesHistory, type MarketDataService } from '@dshtrading/api'
import { resolveContextService } from '@dshtrading/api/connector-kit'
import { aggregateNews, deriveSymbolTokens, type AggregateNewsOptions } from './news.js'
import { derivativesFailure, fetchCryptoDerivatives, normalizeBinanceFuturesSymbol, renderDerivativesData } from './derivatives.js'
import { fetchCryptoFundamentals, renderCryptoFundamentals } from './fundamentals.js'

export * from './fundamentals.js'
export * from './derivatives.js'
export * from './news.js'

const PROVIDER_NAME = 'dsh-trading-crypto'
type BundledSkillCandidate = SkillCandidate & { readonly path: string; readonly locator: URL }

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u

/** 内联最小 frontmatter 解析（kit-crypto 不依赖 yaml/base）：读取 name/description 并剥离正文。 */
function parseSkillDocument(raw: string, filePath: string): { name: string; description: string; content: string } {
  const match = FRONTMATTER_RE.exec(raw)
  if (match?.[1] === undefined) throw new Error(`[${PROVIDER_NAME}] ${filePath} has no YAML frontmatter`)
  const fields: Record<string, string> = {}
  for (const line of match[1].split(/\r?\n/u)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/u.exec(line)
    if (kv?.[1] === undefined) continue
    fields[kv[1]] = (kv[2] ?? '').trim().replace(/^(['"])(.*)\1$/u, '$2')
  }
  const skillName = fields.name ?? ''
  const description = fields.description ?? ''
  if (skillName.length === 0) throw new Error(`[${PROVIDER_NAME}] ${filePath} frontmatter missing name`)
  if (description.length === 0) throw new Error(`[${PROVIDER_NAME}] ${filePath} frontmatter missing description`)
  return { name: skillName, description, content: raw.slice(match[0].length).trim() }
}

function loadCryptoSkillCandidate(skillName: string): BundledSkillCandidate {
  const dirUrl = new URL(`../assets/skills/${skillName}/`, import.meta.url)
  const locator = new URL('SKILL.md', dirUrl)
  const skillPath = fileURLToPath(locator)
  const parsed = parseSkillDocument(readFileSync(locator, 'utf8'), skillPath)
  if (parsed.name !== skillName) {
    throw new Error(`[${PROVIDER_NAME}] ${skillPath} frontmatter name "${parsed.name}" does not match "${skillName}"`)
  }
  return {
    name: parsed.name,
    description: parsed.description,
    invocation: { modelInvocable: true, userInvocable: true },
    provider: PROVIDER_NAME,
    source: 'bundled',
    path: skillPath,
    resourceBase: { kind: 'directory', path: fileURLToPath(dirUrl) },
    rank: BUNDLED_SKILL_RANK,
    locator,
  }
}

const SKILL_CANDIDATES: BundledSkillCandidate[] = [loadCryptoSkillCandidate('crypto-instrument-analysis')]

export const provider: SkillProvider = {
  name: PROVIDER_NAME,
  list: () => Promise.resolve(SKILL_CANDIDATES),
  async get(candidate): Promise<SkillDefinition> {
    const target = SKILL_CANDIDATES.find((c) => c.name === candidate.name) ?? SKILL_CANDIDATES[0]!
    const parsed = parseSkillDocument(await readFile(target.locator, 'utf8'), target.path)
    return {
      name: target.name,
      description: parsed.description,
      invocation: target.invocation,
      provider: target.provider,
      source: target.source,
      path: target.path,
      resourceBase: target.resourceBase,
      content: parsed.content,
    }
  },
}

export interface Config {
  dryRun: boolean
  liveTrading: boolean
  skills?: string[] | null
}

export const Config: Schema<Config> = Schema.object({
  dryRun: Schema.boolean().default(true),
  liveTrading: Schema.boolean().default(false),
  skills: Schema.union([Schema.array(Schema.string()), Schema.const(null)]).default(null),
})

export const inject = ['skills', 'tools']
export const name = 'dsh-trading-crypto-kit'

const FUNDING_RATE_URL = 'https://fapi.binance.com/fapi/v1/fundingRate'
const SYMBOL_PATTERN = /^[A-Z0-9]{4,20}$/
const DEFAULT_FUNDING_LIMIT = 3
const MAX_FUNDING_LIMIT = 1000
const DEFAULT_NEWS_WINDOW_HOURS = 24
const DEFAULT_NEWS_LIMIT = 20

interface FundingRateRecord { symbol: string; fundingTime: number; fundingRate: string; markPrice?: string }
interface CryptoMarketDataRegistry { active(market: string): { provider: string; service: MarketDataService } | undefined }

export function providerForSkills(allowed?: readonly string[] | null): SkillProvider {
  if (!allowed) return provider
  const unknown = allowed.filter((s) => !SKILL_CANDIDATES.some((c) => c.name === s))
  if (unknown.length > 0) throw new Error(`[${PROVIDER_NAME}] unknown skills in whitelist: ${unknown.join(', ')}`)
  const active = SKILL_CANDIDATES.filter((c) => allowed.includes(c.name))
  return {
    name: provider.name,
    list: () => Promise.resolve(active),
    async get(candidate, options) {
      if (!active.some((c) => c.name === candidate.name)) throw new Error(`[${PROVIDER_NAME}] skill not in whitelist: ${candidate.name}`)
      return provider.get(candidate, options)
    },
  }
}

export function apply(ctx: Context, config: Config): void {
  ctx.skills.registerProvider(() => providerForSkills(config.skills))
  const tools = ctx.tools as unknown as { register(definition: { name: string }): unknown; get(name: string): { name: string } | undefined }
  const registerOnce = (tool: ReturnType<typeof defineTool>): void => {
    registerToolIfAbsent(tools, tool, () => {
      ctx.logger(name).info(`[${name}] tool %s already registered by another provider — skipped (mutual exclusion)`, tool.name)
    })
  }
  const getRouter = () => resolveContextService<{ newsKey?: () => string | undefined; newsSources?: (m: string) => readonly string[] | undefined }>(ctx, 'tradingMarketRouter')
  const getRegistry = () => resolveContextService<CryptoMarketDataRegistry>(ctx, 'tradingMarketDataRegistry')

  registerOnce(createFundingRateTool())
  registerOnce(createGetNewsTool({ cryptoPanicKey: getRouter()?.newsKey?.(), getSources: () => getRouter()?.newsSources?.('crypto') }))
  registerOnce(createGetDerivativesTool({ getRegistry }))
  registerOnce(createGetFundamentalsTool())
  registerOnce(createGetDerivativesHistoryTool({ getRegistry }))

  const lifecycle = ctx as unknown as { inject?: (deps: string[], cb: (scope: unknown) => void) => void; effect?: (fn: () => void, label?: string) => void }
  lifecycle.inject?.(['tradingNewsRegistry'], (scope) => {
    const registry = (scope as { tradingNewsRegistry?: { register(m: string, fn: unknown): () => void } }).tradingNewsRegistry
    if (registry && typeof registry.register === 'function') {
      lifecycle.effect?.(() => registry.register('crypto', aggregateNews), 'kit-crypto news registration')
    }
  })
}

export function createFundingRateTool(options: { fetch?: typeof globalThis.fetch } = {}) {
  return defineTool({
    name: 'crypto_funding_rate',
    description:
      'Get recent funding rate history for a Binance USDⓈ-M perpetual contract (public endpoint, no credentials). The symbol is market-canonical perpetual form, e.g. BTCUSDT-SWAP; the native spot-shaped BTCUSDT is accepted too. Returns the most recent funding events with rate and mark price.',
    parameters: {
      symbol: { type: 'string', required: true, description: 'Perpetual contract symbol, market-canonical form, e.g. BTCUSDT-SWAP' },
      limit: { type: 'number', description: `Number of most recent funding events to return (1-${MAX_FUNDING_LIMIT}, default ${DEFAULT_FUNDING_LIMIT})`, default: DEFAULT_FUNDING_LIMIT },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(raw) {
      const args = (raw ?? {}) as { symbol?: unknown; limit?: unknown }
      const symbol = normalizeBinanceFuturesSymbol(typeof args.symbol === 'string' ? args.symbol.trim() : '')
      if (!SYMBOL_PATTERN.test(symbol)) {
        throw new Error(`crypto_funding_rate: invalid symbol ${JSON.stringify(args.symbol)} — expected a perpetual symbol, market-canonical form e.g. BTCUSDT-SWAP (native BTCUSDT is also accepted)`)
      }
      const requested = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.trunc(args.limit) : DEFAULT_FUNDING_LIMIT
      const limit = Math.min(Math.max(requested, 1), MAX_FUNDING_LIMIT)
      const url = new URL(FUNDING_RATE_URL)
      url.searchParams.set('symbol', symbol)
      url.searchParams.set('limit', String(limit))
      const response = await (options.fetch ?? globalThis.fetch)(url, { headers: { accept: 'application/json' } })
      if (!response.ok) {
        const body = await response.text().catch(() => '')
        throw new Error(`Binance futures API error: HTTP ${response.status}${body ? ` — ${body.slice(0, 200)}` : ''}`)
      }
      const data: unknown = await response.json()
      if (!Array.isArray(data)) throw new Error('Binance futures API returned an unexpected payload (expected an array of funding records)')
      const records = data as FundingRateRecord[]
      const lines = records.map((r) => {
        const rate = Number(r.fundingRate)
        const percent = Number.isFinite(rate) ? `${(rate * 100).toFixed(4)}%` : r.fundingRate
        const when = Number.isFinite(r.fundingTime) ? new Date(r.fundingTime).toISOString() : String(r.fundingTime)
        return `- ${when}  rate=${r.fundingRate} (${percent})${r.markPrice === undefined ? '' : `  markPrice=${r.markPrice}`}`
      })
      return [`crypto_funding_rate ${symbol}-SWAP — last ${records.length} funding event(s):`, ...lines].join('\n')
    },
  })
}

export function createGetDerivativesTool(options: { fetch?: typeof globalThis.fetch; getRegistry?: () => CryptoMarketDataRegistry | undefined } = {}) {
  return defineTool({
    name: 'crypto_get_derivatives',
    description:
      'Read-only derivatives snapshot for a crypto perpetual, symbol in market-canonical form, e.g. BTCUSDT-SWAP: open interest, long/short account ratio, top-trader position ratio, taker buy/sell volume ratio, funding rate, mark and index price. Source: the crypto provider chosen by market routing (same as crypto_get_derivatives_history). With no router service it falls back to Binance public endpoints; a routed provider without getDerivatives fails with TRADING_NOT_IMPLEMENTED.',
    parameters: {
      symbol: { type: 'string', required: true, description: 'Perpetual contract symbol, market-canonical form, e.g. BTCUSDT-SWAP' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(raw) {
      const symbol = typeof (raw as { symbol?: unknown } | undefined)?.symbol === 'string' ? ((raw as { symbol: string }).symbol).trim() : ''
      if (!symbol) throw new Error('crypto_get_derivatives: symbol parameter is required (e.g. BTCUSDT-SWAP)')
      const entry = options.getRegistry?.()?.active('crypto')
      if (entry !== undefined) {
        if (typeof entry.service.getDerivatives !== 'function') {
          throw new Error(`crypto_get_derivatives: TRADING_NOT_IMPLEMENTED — provider ${entry.provider} does not implement getDerivatives (this is not "no data")`)
        }
        let returned: unknown
        try { returned = await entry.service.getDerivatives(symbol) } catch (error) { return renderDerivativesData(derivativesFailure(entry.provider, error), symbol) }
        const data = returned as DerivativesData | null
        if (data === null || typeof data !== 'object' || typeof data.symbol !== 'string' || data.symbol === '') {
          throw new Error(`crypto_get_derivatives: provider ${entry.provider} returned an invalid derivatives payload`)
        }
        return renderDerivativesData({ data, provider: entry.provider }, symbol)
      }
      return renderDerivativesData(await fetchCryptoDerivatives({ symbol, fetch: options.fetch }), symbol)
    },
  })
}

export function createGetDerivativesHistoryTool(options: { getRegistry: () => CryptoMarketDataRegistry | undefined }) {
  return defineTool({
    name: 'crypto_get_derivatives_history',
    description:
      'Read-only derivatives history for a crypto perpetual: funding-rate and open-interest series, time-ascending, from the currently '
      + 'routed crypto provider (registry-first, never a hardcoded exchange). The returned symbol is market-canonical; optional limit '
      + 'keeps the most recent N points per series. An unimplemented getDerivativesHistory fails with TRADING_NOT_IMPLEMENTED (never an '
      + 'empty series); no crypto provider routed fails with TRADING_NO_PROVIDER.',
    parameters: {
      symbol: { type: 'string', required: true, description: 'Perpetual contract symbol, market-canonical form, e.g. BTCUSDT-SWAP' },
      limit: { type: 'number', description: 'Keep only the most recent N points per series (1-200). Omit to return the provider\'s full series.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(raw) {
      const args = (raw ?? {}) as { symbol?: unknown; limit?: unknown }
      const symbol = typeof args.symbol === 'string' ? args.symbol.trim() : ''
      if (!symbol) throw new Error('crypto_get_derivatives_history: symbol parameter is required (e.g. BTCUSDT or BTCUSDT-SWAP)')
      let limit: number | undefined
      if (args.limit !== undefined && args.limit !== null) {
        if (typeof args.limit !== 'number' || !Number.isFinite(args.limit)) {
          throw new Error(`crypto_get_derivatives_history: invalid limit ${JSON.stringify(args.limit)} — limit must be a number in 1..200`)
        }
        limit = Math.trunc(args.limit)
        if (limit < 1 || limit > 200) throw new Error(`crypto_get_derivatives_history: invalid limit ${args.limit} — limit must be in 1..200`)
      }
      const entry = options.getRegistry()?.active('crypto')
      if (entry === undefined) {
        throw new Error('crypto_get_derivatives_history: TRADING_NO_PROVIDER — no crypto market data provider is active (market data registry absent, or no crypto provider installed/routed)')
      }
      if (typeof entry.service.getDerivativesHistory !== 'function') {
        throw new Error(`crypto_get_derivatives_history: TRADING_NOT_IMPLEMENTED — provider ${entry.provider} does not implement getDerivativesHistory (this is not "no data")`)
      }
      const returned = (await entry.service.getDerivativesHistory(symbol)) as unknown
      if (returned === null || typeof returned !== 'object') {
        throw new Error(`crypto_get_derivatives_history: provider ${entry.provider} returned an invalid derivatives history payload`)
      }
      const history = returned as DerivativesHistory
      const truncated = limit !== undefined && Math.max(history.fundingRates?.length ?? 0, history.openInterest?.length ?? 0) > limit
      return JSON.stringify({
        ok: true,
        market: 'crypto',
        provider: entry.provider,
        symbol: typeof history.symbol === 'string' && history.symbol !== '' ? history.symbol : symbol,
        history: truncated && limit !== undefined ? {
          ...history,
          ...(history.fundingRates === undefined ? {} : { fundingRates: history.fundingRates.slice(-limit) }),
          ...(history.openInterest === undefined ? {} : { openInterest: history.openInterest.slice(-limit) }),
        } : history,
        truncated,
        ...(truncated && limit !== undefined ? { truncatedTo: limit } : {}),
      })
    },
  })
}

export function createGetFundamentalsTool(options: { fetch?: typeof globalThis.fetch } = {}) {
  return defineTool({
    name: 'crypto_get_fundamentals',
    description:
      'Get tokenomics and fundamental data (Market Cap Rank, Market Cap, Fully Diluted Valuation (FDV), Circulating Supply, Max Supply, 24h Volume and Price Change) for a crypto asset via CoinCap and Binance public REST APIs. Accepts symbol (BTCUSDT) or asset ticker (BTC). No credentials required.',
    parameters: {
      symbol: { type: 'string', required: true, description: 'Crypto symbol or asset ticker, e.g. BTCUSDT, BTC, ETH, SOL' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(raw) {
      const symbol = typeof (raw as { symbol?: unknown } | undefined)?.symbol === 'string' ? ((raw as { symbol: string }).symbol).trim() : ''
      if (!symbol) throw new Error('crypto_get_fundamentals: symbol parameter is required (e.g. BTCUSDT or BTC)')
      return renderCryptoFundamentals(await fetchCryptoFundamentals({ symbol, fetch: options.fetch }), symbol)
    },
  })
}

export function createGetNewsTool(toolOptions: { cryptoPanicKey?: string; getSources?: () => readonly string[] | undefined } = {}) {
  const description =
    'Get recent crypto news from public no-key sources (Binance/OKX announcements, CoinDesk & The Block RSS), newest-first with source, time and link per item. '
    + (toolOptions.cryptoPanicKey ? 'CryptoPanic key set — its free tier is queried too and degrades gracefully on failure. ' : '')
    + 'Optional symbol filter matches item titles; headlines often use asset names not tickers. '
    + 'Source failures are reported, not fatal. No credentials required. Cite announcements (listing, delisting, regulatory) separately from media opinion.'
  return defineTool({
    name: 'crypto_get_news',
    description,
    parameters: {
      symbol: { type: 'string', description: 'Optional symbol to filter by, market-canonical vocabulary, e.g. BTCUSDT or BTCUSDT-SWAP. Matched against item titles (case-insensitive substring of the symbol or its base asset).' },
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
        cryptoPanicKey: toolOptions.cryptoPanicKey,
        sources: toolOptions.getSources?.(),
      }
      const { items, unavailable } = await aggregateNews(options)
      if (items.length === 0 && unavailable.length === 0) return 'crypto_get_news: no news items found within the requested window.'
      const symbolNote = options.symbol ? ` symbol=${options.symbol.trim().toUpperCase()} (tokens: ${deriveSymbolTokens(options.symbol).join(', ')})` : ''
      const keyNote = options.cryptoPanicKey ? ' cryptopanicKey=set (B-source)' : ''
      const lines = [
        `crypto_get_news — ${items.length} item(s)${symbolNote}${keyNote}, window=${options.windowHours ?? DEFAULT_NEWS_WINDOW_HOURS}h (newest-first):`,
        ...items.map((item) => `[${item.source}] ${item.publishedAt}  ${item.title}\n  ${item.url}`),
      ]
      if (unavailable.length > 0) lines.push('  (source(s) unavailable this call: ' + unavailable.join('; ') + ')')
      return lines.join('\n')
    },
  })
}
