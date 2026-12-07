import { createDataplaneApply } from '@dshtrading/api/connector-kit'
import { ROUTER_PROVIDER, TushareMarketDataService, TRADING_CN_MARKET_DATA_KEY, Config, createTokenProvider } from './index.js'

export const inject: string[] = []
export { Config }

export const apply = createDataplaneApply<Config>({
  market: 'cn',
  provider: ROUTER_PROVIDER,
  marketDataKey: TRADING_CN_MARKET_DATA_KEY,
  configSchema: Config,
  createMarketData: (scope, config, rootCtx) =>
    new TushareMarketDataService(scope, { tokenProvider: createTokenProvider(rootCtx, config.tokenRef) }),
})
