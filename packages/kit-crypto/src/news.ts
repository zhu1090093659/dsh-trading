/**
 * crypto_get_news 取数层（Binance/OKX 公告 + CoinDesk/TheBlock/Cointelegraph/Decrypt RSS + CryptoPanic）。
 */
export type NewsSource = 'binance' | 'okx' | 'coindesk' | 'theblock' | 'cointelegraph' | 'decrypt' | 'cryptopanic'

export interface NewsItem {
  source: NewsSource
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

const BINANCE_NEWS_CATALOGS = new Set([48, 161, 51, 157])
const RSS_FEEDS: ReadonlyArray<readonly [NewsSource, string]> = [
  ['coindesk', 'https://www.coindesk.com/arc/outboundfeeds/rss/'],
  ['theblock', 'https://www.theblock.co/rss.xml'],
  ['cointelegraph', 'https://cointelegraph.com/rss'],
  ['decrypt', 'https://decrypt.co/feed'],
]
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (dsh-trading/crypto_get_news)'
const UPSTREAM_TIMEOUT_MS = 10_000

async function fetchText(url: string, fetchImpl: typeof globalThis.fetch, fetcherName: string): Promise<string> {
  const response = await fetchImpl(url, {
    headers: { accept: 'application/json, text/xml, */*', 'user-agent': UA },
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new Error(`${fetcherName}: HTTP ${response.status}${body ? ` — ${body.slice(0, 160)}` : ''}`)
  }
  return response.text()
}

async function fetchBinanceNews(fetchImpl: typeof globalThis.fetch): Promise<NewsItem[]> {
  const url = 'https://www.binance.com/bapi/composite/v1/public/cms/article/list/query?type=1&pageNo=1&pageSize=20'
  const catalogs = (JSON.parse(await fetchText(url, fetchImpl, 'binance')) as {
    data?: { catalogs?: Array<{ catalogId?: number; articles?: Array<{ code?: string; title?: string; releaseDate?: number }> }> }
  }).data?.catalogs
  if (!Array.isArray(catalogs)) throw new Error('binance: unexpected payload (expected data.catalogs[])')
  const items: NewsItem[] = []
  for (const catalog of catalogs) {
    if (catalog?.catalogId != null && !BINANCE_NEWS_CATALOGS.has(catalog.catalogId)) continue
    for (const a of catalog?.articles ?? []) {
      if (!a.title || !a.code || typeof a.releaseDate !== 'number' || !Number.isFinite(a.releaseDate)) continue
      items.push({ source: 'binance', title: a.title, url: `https://www.binance.com/en/support/announcement/${encodeURIComponent(a.code)}`, publishedAt: new Date(a.releaseDate).toISOString() })
      if (items.length >= 60) return items
    }
  }
  return items
}

async function fetchOkxNews(fetchImpl: typeof globalThis.fetch): Promise<NewsItem[]> {
  const details = (JSON.parse(await fetchText('https://www.okx.com/api/v5/support/announcements', fetchImpl, 'okx')) as {
    data?: Array<{ details?: Array<{ title?: string; url?: string; pTime?: string }> }>
  }).data?.[0]?.details
  if (!Array.isArray(details)) throw new Error('okx: unexpected payload (expected data[0].details[])')
  const items: NewsItem[] = []
  for (const a of details) {
    const ts = Number(a.pTime)
    if (!a.title || !a.url || !Number.isFinite(ts)) continue
    items.push({ source: 'okx', title: a.title, url: a.url, publishedAt: new Date(ts).toISOString() })
  }
  return items
}

function decodeXmlText(raw: string): string {
  return raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, m: string) => m)
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#([0-9]+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .trim()
}

function extractTag(block: string, tag: string): string {
  const match = block.match(new RegExp(`<${tag}[\\s>][\\s\\S]*?<\\/${tag}>`, 'i'))
  return match ? decodeXmlText(match[0].replace(new RegExp(`<\\/?${tag}[^>]*>`, 'gi'), '')) : ''
}

export function parseRss2(xml: string, source: NewsSource): NewsItem[] {
  const items: NewsItem[] = []
  for (const block of xml.match(/<item[\s>][\s\S]*?<\/item>/gi) ?? []) {
    const title = extractTag(block, 'title')
    const link = extractTag(block, 'link')
    const ts = Date.parse(extractTag(block, 'pubDate'))
    if (title && link && Number.isFinite(ts)) items.push({ source, title, url: link, publishedAt: new Date(ts).toISOString() })
  }
  return items
}

export function parseCryptoPanic(data: unknown): NewsItem[] {
  const results = (data as { results?: Array<{ title?: string; url?: string; published_at?: string }> }).results
  if (!Array.isArray(results)) throw new Error('cryptopanic: unexpected payload (expected results[])')
  const items: NewsItem[] = []
  for (const post of results) {
    const ts = Date.parse(post.published_at ?? '')
    if (post.title && post.url && Number.isFinite(ts)) {
      items.push({ source: 'cryptopanic', title: post.title, url: post.url, publishedAt: new Date(ts).toISOString() })
    }
  }
  return items
}

export function deriveSymbolTokens(symbol?: string): string[] {
  const raw = symbol?.trim().toUpperCase() ?? ''
  if (!raw) return []
  const base = raw
    .replace(/[-_](?:SWAP|PERP|FUTURES|DEFAULT)$/i, '')
    .replace(/(?:[-_/]?(?:USDT|USDC|BUSD|FDUSD|USD))$/i, '')
  return [...new Set([raw, base])].filter(Boolean)
}

const clampNumber = (v: number | undefined, fb: number, min: number, max: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(Math.trunc(v), min), max) : fb

export async function aggregateNews(options: AggregateNewsOptions = {}): Promise<AggregateNewsResult> {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
  const now = options.now ?? Date.now()
  const windowMs = clampNumber(options.windowHours, 24, 1, 168) * 3_600_000
  const limit = clampNumber(options.limit, 20, 1, 50)
  const tokens = deriveSymbolTokens(options.symbol)
  const enabled = options.sources
  const isEnabled = (id: NewsSource): boolean => enabled === undefined || enabled.includes(id)

  const fetchers: Promise<NewsItem[]>[] = []
  if (isEnabled('binance')) fetchers.push(fetchBinanceNews(fetchImpl))
  if (isEnabled('okx')) fetchers.push(fetchOkxNews(fetchImpl))
  for (const [src, url] of RSS_FEEDS) {
    if (isEnabled(src)) fetchers.push(fetchText(url, fetchImpl, src).then((xml) => parseRss2(xml, src)))
  }
  if (options.cryptoPanicKey?.trim() && isEnabled('cryptopanic')) {
    const currencies = [...new Set(tokens
      .map((t) => t.replace(/[-_]?(?:SWAP|PERP|FUTURES|DEFAULT)$/i, ''))
      .map((t) => t.replace(/[-_/]?(?:USDT|USDC|BUSD|FDUSD|USD)$/i, ''))
    )].filter(Boolean).join(',')
    const url = new URL('https://cryptopanic.com/api/free/v1/posts/')
    url.searchParams.set('auth_token', options.cryptoPanicKey.trim())
    if (currencies) url.searchParams.set('currencies', currencies)
    fetchers.push(fetchText(url.toString(), fetchImpl, 'cryptopanic').then((t) => parseCryptoPanic(JSON.parse(t))))
  }

  const results = await Promise.allSettled(fetchers)
  const items: NewsItem[] = []
  const unavailable: string[] = []
  for (const result of results) {
    if (result.status === 'fulfilled') {
      for (const item of result.value) {
        const ts = Date.parse(item.publishedAt)
        if (!Number.isFinite(ts) || ts < now - windowMs || ts > now + 60_000) continue
        if (tokens.length > 0 && item.source !== 'binance' && item.source !== 'okx') {
          const upper = item.title.toUpperCase()
          if (!tokens.some((t) => upper.includes(t))) continue
        }
        items.push(item)
      }
    } else {
      unavailable.push(result.reason instanceof Error ? result.reason.message : String(result.reason))
    }
  }
  items.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
  return { items: items.slice(0, limit), unavailable }
}
