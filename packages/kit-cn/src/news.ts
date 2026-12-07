/**
 * cn_get_news 取数层（东财快讯 + 个股新闻检索 + 东财/巨潮股票公告 + 东财基金公告）。
 */
import {
  clampNumber,
  DEFAULT_NEWS_LIMIT,
  DEFAULT_NEWS_TIMEOUT_MS,
  DEFAULT_NEWS_WINDOW_HOURS,
  fetchNewsText,
  inNewsWindow,
  MAX_NEWS_LIMIT,
} from '@dshtrading/base/kit-helpers'

export type NewsSource = 'eastmoney' | 'eastmoney-symbol-news' | 'eastmoney-announcement' | 'eastmoney-fund-announcement' | 'cninfo-announcement'

export interface NewsItem {
  source: string
  title: string
  url: string
  publishedAt: string
  relatedCodes?: string[]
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

const EASTMONEY_URL = 'https://np-listapi.eastmoney.com/comm/web/getFastNewsList'
const EASTMONEY_SYMBOL_NEWS_URL = 'https://search-api-web.eastmoney.com/search/jsonp'
const EASTMONEY_FUND_ANNOUNCEMENT_URL = 'https://api.fund.eastmoney.com/f10/JJGG'
const EASTMONEY_FUND_ANNOUNCEMENT_DETAIL_BASE = 'https://fund.eastmoney.com/gonggao/'
const CNINFO_BASE = 'https://www.cninfo.com.cn'
const CNINFO_PDF_BASE = 'https://static.cninfo.com.cn/'
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (dsh-trading/cn_get_news)'
const ANNOUNCEMENT_MAX_AGE_MS = 90 * 24 * 3_600_000
const SYMBOL_NEWS_WINDOW_MS = 7 * 24 * 3_600_000
const CNINFO_REQUEST_WINDOW_MS = 95 * 24 * 3_600_000
const LOOKUP_FAILURE_TTL_MS = 5 * 60_000

const cninfoOrgIdMemo = new Map<string, string>()
const cninfoOrgIdFailureMemo = new Map<string, number>()
const cninfoOrgIdInflight = new Map<string, Promise<string>>()

export function resetCninfoAnnouncementMemo(): void {
  cninfoOrgIdMemo.clear()
  cninfoOrgIdFailureMemo.clear()
  cninfoOrgIdInflight.clear()
}

export function parseCnShowTime(showTime: string): number {
  const t = Date.parse(showTime.trim().replace(' ', 'T') + '+08:00')
  return Number.isFinite(t) ? t : NaN
}

const ymdHk = (ms: number): string => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10)
const isCnExchangeTradedFundCode = (code: string): boolean => /^(15|16|50|51|52|56|58)/.test(code)

async function fetchEastmoney(fetchImpl: typeof globalThis.fetch, limit: number): Promise<NewsItem[]> {
  const url = new URL(EASTMONEY_URL)
  for (const [k, v] of [['client', 'web'], ['biz', 'web_724'], ['sortEnd', ''], ['req_trace', '1'], ['fastColumn', '102'], ['pageSize', String(Math.max(limit, 20))]] as const) {
    url.searchParams.set(k, v)
  }
  const text = await fetchNewsText(url.toString(), { sourceName: 'eastmoney', userAgent: UA, fetchImpl, headers: { accept: 'application/json' } })
  const list = (JSON.parse(text) as { data?: { fastNewsList?: Array<{ title?: string; showTime?: string; code?: string | number; stockList?: string[] }> } }).data?.fastNewsList
  if (!Array.isArray(list)) throw new Error('eastmoney: unexpected payload (expected data.fastNewsList[])')
  const items: NewsItem[] = []
  for (const it of list) {
    if (!it.title || it.code === undefined) continue
    const ts = typeof it.showTime === 'string' ? parseCnShowTime(it.showTime) : NaN
    if (!Number.isFinite(ts)) continue
    const relatedCodes = Array.isArray(it.stockList) ? it.stockList.filter((s) => typeof s === 'string' && s.includes('.')) : undefined
    items.push({
      source: 'eastmoney',
      title: it.title,
      url: `https://finance.eastmoney.com/a/${encodeURIComponent(String(it.code))}.html`,
      publishedAt: new Date(ts).toISOString(),
      ...(relatedCodes && relatedCodes.length > 0 ? { relatedCodes } : {}),
    })
  }
  return items
}

async function fetchEastmoneySymbolNews(fetchImpl: typeof globalThis.fetch, rawSymbol: string, limit: number): Promise<NewsItem[]> {
  const raw = rawSymbol.trim()
  const indexMatch = /^(\d{6})\.(SH|SZ)$/i.exec(raw)
  if (indexMatch !== null) {
    const code = indexMatch[1] ?? ''
    const ex = (indexMatch[2] ?? '').toUpperCase()
    if ((ex === 'SH' && code.startsWith('000')) || (ex === 'SZ' && code.startsWith('399'))) return []
  }
  const stockCode = raw.replace(/\.(SH|SZ|BJ)$/i, '')
  if (!/^\d{6}$/.test(stockCode)) return []
  const param = {
    uid: '', keyword: stockCode, type: ['cmsArticleWebOld'], client: 'web', clientType: 'web', clientVersion: 'curr',
    param: { cmsArticleWebOld: { searchScope: 'default', sort: 'default', pageIndex: 1, pageSize: Math.max(limit, 20), preTag: '', postTag: '' } },
  }
  const url = new URL(EASTMONEY_SYMBOL_NEWS_URL)
  url.searchParams.set('cb', 'cb')
  url.searchParams.set('param', JSON.stringify(param))
  const rawText = await fetchNewsText(url.toString(), {
    sourceName: 'eastmoney-symbol-news', userAgent: UA, fetchImpl,
    headers: { accept: '*/*', referer: 'https://so.eastmoney.com/' },
  })
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText.trim().replace(/^[^ (]+\(/, '').replace(/\)\s*;?\s*$/, ''))
  } catch {
    throw new Error('eastmoney-symbol-news: unexpected payload (invalid JSONP/JSON)')
  }
  const list = (parsed as { result?: { cmsArticleWebOld?: Array<{ date?: string; title?: string; url?: string }> } }).result?.cmsArticleWebOld
  if (!Array.isArray(list)) throw new Error('eastmoney-symbol-news: unexpected payload (expected result.cmsArticleWebOld[])')
  const items: NewsItem[] = []
  for (const it of list) {
    const title = typeof it.title === 'string' ? it.title.replace(/<[^>]*>/g, '').trim() : ''
    const ts = typeof it.date === 'string' ? parseCnShowTime(it.date) : NaN
    const itemUrl = typeof it.url === 'string' ? it.url.trim() : ''
    if (title.length === 0 || !Number.isFinite(ts) || !/^https?:\/\//.test(itemUrl)) continue
    items.push({ source: 'eastmoney-symbol-news', title, url: itemUrl, publishedAt: new Date(ts).toISOString(), relatedCodes: [stockCode] })
  }
  return items
}

async function fetchEastmoneyAnnouncements(fetchImpl: typeof globalThis.fetch, rawSymbol: string, limit: number): Promise<NewsItem[]> {
  const stockCode = rawSymbol.trim().replace(/\.(SH|SZ|BJ)$/i, '')
  if (!/^\d{6}$/.test(stockCode)) return []
  const url = new URL('https://np-anotice-stock.eastmoney.com/api/security/ann')
  for (const [k, v] of [['page_size', String(Math.max(limit, 20))], ['page_index', '1'], ['ann_type', 'A'], ['client_source', 'web'], ['stock_list', stockCode]] as const) {
    url.searchParams.set(k, v)
  }
  const text = await fetchNewsText(url.toString(), { sourceName: 'eastmoney-announcement', userAgent: UA, fetchImpl, headers: { accept: 'application/json' } })
  const list = (JSON.parse(text) as { data?: { list?: Array<{ art_code?: string; title?: string; display_time?: string; notice_date?: string }> } }).data?.list
  if (!Array.isArray(list)) throw new Error('eastmoney-announcement: unexpected payload (expected data.list[])')
  const items: NewsItem[] = []
  for (const it of list) {
    if (!it.title || !it.art_code) continue
    const ts = parseCnShowTime((it.display_time || it.notice_date || '').slice(0, 19))
    if (!Number.isFinite(ts)) continue
    items.push({
      source: 'eastmoney-announcement',
      title: it.title,
      url: `https://data.eastmoney.com/notices/detail/${stockCode}/${encodeURIComponent(it.art_code)}.html`,
      publishedAt: new Date(ts).toISOString(),
      relatedCodes: [stockCode],
    })
  }
  return items
}

async function fetchCninfoOrgId(fetchImpl: typeof globalThis.fetch, code: string): Promise<string> {
  const cached = cninfoOrgIdMemo.get(code)
  if (cached !== undefined) return cached
  const failedAt = cninfoOrgIdFailureMemo.get(code)
  if (failedAt !== undefined && Date.now() - failedAt < LOOKUP_FAILURE_TTL_MS) {
    throw new Error('cninfo: lookup recently failed (negative cache, retry later)')
  }
  let inflight = cninfoOrgIdInflight.get(code)
  if (inflight === undefined) {
    inflight = fetchCninfoOrgIdUncached(fetchImpl, code).finally(() => { cninfoOrgIdInflight.delete(code) })
    cninfoOrgIdInflight.set(code, inflight)
  }
  return inflight
}

async function fetchCninfoOrgIdUncached(fetchImpl: typeof globalThis.fetch, code: string): Promise<string> {
  const url = new URL(`${CNINFO_BASE}/new/information/topSearch/detailOfQuery`)
  url.searchParams.set('keyWord', code)
  url.searchParams.set('maxSecNum', '10')
  url.searchParams.set('maxListNum', '5')
  let response: Response
  try {
    response = await fetchImpl(url, { method: 'POST', body: '', headers: { accept: '*/*', 'user-agent': UA }, signal: AbortSignal.timeout(DEFAULT_NEWS_TIMEOUT_MS) })
  } catch (err) {
    cninfoOrgIdFailureMemo.set(code, Date.now())
    throw err
  }
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    cninfoOrgIdFailureMemo.set(code, Date.now())
    throw new Error(`cninfo: HTTP ${response.status}${body ? ` — ${body.slice(0, 160)}` : ''}`)
  }
  const text = await response.text().catch((err: unknown) => { throw err instanceof Error ? err : new Error(String(err)) })
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch {
    cninfoOrgIdFailureMemo.set(code, Date.now())
    throw new Error('cninfo: unexpected payload (invalid JSON)')
  }
  const list = (parsed as { keyBoardList?: Array<{ code?: string; orgId?: string }> }).keyBoardList
  const hit = Array.isArray(list) ? list.find((it) => it.code === code) : undefined
  if (typeof hit?.orgId !== 'string' || hit.orgId.length === 0) {
    cninfoOrgIdFailureMemo.set(code, Date.now())
    throw new Error('cninfo: unexpected payload (expected keyBoardList[].orgId for exact code match)')
  }
  cninfoOrgIdMemo.set(code, hit.orgId)
  return hit.orgId
}

async function fetchCninfoAnnouncements(fetchImpl: typeof globalThis.fetch, rawSymbol: string, limit: number, nowMs: number): Promise<NewsItem[]> {
  const stockCode = rawSymbol.trim().replace(/\.(SH|SZ|BJ)$/i, '')
  if (!/^\d{6}$/.test(stockCode) || !/^(6|0|3)/.test(stockCode)) return []
  const orgId = await fetchCninfoOrgId(fetchImpl, stockCode)
  const form = new URLSearchParams({
    pageNum: '1', pageSize: String(Math.max(limit, 20)), column: stockCode.startsWith('6') ? 'sse' : 'szse',
    tabName: 'fulltext', plate: '', stock: `${stockCode},${orgId}`, searchkey: '', secid: '', category: '', trade: '',
    seDate: `${ymdHk(nowMs - CNINFO_REQUEST_WINDOW_MS)}~${ymdHk(nowMs)}`, sortName: '', sortType: '', isHLtitle: 'true',
  })
  const response = await fetchImpl(`${CNINFO_BASE}/new/hisAnnouncement/query`, {
    method: 'POST',
    headers: { accept: '*/*', 'user-agent': UA, 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8', 'x-requested-with': 'XMLHttpRequest' },
    body: form.toString(),
    signal: AbortSignal.timeout(DEFAULT_NEWS_TIMEOUT_MS),
  })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new Error(`cninfo-announcement: HTTP ${response.status}${body ? ` — ${body.slice(0, 160)}` : ''}`)
  }
  let parsed: unknown
  try { parsed = JSON.parse(await response.text()) } catch {
    throw new Error('cninfo-announcement: unexpected payload (invalid JSON)')
  }
  const raw = (parsed as { announcements?: Array<{ secCode?: string; announcementTitle?: string; announcementTime?: number; adjunctUrl?: string }> | null }).announcements
  if (raw !== null && raw !== undefined && !Array.isArray(raw)) throw new Error('cninfo-announcement: unexpected payload (expected announcements[])')
  const items: NewsItem[] = []
  for (const it of Array.isArray(raw) ? raw : []) {
    if (!it.announcementTitle || !it.adjunctUrl) continue
    if (typeof it.secCode === 'string' && it.secCode !== stockCode) continue
    const ts = typeof it.announcementTime === 'number' && Number.isFinite(it.announcementTime) ? it.announcementTime : NaN
    if (!Number.isFinite(ts)) continue
    items.push({
      source: 'cninfo-announcement',
      title: it.announcementTitle,
      url: `${CNINFO_PDF_BASE}${it.adjunctUrl.replace(/^\//, '')}`,
      publishedAt: new Date(ts).toISOString(),
      relatedCodes: [stockCode],
    })
  }
  return items
}

async function fetchEastmoneyFundAnnouncements(fetchImpl: typeof globalThis.fetch, rawSymbol: string, limit: number): Promise<NewsItem[]> {
  const fundCode = rawSymbol.trim().replace(/\.(SH|SZ|BJ)$/i, '')
  if (!/^\d{6}$/.test(fundCode) || !isCnExchangeTradedFundCode(fundCode)) return []
  const url = new URL(EASTMONEY_FUND_ANNOUNCEMENT_URL)
  url.searchParams.set('fundcode', fundCode)
  url.searchParams.set('pageIndex', '1')
  url.searchParams.set('pageSize', String(Math.max(limit, 20)))
  url.searchParams.set('type', '0')
  const text = await fetchNewsText(url.toString(), {
    sourceName: 'eastmoney-fund-announcement', userAgent: UA, fetchImpl,
    headers: { accept: 'application/json', referer: `https://fundf10.eastmoney.com/jjgg_${fundCode}.html` },
  })
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch {
    throw new Error('eastmoney-fund-announcement: unexpected payload (invalid JSON)')
  }
  const raw = (parsed as { Data?: Array<{ FUNDCODE?: string; TITLE?: string; PUBLISHDATEDesc?: string; ID?: string }> | null }).Data
  if (raw !== null && raw !== undefined && !Array.isArray(raw)) throw new Error('eastmoney-fund-announcement: unexpected payload (expected Data[])')
  const items: NewsItem[] = []
  for (const it of Array.isArray(raw) ? raw : []) {
    if (!it.TITLE || !it.ID) continue
    if (typeof it.FUNDCODE === 'string' && it.FUNDCODE !== fundCode) continue
    const ts = typeof it.PUBLISHDATEDesc === 'string' ? Date.parse(`${it.PUBLISHDATEDesc.trim()}T00:00:00+08:00`) : NaN
    if (!Number.isFinite(ts)) continue
    items.push({
      source: 'eastmoney-fund-announcement',
      title: it.TITLE,
      url: `${EASTMONEY_FUND_ANNOUNCEMENT_DETAIL_BASE}${fundCode},${encodeURIComponent(it.ID)}.html`,
      publishedAt: new Date(ts).toISOString(),
      relatedCodes: [fundCode],
    })
  }
  return items
}

const normalizeAnnouncementTitle = (title: string): string =>
  title.replace(/^[^：:]*[：:]\s*/, '').replace(/[\s\p{P}\p{S}]+/gu, '')

function isCrossSourceDup(a: NewsItem, b: NewsItem): boolean {
  if (a.source === b.source || !a.source.includes('announcement') || !b.source.includes('announcement')) return false
  const ta = Date.parse(a.publishedAt)
  const tb = Date.parse(b.publishedAt)
  if (!Number.isFinite(ta) || !Number.isFinite(tb) || Math.abs(ta - tb) > 24 * 3_600_000) return false
  const na = normalizeAnnouncementTitle(a.title)
  const nb = normalizeAnnouncementTitle(b.title)
  if (na.length === 0 || nb.length === 0) return false
  if (na === nb) return true
  const n = Math.min(na.length, nb.length)
  if (n < 8) return false
  let common = 0
  while (common < n && na[common] === nb[common]) common++
  if (common < 6 || na.startsWith(nb) || nb.startsWith(na)) return false
  let suffix = 0
  while (suffix < n - common && na[na.length - 1 - suffix] === nb[nb.length - 1 - suffix]) suffix++
  return suffix >= 2
}

function dedupeNewsByTitle(items: NewsItem[]): NewsItem[] {
  const kept: NewsItem[] = []
  const seen = new Map<string, Array<{ ts: number; source: string }>>()
  for (const item of items) {
    const key = item.title.replace(/[\s\p{P}\p{S}]+/gu, '').toUpperCase()
    const ts = Date.parse(item.publishedAt)
    const entries = key.length > 0 ? seen.get(key) : undefined
    if (entries !== undefined && entries.some((e) => e.source !== item.source && Math.abs(e.ts - ts) <= 24 * 3_600_000)) continue
    if (key.length > 0) {
      if (entries === undefined) seen.set(key, [{ ts, source: item.source }])
      else entries.push({ ts, source: item.source })
    }
    kept.push(item)
  }
  return kept
}

function matchesSymbol(item: NewsItem, rawSymbol?: string): boolean {
  const needle = rawSymbol?.trim()
  if (!needle) return true
  const title = item.title.toUpperCase()
  const tokens = [needle.toUpperCase(), needle.replace(/\.(SH|SZ|BJ)$/i, '').toUpperCase()]
  if (tokens.some((t) => t && title.includes(t))) return true
  if (item.relatedCodes) {
    const codes = item.relatedCodes.map((c) => c.split('.').slice(-1)[0]!.toUpperCase())
    return tokens.some((t) => t && codes.includes(t))
  }
  return false
}

export async function aggregateNews(options: AggregateNewsOptions = {}): Promise<AggregateNewsResult> {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
  const now = options.now ?? Date.now()
  const windowHours = clampNumber(options.windowHours, DEFAULT_NEWS_WINDOW_HOURS, 1, 24 * 7)
  const windowMs = windowHours * 3_600_000
  const limit = clampNumber(options.limit, DEFAULT_NEWS_LIMIT, 1, MAX_NEWS_LIMIT)
  const symbolNewsWindowMs = Math.max(windowMs, SYMBOL_NEWS_WINDOW_MS)
  const enabled = options.sources
  const isEnabled = (id: NewsSource): boolean => enabled === undefined || enabled.includes(id)

  const tasks: Promise<NewsItem[]>[] = []
  if (isEnabled('eastmoney')) tasks.push(fetchEastmoney(fetchImpl, limit))
  if (options.symbol) {
    if (isEnabled('eastmoney-symbol-news')) tasks.push(fetchEastmoneySymbolNews(fetchImpl, options.symbol, limit))
    if (isEnabled('eastmoney-announcement')) tasks.push(fetchEastmoneyAnnouncements(fetchImpl, options.symbol, limit))
    if (isEnabled('cninfo-announcement')) tasks.push(fetchCninfoAnnouncements(fetchImpl, options.symbol, limit, now))
    if (isEnabled('eastmoney-fund-announcement')) tasks.push(fetchEastmoneyFundAnnouncements(fetchImpl, options.symbol, limit))
  }

  const results = await Promise.allSettled(tasks)
  const items: NewsItem[] = []
  const unavailable: string[] = []
  for (const result of results) {
    if (result.status === 'fulfilled') {
      for (const item of result.value) {
        const maxAge = item.source.includes('announcement')
          ? ANNOUNCEMENT_MAX_AGE_MS
          : item.source === 'eastmoney-symbol-news' ? symbolNewsWindowMs : windowMs
        if (!inNewsWindow(item.publishedAt, now, maxAge)) continue
        if (options.symbol !== undefined && item.source !== 'eastmoney-symbol-news' && !matchesSymbol(item, options.symbol)) continue
        items.push(item)
      }
    } else {
      unavailable.push(result.reason instanceof Error ? result.reason.message : String(result.reason))
    }
  }

  const kept: NewsItem[] = []
  for (const item of items) {
    if (!kept.some((k) => isCrossSourceDup(k, item))) kept.push(item)
  }
  const deduped = dedupeNewsByTitle(kept)
  deduped.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
  return { items: deduped.slice(0, limit), unavailable }
}
