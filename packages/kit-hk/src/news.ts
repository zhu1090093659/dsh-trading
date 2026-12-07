/**
 * hk_get_news 取数层（东财港股快讯 + 东财 H 股公告 + HKEX 披露易双源冗余与去重）。
 */
import {
  clampNumber,
  DEFAULT_NEWS_LIMIT,
  DEFAULT_NEWS_WINDOW_HOURS,
  fetchNewsText,
  inNewsWindow,
  MAX_NEWS_LIMIT,
} from '@dshtrading/base/kit-helpers'

export type NewsSource = 'eastmoney' | 'eastmoney-announcement' | 'hkex-announcement'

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
const HKEX_BASE = 'https://www1.hkexnews.hk'
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (dsh-trading/hk_get_news)'
const HK_MARKET_ID = '116.'
const HK_KEYWORDS = ['港股', '港交所', '香港', '恒指', '恒生']
const ANNOUNCEMENT_MAX_AGE_MS = 90 * 24 * 3_600_000
const HKEX_REQUEST_WINDOW_MS = 95 * 24 * 3_600_000
const LOOKUP_FAILURE_TTL_MS = 5 * 60_000

const hkexStockIdMemo = new Map<string, number>()
const hkexStockIdFailureMemo = new Map<string, number>()
const hkexStockIdInflight = new Map<string, Promise<number>>()

export function resetHkexAnnouncementMemo(): void {
  hkexStockIdMemo.clear()
  hkexStockIdFailureMemo.clear()
  hkexStockIdInflight.clear()
}

export function parseHkShowTime(showTime: string): number {
  const t = Date.parse(showTime.trim().replace(' ', 'T') + '+08:00')
  return Number.isFinite(t) ? t : NaN
}

export function parseHkexDateTime(value: string): number {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2})$/.exec(value.trim())
  if (m === null) return NaN
  const t = Date.parse(`${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}:00+08:00`)
  return Number.isFinite(t) ? t : NaN
}

export function isHkRelevant(item: { title: string; relatedCodes?: string[] }): boolean {
  if (item.relatedCodes?.some((c) => c.startsWith(HK_MARKET_ID))) return true
  const title = item.title.toUpperCase()
  return HK_KEYWORDS.some((k) => title.includes(k.toUpperCase()))
}

const ymdHkCompact = (ms: number): string => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10).replace(/-/g, '')

async function fetchEastmoneyHk(fetchImpl: typeof globalThis.fetch, limit: number): Promise<NewsItem[]> {
  const url = new URL(EASTMONEY_URL)
  url.searchParams.set('client', 'web')
  url.searchParams.set('biz', 'web_724')
  url.searchParams.set('sortEnd', '')
  url.searchParams.set('req_trace', '1')
  url.searchParams.set('fastColumn', '103')
  url.searchParams.set('pageSize', String(Math.max(limit * 2, 40)))
  const text = await fetchNewsText(url.toString(), { sourceName: 'eastmoney', userAgent: UA, fetchImpl, headers: { accept: 'application/json' } })
  const list = (JSON.parse(text) as { data?: { fastNewsList?: Array<{ title?: string; showTime?: string; code?: string | number; stockList?: string[] }> } }).data?.fastNewsList
  if (!Array.isArray(list)) throw new Error('eastmoney: unexpected payload (expected data.fastNewsList[])')
  const items: NewsItem[] = []
  for (const it of list) {
    if (!it.title || it.code === undefined) continue
    const ts = typeof it.showTime === 'string' ? parseHkShowTime(it.showTime) : NaN
    if (!Number.isFinite(ts)) continue
    const relatedCodes = Array.isArray(it.stockList) ? it.stockList.filter((s) => typeof s === 'string' && s.includes('.')) : undefined
    const candidate: NewsItem = {
      source: 'eastmoney',
      title: it.title,
      url: `https://finance.eastmoney.com/a/${encodeURIComponent(String(it.code))}.html`,
      publishedAt: new Date(ts).toISOString(),
      ...(relatedCodes && relatedCodes.length > 0 ? { relatedCodes } : {}),
    }
    if (isHkRelevant(candidate)) items.push(candidate)
  }
  return items
}

async function fetchEastmoneyHkAnnouncements(fetchImpl: typeof globalThis.fetch, rawSymbol: string, limit: number): Promise<NewsItem[]> {
  const clean = rawSymbol.trim().replace(/\.HK$/i, '').padStart(5, '0')
  if (!/^\d{5}$/.test(clean)) return []
  const url = new URL('https://np-anotice-stock.eastmoney.com/api/security/ann')
  url.searchParams.set('page_size', String(Math.max(limit, 20)))
  url.searchParams.set('page_index', '1')
  url.searchParams.set('ann_type', 'H')
  url.searchParams.set('client_source', 'web')
  url.searchParams.set('stock_list', clean)
  const text = await fetchNewsText(url.toString(), { sourceName: 'eastmoney-announcement', userAgent: UA, fetchImpl, headers: { accept: 'application/json' } })
  const list = (JSON.parse(text) as { data?: { list?: Array<{ art_code?: string; title_ch?: string; title?: string; display_time?: string; notice_date?: string }> } }).data?.list
  if (!Array.isArray(list)) throw new Error('eastmoney-announcement: unexpected payload (expected data.list[])')
  const items: NewsItem[] = []
  for (const it of list) {
    const title = it.title_ch || it.title
    if (!title || !it.art_code) continue
    const ts = parseHkShowTime((it.display_time || it.notice_date || '').slice(0, 19))
    if (!Number.isFinite(ts)) continue
    items.push({
      source: 'eastmoney-announcement',
      title,
      url: `https://data.eastmoney.com/notices/detail/${clean}/${encodeURIComponent(it.art_code)}.html`,
      publishedAt: new Date(ts).toISOString(),
      relatedCodes: [`116.${clean}`],
    })
  }
  return items
}

async function fetchHkexStockId(fetchImpl: typeof globalThis.fetch, code: string): Promise<number> {
  const cached = hkexStockIdMemo.get(code)
  if (cached !== undefined) return cached
  const failedAt = hkexStockIdFailureMemo.get(code)
  if (failedAt !== undefined && Date.now() - failedAt < LOOKUP_FAILURE_TTL_MS) {
    throw new Error('hkex: lookup recently failed (negative cache, retry later)')
  }
  let inflight = hkexStockIdInflight.get(code)
  if (inflight === undefined) {
    inflight = fetchHkexStockIdUncached(fetchImpl, code).finally(() => { hkexStockIdInflight.delete(code) })
    hkexStockIdInflight.set(code, inflight)
  }
  return inflight
}

async function fetchHkexStockIdUncached(fetchImpl: typeof globalThis.fetch, code: string): Promise<number> {
  const url = new URL(`${HKEX_BASE}/search/prefix.do`)
  for (const [k, v] of [['callback', 'callback'], ['lang', 'ZH'], ['type', 'A'], ['name', code], ['market', 'SEHK']] as const) {
    url.searchParams.set(k, v)
  }
  let text: string
  try {
    text = await fetchNewsText(url.toString(), { sourceName: 'hkex', userAgent: UA, fetchImpl, headers: { accept: '*/*' } })
  } catch (err) {
    hkexStockIdFailureMemo.set(code, Date.now())
    throw err
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text.replace(/^callback\(/, '').replace(/\);\s*$/, ''))
  } catch {
    hkexStockIdFailureMemo.set(code, Date.now())
    throw new Error('hkex: unexpected payload (invalid JSONP)')
  }
  const list = (parsed as { stockInfo?: Array<{ stockId?: number; code?: string }> }).stockInfo
  const hit = Array.isArray(list) ? list.find((it) => it.code === code) : undefined
  if (typeof hit?.stockId !== 'number') {
    hkexStockIdFailureMemo.set(code, Date.now())
    throw new Error('hkex: unexpected payload (expected stockInfo[].stockId for exact code match)')
  }
  hkexStockIdMemo.set(code, hit.stockId)
  return hit.stockId
}

async function fetchHkexAnnouncements(fetchImpl: typeof globalThis.fetch, rawSymbol: string, limit: number, nowMs: number): Promise<NewsItem[]> {
  const clean = rawSymbol.trim().replace(/\.HK$/i, '').padStart(5, '0')
  if (!/^\d{5}$/.test(clean)) return []
  const stockId = await fetchHkexStockId(fetchImpl, clean)
  const url = new URL(`${HKEX_BASE}/search/titleSearchServlet.do`)
  for (const [k, v] of [
    ['sortDir', '0'], ['sortByOptions', 'DateTime'], ['category', '0'], ['market', 'SEHK'],
    ['stockId', String(stockId)], ['documentType', '-1'],
    ['fromDate', ymdHkCompact(nowMs - HKEX_REQUEST_WINDOW_MS)], ['toDate', ymdHkCompact(nowMs)],
    ['title', ''], ['searchType', '1'], ['t1code', '-2'], ['t2Gcode', '-2'], ['t2code', '-2'],
    ['rowRange', String(Math.max(limit, 20))], ['lang', 'ZH'],
  ] as const) {
    url.searchParams.set(k, v)
  }
  const text = await fetchNewsText(url.toString(), { sourceName: 'hkex-announcement', userAgent: UA, fetchImpl, headers: { accept: '*/*' } })
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('hkex-announcement: unexpected payload (invalid JSON)')
  }
  const result = (parsed as { result?: string | unknown[] }).result
  let rows: unknown[]
  try {
    rows = typeof result === 'string' ? JSON.parse(result) : Array.isArray(result) ? result : []
  } catch {
    throw new Error('hkex-announcement: unexpected payload (invalid nested result JSON)')
  }
  if (!Array.isArray(rows)) throw new Error('hkex-announcement: unexpected payload (expected result[])')
  const items: NewsItem[] = []
  for (const row of rows as Array<{ TITLE?: string; DATE_TIME?: string; FILE_LINK?: string; STOCK_CODE?: string }>) {
    if (!row.TITLE || !row.FILE_LINK) continue
    if (typeof row.STOCK_CODE === 'string' && !row.STOCK_CODE.startsWith(clean)) continue
    const ts = parseHkexDateTime(row.DATE_TIME ?? '')
    if (!Number.isFinite(ts)) continue
    items.push({
      source: 'hkex-announcement',
      title: row.TITLE,
      url: `${HKEX_BASE}${row.FILE_LINK}`,
      publishedAt: new Date(ts).toISOString(),
      relatedCodes: [`116.${clean}`],
    })
  }
  return items
}

const TRAD_PAIRS =
  '報报變变动動購购會会業业資资訊讯關关聯联營营運运財财務务長长開开東东門门項项證证淨净虧亏損损積积極极環环場场標标題题續续職职執执導导師师顧顾問问講讲評评議议決决賠赔償偿質质貸贷結结費费訂订閱阅億亿兩两廣广廠厂銀银聲声識识體体總总經经銷销產产賣卖買买賬账戶户權权讓让擔担託托約约訴诉訟讼詢询復复對对審审計计備备稅税應应鏈链儲储據据領领補补貼贴凍冻註注績绩預预減减轉转離离辭辞選选舉举臨临時时間间規规則则範范貨货價价錄录屬属區区歲岁萬万與与內内實实濟济狀状況况顯显釋释說说詳详壓压風风險险靈灵遠远遜逊達达遲迟劃划歷历歸归當当鐘钟頭头發发电電龍龙'
const TRAD_TO_SIMP = new Map<string, string>(
  Array.from({ length: TRAD_PAIRS.length / 2 }, (_, i) => [TRAD_PAIRS[i * 2]!, TRAD_PAIRS[i * 2 + 1]!]),
)

function normalizeAnnouncementTitle(title: string): string {
  const stripped = title.replace(/^[^：:]*[：:]\s*/, '')
  let converted = ''
  for (const ch of stripped) converted += TRAD_TO_SIMP.get(ch) ?? ch
  return converted.replace(/[\s\p{P}\p{S}]+/gu, '')
}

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

function matchesSymbol(item: NewsItem, rawSymbol?: string): boolean {
  const needle = rawSymbol?.trim()
  if (!needle) return true
  const title = item.title.toUpperCase()
  const normalizedNeedle = needle.toUpperCase().replace(/\.HK$/i, '').replace(/^0+/, '')
  const tokens = [needle.toUpperCase(), normalizedNeedle]
  if (tokens.some((t) => t && title.includes(t))) return true
  if (item.relatedCodes) {
    return tokens.some((t) => t && item.relatedCodes!.some((c) => c.startsWith('116.') && c.slice(4).replace(/^0+/, '') === t))
  }
  return false
}

export async function aggregateNews(options: AggregateNewsOptions = {}): Promise<AggregateNewsResult> {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
  const now = options.now ?? Date.now()
  const windowHours = clampNumber(options.windowHours, DEFAULT_NEWS_WINDOW_HOURS, 1, 24 * 7)
  const windowMs = windowHours * 3_600_000
  const limit = clampNumber(options.limit, DEFAULT_NEWS_LIMIT, 1, MAX_NEWS_LIMIT)
  const enabled = options.sources
  const isEnabled = (id: NewsSource): boolean => enabled === undefined || enabled.includes(id)

  const fetchers: Promise<NewsItem[]>[] = []
  if (isEnabled('eastmoney')) fetchers.push(fetchEastmoneyHk(fetchImpl, limit))
  if (options.symbol?.trim()) {
    if (isEnabled('eastmoney-announcement')) fetchers.push(fetchEastmoneyHkAnnouncements(fetchImpl, options.symbol, limit))
    if (isEnabled('hkex-announcement')) fetchers.push(fetchHkexAnnouncements(fetchImpl, options.symbol, limit, now))
  }

  const results = await Promise.allSettled(fetchers)
  const items: NewsItem[] = []
  const unavailable: string[] = []
  for (const result of results) {
    if (result.status === 'fulfilled') {
      for (const item of result.value) {
        const maxAge = item.source.includes('announcement') ? ANNOUNCEMENT_MAX_AGE_MS : windowMs
        if (inNewsWindow(item.publishedAt, now, maxAge) && matchesSymbol(item, options.symbol)) items.push(item)
      }
    } else {
      unavailable.push(result.reason instanceof Error ? result.reason.message : String(result.reason))
    }
  }

  const kept: NewsItem[] = []
  for (const item of items) {
    if (!kept.some((k) => isCrossSourceDup(k, item))) kept.push(item)
  }
  kept.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
  return { items: kept.slice(0, limit), unavailable }
}
