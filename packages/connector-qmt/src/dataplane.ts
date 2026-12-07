import { createDataplaneApply } from '@dshtrading/api/connector-kit'
import {
  ROUTER_PROVIDER,
  Config,
  QmtMarketDataService,
  QmtTradeService,
  TRADING_CN_MARKET_DATA_KEY,
  TRADING_CN_TRADE_KEY,
} from './index.js'

export const inject: string[] = []
export { Config }

export const apply = createDataplaneApply<Config>({
  market: 'cn',
  provider: ROUTER_PROVIDER,
  marketDataKey: TRADING_CN_MARKET_DATA_KEY,
  tradeKey: TRADING_CN_TRADE_KEY,
  configSchema: Config,
  createMarketData: (scope, config) =>
    new QmtMarketDataService(scope, { gatewayUrl: config.gatewayUrl, accountId: config.accountId }),
  createTrade: (scope, config) =>
    new QmtTradeService(scope, { gatewayUrl: config.gatewayUrl, accountId: config.accountId, config }),
})

