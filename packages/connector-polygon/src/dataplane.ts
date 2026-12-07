import { createDataplaneApply } from '@dshtrading/api/connector-kit'
import { Config, PolygonMarketDataService, ROUTER_PROVIDER, TRADING_US_MARKET_DATA_KEY, createApiKeyProvider } from './index.js'

export const inject: string[] = []
export { Config }

export const apply = createDataplaneApply<Config>({
  market: 'us',
  provider: ROUTER_PROVIDER,
  marketDataKey: TRADING_US_MARKET_DATA_KEY,
  configSchema: Config,
  createMarketData: (scope, config, rootCtx) =>
    new PolygonMarketDataService(scope, { apiKeyProvider: createApiKeyProvider(rootCtx, config) }),
})
