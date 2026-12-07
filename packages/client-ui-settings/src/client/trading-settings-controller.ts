/**
 * Trading settings controller: provider/news/credential catalogs, URL validators,
 * SnapshotStore projection over configForms, and Host rejection guard.
 */
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'

export interface ProviderMeta {
  id: string
  label: string
  url?: string
  env?: string
  configField?: string
  type: 'public' | 'commercial' | 'gateway'
  markets: readonly string[]
}

export const PROVIDER_LABELS: readonly Readonly<ProviderMeta>[] = [
  { id: 'binance', label: 'provider.binance', url: 'https://binance.com/en/binance-api', type: 'public', markets: ['crypto'] },
  { id: 'okx', label: 'provider.okx', url: 'https://okx.com/docs-v5/zh/', env: 'OKX_API_KEY', type: 'public', markets: ['crypto'] },
  { id: 'bybit', label: 'provider.bybit', url: 'https://bybit.com/en/api-overview', env: 'BYBIT_API_KEY', type: 'public', markets: ['crypto'] },
  { id: 'ccxt', label: 'provider.ccxt', url: 'https://ccxt.com', type: 'public', markets: ['crypto'] },
  { id: 'yahoo', label: 'provider.yahoo', url: 'https://finance.yahoo.com', type: 'public', markets: ['us', 'hk'] },
  { id: 'alpaca', label: 'provider.alpaca', url: 'https://alpaca.markets', env: 'ALPACA_API_KEY', type: 'commercial', markets: ['us'] },
  { id: 'fmp', label: 'provider.fmp', url: 'https://site.financialmodelingprep.com/developer', env: 'FMP_API_KEY', type: 'commercial', markets: ['us'] },
  { id: 'finnhub', label: 'provider.finnhub', url: 'https://finnhub.io/register', env: 'FINNHUB_API_KEY', type: 'commercial', markets: ['us'] },
  { id: 'polygon', label: 'provider.polygon', url: 'https://polygon.io', env: 'POLYGON_API_KEY', type: 'commercial', markets: ['us'] },
  { id: 'ibkr', label: 'provider.ibkr', url: 'https://interactivebrokers.com/campus/ibkr-api-page/cpapi/', configField: 'gatewayUrl', type: 'gateway', markets: ['us'] },
  { id: 'stooq', label: 'provider.stooq', url: 'https://stooq.com', type: 'public', markets: ['us'] },
  { id: 'tencent', label: 'provider.tencent', url: 'https://finance.qq.com', type: 'public', markets: ['cn', 'hk'] },
  { id: 'eastmoney', label: 'provider.eastmoney', url: 'https://eastmoney.com', type: 'public', markets: ['cn', 'hk'] },
  { id: 'tushare', label: 'provider.tushare', url: 'https://tushare.pro/register', env: 'TUSHARE_TOKEN', type: 'commercial', markets: ['cn'] },
  { id: 'akshare', label: 'provider.akshare', url: 'https://akshare.xyz', type: 'public', markets: ['cn'] },
  { id: 'qmt', label: 'provider.qmt', url: 'http://127.0.0.1:5800', configField: 'gatewayUrl', type: 'gateway', markets: ['cn'] },
  { id: 'futu', label: 'provider.futu', url: 'https://futunn.com/download/open-api', configField: 'gatewayUrl', type: 'gateway', markets: ['hk', 'us'] },
  { id: 'longbridge', label: 'provider.longbridge', url: 'https://open.longportapp.com', env: 'LONGBRIDGE_APP_KEY', type: 'commercial', markets: ['hk', 'us'] },
  { id: 'tiger', label: 'provider.tiger', url: 'https://developer.itigerup.com', env: 'TIGER_ID', type: 'commercial', markets: ['hk'] },
  { id: 'jin10', label: 'provider.jin10', url: 'https://mcp.jin10.com', env: 'JIN10_MCP_TOKEN', type: 'public', markets: ['global'] },
  { id: 'hithink', label: 'provider.hithink', url: 'https://fuyao.aicubes.cn', env: 'HITHINK_FINANCE_API_KEY', type: 'commercial', markets: ['cn', 'futures'] },
  { id: 'xysz', label: 'provider.xysz', url: 'https://www.chinastock.com.cn', configField: 'apiUrl', type: 'commercial', markets: ['cn'] },
]

export interface NewsSourceMeta { id: string; label: string }

export const NEWS_SOURCE_CATALOG: Record<string, readonly NewsSourceMeta[]> = {
  cn: [
    { id: 'eastmoney', label: 'newsSource.eastmoney' },
    { id: 'eastmoney-announcement', label: 'newsSource.eastmoneyAnnouncement' },
    { id: 'cninfo-announcement', label: 'newsSource.cninfoAnnouncement' },
    { id: 'eastmoney-fund-announcement', label: 'newsSource.eastmoneyFundAnnouncement' },
  ],
  us: [
    { id: 'yahoo', label: 'newsSource.yahoo' },
    { id: 'googlenews', label: 'newsSource.googlenews' },
    { id: 'sec-edgar', label: 'newsSource.secEdgar' },
  ],
  hk: [
    { id: 'eastmoney', label: 'newsSource.eastmoney' },
    { id: 'eastmoney-announcement', label: 'newsSource.eastmoneyAnnouncement' },
    { id: 'hkex-announcement', label: 'newsSource.hkexAnnouncement' },
  ],
  crypto: [
    { id: 'binance', label: 'newsSource.binance' },
    { id: 'okx', label: 'newsSource.okx' },
    { id: 'coindesk', label: 'newsSource.coindesk' },
    { id: 'theblock', label: 'newsSource.theblock' },
    { id: 'cointelegraph', label: 'newsSource.cointelegraph' },
    { id: 'decrypt', label: 'newsSource.decrypt' },
    { id: 'cryptopanic', label: 'newsSource.cryptopanic' },
  ],
}

export interface CredentialField {
  key: string
  label: string
  placeholder?: string
  secret?: boolean
}

const secretField = (key: string, label: string, placeholder: string): CredentialField =>
  ({ key, label, placeholder, secret: true })

export const PROVIDER_CREDENTIAL_SPECS: Record<string, readonly CredentialField[]> = {
  okx: [
    secretField('apiKey', 'field.label.apiKey', 'field.placeholder.okxKey'),
    secretField('secretKey', 'field.label.secretKey', 'field.placeholder.okxSecret'),
    secretField('passphrase', 'field.label.passphrase', 'field.placeholder.okxPassphrase'),
  ],
  alpaca: [
    secretField('apiKey', 'field.label.apiKey', 'field.placeholder.alpacaKey'),
    secretField('secretKey', 'field.label.secretKey', 'field.placeholder.alpacaSecret'),
  ],
  fmp: [secretField('apiKey', 'field.label.apiKey', 'field.placeholder.fmpKey')],
  finnhub: [secretField('apiKey', 'field.label.apiKey', 'field.placeholder.finnhubKey')],
  polygon: [secretField('apiKey', 'field.label.apiKey', 'field.placeholder.polygonKey')],
  tushare: [secretField('token', 'field.label.token', 'field.placeholder.tushareToken')],
  longbridge: [
    secretField('appKey', 'field.label.appKey', 'field.placeholder.longbridgeAppKey'),
    secretField('appSecret', 'field.label.appSecret', 'field.placeholder.longbridgeAppSecret'),
    secretField('accessToken', 'field.label.accessToken', 'field.placeholder.longbridgeAccessToken'),
  ],
  tiger: [secretField('privateKey', 'field.label.tigerPrivateKey', 'field.placeholder.tigerPrivateKey')],
  jin10: [secretField('token', 'field.label.mcpToken', 'JIN10_MCP_TOKEN')],
  hithink: [secretField('apiKey', 'field.label.apiKey', 'HITHINK_FINANCE_API_KEY')],
}

export type TradingProxyMode = 'system' | 'custom' | 'direct'
export interface TradingProxyConfig { mode?: TradingProxyMode; url?: string; noProxy?: string }

export interface TradingSettings {
  markets: Record<string, { provider?: string; tradeProvider?: string }>
  credentials?: Record<string, Record<string, string>>
  news?: { cryptoPanicKey?: string; sources?: Record<string, string[]> }
  colorMode?: 'red-up' | 'green-up'
  proxy?: TradingProxyConfig
}

export interface TradingSettingsState {
  status: 'loading' | 'ready' | 'unavailable'
  resolved: Record<string, string | undefined>
  overridden: Record<string, boolean>
  credentials: Record<string, Record<string, string>>
  newsKey: string | undefined
  newsOverridden: boolean
  newsSources: Record<string, readonly string[] | undefined>
  newsSourcesOverridden: Record<string, boolean>
  colorMode: 'red-up' | 'green-up'
  proxyMode: TradingProxyMode
  proxyUrl: string
  proxyNoProxy: string
  proxyOverridden: boolean
  writable: boolean
}

export interface TradingSettingsActions {
  setProvider(market: string, provider: string): Promise<void>
  resetProvider(market: string): Promise<void>
  setCredential(provider: string, fields: Record<string, string>): Promise<void>
  deleteCredential(provider: string): Promise<void>
  setJin10Token(value: string): Promise<void>
  clearJin10Token(): Promise<void>
  setNewsKey(value: string): Promise<void>
  resetNewsKey(): Promise<void>
  setNewsSources(market: string, ids: readonly string[]): Promise<void>
  resetNewsSources(market: string): Promise<void>
  setColorMode(mode: 'red-up' | 'green-up'): Promise<void>
  setProxy(next: { mode: TradingProxyMode; url: string; noProxy: string }): Promise<void>
  resetProxy(): Promise<void>
}

const SUPPORTED_CLIENT_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks:', 'socks5:', 'socks5h:'])
const SOCKS4_CLIENT_PROXY_PROTOCOLS = new Set(['socks4:', 'socks4a:'])

export function validateCustomProxyUrl(raw: string): 'empty' | 'socks4' | 'unsupported' | 'invalid' | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return 'empty'
  let parsed: URL
  try { parsed = new URL(trimmed) } catch { return 'invalid' }
  if (parsed.hostname === '') return 'invalid'
  if (SOCKS4_CLIENT_PROXY_PROTOCOLS.has(parsed.protocol)) return 'socks4'
  return SUPPORTED_CLIENT_PROXY_PROTOCOLS.has(parsed.protocol) ? undefined : 'unsupported'
}

export function redactClientProxyUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.username !== '' || parsed.password !== '') {
      const hostPort = parsed.port !== '' ? `${parsed.hostname}:${parsed.port}` : parsed.hostname
      return `${parsed.protocol}//***@${hostPort}${parsed.pathname === '/' ? '' : parsed.pathname}`
    }
    return trimmed
  } catch {
    return trimmed.replace(/\/\/[^/@]+@/, '//***@')
  }
}

export function projectSnapshot(snap: ConfigFormSnapshot<TradingSettings>): TradingSettingsState {
  const base = snap.base as TradingSettings | undefined
  const value = snap.value ?? base
  const user = (snap.user ?? {}) as {
    markets?: Record<string, unknown>
    news?: { cryptoPanicKey?: string; sources?: Record<string, unknown> }
    proxy?: TradingProxyConfig
  }
  const baseMarkets = base?.markets ?? {}
  const marketIds = new Set<string>([
    ...Object.keys(value?.markets ?? {}),
    ...Object.keys(baseMarkets),
    ...Object.keys(user.markets ?? {}),
  ])
  const resolved: Record<string, string | undefined> = {}
  const overridden: Record<string, boolean> = {}
  for (const id of marketIds) {
    resolved[id] = value?.markets?.[id]?.provider ?? baseMarkets[id]?.provider
    overridden[id] = user.markets?.[id] !== undefined
  }

  const news = value?.news ?? base?.news
  const newsSources: Record<string, readonly string[] | undefined> = {}
  const newsSourcesOverridden: Record<string, boolean> = {}
  for (const id of new Set([...Object.keys(news?.sources ?? {}), ...Object.keys(user.news?.sources ?? {})])) {
    newsSources[id] = news?.sources?.[id]
    newsSourcesOverridden[id] = user.news?.sources?.[id] !== undefined
  }

  const effectiveProxy = value?.proxy ?? base?.proxy
  const rawMode = effectiveProxy?.mode
  return {
    status: snap.status,
    resolved,
    overridden,
    credentials: value?.credentials ?? {},
    newsKey: news?.cryptoPanicKey,
    newsOverridden: user.news?.cryptoPanicKey !== undefined,
    newsSources,
    newsSourcesOverridden,
    colorMode: value?.colorMode === 'green-up' ? 'green-up' : 'red-up',
    proxyMode: rawMode === 'custom' || rawMode === 'direct' ? rawMode : 'system',
    proxyUrl: typeof effectiveProxy?.url === 'string' ? effectiveProxy.url : '',
    proxyNoProxy: typeof effectiveProxy?.noProxy === 'string' ? effectiveProxy.noProxy : '',
    proxyOverridden: user.proxy !== undefined,
    writable: snap.writable,
  }
}

export interface TradingSettingsStore {
  getSnapshot: () => TradingSettingsState
  subscribe: (listener: () => void) => () => void
}

export function createTradingSettingsStore(form: ConfigForm<TradingSettings>): TradingSettingsStore {
  let cached: TradingSettingsState = projectSnapshot(form.getSnapshot())
  return {
    getSnapshot: () => {
      const current = projectSnapshot(form.getSnapshot())
      if (JSON.stringify(current) !== JSON.stringify(cached)) cached = current
      return cached
    },
    subscribe: (listener) => form.subscribe(listener),
  }
}

export async function requireAccepted(accepted: Promise<boolean> | boolean, entryId: string): Promise<void> {
  if (!(await accepted)) {
    throw new Error(`settings write rejected for "${entryId}" (not served, read-only, or stale revision)`)
  }
}
