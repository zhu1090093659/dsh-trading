/**
 * us_get_news 取数层（Yahoo Finance / Google News RSS / SEC EDGAR Atom）。
 */
import {
  clampNumber,
  DEFAULT_NEWS_LIMIT,
  fetchNewsText,
  MAX_NEWS_LIMIT,
  parseAtomEntries,
  parseRssItems,
  runNewsAggregation,
  type NewsSourceFetcher,
} from '@dshtrading/base/kit-helpers'

export type NewsSource = 'yahoo' | 'googlenews' | 'sec-edgar'

export interface NewsItem {
  source: string
  title: string
  url: string
  publishedAt: string
}

export interface AggregateNewsOptions {
  symbol?: string | undefined
  windowHours?: number | undefined
  limit?: number | undefined
  fetch?: typeof globalThis.fetch | undefined
  now?: number | undefined
  cryptoPanicKey?: string | undefined
  sources?: readonly string[] | undefined
}

export interface AggregateNewsResult {
  items: NewsItem[]
  unavailable: string[]
}

const YAHOO_SEARCH_URL = 'https://query1.finance.yahoo.com/v1/finance/search'
const GOOGLE_NEWS_RSS_URL = 'https://news.google.com/rss/search'
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (dsh-trading/us_get_news)'
const DEFAULT_QUERY_TOPIC = 'US stock market'
const SEC_MAX_AGE_MS = 30 * 24 * 3_600_000
const ALWAYS_MATCH = new Set(['sec-edgar'])

async function fetchYahooNews(fetchImpl: typeof globalThis.fetch, topic: string, limit: number): Promise<NewsItem[]> {
  const url = new URL(YAHOO_SEARCH_URL)
  url.searchParams.set('q', topic)
  url.searchParams.set('newsCount', String(limit))
  url.searchParams.set('quotesCount', '0')
  url.searchParams.set('enableFuzzyQuery', 'false')
  const parsed = JSON.parse(await fetchNewsText(url.toString(), { sourceName: 'yahoo', userAgent: UA, fetchImpl })) as {
    news?: Array<{ title?: string; link?: string; publisher?: string; providerPublishTime?: number }>
  }
  if (!Array.isArray(parsed.news)) throw new Error('yahoo: unexpected payload (expected news[])')
  const items: NewsItem[] = []
  for (const n of parsed.news) {
    if (!n.title || !n.link) continue
    const ts = typeof n.providerPublishTime === 'number' ? n.providerPublishTime * 1000 : NaN
    if (!Number.isFinite(ts)) continue
    items.push({ source: n.publisher || 'yahoo', title: n.title, url: n.link, publishedAt: new Date(ts).toISOString() })
  }
  return items
}

export function parseGoogleNewsRss(xml: string): NewsItem[] {
  return parseRssItems(xml, 'googlenews')
}

async function fetchGooglenews(fetchImpl: typeof globalThis.fetch, topic: string, limit: number): Promise<NewsItem[]> {
  const url = new URL(GOOGLE_NEWS_RSS_URL)
  url.searchParams.set('q', topic)
  url.searchParams.set('hl', 'en-US')
  url.searchParams.set('gl', 'US')
  url.searchParams.set('ceid', 'US:en')
  return parseGoogleNewsRss(await fetchNewsText(url.toString(), { sourceName: 'googlenews', userAgent: UA, fetchImpl })).slice(0, limit)
}

export function parseSecEdgarAtom(xml: string): NewsItem[] {
  return parseAtomEntries(xml, 'sec-edgar')
}

async function fetchSecEdgarAnnouncements(fetchImpl: typeof globalThis.fetch, symbol: string, limit: number): Promise<NewsItem[]> {
  const clean = symbol.trim().toUpperCase()
  if (!clean || clean === DEFAULT_QUERY_TOPIC.toUpperCase()) return []
  const url = new URL('https://www.sec.gov/cgi-bin/browse-edgar')
  url.searchParams.set('action', 'getcompany')
  url.searchParams.set('CIK', clean)
  url.searchParams.set('type', '')
  url.searchParams.set('dateb', '')
  url.searchParams.set('owner', 'exclude')
  url.searchParams.set('start', '0')
  url.searchParams.set('count', String(Math.max(limit, 20)))
  url.searchParams.set('output', 'atom')
  return parseSecEdgarAtom(await fetchNewsText(url.toString(), { sourceName: 'sec-edgar', userAgent: UA, fetchImpl })).slice(0, limit)
}

export async function aggregateNews(options: AggregateNewsOptions = {}): Promise<AggregateNewsResult> {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
  const limit = clampNumber(options.limit, DEFAULT_NEWS_LIMIT, 1, MAX_NEWS_LIMIT)
  const topic = options.symbol?.trim() || DEFAULT_QUERY_TOPIC
  const fetchers: NewsSourceFetcher[] = [
    { id: 'yahoo', run: () => fetchYahooNews(fetchImpl, topic, limit) },
    { id: 'googlenews', run: () => fetchGooglenews(fetchImpl, topic, limit) },
  ]
  if (options.symbol?.trim()) {
    fetchers.push({ id: 'sec-edgar', maxAgeMs: SEC_MAX_AGE_MS, run: () => fetchSecEdgarAnnouncements(fetchImpl, options.symbol!, limit) })
  }
  return runNewsAggregation(fetchers, {
    now: options.now,
    windowHours: options.windowHours,
    limit,
    symbol: options.symbol,
    sources: options.sources,
    alwaysMatchSources: ALWAYS_MATCH,
  })
}
