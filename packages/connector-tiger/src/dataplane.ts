import { createDataplaneApply } from '@dshtrading/api/connector-kit'
import {
  Config,
  ROUTER_PROVIDER,
  TRADING_HK_MARKET_DATA_KEY,
  TigerMarketDataService,
  resolvePrivateKey,
} from './index.js'

export const inject: string[] = []

// 与主行共用同一份 schema，确保 patch 行只写 enabled: true 时 loader 可补全默认值。
export { Config }

export const apply = createDataplaneApply<Config>({
  market: 'hk',
  provider: ROUTER_PROVIDER,
  marketDataKey: TRADING_HK_MARKET_DATA_KEY,
  configSchema: Config,
  createMarketData: (scope, config, rootCtx) => {
    const privateKey = resolvePrivateKey(rootCtx, config)
    return new TigerMarketDataService(scope, {
      ...(config.tigerId === undefined ? {} : { tigerId: config.tigerId }),
      ...(config.accountId === undefined ? {} : { accountId: config.accountId }),
      ...(privateKey === undefined ? {} : { privateKey }),
    })
  },
})
