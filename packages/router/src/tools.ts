import { defineTool } from '@deepseek-ai/dsh-tools'
import { instrumentFormOf, type InstrumentAssetClass, type InstrumentForm, type MarketDataService } from '@dshtrading/api'
import { SYMBOL_CATALOG, type CatalogMarket } from './catalog.ts'

export const MARKETS: readonly CatalogMarket[] = ['crypto', 'us', 'cn', 'hk']

export interface RouterToolServices {
  activeProvider(market: string): string | undefined
  registry?: { active(market: string): { provider: string; service: MarketDataService } | undefined }
}

const textOutput = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
}

export function createRoutingGetTool(services: RouterToolServices) {
  return defineTool({
    name: 'routing_get',
    description:
      'Show the currently active market-data provider per market (crypto/us/cn/hk) — the authoritative value comes from '
      + 'the dshtrading settings namespace (dshtrading.markets.<market>.provider). Read-only.',
    parameters: {},
    output: textOutput,
    async execute() {
      const markets = MARKETS.map((market) => {
        const active = services.registry?.active(market)
        const provider = services.activeProvider(market)
        return {
          market, provider: provider ?? null, active: active !== undefined, activeProvider: active?.provider ?? null,
          note: active !== undefined ? 'serving' : provider !== undefined ? 'selected but not registered (connector missing/disabled)' : 'no provider selected',
        }
      })
      return JSON.stringify({ ok: true, settings: 'dshtrading.markets.<market>.provider', markets })
    },
  })
}

interface SearchCandidate { market: string; symbol: string; name?: string; form: InstrumentForm; assetClass?: InstrumentAssetClass; source: 'dynamic' | 'catalog' }
interface RankedCandidate extends SearchCandidate { exact: boolean; tier: 0 | 1 | 2; seq: number }

const assetClassRank = (a: InstrumentAssetClass | undefined): number => (a === 'crypto' ? 0 : a === undefined ? 1 : 2)

function coverForms(ranked: RankedCandidate[], cap: number): RankedCandidate[] {
  const top = ranked.slice(0, cap)
  if (cap < 2) return top
  const chosen = new Set(top)
  for (const form of ['spot', 'perp'] as const) {
    if (top.some((c) => c.form === form)) continue
    const cover = ranked.find((c) => c.form === form)
    const victim = cover && [...top].reverse().find((c) => top.filter((x) => x.form === c.form).length > 1)
    if (cover && victim) { chosen.delete(victim); chosen.add(cover) }
  }
  return ranked.filter((c) => chosen.has(c))
}

export function createInstrumentsSearchTool(services: RouterToolServices) {
  return defineTool({
    name: 'instruments_search',
    description:
      'Search tradable instruments across markets (crypto/us/cn/hk) by symbol or name substring, case-insensitive. '
      + 'Crypto carries two forms inside one market: spot (BTCUSDT) and perpetual (BTCUSDT-SWAP) — the -SWAP suffix '
      + 'is the canonical perpetual form, and only the suffix decides the form (no extra form argument is needed for '
      + 'quotes/K-lines). TradFi perpetuals such as TSLAUSDT-SWAP / XAUUSDT-SWAP are exchange-synthesised contracts, '
      + 'not the stock or the commodity itself. Each result carries form (spot/perp, default spot) and, when the '
      + 'exchange metadata provides it, assetClass (crypto/equity/commodity/index). Results union the routed '
      + 'provider dynamic roster (when it supports listing) with the built-in static catalog; exact matches and '
      + 'crypto instruments rank first, and both forms stay visible when results are truncated. '
      + 'The response reports total (rows returned) and matched (hits before the per-market cap). '
      + 'Use a returned symbol with watchlist_add / watchlist_select.',
    parameters: {
      query: { type: 'string', required: true, description: 'Substring to match against symbol or name, e.g. "腾讯" / "BTC" / "BTCUSDT-SWAP" / "TSLA".' },
      market: { type: 'string', description: 'Optional market filter: crypto | us | cn | hk (default: all markets)' },
      type: { type: 'string', enum: ['spot', 'perp'], description: 'Optional form filter: "spot" (no suffix) or "perp" (canonical symbol ends with -SWAP). Default: both.' },
      limit: { type: 'number', description: 'Max results per market (default 10, capped at 20)' },
    },
    output: textOutput,
    async execute(raw) {
      const args = (raw ?? {}) as { query?: unknown; market?: unknown; type?: unknown; limit?: unknown }
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
      if (!query) throw new Error('instruments_search: query is required')
      const typeFilter: InstrumentForm | undefined = args.type === 'spot' || args.type === 'perp' ? args.type : undefined
      const markets: readonly CatalogMarket[] = typeof args.market === 'string' && (MARKETS as readonly string[]).includes(args.market) ? [args.market as CatalogMarket] : MARKETS
      const cap = typeof args.limit === 'number' && Number.isFinite(args.limit) && args.limit > 0 ? Math.min(Math.trunc(args.limit), 20) : 10

      const results: SearchCandidate[] = []
      let matched = 0
      for (const market of markets) {
        const seen = new Set<string>()
        const ranked: RankedCandidate[] = []
        const collect = (symbol: string, name: string | undefined, form: InstrumentForm, assetClass: InstrumentAssetClass | undefined, source: 'dynamic' | 'catalog') => {
          const upper = symbol.toUpperCase()
          if (seen.has(upper) || (typeFilter !== undefined && form !== typeFilter)) return
          const symLow = upper.toLowerCase()
          const tier = symLow.startsWith(query) ? 0 : symLow.includes(query) ? 1 : (name ?? '').toLowerCase().includes(query) ? 2 : -1
          if (tier === -1) return
          seen.add(upper)
          ranked.push({ market, symbol, ...(name ? { name } : {}), form, ...(assetClass ? { assetClass } : {}), source, exact: symLow === query, tier, seq: ranked.length })
        }
        const active = services.registry?.active(market)
        if (typeof active?.service.listInstruments === 'function') {
          try {
            for (const item of (await active.service.listInstruments()) ?? []) {
              const sym = String(item.symbol ?? '')
              if (sym) collect(sym, item.name, item.form ?? instrumentFormOf(sym), item.assetClass, 'dynamic')
            }
          } catch { /* fallback to static catalog */ }
        }
        for (const e of SYMBOL_CATALOG[market] ?? []) collect(e.symbol, e.name, e.form ?? instrumentFormOf(e.symbol), e.assetClass, 'catalog')
        ranked.sort((a, b) => (Number(b.exact) - Number(a.exact)) || (assetClassRank(a.assetClass) - assetClassRank(b.assetClass)) || (a.tier - b.tier) || (a.seq - b.seq))
        matched += ranked.length
        results.push(...coverForms(ranked, cap))
      }
      return JSON.stringify({ ok: true, query, total: results.length, matched, results })
    },
  })
}
