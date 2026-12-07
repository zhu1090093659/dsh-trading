import { createDataplaneApply } from '@dshtrading/api/connector-kit'
import {
  BybitMarketDataService,
  BybitTradeService,
  ROUTER_PROVIDER,
  TRADING_CRYPTO_MARKET_DATA_KEY,
  TRADING_CRYPTO_TRADE_KEY,
  Config,
} from './index.js'

export const inject: string[] = []
export { Config }

export const apply = createDataplaneApply<Config>({
  market: 'crypto',
  provider: ROUTER_PROVIDER,
  marketDataKey: TRADING_CRYPTO_MARKET_DATA_KEY,
  tradeKey: TRADING_CRYPTO_TRADE_KEY,
  configSchema: Config,
  createMarketData: (scope, config) =>
    new BybitMarketDataService(scope, { apiKey: process.env[config.apiKeyRef], apiSecret: process.env[config.secretRef] }),
  createTrade: (scope, config) =>
    new BybitTradeService(scope, { apiKey: process.env[config.apiKeyRef], apiSecret: process.env[config.secretRef], config }),
})
