import { createDataplaneApply } from '@dshtrading/api/connector-kit'
import { CcxtMarketDataService, ROUTER_PROVIDER, TRADING_CRYPTO_MARKET_DATA_KEY, Config } from './index.js'

export const inject: string[] = []
export { Config }

export const apply = createDataplaneApply<Config>({
  market: 'crypto',
  provider: ROUTER_PROVIDER,
  marketDataKey: TRADING_CRYPTO_MARKET_DATA_KEY,
  configSchema: Config,
  createMarketData: (scope, config) => new CcxtMarketDataService(scope, { exchange: config.defaultExchange }),
})
