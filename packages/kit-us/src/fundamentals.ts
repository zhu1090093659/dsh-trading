/**
 * us_get_fundamentals 取数与聚合层（WS4 美股财务与估值基本面数据面）。
 * @module @dshtrading/kit-us/fundamentals
 */
import type {
  CompanyProfile,
  FinancialCell,
  FinancialReportMatrix,
  FundamentalsPackage,
  StockFundamentals,
} from '@dshtrading/api'

export interface UsFundamentalsOptions {
  symbol: string
  fetch?: typeof globalThis.fetch
}

export interface UsFundamentalsResult {
  data?: StockFundamentals
  beta?: number
  fiftyTwoWeekChangePercent?: number
  avgVolume3Month?: number
  currency?: string
  exchange?: string
  unavailable?: string[]
}

const YAHOO_QUOTE_URL = 'https://query1.finance.yahoo.com/v7/finance/quote'
const YAHOO_CHART_URL = 'https://query2.finance.yahoo.com/v8/finance/chart'
const YAHOO_UA = 'Mozilla/5.0'
const UPSTREAM_TIMEOUT_MS = 10_000
const US_FUNDAMENTALS_TTL_MS = 5 * 60 * 1000
const US_MATRIX_TTL_MS = 24 * 60 * 60 * 1000

export function normalizeUsSymbol(input: string): string {
  const sym = input.trim().toUpperCase()
  if (!/^[A-Z0-9.\-^=]{1,12}$/.test(sym)) {
    throw new Error(`us_get_fundamentals: invalid US symbol ${JSON.stringify(input)} — expected e.g. AAPL, BRK.B, ^GSPC`)
  }
  return sym
}

interface CacheEntry<T> { data: T; expiresAt: number }
const usFundamentalsCache = new Map<string, CacheEntry<UsFundamentalsResult>>()
const usMatrixCache = new Map<string, CacheEntry<{ matrix?: FinancialReportMatrix; profile?: CompanyProfile }>>()

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err))

async function fetchYahooJson(url: string, fetchImpl: typeof globalThis.fetch, ua = true): Promise<Response> {
  return fetchImpl(url, {
    headers: ua ? { accept: 'application/json', 'user-agent': YAHOO_UA } : { accept: 'application/json' },
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  })
}

export async function fetchUsFundamentals(options: UsFundamentalsOptions): Promise<UsFundamentalsResult> {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const symbol = normalizeUsSymbol(options.symbol)
  const unavailable: string[] = []
  const cached = usFundamentalsCache.get(symbol)
  if (cached && cached.expiresAt > Date.now()) return cached.data

  const fmpApiKey = process.env.FMP_API_KEY
  if (fmpApiKey) {
    try {
      const fmpRes = await fetchYahooJson(`https://financialmodelingprep.com/api/v3/profile/${encodeURIComponent(symbol)}?apikey=${fmpApiKey}`, fetchImpl, false)
      if (fmpRes.ok) {
        const p = ((await fmpRes.json()) as Array<{
          symbol: string; companyName?: string; mktCap?: number; beta?: number; volAvg?: number
          range?: string; currency?: string; exchangeShortName?: string
        }>)?.[0]
        if (p) {
          const parts = p.range?.split('-')
          const fiftyTwoWeekLow = parts?.length === 2 ? Number(parts[0]) : undefined
          const fiftyTwoWeekHigh = parts?.length === 2 ? Number(parts[1]) : undefined
          const result: UsFundamentalsResult = {
            data: {
              symbol: p.symbol ?? symbol,
              ...(p.companyName ? { name: p.companyName } : {}),
              ...(p.mktCap !== undefined ? { marketCap: p.mktCap } : {}),
              ...(fiftyTwoWeekHigh !== undefined && Number.isFinite(fiftyTwoWeekHigh) ? { fiftyTwoWeekHigh } : {}),
              ...(fiftyTwoWeekLow !== undefined && Number.isFinite(fiftyTwoWeekLow) ? { fiftyTwoWeekLow } : {}),
              timestamp: Date.now(),
            },
            ...(p.beta !== undefined ? { beta: p.beta } : {}),
            ...(p.volAvg !== undefined ? { avgVolume3Month: p.volAvg } : {}),
            ...(p.currency ? { currency: p.currency } : {}),
            ...(p.exchangeShortName ? { exchange: p.exchangeShortName } : {}),
            unavailable,
          }
          usFundamentalsCache.set(symbol, { data: result, expiresAt: Date.now() + US_FUNDAMENTALS_TTL_MS })
          return result
        }
      }
    } catch (err) {
      unavailable.push(`fmp-official: ${errMsg(err)}`)
    }
  }

  try {
    const url = new URL(YAHOO_QUOTE_URL)
    url.searchParams.set('symbols', symbol)
    const response = await fetchYahooJson(url.toString(), fetchImpl)
    if (response.ok) {
      const item = ((await response.json()) as {
        quoteResponse?: { result?: Array<Record<string, unknown>> }
      }).quoteResponse?.result?.[0] as {
        symbol?: string; shortName?: string; longName?: string; marketCap?: number; trailingPE?: number
        forwardPE?: number; priceToBook?: number; epsTrailingTwelveMonths?: number; dividendYield?: number
        trailingAnnualDividendYield?: number; fiftyTwoWeekHigh?: number; fiftyTwoWeekLow?: number
        fiftyTwoWeekChangePercent?: number; averageDailyVolume3Month?: number; beta?: number
        currency?: string; fullExchangeName?: string
      } | undefined
      if (item) {
        return {
          data: {
            symbol: item.symbol ?? symbol,
            name: item.shortName ?? item.longName,
            marketCap: item.marketCap,
            peTtm: item.trailingPE,
            peDynamic: item.forwardPE,
            pb: item.priceToBook,
            eps: item.epsTrailingTwelveMonths,
            dividendYield: item.dividendYield ?? item.trailingAnnualDividendYield,
            fiftyTwoWeekHigh: item.fiftyTwoWeekHigh,
            fiftyTwoWeekLow: item.fiftyTwoWeekLow,
            timestamp: Date.now(),
          },
          beta: item.beta,
          fiftyTwoWeekChangePercent: item.fiftyTwoWeekChangePercent,
          avgVolume3Month: item.averageDailyVolume3Month,
          currency: item.currency,
          exchange: item.fullExchangeName,
          unavailable,
        }
      }
    } else {
      unavailable.push(`yahoo-quote: HTTP ${response.status}`)
    }
  } catch (err) {
    unavailable.push(`yahoo-quote: ${errMsg(err)}`)
  }

  try {
    const chartRes = await fetchYahooJson(`${YAHOO_CHART_URL}/${encodeURIComponent(symbol)}?interval=1d`, fetchImpl)
    if (chartRes.ok) {
      const meta = ((await chartRes.json()) as {
        chart?: { result?: Array<{ meta?: { shortName?: string; longName?: string; fiftyTwoWeekHigh?: number; fiftyTwoWeekLow?: number; regularMarketVolume?: number; regularMarketChangePercent?: number; currency?: string; fullExchangeName?: string } }> }
      }).chart?.result?.[0]?.meta
      if (meta) {
        return {
          data: { symbol, name: meta.shortName ?? meta.longName, fiftyTwoWeekHigh: meta.fiftyTwoWeekHigh, fiftyTwoWeekLow: meta.fiftyTwoWeekLow, timestamp: Date.now() },
          fiftyTwoWeekChangePercent: meta.regularMarketChangePercent !== undefined ? meta.regularMarketChangePercent / 100 : undefined,
          avgVolume3Month: meta.regularMarketVolume,
          currency: meta.currency,
          exchange: meta.fullExchangeName,
          unavailable,
        }
      }
    } else {
      unavailable.push(`yahoo-chart-meta: HTTP ${chartRes.status}`)
    }
  } catch (err) {
    unavailable.push(`yahoo-chart-meta: ${errMsg(err)}`)
  }

  return { unavailable }
}

export async function fetchUsFinancialMatrix(
  symbol: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<{ matrix?: FinancialReportMatrix; profile?: CompanyProfile }> {
  try {
    const sym = normalizeUsSymbol(symbol)
    const cached = usMatrixCache.get(sym)
    if (cached && cached.expiresAt > Date.now()) return cached.data
    const url = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(sym)}?modules=financialData,defaultKeyStatistics,incomeStatementHistoryQuarterly,balanceSheetHistoryQuarterly,cashflowStatementHistoryQuarterly,assetProfile`
    const res = await fetchYahooJson(url, fetchImpl)
    if (!res.ok) return {}
    const item = ((await res.json()) as {
      quoteSummary?: {
        result?: Array<{
          assetProfile?: { sector?: string; industry?: string; longBusinessSummary?: string; website?: string; companyOfficers?: Array<{ name: string; title: string }> }
          incomeStatementHistoryQuarterly?: { incomeStatementHistory?: Array<{ endDate?: { fmt?: string }; totalRevenue?: { raw?: number }; grossProfit?: { raw?: number }; netIncome?: { raw?: number } }> }
        }>
      }
    }).quoteSummary?.result?.[0]
    if (!item) return {}

    const profile: CompanyProfile = {
      symbol: sym,
      industry: item.assetProfile?.industry,
      sector: item.assetProfile?.sector,
      description: item.assetProfile?.longBusinessSummary,
      website: typeof item.assetProfile?.website === 'string' && /^https?:/i.test(item.assetProfile.website) ? item.assetProfile.website : undefined,
      executives: item.assetProfile?.companyOfficers?.slice(0, 5).map(o => ({ name: o.name, title: o.title })),
    }
    const incomes = item.incomeStatementHistoryQuarterly?.incomeStatementHistory ?? []
    if (incomes.length === 0) return { profile }

    const sortedIncomes = incomes.filter(i => i.endDate?.fmt)
    const periods = sortedIncomes.map(i => i.endDate!.fmt!.slice(0, 7).replace('-', '/'))
    for (let i = 1; i < periods.length; i++) {
      if (periods[i] === periods[i - 1]) periods[i] = `${periods[i]}#${i}`
    }
    const latestPeriod = periods[periods.length - 1] ?? ''
    const revValues: Record<string, FinancialCell> = {}
    const netValues: Record<string, FinancialCell> = {}
    const grossMarginValues: Record<string, FinancialCell> = {}
    sortedIncomes.forEach((inc, idx) => {
      const p = periods[idx]!
      const rev = inc.totalRevenue?.raw
      const gross = inc.grossProfit?.raw
      revValues[p] = { value: rev }
      netValues[p] = { value: inc.netIncome?.raw }
      grossMarginValues[p] = { value: rev && gross ? (gross / rev) * 100 : undefined }
    })

    const result = {
      matrix: {
        currency: 'USD',
        latestReportTitle: latestPeriod ? `${latestPeriod} 季报` : undefined,
        periods,
        groups: [{
          id: 'profitability',
          title: '盈利与收益能力',
          rows: [
            { id: 'gross_margin', name: '毛利率', unit: '%', values: grossMarginValues },
            { id: 'revenue', name: '营业总收入', unit: 'USD', values: revValues },
            { id: 'net_income', name: '净利润', unit: 'USD', values: netValues },
          ],
        }],
      },
      profile,
    }
    usMatrixCache.set(sym, { data: result, expiresAt: Date.now() + US_MATRIX_TTL_MS })
    return result
  } catch {
    return {}
  }
}

export async function fetchUsFundamentalsPackage(
  symbol: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<FundamentalsPackage> {
  const sym = normalizeUsSymbol(symbol)
  const [quoteRes, { matrix, profile }] = await Promise.all([
    fetchUsFundamentals({ symbol: sym, fetch: fetchImpl }),
    fetchUsFinancialMatrix(sym, fetchImpl),
  ])
  return {
    market: 'us',
    symbol: sym,
    stock: quoteRes.data,
    matrix,
    profile: { symbol: sym, name: quoteRes.data?.name ?? sym, ...profile },
  }
}

export function renderUsFundamentals(result: UsFundamentalsResult, requestedSymbol: string): string {
  const { data, beta, fiftyTwoWeekChangePercent, avgVolume3Month, currency = 'USD', exchange, unavailable = [] } = result
  if (!data) {
    return `us_get_fundamentals ${requestedSymbol}: no fundamental data available.${unavailable.length > 0 ? ` (errors: ${unavailable.join('; ')})` : ''}`
  }
  const lines = [`us_get_fundamentals ${data.symbol}${data.name ? ` (${data.name})` : ''}${exchange ? ` [${exchange}]` : ''}:`]
  if (data.marketCap !== undefined) lines.push(`- Market Cap: \$${data.marketCap.toLocaleString(undefined, { maximumFractionDigits: 0 })} ${currency}`)
  if (data.peTtm !== undefined) lines.push(`- Trailing PE (TTM): ${data.peTtm.toFixed(2)}`)
  if (data.peDynamic !== undefined) lines.push(`- Forward PE: ${data.peDynamic.toFixed(2)}`)
  if (data.pb !== undefined) lines.push(`- Price to Book (PB): ${data.pb.toFixed(2)}`)
  if (data.eps !== undefined) lines.push(`- Diluted EPS (TTM): \$${data.eps.toFixed(2)}`)
  if (data.dividendYield !== undefined) lines.push(`- Dividend Yield: ${(data.dividendYield * (data.dividendYield < 1 ? 100 : 1)).toFixed(2)}%`)
  if (beta !== undefined) lines.push(`- Beta (5Y Monthly): ${beta.toFixed(2)}`)
  if (data.fiftyTwoWeekLow !== undefined && data.fiftyTwoWeekHigh !== undefined) lines.push(`- 52-Week Range: \$${data.fiftyTwoWeekLow.toFixed(2)} - \$${data.fiftyTwoWeekHigh.toFixed(2)}`)
  if (fiftyTwoWeekChangePercent !== undefined) {
    const pct = (fiftyTwoWeekChangePercent * (Math.abs(fiftyTwoWeekChangePercent) < 1 ? 100 : 1)).toFixed(2)
    lines.push(`- 52-Week Change: ${Number(pct) > 0 ? '+' : ''}${pct}%`)
  }
  if (avgVolume3Month !== undefined) lines.push(`- Volume / Avg Volume: ${avgVolume3Month.toLocaleString()} shares`)
  if (unavailable.length > 0) lines.push(`  (partially unavailable details: ${unavailable.join('; ')})`)
  return lines.join('\n')
}
