import { createDataplaneApply } from '@dshtrading/api/connector-kit'
import { Config, TRADING_MARKET_DATA_KEY, __EXCHANGE__MarketDataService } from './index.js'

export const inject: string[] = []

// 与主行共用同一份 schema，确保 patch 行只写 enabled: true 时 loader 可补全默认值。
export { Config }

export const apply = createDataplaneApply<Config>({
  market: '__MARKET__',
  provider: '__EXCHANGE_SLUG__',
  marketDataKey: TRADING_MARKET_DATA_KEY,
  configSchema: Config,
  createMarketData: (scope) => new __EXCHANGE__MarketDataService(scope),
})
