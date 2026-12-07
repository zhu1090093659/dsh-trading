import { createDataplaneApply } from '@dshtrading/api/connector-kit'
import { ROUTER_PROVIDER, AkshareMarketDataService, TRADING_CN_MARKET_DATA_KEY, Config } from './index.js'

export const inject: string[] = []
export { Config }

export const apply = createDataplaneApply<Config>({
  market: 'cn',
  provider: ROUTER_PROVIDER,
  marketDataKey: TRADING_CN_MARKET_DATA_KEY,
  configSchema: Config,
  createMarketData: (scope) => new AkshareMarketDataService(scope),
})
