/**
 * crypto_get_derivatives 的快照读取面（WS4 衍生品数据面；P6 改为 registry-first）。
 * @module @dshtrading/kit-crypto/derivatives
 */
import type { DerivativesData } from '@dshtrading/api'

export interface DerivativesFetchOptions {
  symbol: string
  fetch?: typeof globalThis.fetch
}

export interface DerivativesResult {
  data?: DerivativesData
  unavailable?: string[]
  provider?: string
}

export function derivativesFailure(provider: string, error: unknown): DerivativesResult {
  const code = typeof (error as { code?: unknown } | null)?.code === 'string' ? `${(error as { code: string }).code}: ` : ''
  return { provider, unavailable: [`${provider}-getDerivatives: ${code}${error instanceof Error ? error.message : String(error)}`] }
}

const BINANCE_FAPI_BASE = 'https://fapi.binance.com'
const BINANCE_FUTURES_DATA_BASE = 'https://fapi.binance.com/futures/data'

export function normalizeBinanceFuturesSymbol(raw: string): string {
  const clean = raw.trim().toUpperCase().replace(/[-_]/g, '')
  return clean.endsWith('SWAP') ? clean.slice(0, -4) : clean
}

export function extractBaseAsset(symbol: string): string {
  const norm = normalizeBinanceFuturesSymbol(symbol)
  for (const q of ['USDT', 'USDC', 'BUSD', 'USD']) {
    if (norm.endsWith(q) && norm.length > q.length) return norm.slice(0, -q.length)
  }
  return norm
}

export async function fetchCryptoDerivatives(options: DerivativesFetchOptions): Promise<DerivativesResult> {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const symbol = normalizeBinanceFuturesSymbol(options.symbol)
  const enc = encodeURIComponent(symbol)
  const unavailable: string[] = []

  const probe = async <T>(label: string, url: string): Promise<T | undefined> => {
    try {
      const res = await fetchImpl(url, { headers: { accept: 'application/json' } })
      if (res.ok) return (await res.json()) as T
      unavailable.push(`${label}: HTTP ${res.status}`)
    } catch (err) {
      unavailable.push(`${label}: ${err instanceof Error ? err.message : String(err)}`)
    }
    return undefined
  }

  const oi = await probe<{ openInterest?: string; time?: number }>('binance-oi', `${BINANCE_FAPI_BASE}/fapi/v1/openInterest?symbol=${enc}`)
  const globalLs = await probe<Array<{ longShortRatio?: string }>>('binance-global-ls', `${BINANCE_FUTURES_DATA_BASE}/globalLongShortAccountRatio?symbol=${enc}&period=1h&limit=1`)
  const topLs = await probe<Array<{ longShortRatio?: string }>>('binance-top-ls', `${BINANCE_FUTURES_DATA_BASE}/topLongShortPositionRatio?symbol=${enc}&period=1h&limit=1`)
  const takerVol = await probe<Array<{ buySellRatio?: string }>>('binance-taker-vol', `${BINANCE_FUTURES_DATA_BASE}/takerlongshortRatio?symbol=${enc}&period=1h&limit=1`)
  const funding = await probe<Array<{ fundingRate?: string; fundingTime?: number }>>('binance-funding', `${BINANCE_FAPI_BASE}/fapi/v1/fundingRate?symbol=${enc}&limit=1`)

  const openInterest = oi?.openInterest ? Number(oi.openInterest) : undefined
  const longShortRatio = Array.isArray(globalLs) && globalLs[0]?.longShortRatio ? Number(globalLs[0].longShortRatio) : undefined
  const topTraderLongShortRatio = Array.isArray(topLs) && topLs[0]?.longShortRatio ? Number(topLs[0].longShortRatio) : undefined
  const takerBuySellRatio = Array.isArray(takerVol) && takerVol[0]?.buySellRatio ? Number(takerVol[0].buySellRatio) : undefined
  const fundingRate = Array.isArray(funding) && funding[0]?.fundingRate ? Number(funding[0].fundingRate) : undefined

  if (openInterest !== undefined || longShortRatio !== undefined || topTraderLongShortRatio !== undefined || takerBuySellRatio !== undefined || fundingRate !== undefined) {
    return {
      data: {
        symbol: `${symbol}-SWAP`,
        source: 'binance-futures-public',
        openInterest,
        openInterestValue: undefined,
        longShortRatio,
        topTraderLongShortRatio,
        takerBuySellRatio,
        fundingRate,
        timestamp: oi?.time ?? Date.now(),
      },
      unavailable,
    }
  }
  return { unavailable }
}

export function renderDerivativesData(result: DerivativesResult, requestedSymbol: string): string {
  const { data, unavailable = [], provider } = result
  if (!data) {
    return `crypto_get_derivatives ${requestedSymbol}: no derivative data available.${unavailable.length > 0 ? ` (errors: ${unavailable.join('; ')})` : ''}`
  }
  const origin = provider === undefined ? `source: ${data.source}` : `provider: ${provider}, source: ${data.source}`
  const lines = [`crypto_get_derivatives ${data.symbol} (${origin}, updated: ${new Date(data.timestamp).toISOString()}):`]
  if (data.openInterest !== undefined) lines.push(`- Open Interest (OI): ${data.openInterest.toLocaleString()} base-coins`)
  if (data.openInterestValue !== undefined) lines.push(`- Open Interest Value: ${data.openInterestValue.toLocaleString()} quote`)
  if (data.fundingRate !== undefined) lines.push(`- Latest Funding Rate: ${data.fundingRate} (${(data.fundingRate * 100).toFixed(4)}%)`)
  if (data.nextFundingRate !== undefined) lines.push(`- Next Funding Rate: ${data.nextFundingRate} (${(data.nextFundingRate * 100).toFixed(4)}%)`)
  if (data.nextFundingTime !== undefined) lines.push(`- Next Funding Time: ${new Date(data.nextFundingTime).toISOString()}`)
  if (data.markPrice !== undefined) lines.push(`- Mark Price: ${data.markPrice}`)
  if (data.indexPrice !== undefined) lines.push(`- Index Price: ${data.indexPrice}`)
  if (data.longShortRatio !== undefined) lines.push(`- Global Long/Short Account Ratio: ${data.longShortRatio.toFixed(2)} (Accounts)`)
  if (data.topTraderLongShortRatio !== undefined) lines.push(`- Top Trader Position L/S Ratio: ${data.topTraderLongShortRatio.toFixed(2)} (Whale Positions)`)
  if (data.takerBuySellRatio !== undefined) lines.push(`- Taker Buy/Sell Volume Ratio: ${data.takerBuySellRatio.toFixed(2)} (Market taker aggressiveness)`)
  if (unavailable.length > 0) lines.push(`  (partially unavailable sub-queries: ${unavailable.join('; ')})`)
  return lines.join('\n')
}
