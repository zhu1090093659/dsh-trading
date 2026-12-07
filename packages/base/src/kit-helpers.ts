/**
 * `@dshtrading/base/kit-helpers` — Shared market-kit skill provider, plugin wiring,
 * and news parsing/aggregation/formatting helpers.
 *
 * Pure backend helpers (zero UI dependencies). Kits retain their inline literal
 * `defineTool({ ... })` shells so `tool-contract:check` static discovery stays 100% intact.
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import {
  BUNDLED_SKILL_RANK,
  type SkillCandidate,
  type SkillDefinition,
  type SkillProvider,
} from '@deepseek-ai/dsh-skill'
import {
  registerToolIfAbsent,
  type AggregateNewsResult,
  type MarketDataService,
  type NewsAggregator,
  type NewsItem,
} from '@dshtrading/api'
import { kitSkillMessages, skillWhitelistView } from './role-skills.ts'

/* ------------------------------------------------------------------ */
/* Bundled market-kit skills                                           */
/* ------------------------------------------------------------------ */

export type BundledSkillCandidate = SkillCandidate & { readonly locator: URL }

export interface BundledSkillSpec {
  readonly name: string
  readonly description: string
  /** Relative filename under `skillsDirUrl`, e.g. `us-risk-checklist.md`. */
  readonly file: string
}

/** Four shared skills bundled into every market kit alongside its market risk checklist. */
export const SHARED_KIT_SKILL_SPECS: readonly BundledSkillSpec[] = [
  {
    name: 'indicator-authoring',
    description:
      '自定义技术指标创作指南：根据用户自然语言需求生成符合契约的指标代码（TD9/SuperTrend/OBV+MA等），并通过 indicator_author 工具验证与落库。',
    file: 'indicator-authoring.md',
  },
  {
    name: 'trading-strategy-paradigms',
    description:
      '经典交易策略参考范式指南：提供短线（唐奇安突破/RSI极值回归）、波段（EMA双均线/布林带下轨回归）、长线（200日均线基线/12月动量）6大策略原理、参数调优、8项回测指标研读与风险防范 SOP。',
    file: 'trading-strategy-paradigms.md',
  },
  {
    name: 'knowledge-curation',
    description:
      '财经观点沉淀与知识库策展指南：基于 Content Insight 事实核查产物，规范化提取知识卡片字段、受控词表对齐、查重与关联建立，通过 knowledge_ingest 工具入库。',
    file: 'knowledge-curation.md',
  },
  {
    name: 'trading-notes-setup',
    description:
      '交易日志建立与记录规范：检查/创建工作区 .trading-journal/ 双轨目录（agent 轨 + human 轨），分别记录 agent 与人类各自的操作。会话启动检查发现工作区没有交易日志目录时调用本技能建立骨架；记录条目格式以本技能为权威。',
    file: 'trading-notes-setup.md',
  },
]

export interface MarketSkillKitOptions {
  readonly providerName: string
  /** Directory URL ending with `/`, e.g. `new URL('../assets/skills/', import.meta.url)`. */
  readonly skillsDirUrl: URL
  /** Market-specific skill specs (typically `[riskChecklistSpec]`). */
  readonly marketSkills: readonly BundledSkillSpec[]
  /** Append the 4 shared trading skills after `marketSkills` (default `true`). */
  readonly includeSharedSkills?: boolean | undefined
  /** Optional custom reader (for deterministic tests). */
  readonly readSkillFile?: ((locator: URL) => Promise<string>) | undefined
}

export interface MarketSkillKit {
  readonly candidates: readonly BundledSkillCandidate[]
  readonly provider: SkillProvider
  readonly providerForSkills: (allowed?: readonly string[] | null) => SkillProvider
}

export function createMarketSkillKit(options: MarketSkillKitOptions): MarketSkillKit {
  const resourceBase = {
    kind: 'directory' as const,
    path: fileURLToPath(options.skillsDirUrl),
  }
  const specs = options.includeSharedSkills === false
    ? [...options.marketSkills]
    : [...options.marketSkills, ...SHARED_KIT_SKILL_SPECS]

  const candidates: BundledSkillCandidate[] = specs.map((spec) => ({
    name: spec.name,
    description: spec.description,
    invocation: { modelInvocable: true, userInvocable: true },
    provider: options.providerName,
    source: 'bundled',
    resourceBase,
    rank: BUNDLED_SKILL_RANK,
    locator: new URL(spec.file, options.skillsDirUrl),
  }))

  const reader = options.readSkillFile ?? ((locator: URL) => readFile(locator, 'utf8'))
  const fallbackCandidate = candidates[0]

  const provider: SkillProvider = {
    name: options.providerName,
    list: () => Promise.resolve([...candidates]),
    async get(candidate): Promise<SkillDefinition> {
      const target = candidates.find((c) => c.name === candidate.name) ?? fallbackCandidate
      if (target === undefined) {
        throw new Error(`[${options.providerName}] no bundled skill candidates configured`)
      }
      return {
        name: target.name,
        description: target.description,
        invocation: target.invocation,
        provider: target.provider,
        source: target.source,
        resourceBase,
        content: await reader(target.locator),
      }
    },
  }

  const providerForSkills = skillWhitelistView(
    provider,
    candidates,
    kitSkillMessages(options.providerName),
  )

  return { candidates, provider, providerForSkills }
}

/* ------------------------------------------------------------------ */
/* Plugin context wiring helpers                                       */
/* ------------------------------------------------------------------ */

type DuckContext = {
  get?: (key: string, strict?: boolean) => unknown
  inject?: (deps: string[], callback: (scope: unknown) => void) => void
  effect?: (fn: () => (() => void) | void, name?: string) => void
  logger?: (tag: string) => { info: (msg: string, ...args: unknown[]) => void }
  tools?: { register(definition: { readonly name: string }): unknown; get(name: string): unknown }
}

/** Registry-first market data lookup with fallback to legacy per-market service key. */
export function resolveKitMarketData(
  ctx: Context,
  market: string,
  legacyServiceKey: string,
): MarketDataService | undefined {
  const duck = ctx as unknown as DuckContext
  const registry = duck.get?.('tradingMarketDataRegistry', false) as
    | { active(m: string): { service: MarketDataService } | undefined }
    | undefined
  return registry?.active(market)?.service
    ?? (duck.get?.(legacyServiceKey, false) as MarketDataService | undefined)
}

/** Lazy per-execution lookup of enabled news sources configured in router settings. */
export function readKitNewsSources(ctx: Context, market: string): readonly string[] | undefined {
  const duck = ctx as unknown as DuckContext
  const router = duck.get?.('tradingMarketRouter', false) as
    | { newsSources?: (m: string) => readonly string[] | undefined }
    | undefined
  return router?.newsSources?.(market)
}

/** Register a market kit's news aggregator onto `tradingNewsRegistry` when mounted. */
export function registerKitNewsAggregator(
  ctx: Context,
  market: string,
  aggregator: NewsAggregator,
  effectLabel = `kit-${market} news registration`,
): void {
  const duck = ctx as unknown as DuckContext
  duck.inject?.(['tradingNewsRegistry'], (scope) => {
    const registry = (scope as { tradingNewsRegistry?: { register(m: string, fn: NewsAggregator): () => void } }).tradingNewsRegistry
    if (registry !== undefined && typeof registry.register === 'function') {
      duck.effect?.(() => registry.register(market, aggregator), effectLabel)
    }
  })
}

/** Mutual-exclusion tool registrar with standard info log on duplicate tool names. */
export function createKitToolRegistrar(
  ctx: Context,
  kitName: string,
): <TTool extends { readonly name: string }>(tool: TTool) => (() => void) | undefined {
  const duck = ctx as unknown as DuckContext
  const tools = duck.tools
  return <TTool extends { readonly name: string }>(tool: TTool) => {
    if (tools === undefined) return undefined
    return registerToolIfAbsent(tools, tool, () => {
      duck.logger?.(kitName).info(
        `[${kitName}] tool %s already registered by another provider — skipped (mutual exclusion)`,
        tool.name,
      )
    })
  }
}

/* ------------------------------------------------------------------ */
/* Shared news parsing, filtering, deduplication, and formatting       */
/* ------------------------------------------------------------------ */

export const DEFAULT_NEWS_WINDOW_HOURS = 24
export const DEFAULT_NEWS_LIMIT = 20
export const MAX_NEWS_LIMIT = 50
export const DEFAULT_NEWS_TIMEOUT_MS = 10_000
export const DEFAULT_NEWS_FUTURE_SKEW_MS = 60_000

export function clampNumber(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(Math.max(Math.trunc(value), min), max)
}

function safeFromCodePoint(code: number, raw: string): string {
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return raw
  return String.fromCodePoint(code)
}

export function decodeXmlText(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, inner: string) => inner)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#([0-9]+);/g, (full, n: string) => safeFromCodePoint(Number(n), full))
    .replace(/&#x([0-9a-fA-F]+);/g, (full, n: string) => safeFromCodePoint(Number.parseInt(n, 16), full))
    .trim()
}

export function extractXmlTag(block: string, tag: string): string {
  const re = new RegExp(`<${tag}[\\s>][\\s\\S]*?<\\/${tag}>`, 'i')
  const match = block.match(re)
  if (match === null) return ''
  return decodeXmlText(match[0].replace(new RegExp(`<\\/?${tag}[^>]*>`, 'gi'), ''))
}

export function parseRssItems(xml: string, defaultSource: string): NewsItem[] {
  const items: NewsItem[] = []
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) ?? []
  for (const block of blocks) {
    const title = extractXmlTag(block, 'title')
    const link = extractXmlTag(block, 'link')
    if (title === '' || link === '') continue
    const pubDate = extractXmlTag(block, 'pubDate')
    const ts = Date.parse(pubDate)
    if (!Number.isFinite(ts)) continue
    const source = extractXmlTag(block, 'source') || defaultSource
    items.push({ source, title, url: link, publishedAt: new Date(ts).toISOString() })
  }
  return items
}

export function parseAtomEntries(xml: string, defaultSource: string): NewsItem[] {
  const items: NewsItem[] = []
  const entries = xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) ?? []
  for (const entry of entries) {
    const title = extractXmlTag(entry, 'title')
    let link = extractXmlTag(entry, 'link')
    if (link === '') {
      const hrefMatch = entry.match(/<link[^>]+href="([^">]+)"/i)
      if (hrefMatch !== null) link = decodeXmlText(hrefMatch[1] ?? '')
    }
    if (title === '' || link === '') continue
    const updated = extractXmlTag(entry, 'updated') || extractXmlTag(entry, 'published')
    const ts = Date.parse(updated)
    if (!Number.isFinite(ts)) continue
    items.push({
      source: defaultSource,
      title: title.replace(/\s+/g, ' ').trim(),
      url: link,
      publishedAt: new Date(ts).toISOString(),
    })
  }
  return items
}

export async function fetchNewsText(
  url: string,
  options: {
    readonly sourceName: string
    readonly userAgent: string
    readonly fetchImpl?: typeof globalThis.fetch | undefined
    readonly timeoutMs?: number | undefined
    readonly headers?: Record<string, string> | undefined
  },
): Promise<string> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const response = await fetchImpl(url, {
    headers: {
      accept: 'application/json, text/xml, application/atom+xml, */*',
      'user-agent': options.userAgent,
      ...(options.headers ?? {}),
    },
    signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_NEWS_TIMEOUT_MS),
  })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new Error(`${options.sourceName}: HTTP ${response.status}${body !== '' ? ` — ${body.slice(0, 160)}` : ''}`)
  }
  return response.text()
}

export function inNewsWindow(
  publishedAt: string,
  nowMs: number,
  windowMs: number,
  futureSkewMs = DEFAULT_NEWS_FUTURE_SKEW_MS,
): boolean {
  const ts = Date.parse(publishedAt)
  if (!Number.isFinite(ts)) return false
  return ts >= nowMs - windowMs && ts <= nowMs + futureSkewMs
}

export function matchesNewsSymbol(
  item: Pick<NewsItem, 'source' | 'title' | 'relatedCodes'>,
  rawSymbol?: string,
  alwaysMatchSources?: ReadonlySet<string>,
): boolean {
  if (rawSymbol === undefined) return true
  const needle = rawSymbol.trim().toUpperCase()
  if (needle === '') return true
  if (alwaysMatchSources !== undefined && alwaysMatchSources.has(item.source)) return true
  if (item.relatedCodes !== undefined && item.relatedCodes.some((c) => c.trim().toUpperCase() === needle)) {
    return true
  }
  return item.title.toUpperCase().includes(needle)
}

/** Deduplicate cross-source news items while preserving input priority order. */
export function dedupeNewsItems(
  items: readonly NewsItem[],
  keyOf: (item: NewsItem) => string = (item) => item.title.toLowerCase().replace(/\s+/g, ' ').trim(),
): NewsItem[] {
  const seen = new Set<string>()
  const out: NewsItem[] = []
  for (const item of items) {
    const key = keyOf(item)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

export interface NewsSourceFetcher {
  readonly id: string
  readonly run: () => Promise<readonly NewsItem[]>
  /** Optional override window in ms for official disclosures (e.g. 30d SEC/HKEX/CNINFO filings). */
  readonly maxAgeMs?: number | undefined
}

export interface RunNewsAggregationOptions {
  readonly now?: number | undefined
  readonly windowHours?: number | undefined
  readonly limit?: number | undefined
  readonly maxLimit?: number | undefined
  readonly symbol?: string | undefined
  readonly sources?: readonly string[] | undefined
  readonly alwaysMatchSources?: ReadonlySet<string> | undefined
  readonly dedupe?: boolean | undefined
  readonly dedupeKeyOf?: ((item: NewsItem) => string) | undefined
}

/**
 * Shared fail-soft multi-source news aggregator:
 * filters by enabled sources -> `Promise.allSettled` -> per-source window & symbol filter
 * -> newest-first sort -> optional dedupe -> limit slice.
 */
export async function runNewsAggregation(
  fetchers: readonly NewsSourceFetcher[],
  options: RunNewsAggregationOptions = {},
): Promise<AggregateNewsResult> {
  const now = options.now ?? Date.now()
  const windowHours = clampNumber(options.windowHours, DEFAULT_NEWS_WINDOW_HOURS, 1, 24 * 7)
  const windowMs = windowHours * 3_600_000
  const limit = clampNumber(options.limit, DEFAULT_NEWS_LIMIT, 1, options.maxLimit ?? MAX_NEWS_LIMIT)
  const enabled = options.sources

  const active = fetchers.filter((f) => enabled === undefined || enabled.includes(f.id))
  const settled = await Promise.allSettled(active.map((f) => f.run()))

  const collected: NewsItem[] = []
  const unavailable: string[] = []
  for (let i = 0; i < settled.length; i++) {
    const res = settled[i]!
    const fetcher = active[i]!
    if (res.status === 'fulfilled') {
      const maxAge = fetcher.maxAgeMs ?? windowMs
      for (const item of res.value) {
        if (!inNewsWindow(item.publishedAt, now, maxAge)) continue
        if (!matchesNewsSymbol(item, options.symbol, options.alwaysMatchSources)) continue
        collected.push(item)
      }
    } else {
      unavailable.push(res.reason instanceof Error ? res.reason.message : String(res.reason))
    }
  }

  collected.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
  const finalItems = options.dedupe === true
    ? dedupeNewsItems(collected, options.dedupeKeyOf)
    : collected
  return { items: finalItems.slice(0, limit), unavailable }
}

export function renderNewsItem(item: Pick<NewsItem, 'source' | 'title' | 'url' | 'publishedAt'>): string {
  return `[${item.source}] ${item.publishedAt}  ${item.title}\n  ${item.url}`
}

export function formatNewsToolResult(
  toolName: string,
  result: AggregateNewsResult,
  options: { readonly symbol?: string | undefined; readonly windowHours?: number | undefined } = {},
): string {
  if (result.items.length === 0 && result.unavailable.length === 0) {
    return `${toolName}: no news items found within the requested window.`
  }
  const symbolNote = options.symbol !== undefined && options.symbol.trim() !== ''
    ? ` symbol=${options.symbol.trim().toUpperCase()}`
    : ''
  const windowHours = options.windowHours ?? DEFAULT_NEWS_WINDOW_HOURS
  const lines = [
    `${toolName} — ${result.items.length} item(s)${symbolNote}, window=${windowHours}h (newest-first):`,
    ...result.items.map(renderNewsItem),
  ]
  if (result.unavailable.length > 0) {
    lines.push('  (source(s) unavailable this call: ' + result.unavailable.join('; ') + ')')
  }
  return lines.join('\n')
}
