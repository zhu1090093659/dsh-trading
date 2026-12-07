import { createDataplaneApply } from '@dshtrading/api/connector-kit'
import { Config, IbkrMarketDataService, ROUTER_PROVIDER, TRADING_US_MARKET_DATA_KEY } from './index.js'

export const inject: string[] = []

// 与主行共用同一份 schema，确保 patch 行只写 enabled: true 时 loader 可补全默认值。
export { Config }

export const apply = createDataplaneApply<Config>({
  market: 'us',
  provider: ROUTER_PROVIDER,
  marketDataKey: TRADING_US_MARKET_DATA_KEY,
  configSchema: Config,
  createMarketData: (scope, config) =>
    new IbkrMarketDataService(scope, { gatewayUrl: config.gatewayUrl, accountId: config.accountId }),
})
