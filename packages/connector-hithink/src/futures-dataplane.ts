import { createApiKeyProvider, createDataplaneApply } from '@dshtrading/api/connector-kit'
import { TRADING_FUTURES_MARKET_DATA_KEY, HiThinkFuturesMarketDataService } from './futures.js'
import { Config } from './index.js'

export const inject: string[] = []

// 本行 patch 行只写 `enabled: true` 等少量键：loader 只认**本模块**导出的 Config 补默认值
// （cordis resolveConfig——模块无 Config 时行 config 原样传入，schema 默认值全部丢失）。
// 与主行共用同一份 schema，默认值不出现第二个家（docs/guides/connector-playbook.md §4.2）。
export { Config }

const ROUTER_PROVIDER = 'hithink'
const MARKET = 'futures'

export const apply = createDataplaneApply<Config>({
  market: MARKET,
  provider: ROUTER_PROVIDER,
  marketDataKey: TRADING_FUTURES_MARKET_DATA_KEY,
  configSchema: Config,
  createMarketData: (scope, config, rootCtx) =>
    new HiThinkFuturesMarketDataService(scope, { apiKeyProvider: createApiKeyProvider(rootCtx, config, ROUTER_PROVIDER) }),
})
