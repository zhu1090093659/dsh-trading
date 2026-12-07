import { createDataplaneApply } from '@dshtrading/api/connector-kit'
import {
  AlpacaMarketDataService,
  AlpacaTradeService,
  Config,
  credentialRefsFor,
  resolveCredentials,
  ROUTER_PROVIDER,
  TRADING_US_MARKET_DATA_KEY,
  TRADING_US_TRADE_KEY,
} from './index.js'

export const inject: string[] = []

// 本行 patch 行只写 `enabled: true`：loader 只认**本模块**导出的 Config 补默认值
// （cordis resolveConfig：模块无 Config → 行 config 原样传入）。与主行共用同一份 schema。
export { Config }

export const apply = createDataplaneApply<Config>({
  market: 'us',
  provider: ROUTER_PROVIDER,
  marketDataKey: TRADING_US_MARKET_DATA_KEY,
  tradeKey: TRADING_US_TRADE_KEY,
  configSchema: Config,
  createMarketData: (scope, config, rootCtx) =>
    new AlpacaMarketDataService(scope, {}, () => resolveCredentials(rootCtx, credentialRefsFor(config), config.env)),
  createTrade: (scope, config, rootCtx) =>
    new AlpacaTradeService(scope, { config, env: config.env }, async () => {
      const creds = await resolveCredentials(rootCtx, credentialRefsFor(config), config.env)
      if (!creds) throw new Error('Alpaca credentials missing')
      return creds
    }),
})
