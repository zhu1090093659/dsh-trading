/**
 * cn_get_fundamentals 取数与解析层（WS4 A 股财务与估值基本面数据面）。
 * @module @dshtrading/kit-cn/fundamentals
 */
import type {
  CompanyProfile,
  DividendItem,
  FinancialCell,
  FinancialIndicatorRow,
  FinancialReportMatrix,
  ForecastSummary,
  FundamentalsPackage,
  HolderNumSummary,
  InsiderTradeItem,
  InstitutionalHoldingItem,
  MainOperationSegment,
  OperatingEfficiency,
  ResearchReportItem,
  ShareholderItem,
  SplitItem,
  StockFundamentals,
} from '@dshtrading/api'
import { toFiniteNumber } from '@dshtrading/api/connector-kit'
import { HiThinkRestClient } from '@dshtrading/connector-hithink'

export interface CnFundamentalsOptions {
  symbol: string
  fetch?: typeof globalThis.fetch | undefined
  skipCache?: boolean | undefined
}

export interface CnFundamentalsResult {
  data?: StockFundamentals
  amplitudePercent?: number
  limitUpPrice?: number
  limitDownPrice?: number
  peStatic?: number
  unavailable?: string[]
}

export interface EastmoneyReportRow {
  REPORT_DATE?: string; EPSJB?: number; EPSXS?: number; BPS?: number; ROEJQ?: number; ZZCJLL?: number
  XSMLL?: number; XSJLL?: number; TOTALOPERATEREVE?: number; PARENTNETPROFIT?: number; KCFJCXSYJLR?: number
  MGJYXJJE?: number; ZCFZL?: number; EPSJBTZ?: number; BPSTZ?: number; XSMLL_TB?: number
  TOTALOPERATEREVETZ?: number; PARENTNETPROFITTZ?: number; KCFJCXSYJLRTZ?: number; ROEJQTZ?: number
  ZCFZLTZ?: number; MGJYXJJETZ?: number; SECURITY_NAME_ABBR?: string
}

const TENCENT_QUOTE_BASE = 'https://qt.gtimg.cn/q='
const UPSTREAM_TIMEOUT_MS = 10_000
const FUNDAMENTALS_TTL_MS = 5 * 60 * 1000
const MATRIX_TTL_MS = 24 * 60 * 60 * 1000

const fundamentalsCache = new Map<string, { data: CnFundamentalsResult; expiresAt: number }>()
const matrixCache = new Map<string, { data: FinancialReportMatrix | undefined; expiresAt: number }>()

async function fetchJsonUpstream<T>(url: string, fetchImpl: typeof globalThis.fetch): Promise<T | undefined> {
  const res = await fetchImpl(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) })
  return res.ok ? ((await res.json()) as T) : undefined
}

const datacenterUrl = (reportName: string, filterKey: string, filterVal: string, pageSize: number, sortCol: string, host = 'datacenter'): string =>
  `https://${host}.eastmoney.com/${host === 'datacenter' ? 'securities/' : ''}api/data/v1/get?reportName=${reportName}&columns=ALL&filter=(${filterKey}%3D%22${filterVal}%22)&pageNumber=1&pageSize=${pageSize}&sortTypes=-1&sortColumns=${sortCol}`

export function normalizeCnSymbol(input: string): { wire: string; canonical: string } {
  const raw = input.trim().toLowerCase()
  const m = /^(?:(sh|sz)(\d{6})|(\d{6})(?:\.(sh|sz))?)$/.exec(raw)
  if (!m) throw new Error(`cn_get_fundamentals: invalid A-share symbol ${JSON.stringify(input)} — expected e.g. 600519, 600519.SH, sh600519`)
  const code = (m[2] ?? m[3]) as string
  const prefix = m[1] ?? m[4] ?? (code.startsWith('6') || code.startsWith('9') ? 'sh' : 'sz')
  return { wire: `${prefix}${code}`, canonical: `${code}.${prefix.toUpperCase()}` }
}

export async function fetchCnFundamentals(options: CnFundamentalsOptions): Promise<CnFundamentalsResult> {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const { wire, canonical } = normalizeCnSymbol(options.symbol)
  const unavailable: string[] = []
  if (!options.skipCache) {
    const cached = fundamentalsCache.get(canonical)
    if (cached && cached.expiresAt > Date.now()) return cached.data
  }

  const hithinkApiKey = process.env.HITHINK_FINANCE_API_KEY
  if (hithinkApiKey) {
    try {
      const client = new HiThinkRestClient({ apiKey: hithinkApiKey, fetchImpl })
      const [hithinkFund] = await Promise.all([
        client.getStockFundamentals(canonical),
        client.getTicker(canonical).catch(() => undefined),
      ])
      const result: CnFundamentalsResult = {
        data: { symbol: canonical, peTtm: hithinkFund.peTtm, peDynamic: hithinkFund.peDynamic, pb: hithinkFund.pb, ps: hithinkFund.ps, timestamp: hithinkFund.timestamp },
        unavailable,
      }
      fundamentalsCache.set(canonical, { data: result, expiresAt: Date.now() + FUNDAMENTALS_TTL_MS })
      return result
    } catch (err) {
      unavailable.push(`hithink-official: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  try {
    const res = await fetchImpl(`${TENCENT_QUOTE_BASE}${wire}`)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const text = new TextDecoder('gbk').decode(await res.arrayBuffer())
    const match = /="([^"]+)"/.exec(text)
    if (!match?.[1]) throw new Error(`no quote data returned for ${wire}`)
    const fields = match[1].split('~')
    if (fields.length < 45) throw new Error(`incomplete quote data received for ${wire} (fields: ${fields.length})`)

    const peDynamic = toFiniteNumber(fields[39])
    const floatMarketCapYi = toFiniteNumber(fields[44])
    const totalMarketCapYi = toFiniteNumber(fields[45])
    const result: CnFundamentalsResult = {
      data: {
        symbol: canonical,
        name: fields[1],
        marketCap: totalMarketCapYi ? totalMarketCapYi * 100_000_000 : undefined,
        floatMarketCap: floatMarketCapYi ? floatMarketCapYi * 100_000_000 : undefined,
        peTtm: toFiniteNumber(fields[53]) ?? peDynamic,
        peDynamic,
        pb: toFiniteNumber(fields[46]),
        turnoverRate: toFiniteNumber(fields[38]),
        fiftyTwoWeekHigh: toFiniteNumber(fields[67]),
        fiftyTwoWeekLow: toFiniteNumber(fields[68]),
        timestamp: Date.now(),
      },
      amplitudePercent: toFiniteNumber(fields[43]),
      limitUpPrice: toFiniteNumber(fields[47]),
      limitDownPrice: toFiniteNumber(fields[48]),
      peStatic: toFiniteNumber(fields[52]),
      unavailable,
    }
    fundamentalsCache.set(canonical, { data: result, expiresAt: Date.now() + FUNDAMENTALS_TTL_MS })
    return result
  } catch (err) {
    unavailable.push(`tencent-quote: ${err instanceof Error ? err.message : String(err)}`)
    return { unavailable }
  }
}

export function formatReportPeriod(dateStr: string): string {
  if (!dateStr) return ''
  const m = /(\d{4})[-/](\d{2})[-/](\d{2})/.exec(dateStr)
  if (!m) return dateStr.slice(0, 7)
  const [, y, mo] = m
  return mo === '03' || mo === '3' ? `${y}/Q1` : mo === '06' || mo === '6' ? `${y}/H1` : mo === '09' || mo === '9' ? `${y}/Q3` : mo === '12' ? `${y}/FY` : `${y}/${mo}`
}

export async function fetchCnFinancialMatrix(symbol: string, fetchImpl: typeof globalThis.fetch = globalThis.fetch): Promise<FinancialReportMatrix | undefined> {
  try {
    const { canonical, wire } = normalizeCnSymbol(symbol)
    const cached = matrixCache.get(canonical)
    if (cached && cached.expiresAt > Date.now()) return cached.data

    const code = canonical.split('.')[0]!
    const fullCode = `${wire.slice(0, 2).toUpperCase()}${code}`
    let rawRows: EastmoneyReportRow[] = []
    try {
      const json = await fetchJsonUpstream<{ data?: EastmoneyReportRow[] }>(`https://emweb.securities.eastmoney.com/PC_HSF10/NewFinanceAnalysis/ZYZBAjaxNew?type=0&code=${fullCode}`, fetchImpl)
      if (json === undefined) return undefined
      if (Array.isArray(json.data) && json.data.length > 0) rawRows = json.data.slice(0, 8)
    } catch { /* fallback to datacenter */ }

    if (rawRows.length === 0) {
      try {
        const json = await fetchJsonUpstream<{ result?: { data?: EastmoneyReportRow[] } }>(datacenterUrl('RPT_LICO_FN_CPD', 'SECURITY_CODE', code, 8, 'REPORTDATE', 'datacenter-web'), fetchImpl)
        if (json === undefined) return undefined
        if (Array.isArray(json.result?.data) && json.result.data.length > 0) rawRows = json.result.data
      } catch { /* fallback */ }
    }
    if (rawRows.length === 0) return undefined

    const list = [...rawRows].reverse()
    const periods = list.map(r => formatReportPeriod(r.REPORT_DATE ?? ''))
    const latestPeriod = periods[periods.length - 1] ?? ''
    const makeRow = (id: string, name: string, valKey: keyof EastmoneyReportRow, yoyKey?: keyof EastmoneyReportRow, unit?: string): FinancialIndicatorRow => {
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

    const matrixResult: FinancialReportMatrix = {
      currency: 'CNY',
      latestReportTitle: latestPeriod ? `${latestPeriod.replace('/', '财年')} 财报` : undefined,
      periods,
      groups: [
        { id: 'per_share', title: '每股指标', rows: [makeRow('bps', '每股净资产', 'BPS', 'BPSTZ', '元'), makeRow('basic_eps', '基本每股收益', 'EPSJB', 'EPSJBTZ', '元'), makeRow('diluted_eps', '稀释每股收益', 'EPSXS', undefined, '元'), makeRow('operating_cash_flow_ps', '每股经营现金净流量', 'MGJYXJJE', 'MGJYXJJETZ', '元')] },
        { id: 'profitability', title: '盈利能力', rows: [makeRow('gross_margin', '销售毛利率', 'XSMLL', 'XSMLL_TB', '%'), makeRow('net_margin', '销售净利率', 'XSJLL', undefined, '%'), makeRow('roe', '净资产收益率 (ROE)', 'ROEJQ', 'ROEJQTZ', '%'), makeRow('roa', '总资产收益率 (ROA)', 'ZZCJLL', undefined, '%')] },
        { id: 'growth', title: '收益与成长', rows: [makeRow('revenue', '营业总收入', 'TOTALOPERATEREVE', 'TOTALOPERATEREVETZ', '元'), makeRow('net_profit', '归母净利润', 'PARENTNETPROFIT', 'PARENTNETPROFITTZ', '元'), makeRow('deduct_net_profit', '扣非净利润', 'KCFJCXSYJLR', 'KCFJCXSYJLRTZ', '元')] },
        { id: 'cash_debt', title: '现金流与偿债', rows: [makeRow('debt_to_asset_ratio', '资产负债率', 'ZCFZL', 'ZCFZLTZ', '%')] },
      ],
    }
    matrixCache.set(canonical, { data: matrixResult, expiresAt: Date.now() + MATRIX_TTL_MS })
    return matrixResult
  } catch {
    return undefined
  }
}

export async function fetchCnCompanyProfile(symbol: string, fetchImpl: typeof globalThis.fetch = globalThis.fetch): Promise<CompanyProfile | undefined> {
  try {
    const { canonical, wire } = normalizeCnSymbol(symbol)
    const code = canonical.split('.')[0]!
    const jb = (await fetchJsonUpstream<{ jbzl?: Record<string, string> }>(`https://emweb.securities.eastmoney.com/PC_HSF10/CompanySurvey/CompanySurveyAjax?code=${wire.slice(0, 2).toUpperCase()}${code}`, fetchImpl))?.jbzl
    if (!jb) return undefined
    const executives: Array<{ name: string; title: string }> = []
    if (jb.dsz) executives.push({ name: jb.dsz, title: '董事长' })
    if (jb.zjl && jb.zjl !== jb.dsz) executives.push({ name: jb.zjl, title: '总经理' })
    if (jb.dm) executives.push({ name: jb.dm, title: '董事会秘书' })
    if (jb.frdb && jb.frdb !== jb.dsz && jb.frdb !== jb.zjl) executives.push({ name: jb.frdb, title: '法定代表人' })
    return {
      symbol: canonical, name: jb.agjc || jb.gsmc, fullName: jb.gsmc, nameEn: jb.ywmc,
      industry: jb.sszjhhy || jb.sshy, sector: jb.sshy, chairman: jb.dsz, generalManager: jb.zjl,
      legalRepresentative: jb.frdb, boardSecretary: jb.dm, registeredCapital: jb.zczb,
      address: jb.bgdz || jb.zcdz, businessScope: jb.jyfw,
      employeeCount: jb.gyrs ? `${Number(jb.gyrs).toLocaleString()} 人` : undefined,
      description: jb.gsjj?.trim(),
      website: jb.gswz ? (jb.gswz.startsWith('http') ? jb.gswz : `https://${jb.gswz}`) : undefined,
      executives,
    }
  } catch {
    return undefined
  }
}

async function fetchCnReportList(symbol: string, fetchImpl: typeof globalThis.fetch): Promise<Array<Record<string, unknown>>> {
  try {
    const code = normalizeCnSymbol(symbol).canonical.split('.')[0]!
    const list = (await fetchJsonUpstream<{ data?: Array<Record<string, unknown>> }>(`https://reportapi.eastmoney.com/report/list?industryCode=*&pageSize=10&industry=*&rating=&ratingChange=&beginTime=&endTime=&pageNo=1&fields=&qType=0&orgCode=&code=${code}`, fetchImpl))?.data
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

function classifyRating(rating: string): 'buy' | 'hold' | 'sell' | 'other' {
  if (rating.includes('买入') || rating.includes('增持') || rating.includes('强烈推荐')) return 'buy'
  if (rating.includes('中性') || rating.includes('持有') || rating.includes('观望')) return 'hold'
  if (rating.includes('减持') || rating.includes('卖出')) return 'sell'
  return 'other'
}

export async function fetchCnForecast(symbol: string, fetchImpl: typeof globalThis.fetch = globalThis.fetch, reportList?: Array<Record<string, unknown>>): Promise<ForecastSummary | undefined> {
  try {
    const list = reportList ?? await fetchCnReportList(symbol, fetchImpl)
    if (list.length === 0) return undefined
    const buckets: [number[], number[], number[]] = [[], [], []]
    let buyRatingCount = 0, holdRatingCount = 0, sellRatingCount = 0
    for (const item of list) {
      const vals = [item.predictThisYearEps, item.predictNextYearEps, item.predictNextTwoYearEps]
      vals.forEach((v, i) => { const n = Number(v); if (Number.isFinite(n) && n > 0) buckets[i]!.push(n) })
      const b = classifyRating(String(item.emRatingName || item.rating || ''))
      if (b === 'buy') buyRatingCount++
      else if (b === 'hold') holdRatingCount++
      else if (b === 'sell') sellRatingCount++
    }
    const avg = (arr: number[]) => (arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : undefined)
    const avgs = buckets.map(avg)
    const year = new Date().getFullYear()
    const items = avgs.flatMap((v, i) => v === undefined ? [] : [{ year: `${year + i}E`, eps: Number(v.toFixed(2)), revenue: 0, netProfit: 0, orgCount: buckets[i]!.length }])
    return { epsCurrentYear: avgs[0], epsNextYear: avgs[1], buyRatingCount, holdRatingCount, sellRatingCount, totalOrgs: list.length, items: items.length > 0 ? items : undefined }
  } catch {
    return undefined
  }
}

export async function fetchCnReports(symbol: string, fetchImpl: typeof globalThis.fetch = globalThis.fetch, reportList?: Array<Record<string, unknown>>): Promise<ResearchReportItem[]> {
  try {
    const rawList = reportList ?? await fetchCnReportList(symbol, fetchImpl)
    return rawList.map((r, idx) => ({
      id: String(r.infoCode || `report_${idx}`),
      title: String(r.title || '个股研究报告'),
      orgName: String(r.orgSName || r.orgName || '机构研报'),
      author: Array.isArray(r.author) ? r.author.join(', ').replace(/^\d+\./, '') : String(r.researcher || r.author || ''),
      rating: typeof r.emRatingName === 'string' && r.emRatingName !== '' ? r.emRatingName : (typeof r.rating === 'string' && r.rating !== '' ? r.rating : undefined),
      publishDate: String(r.publishDate || '').slice(0, 10),
      summary: typeof r.summary === 'string' && r.summary !== '' ? r.summary : (typeof r.coreView === 'string' && r.coreView !== '' ? r.coreView : undefined),
      url: r.infoCode ? `https://data.eastmoney.com/report/zw_stock.jshtml?infocode=${r.infoCode}` : undefined,
    }))
  } catch {
    return []
  }
}

export async function fetchCnMainOperations(symbol: string, fetchImpl: typeof globalThis.fetch = globalThis.fetch): Promise<MainOperationSegment[]> {
  try {
    const rawList = (await fetchJsonUpstream<{ result?: { data?: Array<Record<string, unknown>> } }>(datacenterUrl('RPT_F10_FN_MAINOP', 'SECUCODE', normalizeCnSymbol(symbol).canonical, 30, 'REPORT_DATE'), fetchImpl))?.result?.data
    if (!Array.isArray(rawList) || rawList.length === 0) return []
    const latestDate = rawList[0]?.REPORT_DATE
    const filtered = latestDate ? rawList.filter(r => r.REPORT_DATE === latestDate) : rawList.slice(0, 15)
    return filtered.map(r => {
      const typeCode = String(r.MAINOP_TYPE || '')
      const rawRatio = Number(r.MBI_RATIO || 0)
      const rawMargin = Number(r.GROSS_RPOFIT_RATIO || 0)
      const grossMargin = rawMargin > 1 ? rawMargin : rawMargin * 100
      return {
        segmentName: String(r.ITEM_NAME || '主营业务'),
        classification: typeCode === '1' ? 'industry' : typeCode === '3' ? 'region' : 'product',
        revenue: Number(r.MAIN_BUSINESS_INCOME || 0),
        revenueRatio: rawRatio > 1 ? rawRatio : rawRatio * 100,
        grossProfit: Number(r.MAIN_BUSINESS_RPOFIT || 0) || undefined,
        grossMargin: Number.isFinite(grossMargin) && grossMargin !== 0 ? grossMargin : undefined,
      }
    })
  } catch {
    return []
  }
}

export async function fetchCnCorporateActions(symbol: string, fetchImpl: typeof globalThis.fetch = globalThis.fetch): Promise<{ dividends: DividendItem[]; splits: SplitItem[] }> {
  try {
    const code = normalizeCnSymbol(symbol).canonical.split('.')[0]!
    const rawList = (await fetchJsonUpstream<{ result?: { data?: Array<Record<string, unknown>> } }>(datacenterUrl('RPT_SHAREBONUS_DET', 'SECURITY_CODE', code, 20, 'REPORT_DATE'), fetchImpl))?.result?.data
    if (!Array.isArray(rawList)) return { dividends: [], splits: [] }
    const dividends: DividendItem[] = []
    const splits: SplitItem[] = []
    for (const r of rawList) {
      const planText = String(r.IMPL_PLAN_PROFILE || '分配方案')
      const cash = Number(r.PRETAX_BONUS_RMB || 0)
      const bonusRatio = Number(r.BONUS_RATIO || 0)
      const itRatio = Number(r.IT_RATIO || 0)
      if (cash > 0 || planText.includes('派')) {
        dividends.push({
          planYear: String(r.REPORT_DATE || r.PLAN_NOTICE_DATE || '').slice(0, 4),
          dividendPlan: planText,
          cashDividend: cash > 0 ? cash : undefined,
          exDividendDate: r.EX_DIVIDEND_DATE ? String(r.EX_DIVIDEND_DATE).slice(0, 10) : undefined,
          dividendDate: r.EQUITY_RECORD_DATE ? String(r.EQUITY_RECORD_DATE).slice(0, 10) : undefined,
          recordDate: r.NOTICE_DATE ? String(r.NOTICE_DATE).slice(0, 10) : undefined,
          dividendYield: typeof r.DIVIDENT_RATIO === 'number' ? r.DIVIDENT_RATIO : undefined,
        })
      }
      if (bonusRatio > 0 || itRatio > 0 || planText.includes('送') || planText.includes('转')) {
        splits.push({
          date: String(r.EX_DIVIDEND_DATE || r.NOTICE_DATE || r.REPORT_DATE || '').slice(0, 10),
          ratio: planText,
          description: `实施方案: 每10股送${bonusRatio}股, 转增${itRatio}股 (实施进度: ${r.ASSIGN_PROGRESS || '实施完成'})`,
        })
      }
    }
    return { dividends, splits }
  } catch {
    return { dividends: [], splits: [] }
  }
}

export async function fetchCnEfficiency(symbol: string, fetchImpl: typeof globalThis.fetch = globalThis.fetch): Promise<OperatingEfficiency | undefined> {
  try {
    const d = (await fetchJsonUpstream<{ result?: { data?: Array<Record<string, unknown>> } }>(datacenterUrl('RPT_F10_FINANCE_MAINFINADATA', 'SECUCODE', normalizeCnSymbol(symbol).canonical, 5, 'REPORT_DATE'), fetchImpl))?.result?.data?.[0]
    if (!d) return undefined
    const n = (k: string) => (typeof d[k] === 'number' ? (d[k] as number) : undefined)
    return {
      inventoryTurnoverDays: n('CHZZTS'), accountsReceivableTurnoverDays: n('YSZKZZTS'),
      operatingCycleDays: n('OPERATE_CYCLE'), totalAssetTurnover: n('TOAZZL'),
      grossProfitMargin: n('XSMLL'), netProfitMargin: n('XSJLL'),
      currentRatio: n('LD'), quickRatio: n('SD'), roe: n('ROEJQ'),
    }
  } catch {
    return undefined
  }
}

export async function fetchCnShareholdersData(symbol: string, fetchImpl: typeof globalThis.fetch = globalThis.fetch): Promise<{
  shareholders: ShareholderItem[]; institutionalHoldings: InstitutionalHoldingItem[]; insiderTrades: InsiderTradeItem[]
}> {
  try {
    const rawList = (await fetchJsonUpstream<{ result?: { data?: Array<Record<string, unknown>> } }>(datacenterUrl('RPT_F10_EH_FREEHOLDERS', 'SECUCODE', normalizeCnSymbol(symbol).canonical, 10, 'END_DATE'), fetchImpl))?.result?.data
    if (!Array.isArray(rawList)) return { shareholders: [], institutionalHoldings: [], insiderTrades: [] }
    const shareholders: ShareholderItem[] = []
    const institutionalHoldings: InstitutionalHoldingItem[] = []
    const insiderTrades: InsiderTradeItem[] = []
    for (const r of rawList) {
      const name = String(r.HOLDER_NAME ?? '--')
      const shares = typeof r.HOLD_NUM === 'number' ? r.HOLD_NUM : undefined
      const ratio = typeof r.FREE_HOLDNUM_RATIO === 'number' ? r.FREE_HOLDNUM_RATIO : (typeof r.HOLD_RATIO === 'number' ? r.HOLD_RATIO : undefined)
      const changeNum = typeof r.HOLD_NUM_CHANGE === 'number' ? r.HOLD_NUM_CHANGE : undefined
      const change = changeNum === undefined || changeNum === 0 ? '不变' : `${changeNum > 0 ? '增持' : '减持'} ${Math.abs(changeNum).toLocaleString()} 股`
      const orgType = String(r.HOLDER_TYPE || (r.IS_HOLDORG === '1' ? '机构投资者' : '一般股东'))
      shareholders.push({ name, shares, ratio, change })
      if (r.IS_HOLDORG === '1' || /公司|基金|香港|投资|保险/.test(orgType)) {
        institutionalHoldings.push({ orgName: name, orgType, holdingShares: shares ?? 0, holdingRatio: ratio ?? 0, marketCap: typeof r.HOLDER_MARKET_CAP === 'number' ? r.HOLDER_MARKET_CAP : undefined, change })
      }
      if (changeNum !== undefined && changeNum !== 0) {
        insiderTrades.push({ holderName: name, changeType: changeNum > 0 ? '增持' : '减持', changeShares: Math.abs(changeNum), postHoldingRatio: ratio, date: r.UPDATE_DATE ? String(r.UPDATE_DATE).slice(0, 10) : undefined })
      }
    }
    return { shareholders, institutionalHoldings, insiderTrades }
  } catch {
    return { shareholders: [], institutionalHoldings: [], insiderTrades: [] }
  }
}

export async function fetchCnHoldersSummary(symbol: string, fetchImpl: typeof globalThis.fetch = globalThis.fetch): Promise<HolderNumSummary | undefined> {
  try {
    const first = (await fetchJsonUpstream<{ result?: { data?: Array<Record<string, unknown>> } }>(datacenterUrl('RPT_F10_EH_HOLDERNUM', 'SECUCODE', normalizeCnSymbol(symbol).canonical, 5, 'END_DATE'), fetchImpl))?.result?.data?.[0]
    if (!first) return undefined
    return {
      totalHolders: Number(first.HOLDER_TOTAL_NUM) || undefined,
      totalHoldersChangeRatio: Number(first.TOTAL_NUM_RATIO) || undefined,
      avgFreeShares: Number(first.AVG_FREE_SHARES) || undefined,
      avgHoldAmount: Number(first.AVG_HOLD_AMT) || undefined,
      concentration: String(first.HOLD_FOCUS || '适中'),
      reportDate: String(first.END_DATE || '').slice(0, 10),
    }
  } catch {
    return undefined
  }
}

export async function fetchCnFundamentalsPackage(symbol: string, fetchImpl: typeof globalThis.fetch = globalThis.fetch): Promise<FundamentalsPackage> {
  const { canonical } = normalizeCnSymbol(symbol)
  const reportList = await fetchCnReportList(symbol, fetchImpl)
  const [quoteRes, matrix, profile, shData, forecast, reports, mainOperations, actions, holderSummary, efficiency] = await Promise.all([
    fetchCnFundamentals({ symbol, fetch: fetchImpl }), fetchCnFinancialMatrix(symbol, fetchImpl),
    fetchCnCompanyProfile(symbol, fetchImpl), fetchCnShareholdersData(symbol, fetchImpl),
    fetchCnForecast(symbol, fetchImpl, reportList), fetchCnReports(symbol, fetchImpl, reportList),
    fetchCnMainOperations(symbol, fetchImpl), fetchCnCorporateActions(symbol, fetchImpl),
    fetchCnHoldersSummary(symbol, fetchImpl), fetchCnEfficiency(symbol, fetchImpl),
  ])
  const stock = quoteRes.data ? { ...quoteRes.data, amplitudePercent: quoteRes.amplitudePercent, limitUpPrice: quoteRes.limitUpPrice, limitDownPrice: quoteRes.limitDownPrice, peStatic: quoteRes.peStatic } : undefined
  return {
    market: 'cn', symbol: canonical, stock, matrix, profile,
    shareholders: shData.shareholders, institutionalHoldings: shData.institutionalHoldings, insiderTrades: shData.insiderTrades,
    forecast, reports, mainOperations, efficiency, holderSummary, dividends: actions.dividends, splits: actions.splits,
  }
}

export function renderCnFundamentals(result: CnFundamentalsResult, requestedSymbol: string): string {
  const { data, amplitudePercent, limitUpPrice, limitDownPrice, peStatic, unavailable = [] } = result
  if (!data) {
    return `cn_get_fundamentals ${requestedSymbol}: no fundamental data available.${unavailable.length > 0 ? ` (errors: ${unavailable.join('; ')})` : ''}`
  }
  const lines = [`cn_get_fundamentals ${data.symbol}${data.name ? ` (${data.name})` : ''}:`]
  if (data.marketCap !== undefined) lines.push(`- 总市值: ${(data.marketCap / 100_000_000).toFixed(2)} 亿元 CNY`)
  if (data.floatMarketCap !== undefined) lines.push(`- 流通市值: ${(data.floatMarketCap / 100_000_000).toFixed(2)} 亿元 CNY`)
  if (data.peTtm !== undefined) lines.push(`- 滚动市盈率 (PE TTM): ${data.peTtm.toFixed(2)}`)
  if (data.peDynamic !== undefined) lines.push(`- 动态市盈率: ${data.peDynamic.toFixed(2)}`)
  if (peStatic !== undefined) lines.push(`- 静态市盈率: ${peStatic.toFixed(2)}`)
  if (data.pb !== undefined) lines.push(`- 市净率 (PB): ${data.pb.toFixed(2)}`)
  if (data.turnoverRate !== undefined) lines.push(`- 换手率: ${data.turnoverRate.toFixed(2)}%`)
  if (amplitudePercent !== undefined) lines.push(`- 振幅: ${amplitudePercent.toFixed(2)}%`)
  if (limitUpPrice !== undefined && limitDownPrice !== undefined) lines.push(`- 涨跌停区间: ¥${limitDownPrice.toFixed(2)} (跌停) ~ ¥${limitUpPrice.toFixed(2)} (涨停)`)
  if (data.fiftyTwoWeekLow !== undefined && data.fiftyTwoWeekHigh !== undefined) lines.push(`- 52 周最高/最低: ¥${data.fiftyTwoWeekLow.toFixed(2)} ~ ¥${data.fiftyTwoWeekHigh.toFixed(2)}`)
  if (unavailable.length > 0) lines.push(`  (errors: ${unavailable.join('; ')})`)
  return lines.join('\n')
}
