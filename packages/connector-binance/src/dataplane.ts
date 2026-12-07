import { createDataplaneApply } from '@dshtrading/api/connector-kit'
import {
  BinanceMarketDataService,
  ROUTER_PROVIDER,
  TRADING_CRYPTO_MARKET_DATA_KEY,
  Config,
} from './index.ts'

export const inject: string[] = []
export { Config }

export const apply = createDataplaneApply<Config>({
  market: 'crypto',
  provider: ROUTER_PROVIDER,
  marketDataKey: TRADING_CRYPTO_MARKET_DATA_KEY,
  configSchema: Config,
  checkRouterOnLegacyFallback: true,
  createMarketData: (scope) => new BinanceMarketDataService(scope),
})
