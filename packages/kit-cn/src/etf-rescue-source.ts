/**
 * 「ETF 托底」网络面：五个上游端点的取数与重试/节流，不碰文件系统。
 */
import { TradingServiceError } from '@dshtrading/connector-akshare'
import {
  findEtfRescueBasket, parseFundNavPayload, parseIndexCalibration,
  parseSseEtfShares, parseSzseEtfShares, parseTencentIndexCloses, readXlsxSheet,
  type IndexCalibrationReading,
} from './etf-rescue.js'

const BROWSER_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36'
export const FUND_NAV_PAGE_SIZE = 20
export const CALIBRATION_MIN_INTERVAL_MS = 200
const FUND_NAV_MAX_PAGES = 300
const CALIBRATION_ATTEMPTS = 2
const REQUEST_ATTEMPTS = 2

export interface EtfRescueSourceOptions {
  readonly fetchImpl?: typeof fetch | undefined
  readonly timeoutMs?: number | undefined
  readonly calibrationDelayMs?: number | undefined
  readonly sleep?: ((ms: number) => Promise<void>) | undefined
  readonly now?: (() => Date) | undefined
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

export class EtfRescueSource {
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly calibrationDelayMs: number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => Date

  constructor(options: EtfRescueSourceOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.timeoutMs = options.timeoutMs ?? 30_000
    this.calibrationDelayMs = options.calibrationDelayMs ?? CALIBRATION_MIN_INTERVAL_MS
    this.sleep = options.sleep ?? defaultSleep
    this.now = options.now ?? (() => new Date())
  }

  private async request(url: string, headers: Record<string, string>, timeoutMs: number): Promise<Response> {
    let response: Response
    try {
      response = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
    } catch (error) {
      throw new TradingServiceError('TRADING_NETWORK', `etf-rescue network error (${url}): ${errorMessage(error)}`, error)
    }
    if (!response.ok) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `etf-rescue HTTP ${response.status} ${response.statusText} (${url})`)
    }
    return response
  }

  private async requestJson(url: string, headers: Record<string, string>, timeoutMs = this.timeoutMs): Promise<unknown> {
    const response = await this.request(url, headers, timeoutMs)
    let text: string
    try { text = await response.text() } catch (error) {
      throw new TradingServiceError('TRADING_NETWORK', `etf-rescue read error (${url}): ${errorMessage(error)}`, error)
    }
    try { return JSON.parse(text) as unknown } catch (error) {
      throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `etf-rescue invalid JSON (${url}): ${text.slice(0, 120)}`, error)
    }
  }

  private async requestBytes(url: string, headers: Record<string, string>, timeoutMs = this.timeoutMs): Promise<Uint8Array> {
    const response = await this.request(url, headers, timeoutMs)
    try { return new Uint8Array(await response.arrayBuffer()) } catch (error) {
      throw new TradingServiceError('TRADING_NETWORK', `etf-rescue read error (${url}): ${errorMessage(error)}`, error)
    }
  }

  private async withRetry<T>(label: string, run: () => Promise<T>): Promise<T> {
    let last: unknown
    for (let attempt = 1; attempt <= REQUEST_ATTEMPTS; attempt += 1) {
      try { return await run() } catch (error) {
        last = error
        if (attempt < REQUEST_ATTEMPTS) await this.sleep(400 * attempt)
      }
    }
    if (last instanceof TradingServiceError) throw last
    throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `etf-rescue ${label} failed: ${errorMessage(last)}`, last)
  }

  async fetchSseShares(date: string): Promise<Record<string, number>> {
    const url = `https://query.sse.com.cn/commonQuery.do?isPagination=true&pageHelp.pageSize=10000&pageHelp.pageNo=1&pageHelp.beginPage=1&pageHelp.cacheSize=1&pageHelp.endPage=1&sqlId=COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L&STAT_DATE=${date}`
    return this.withRetry(`sse shares ${date}`, async () => {
      const payload = await this.requestJson(url, { Referer: 'https://www.sse.com.cn/', Accept: 'application/json' })
      try { return parseSseEtfShares(payload) } catch (error) {
        throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `etf-rescue sse shares ${date}: ${errorMessage(error)}`, error)
      }
    })
  }

  async fetchSzseShares(startDate: string, endDate: string): Promise<Record<string, Record<string, number>>> {
    const url = `https://www.szse.cn/api/report/ShowReport?SHOWTYPE=xlsx&CATALOGID=scsj_fund_jjgm&TABKEY=tab1&txtStart=${startDate}&txtEnd=${endDate}&jjlb=ETF&random=${Math.random().toFixed(6)}`
    return this.withRetry(`szse shares ${startDate}..${endDate}`, async () => {
      const bytes = await this.requestBytes(url, { Referer: 'https://www.szse.cn/market/fund/volume/etf/index.html', 'User-Agent': BROWSER_USER_AGENT }, 120_000)
      let parsed: Record<string, Record<string, number>>
      try { parsed = parseSzseEtfShares(bytes) } catch (error) {
        throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `etf-rescue szse shares ${startDate}..${endDate}: ${errorMessage(error)}`, error)
      }
      if (Object.keys(parsed).length === 0) {
        let header = ''
        try { header = readXlsxSheet(bytes) } catch { header = '' }
        if (!header.includes('日期')) {
          throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `etf-rescue szse shares ${startDate}..${endDate}: 上游返回空表（区间可能超过 6 个月）`)
        }
      }
      return parsed
    })
  }

  async fetchFundNav(code: string, startDate: string): Promise<Record<string, number>> {
    return this.withRetry(`fund nav ${code}`, async () => {
      const navs: Record<string, number> = {}
      for (let page = 1; page <= FUND_NAV_MAX_PAGES; page += 1) {
        const url = `https://api.fund.eastmoney.com/f10/lsjz?fundCode=${code}&pageIndex=${page}&pageSize=${FUND_NAV_PAGE_SIZE}&startDate=${startDate}&endDate=`
        const payload = await this.requestJson(url, { Referer: 'https://fundf10.eastmoney.com/', 'User-Agent': BROWSER_USER_AGENT })
        const errCode = (payload as { ErrCode?: unknown } | null | undefined)?.ErrCode
        if (typeof errCode === 'number' && errCode !== 0) {
          throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `etf-rescue fund lsjz ErrCode ${errCode} for ${code}`)
        }
        let pageNavs: Record<string, number>
        try { pageNavs = parseFundNavPayload(payload) } catch (error) {
          throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `etf-rescue fund nav ${code}: ${errorMessage(error)}`, error)
        }
        Object.assign(navs, pageNavs)
        const total = (payload as { TotalCount?: unknown } | null | undefined)?.TotalCount
        const totalCount = typeof total === 'number' && Number.isFinite(total) ? total : 0
        if (Object.keys(pageNavs).length < FUND_NAV_PAGE_SIZE || page * FUND_NAV_PAGE_SIZE >= totalCount) break
      }
      return navs
    })
  }

  async fetchIndexCloses(indexCode: string, startDate: string, endDate: string): Promise<Record<string, number>> {
    const exchange = findEtfRescueBasket(indexCode)?.exchange ?? (indexCode.startsWith('399') ? 'sz' : 'sh')
    const quoteKey = exchange + indexCode
    const spanDays = Math.max(1, Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86_400_000))
    const count = Math.min(2000, Math.max(120, spanDays * 2 + 40))
    const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${quoteKey},day,${startDate},${endDate},${count},qfq`
    return this.withRetry(`index closes ${indexCode}`, async () => {
      const payload = await this.requestJson(url, { Referer: 'https://gu.qq.com/' }, 20_000)
      const msg = (payload as { msg?: unknown } | null | undefined)?.msg
      if (typeof msg === 'string' && msg.trim() !== '') throw new TradingServiceError('TRADING_UPSTREAM_ERROR', `etf-rescue tencent kline ${indexCode}: ${msg}`)
      return parseTencentIndexCloses(payload, quoteKey)
    })
  }

  private async attemptCalibration(url: string): Promise<IndexCalibrationReading | undefined> {
    for (let attempt = 1; attempt <= CALIBRATION_ATTEMPTS; attempt += 1) {
      try {
        const reading = parseIndexCalibration(await this.requestJson(url, { Referer: 'https://quote.eastmoney.com/', 'User-Agent': BROWSER_USER_AGENT }, 15_000))
        if (reading !== undefined) return reading
      } catch { /* fallback to prior k */ }
      if (attempt < CALIBRATION_ATTEMPTS) await this.sleep(this.calibrationDelayMs)
    }
    return undefined
  }

  async calibrateIndex(indexCode: string): Promise<(IndexCalibrationReading & { readonly k: number }) | undefined> {
    const secid = `${indexCode.startsWith('399') ? 0 : 1}.${indexCode}`
    for (const url of [
      `https://push2.eastmoney.com/api/qt/stock/get?secid=${secid}&fields=f43,f58,f117`,
      `https://push2.eastmoney.com/api/qt/ulist.np/get?secids=${secid}&fields=f2,f12,f14,f21`,
    ]) {
      const reading = await this.attemptCalibration(url)
      await this.sleep(this.calibrationDelayMs)
      if (reading !== undefined) return { ...reading, k: reading.floatMarketCap / reading.close }
    }
    return undefined
  }

  nowIso(): string { return this.now().toISOString() }
}
