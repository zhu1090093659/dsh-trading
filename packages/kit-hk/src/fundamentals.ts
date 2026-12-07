/**
 * hk_get_fundamentals 取数与解析层（WS4 港股财务与估值基本面数据面）。
 * @module @dshtrading/kit-hk/fundamentals
 */
import type {
  FinancialCell,
  FinancialIndicatorRow,
  FinancialReportMatrix,
  FundamentalsPackage,
  StockFundamentals,
} from '@dshtrading/api'
import { toFiniteNumber } from '@dshtrading/api/connector-kit'

export interface HkFundamentalsOptions {
  symbol: string
  fetch?: typeof globalThis.fetch
}

export interface HkFundamentalsResult {
  data?: StockFundamentals
  amplitudePercent?: number
  turnoverValueHkd?: number
  nameEn?: string
  unavailable?: string[]
}

const TENCENT_HK_QUOTE_BASE = 'https://qt.gtimg.cn/q=r_hk'
const UPSTREAM_TIMEOUT_MS = 10_000

async function fetchJsonUpstream<T>(url: string, fetchImpl: typeof globalThis.fetch): Promise<T | undefined> {
  const res = await fetchImpl(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) })
  return res.ok ? ((await res.json()) as T) : undefined
}

export function normalizeHkSymbol(input: string): { code5: string; canonical: string } {
  const raw = input.trim().toLowerCase().replace(/\.hk$/, '')
  if (!/^\d{1,5}$/.test(raw)) {
    throw new Error(`hk_get_fundamentals: invalid HK stock symbol ${JSON.stringify(input)} — expected e.g. 00700, 700, 00700.HK`)
  }
  const code5 = raw.padStart(5, '0')
  return { code5, canonical: `${code5}.HK` }
}

export async function fetchHkFundamentals(options: HkFundamentalsOptions): Promise<HkFundamentalsResult> {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const { code5, canonical } = normalizeHkSymbol(options.symbol)
  const unavailable: string[] = []
  try {
    const res = await fetchImpl(`${TENCENT_HK_QUOTE_BASE}${code5}`)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const text = new TextDecoder('gbk').decode(await res.arrayBuffer())
    const match = /="([^"]+)"/.exec(text)
    if (!match?.[1]) throw new Error(`no quote data returned for r_hk${code5}`)
    const fields = match[1].split('~')
    if (fields.length < 45) throw new Error(`incomplete quote data received for r_hk${code5} (fields: ${fields.length})`)

    const peDynamic = toFiniteNumber(fields[39])
    const totalMarketCapYi = toFiniteNumber(fields[44])
    const floatMarketCapYi = toFiniteNumber(fields[45])
    const dividendYield = toFiniteNumber(fields[47])
    return {
      data: {
        symbol: canonical,
        name: fields[1],
        marketCap: totalMarketCapYi ? totalMarketCapYi * 100_000_000 : undefined,
        floatMarketCap: floatMarketCapYi ? floatMarketCapYi * 100_000_000 : undefined,
        peTtm: toFiniteNumber(fields[57]) ?? peDynamic,
        peDynamic,
        pb: toFiniteNumber(fields[58]),
        dividendYield: dividendYield ? dividendYield / 100 : undefined,
        turnoverRate: toFiniteNumber(fields[59]),
        fiftyTwoWeekHigh: toFiniteNumber(fields[48]),
        fiftyTwoWeekLow: toFiniteNumber(fields[49]),
        timestamp: Date.now(),
      },
      amplitudePercent: toFiniteNumber(fields[43]),
      turnoverValueHkd: toFiniteNumber(fields[37]),
      nameEn: fields[46],
      unavailable,
    }
  } catch (err) {
    unavailable.push(`tencent-hk-quote: ${err instanceof Error ? err.message : String(err)}`)
    return { unavailable }
  }
}

export function formatHkReportPeriod(dateStr: string): string {
  if (!dateStr) return ''
  const m = /(\d{4})[-/](\d{2})[-/](\d{2})/.exec(dateStr)
  if (!m) return dateStr.slice(0, 7)
  const [, y, mo] = m
  return mo === '03' || mo === '3' ? `${y}/Q1` : mo === '06' || mo === '6' ? `${y}/H1` : mo === '09' || mo === '9' ? `${y}/Q3` : mo === '12' ? `${y}/FY` : `${y}/${mo}`
}

export async function fetchHkFinancialMatrix(
  symbol: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<FinancialReportMatrix | undefined> {
  try {
    const { code5 } = normalizeHkSymbol(symbol)
    const url = `https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_HKF10_FN_MAININDICATOR&columns=ALL&filter=(SECUCODE%3D%22${code5}.HK%22)&pageNumber=1&pageSize=8&sortTypes=-1&sortColumns=REPORT_DATE`
    const rawRows = (await fetchJsonUpstream<{ result?: { data?: Array<Record<string, unknown>> } }>(url, fetchImpl))?.result?.data
    if (!Array.isArray(rawRows) || rawRows.length === 0) return undefined

    const list = [...rawRows].reverse()
    const periods = list.map(r => formatHkReportPeriod(String(r.REPORT_DATE ?? '')))
    const latestPeriod = periods[periods.length - 1] ?? ''
    const makeRow = (id: string, name: string, valKey: string, yoyKey?: string, unit?: string): FinancialIndicatorRow => {
      const values: Record<string, FinancialCell> = {}
      list.forEach((r, idx) => {
        const rawVal = r[valKey]
        values[periods[idx]!] = {
          value: typeof rawVal === 'number' && Number.isFinite(rawVal) ? rawVal : undefined,
          changePercent: yoyKey && typeof r[yoyKey] === 'number' ? (r[yoyKey] as number) : undefined,
        }
      })
      return { id, name, unit, values }
    }
    return {
      currency: 'HKD',
      latestReportTitle: latestPeriod ? `${latestPeriod.replace('/', '财年')} 财报` : undefined,
      periods,
      groups: [
        { id: 'per_share', title: '每股指标', rows: [makeRow('bps', '每股净资产', 'BPS', 'BPS_YOY', 'HKD'), makeRow('basic_eps', '基本每股收益', 'BASIC_EPS', 'BASIC_EPS_YOY', 'HKD'), makeRow('dividend_ps', '每股股息', 'DPS', undefined, 'HKD')] },
        { id: 'profitability', title: '盈利能力', rows: [makeRow('gross_margin', '销售毛利率', 'GROSS_PROFIT_RATIO', undefined, '%'), makeRow('net_margin', '销售净利率', 'NET_PROFIT_RATIO', undefined, '%'), makeRow('roe', '净资产收益率 (ROE)', 'ROE', undefined, '%'), makeRow('roa', '总资产收益率 (ROA)', 'ROA', undefined, '%')] },
        { id: 'growth', title: '收益与成长', rows: [makeRow('revenue', '营业总收入', 'TOTAL_OPERATE_INCOME', 'TOTAL_OPERATE_INCOME_YOY', 'HKD'), makeRow('net_profit', '股东应占溢利/净利润', 'PARENT_NETPROFIT', 'PARENT_NETPROFIT_YOY', 'HKD')] },
      ],
    }
  } catch {
    return undefined
  }
}

export async function fetchHkFundamentalsPackage(
  symbol: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<FundamentalsPackage> {
  const { canonical } = normalizeHkSymbol(symbol)
  const [quoteRes, matrix] = await Promise.all([
    fetchHkFundamentals({ symbol, fetch: fetchImpl }),
    fetchHkFinancialMatrix(symbol, fetchImpl),
  ])
  const stock = quoteRes.data ? { ...quoteRes.data, amplitudePercent: quoteRes.amplitudePercent } : undefined
  return {
    market: 'hk',
    symbol: canonical,
    stock,
    matrix,
    profile: stock ? {
      symbol: canonical,
      name: stock.name ?? quoteRes.nameEn,
      description: `${stock.name ?? canonical}（港股上市公司），包含港股每股指标、盈利能力与历史多期财报。`,
    } : undefined,
  }
}

export function renderHkFundamentals(result: HkFundamentalsResult, requestedSymbol: string): string {
  const { data, amplitudePercent, turnoverValueHkd, nameEn, unavailable = [] } = result
  if (!data) {
    return `hk_get_fundamentals ${requestedSymbol}: no fundamental data available.${unavailable.length > 0 ? ` (errors: ${unavailable.join('; ')})` : ''}`
  }
  const lines = [`hk_get_fundamentals ${data.symbol}${data.name ? ` (${data.name})` : ''}${nameEn ? ` [${nameEn}]` : ''}:`]
  if (data.marketCap !== undefined) lines.push(`- 总市值: ${(data.marketCap / 100_000_000).toFixed(2)} 亿港元 (HKD)`)
  if (data.floatMarketCap !== undefined) lines.push(`- 流通市值: ${(data.floatMarketCap / 100_000_000).toFixed(2)} 亿港元 (HKD)`)
  if (data.peTtm !== undefined) lines.push(`- 滚动市盈率 (PE TTM): ${data.peTtm.toFixed(2)}`)
  if (data.peDynamic !== undefined) lines.push(`- 动态市盈率: ${data.peDynamic.toFixed(2)}`)
  if (data.pb !== undefined) lines.push(`- 市净率 (PB): ${data.pb.toFixed(2)}`)
  if (data.dividendYield !== undefined) lines.push(`- 股息率 (Dividend Yield): ${(data.dividendYield * 100).toFixed(2)}%`)
  if (data.turnoverRate !== undefined) lines.push(`- 换手率: ${data.turnoverRate.toFixed(2)}%`)
  if (amplitudePercent !== undefined) lines.push(`- 振幅: ${amplitudePercent.toFixed(2)}%`)
  if (turnoverValueHkd !== undefined) lines.push(`- 今日成交额: ${(turnoverValueHkd / 100_000_000).toFixed(2)} 亿港元`)
  if (data.fiftyTwoWeekLow !== undefined && data.fiftyTwoWeekHigh !== undefined) {
    lines.push(`- 52 周最高/最低: HK$${data.fiftyTwoWeekLow.toFixed(3)} ~ HK$${data.fiftyTwoWeekHigh.toFixed(3)}`)
  }
  if (unavailable.length > 0) lines.push(`  (errors: ${unavailable.join('; ')})`)
  return lines.join('\n')
}
